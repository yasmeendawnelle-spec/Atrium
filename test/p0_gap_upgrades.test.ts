import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { AgentLoop } from '../src/core/agent.ts'
import { McpManager } from '../src/core/mcp/manager.ts'
import { systemPrompt } from '../src/core/prompt.ts'
import { formatReviewFindingsPrompt, parseCodeReviewResponse, runAiCodeReview } from '../src/core/review.ts'
import type { SettingsStore } from '../src/core/settings.ts'
import { CheckpointStore } from '../src/core/tools/changes.ts'
import {
  CustomAgentsManager,
  isToolAllowedForCustomAgent,
  parseCustomAgentMarkdown,
} from '../src/core/tools/customAgents.ts'
import type { AppSettings, Conversation, ProviderConfig, ToolInfo } from '../src/shared/types.ts'

const execFileAsync = promisify(execFile)

async function waitFor(pred: () => boolean, timeoutMs = 10_000, stepMs = 60): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, stepMs))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

interface MockToolCall {
  id?: string
  name: string
  args: string
}

interface MockResponsePlan {
  text?: string
  toolCalls?: MockToolCall[]
  delayBeforeFirstTokenMs?: number
  delayBeforeDoneMs?: number
  usage?: Record<string, unknown>
}

async function startMockServer(
  responder: (reqBody: any, index: number) => Promise<MockResponsePlan> | MockResponsePlan,
): Promise<{ server: Server; url: string; requests: any[] }> {
  const requests: any[] = []
  let counter = 0
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      void (async () => {
        const idx = counter++
        const parsed = JSON.parse(raw)
        requests.push(parsed)
        const plan = await responder(parsed, idx)
        if (plan.delayBeforeFirstTokenMs) {
          await new Promise((r) => setTimeout(r, plan.delayBeforeFirstTokenMs))
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (delta: object, finish: string | null = null) =>
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        if (plan.toolCalls?.length) {
          plan.toolCalls.forEach((tc, i) => {
            send({
              tool_calls: [
                {
                  index: i,
                  id: tc.id ?? `call_${idx}_${i}`,
                  type: 'function',
                  function: { name: tc.name, arguments: tc.args },
                },
              ],
            })
          })
          send({}, 'tool_calls')
        } else {
          if (plan.text) send({ content: plan.text })
          if (plan.delayBeforeDoneMs) {
            await new Promise((r) => setTimeout(r, plan.delayBeforeDoneMs))
          }
          send({}, 'stop')
        }
        if (plan.usage) {
          res.write(`data: ${JSON.stringify({ id: 'u', choices: [], usage: plan.usage })}\n\n`)
        }
        res.end('data: [DONE]\n\n')
      })()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  return { server, url: `http://127.0.0.1:${port}/v1`, requests }
}

function makeFakeSettings(
  baseUrl: string,
  overrides: Partial<AppSettings> = {},
  extraProviders: ProviderConfig[] = [],
): SettingsStore {
  const primary: ProviderConfig = {
    id: 'mock',
    name: 'Mock',
    protocol: 'openai',
    baseUrl,
    model: 'claude-sonnet-4-6',
    models: ['claude-sonnet-4-6', 'claude-haiku-4-5'],
    hasKey: true,
  }
  const allProviders = [primary, ...extraProviders]
  const cur: AppSettings = {
    locale: 'en',
    theme: 'light',
    activeProviderId: 'mock',
    onboarded: true,
    proxyMode: 'none',
    agentMode: 'auto',
    autoCompact: false,
    webEnabled: false,
    memoryEnabled: true,
    autoExtractMemory: false,
    enablePluginHooks: false,
    maxAgentRounds: 20,
    mcpLazyLoad: true,
    mcpToolSearchThreshold: 16,
    ...overrides,
  }
  return {
    activeProvider: () => allProviders.find((p) => p.id === cur.activeProviderId) ?? primary,
    getProvider: (id: string) => allProviders.find((p) => p.id === id),
    listProviders: () => allProviders,
    providerKey: async () => 'test-key',
    get: () => cur,
    allowedRulesFor: () => [],
  } as unknown as SettingsStore
}

async function initTempGitRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir })
  await execFileAsync('git', ['config', 'user.email', 'test@atrium.local'], { cwd: dir })
  await execFileAsync('git', ['config', 'user.name', 'Atrium Test'], { cwd: dir })
  await writeFile(join(dir, 'app.ts'), 'export function add(a: number, b: number): number {\n  return a + b\n}\n')
  await execFileAsync('git', ['add', '.'], { cwd: dir })
  await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: dir })
}

// ---- P0-1A: Custom Subagents Discovery, Tool Filtering, & Model Routing ----

test('P0-1A: CustomAgentsManager discovers .claude/agents & .atrium/agents and AgentLoop enforces tools & model routing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'atrium-p0-agents-'))
  const appDir = join(root, 'app')
  const homeDir = join(root, 'home')
  const workspace = join(root, 'ws')
  await Promise.all([
    mkdir(appDir, { recursive: true }),
    mkdir(join(homeDir, '.claude', 'agents'), { recursive: true }),
    mkdir(join(workspace, '.claude', 'agents'), { recursive: true }),
    mkdir(join(workspace, '.atrium', 'agents'), { recursive: true }),
  ])
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => undefined))

  await writeFile(join(workspace, 'notes.txt'), 'Security audit target: token refresh logic.')

  // User-level agent overridden by workspace `.atrium/agents`
  await writeFile(
    join(homeDir, '.claude', 'agents', 'security-reviewer.md'),
    '---\nname: security-reviewer\ndescription: Global reviewer\ntools: Read\n---\nGlobal body',
  )
  await writeFile(
    join(workspace, '.claude', 'agents', 'security-reviewer.md'),
    [
      '---',
      'name: security-reviewer',
      'description: Audits code strictly in read-only mode using fast Haiku.',
      'tools: Read, Grep',
      'disallowedTools: Bash, Write',
      'model: haiku',
      'maxTurns: 4',
      '---',
      'Always begin your report with [SEC-AUDIT] and inspect requested files.',
    ].join('\n'),
  )
  await writeFile(
    join(workspace, '.atrium', 'agents', 'worktree-fixer.md'),
    [
      '---',
      'name: worktree-fixer',
      'description: Applies isolated fixes inside a temporary Git worktree.',
      'isolation: worktree',
      '---',
      'Apply minimal surgical changes.',
    ].join('\n'),
  )

  let disabled: string[] = []
  const mgr = new CustomAgentsManager({
    appDir,
    homeDir,
    getDisabled: () => disabled,
    setDisabled: (next) => {
      disabled = next
    },
  })

  const agents = await mgr.list(workspace)
  assert.equal(agents.length, 2)
  const sec = agents.find((a) => a.name === 'security-reviewer')!
  assert.equal(sec.scope, 'workspace')
  assert.equal(sec.source, '.claude/agents')
  assert.equal(sec.model, 'haiku')
  assert.equal(sec.maxRounds, 4)
  assert.deepEqual(sec.tools, ['read_file', 'search'])
  assert.deepEqual(sec.disallowedTools, ['run_command', 'start_background', 'read_background', 'stop_background', 'write_file'])

  const detail = await mgr.get('security-reviewer', workspace)
  assert.ok(detail)
  assert.equal(isToolAllowedForCustomAgent('read_file', detail), true)
  assert.equal(isToolAllowedForCustomAgent('write_file', detail), false)
  assert.equal(isToolAllowedForCustomAgent('run_command', detail), false)

  const promptBlock = await mgr.formatAvailableAgentsPrompt(workspace)
  assert.match(promptBlock, /<available_subagents>/)
  assert.match(promptBlock, /security-reviewer/)
  assert.match(promptBlock, /worktree-isolated/)

  const parsedInline = parseCustomAgentMarkdown('---\ndescription: Quick helper\nallowed-tools: [Shell, Edit]\n---\nBody', 'quick')
  assert.deepEqual(parsedInline.tools, ['run_command', 'edit_file'])

  // Verify AgentLoop routes `security-reviewer` to `claude-haiku-4-5`, restricts its tool schemas to `read_file`/`search_files`, and injects instructions.
  const mock = await startMockServer((body, idx) => {
    if (idx === 0) {
      return {
        toolCalls: [
          {
            name: 'run_subagent',
            args: JSON.stringify({
              agent: 'security-reviewer',
              description: 'Audit notes.txt',
              prompt: 'Read notes.txt and summarize.',
            }),
          },
        ],
      }
    }
    if (idx === 1) {
      // Subagent turn 1: verify model & filtered tools!
      return {
        toolCalls: [{ name: 'read_file', args: JSON.stringify({ path: 'notes.txt' }) }],
      }
    }
    if (idx === 2) {
      return { text: '[SEC-AUDIT] Verified token refresh logic in notes.txt.' }
    }
    return { text: 'Audit completed cleanly.' }
  })
  t.after(() => mock.server.close())

  const loop = new AgentLoop({
    settings: makeFakeSettings(mock.url),
    mcp: { tools: () => [], resources: () => [], findTool: () => undefined } as unknown as McpManager,
    customAgents: mgr,
    emit: () => undefined,
    save: async () => undefined,
    systemPrompt,
  })

  const conv: Conversation = {
    id: 'conv_custom_agent',
    title: 'Custom Agent Test',
    workspace,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }
  await loop.run(conv, 'Run security-reviewer on notes.txt')

  const textOf = (c: unknown): string =>
    typeof c === 'string'
      ? c
      : Array.isArray(c)
        ? c.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
        : ''
  assert.equal(mock.requests.length, 4)
  // Parent turn uses sonnet and includes `<available_subagents>` in system prompt
  assert.equal(mock.requests[0].model, 'claude-sonnet-4-6')
  assert.match(textOf(mock.requests[0].messages[0].content), /<available_subagents>/)

  // Subagent turn uses fast haiku model, includes custom instructions, and exposes ONLY read_file + search_files
  assert.equal(mock.requests[1].model, 'claude-haiku-4-5')
  const subToolNames = (mock.requests[1].tools as Array<{ function: { name: string } }>).map((x) => x.function.name).sort()
  assert.deepEqual(subToolNames, ['read_file', 'search'])
  const subSystemPrompt = textOf(mock.requests[1].messages[0]?.content)
  assert.match(subSystemPrompt, /<custom_subagent name="security-reviewer">/)

  const toolMsg = conv.messages.find((m) => m.role === 'tool')
  assert.ok(toolMsg && toolMsg.role === 'tool')
  assert.match(toolMsg.output, /\[SEC-AUDIT\]/)
})

// ---- P0-1B: Parallel Git Worktree-Isolated Subagents ----

test('P0-1B: Parallel worktree-isolated subagents run concurrently, preserve dirty worktree, and auto-clean clean worktree', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'atrium-p0-wt-'))
  const repoDir = join(root, 'repo')
  const dataDir = join(root, 'data')
  await Promise.all([mkdir(repoDir, { recursive: true }), mkdir(dataDir, { recursive: true })])
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => undefined))

  await initTempGitRepo(repoDir)

  let activeSubagents = 0
  let maxConcurrentSubagents = 0
  let releaseBarrier: (() => void) | null = null
  const bothEntered = new Promise<void>((resolve) => {
    releaseBarrier = resolve
  })
  const waitAtConcurrencyBarrier = async () => {
    activeSubagents++
    maxConcurrentSubagents = Math.max(maxConcurrentSubagents, activeSubagents)
    if (activeSubagents >= 2) {
      releaseBarrier?.()
    } else {
      await Promise.race([bothEntered, new Promise((r) => setTimeout(r, 5_000))])
    }
    activeSubagents--
  }

  const mock = await startMockServer(async (body, idx) => {
    if (idx === 0) {
      return {
        toolCalls: [
          {
            id: 'wt_edit',
            name: 'run_subagent',
            args: JSON.stringify({
              role: 'worker',
              isolation: 'worktree',
              description: 'Add subtract helper',
              prompt: 'WORKER_EDIT: Create subtract.ts in your workspace.',
            }),
          },
          {
            id: 'wt_clean',
            name: 'run_subagent',
            args: JSON.stringify({
              role: 'worker',
              isolation: 'worktree',
              description: 'Inspect app.ts only',
              prompt: 'WORKER_CLEAN: Read app.ts and make zero edits.',
            }),
          },
        ],
      }
    }

    const rawUserContent = body.messages.find((m: any) => m.role === 'user')?.content
    const userText: string =
      typeof rawUserContent === 'string'
        ? rawUserContent
        : Array.isArray(rawUserContent)
          ? rawUserContent.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
          : ''
    const hasToolResult = body.messages.some((m: any) => m.role === 'tool')

    if (userText.includes('WORKER_EDIT') && !hasToolResult) {
      await waitAtConcurrencyBarrier()
      return {
        toolCalls: [
          {
            name: 'write_file',
            args: JSON.stringify({
              path: 'subtract.ts',
              content: 'export const sub = (a: number, b: number) => a - b\n',
            }),
          },
        ],
      }
    }
    if (userText.includes('WORKER_EDIT') && hasToolResult) {
      return { text: 'Created subtract.ts in isolated worktree.' }
    }
    if (userText.includes('WORKER_CLEAN') && !hasToolResult) {
      await waitAtConcurrencyBarrier()
      return {
        toolCalls: [{ name: 'read_file', args: JSON.stringify({ path: 'app.ts' }) }],
      }
    }
    if (userText.includes('WORKER_CLEAN') && hasToolResult) {
      return { text: 'Inspected app.ts with zero modifications.' }
    }
    return { text: 'Both isolated worktree workers finished.' }
  })
  t.after(() => mock.server.close())

  const loop = new AgentLoop({
    settings: makeFakeSettings(mock.url, { agentMode: 'bypass' }),
    mcp: { tools: () => [], resources: () => [], findTool: () => undefined } as unknown as McpManager,
    dataDir,
    checkpoints: new CheckpointStore(dataDir),
    emit: () => undefined,
    save: async () => undefined,
    systemPrompt,
  })

  const conv: Conversation = {
    id: 'conv_wt_parallel',
    title: 'Parallel Worktree Test',
    workspace: repoDir,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }

  await loop.run(conv, 'Run two isolated worktree workers in parallel.')

  // Both worktree-isolated workers must have executed concurrently!
  assert.equal(maxConcurrentSubagents, 2)

  // Parent repo must remain untouched (no subtract.ts in parent working tree).
  await assert.rejects(() => access(join(repoDir, 'subtract.ts')))

  const toolMsgs = conv.messages.filter((m): m is Extract<typeof m, { role: 'tool' }> => m.role === 'tool')
  assert.equal(toolMsgs.length, 2)

  const editReport = toolMsgs.find((m) => m.toolCallId === 'wt_edit')!
  const cleanReport = toolMsgs.find((m) => m.toolCallId === 'wt_clean')!

  assert.match(editReport.output, /\[Isolated Worktree:/)
  const pathMatch = /\[Isolated Worktree:\s+([^\r\n·]+?)\s+·\s+branch:/.exec(editReport.output)
  assert.ok(pathMatch?.[1], `Expected preserved worktree path in: ${editReport.output}`)
  const preservedDir = pathMatch![1]!.trim()
  const subContent = await readFile(join(preservedDir, 'subtract.ts'), 'utf8')
  assert.match(subContent, /a - b/)

  assert.match(cleanReport.output, /temporary worktree auto-removed/)
})

// ---- P0-2: MCP Lazy Startup Cache + Automatic Deferred Tool Search ----

test('P0-2: McpManager enters lazyStandby from mcp-cache.json without spawning until first call, and AgentLoop folds tools via mcp_search_tools', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-p0-mcp-'))
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => undefined))

  const serverScript = fileURLToPath(new URL('./fixtures/rich-server.mjs', import.meta.url))

  // Phase 1: Initial save connects once and persists `mcp-cache.json`.
  const mcp1 = new McpManager(dir, () => undefined)
  const saved = await mcp1.save({
    name: 'RichLazy',
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [serverScript],
    cwd: process.cwd(),
  })
  await waitFor(() => mcp1.statuses().some((s) => s.id === saved.id && s.state === 'connected'), 10_000)
  await mcp1.shutdown()

  const cacheJson = await readFile(join(dir, 'mcp-cache.json'), 'utf8')
  assert.match(cacheJson, /inspect_ui/)

  // Phase 2: Cold restart with `lazyStdio: true` enters warm standby WITHOUT spawning a process!
  const mcp2 = new McpManager(dir, () => undefined)
  t.after(() => mcp2.shutdown())
  await mcp2.load({ lazyStdio: true })

  assert.equal(mcp2.isStandby(saved.id), true)
  const standbyStatus = mcp2.statuses().find((s) => s.id === saved.id)!
  assert.equal(standbyStatus.state, 'connected')
  assert.equal(standbyStatus.lazyStandby, true)
  assert.ok(mcp2.tools().length >= 1)

  // First on-demand call spawns the stdio server transparently and clears standby flag.
  const readRes = await mcp2.readResource(saved.id, 'atrium://docs/spec')
  assert.match(readRes.text ?? '', /Use ConPTY cleanly/)
  assert.equal(mcp2.isStandby(saved.id), false)
  assert.equal(mcp2.statuses().find((s) => s.id === saved.id)?.lazyStandby, undefined)

  // Phase 3: Deferred MCP Tool Search (`mcp_search_tools`) when MCP catalog exceeds threshold.
  const syntheticTools = Array.from({ length: 20 }, (_, i) => {
    const tool: ToolInfo = {
      name: i === 14 ? 'query_jira_tickets' : `aux_tool_${i}`,
      description: i === 14 ? 'Search Jira issues and sprint tickets by JQL' : `Auxiliary utility #${i}`,
      inputSchema: {
        type: 'object',
        properties: { jql: { type: 'string' } },
        required: ['jql'],
      },
    }
    return {
      serverId: 'srv1',
      serverName: 'EnterpriseHub',
      tool,
      exposedName: `mcp__srv1__${tool.name}`,
    }
  })

  let calledExposed = ''
  const fakeLargeMcp = {
    tools: () => syntheticTools,
    resources: () => [],
    findTool: (exposedName: string) => syntheticTools.find((x) => x.exposedName === exposedName),
    callTool: async (exposedName: string, args: Record<string, unknown>) => {
      calledExposed = `${exposedName}:${String(args.jql ?? '')}`
      return { output: 'PROJ-42: Ship P0 upgrades', isError: false }
    },
  } as unknown as McpManager

  const mock = await startMockServer((body, idx) => {
    if (idx === 0) {
      return {
        toolCalls: [{ name: 'mcp_search_tools', args: JSON.stringify({ query: 'jira sprint tickets' }) }],
      }
    }
    if (idx === 1) {
      return {
        toolCalls: [
          {
            name: 'mcp__srv1__query_jira_tickets',
            args: JSON.stringify({ jql: 'project = PROJ' }),
          },
        ],
      }
    }
    return { text: 'Found ticket PROJ-42.' }
  })
  t.after(() => mock.server.close())

  const loop = new AgentLoop({
    settings: makeFakeSettings(mock.url, { agentMode: 'bypass', mcpToolSearchThreshold: 5 }),
    mcp: fakeLargeMcp,
    emit: () => undefined,
    save: async () => undefined,
    systemPrompt,
  })

  const conv: Conversation = {
    id: 'conv_mcp_search',
    title: 'MCP Search Test',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }
  await loop.run(conv, 'Find open Jira sprint tickets')

  // Round 0 must NOT include all 20 MCP schemas; it must expose `mcp_search_tools` instead.
  const round0Tools = (mock.requests[0].tools as Array<{ function: { name: string } }>).map((x) => x.function.name)
  assert.ok(round0Tools.includes('mcp_search_tools'))
  assert.equal(round0Tools.includes('mcp__srv1__query_jira_tickets'), false)
  assert.equal(round0Tools.includes('mcp__srv1__aux_tool_0'), false)

  // Round 1 (after search) MUST dynamically activate `mcp__srv1__query_jira_tickets` while keeping unrelated tools folded!
  const round1Tools = (mock.requests[1].tools as Array<{ function: { name: string } }>).map((x) => x.function.name)
  assert.equal(round1Tools.includes('mcp__srv1__query_jira_tickets'), true)
  assert.equal(round1Tools.includes('mcp__srv1__aux_tool_0'), false)
  assert.equal(calledExposed, 'mcp__srv1__query_jira_tickets:project = PROJ')
})

// ---- P0-3: Real-Time Telemetry (`tok/s`, `TTFT`, `durationMs`) + Built-in AI Code Review ----

test('P0-3: AgentLoop records ResponseTelemetry and runAiCodeReview reviews uncommitted & branch diffs', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'atrium-p0-review-'))
  const repoDir = join(root, 'repo')
  await mkdir(repoDir, { recursive: true })
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => undefined))

  await initTempGitRepo(repoDir)

  // 1. Verify ResponseTelemetry capture on streamed assistant messages.
  const telemetryMock = await startMockServer(() => ({
    text: 'Hello with fast telemetry metrics!',
    delayBeforeFirstTokenMs: 25,
    delayBeforeDoneMs: 65,
    usage: { prompt_tokens: 120, completion_tokens: 40 },
  }))
  t.after(() => telemetryMock.server.close())

  const loop = new AgentLoop({
    settings: makeFakeSettings(telemetryMock.url),
    mcp: { tools: () => [], resources: () => [], findTool: () => undefined } as unknown as McpManager,
    emit: () => undefined,
    save: async () => undefined,
    systemPrompt,
  })
  const conv: Conversation = {
    id: 'conv_telemetry',
    title: 'Telemetry Test',
    workspace: repoDir,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }
  await loop.run(conv, 'Ping')

  const assistantMsg = conv.messages.find((m) => m.role === 'assistant')
  assert.ok(assistantMsg && assistantMsg.role === 'assistant')
  assert.ok(assistantMsg.telemetry)
  assert.ok((assistantMsg.telemetry.durationMs ?? 0) >= 60)
  assert.ok((assistantMsg.telemetry.ttftMs ?? 0) >= 1)
  assert.ok((assistantMsg.telemetry.tokensPerSec ?? 0) > 0)

  // 2. Verify AI Code Review on uncommitted changes and branch diffs.
  await execFileAsync('git', ['checkout', '-b', 'feat/divide'], { cwd: repoDir })
  await writeFile(
    join(repoDir, 'divide.ts'),
    'export function divide(a: number, b: number): number {\n  return a / b\n}\n',
  )
  await execFileAsync('git', ['add', 'divide.ts'], { cwd: repoDir })
  await execFileAsync('git', ['commit', '-m', 'add divide'], { cwd: repoDir })

  // Also create an uncommitted edit on app.ts
  await writeFile(
    join(repoDir, 'app.ts'),
    'export function add(a: number, b: number): number {\n  return a + b + 1 // off-by-one bug\n}\n',
  )

  const reviewMock = await startMockServer((body) => {
    const rawPrompt = body.messages[body.messages.length - 1]?.content
    const promptText: string =
      typeof rawPrompt === 'string'
        ? rawPrompt
        : Array.isArray(rawPrompt)
          ? rawPrompt.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
          : ''
    if (promptText.includes('Review scope: branch')) {
      return {
        text: JSON.stringify({
          verdict: 'warning',
          summary: 'Division by zero is not guarded in divide.ts, and add() has an off-by-one bug.',
          findings: [
            {
              severity: 'warning',
              path: 'divide.ts',
              line: 2,
              title: 'Unchecked division by zero',
              body: 'When b is 0, divide(a, b) returns Infinity/NaN.',
              suggestion: 'Check if (b === 0) throw new RangeError("Division by zero")',
            },
            {
              severity: 'critical',
              path: 'app.ts',
              line: 2,
              title: 'Off-by-one regression in add()',
              body: 'Adds +1 unexpectedly to every sum.',
              suggestion: 'Restore return a + b',
            },
          ],
        }),
      }
    }
    return {
      text: '```json\n' + JSON.stringify({
        verdict: 'blocking',
        summary: 'Off-by-one bug introduced in app.ts.',
        findings: [
          {
            severity: 'critical',
            path: 'app.ts',
            line: 2,
            title: 'Off-by-one in add()',
            body: 'a + b + 1 breaks addition contract.',
          },
        ],
      }) + '\n```',
    }
  })
  t.after(() => reviewMock.server.close())

  const reviewSettings = makeFakeSettings(reviewMock.url, { workspace: repoDir })

  const uncommittedRes = await runAiCodeReview({
    settings: reviewSettings,
    workspace: repoDir,
    scope: 'uncommitted',
  })
  assert.equal(uncommittedRes.scope, 'uncommitted')
  assert.equal(uncommittedRes.filesReviewed, 1)
  assert.equal(uncommittedRes.verdict, 'blocking')
  assert.equal(uncommittedRes.findings.length, 1)
  assert.equal(uncommittedRes.findings[0]?.path, 'app.ts')
  assert.equal(uncommittedRes.findings[0]?.line, 2)

  // Verify line-numbered diff (`L2 | +`) was sent to the reviewer model!
  const rawReviewUser = reviewMock.requests[0].messages[1].content
  const reviewUserText =
    typeof rawReviewUser === 'string'
      ? rawReviewUser
      : Array.isArray(rawReviewUser)
        ? rawReviewUser.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
        : ''
  assert.match(reviewUserText, /L2 \| \+  return a \+ b \+ 1/)

  const branchRes = await runAiCodeReview({
    settings: reviewSettings,
    workspace: repoDir,
    scope: 'branch',
  })
  assert.equal(branchRes.scope, 'branch')
  assert.equal(branchRes.baseRef, 'main')
  assert.equal(branchRes.headRef, 'feat/divide')
  assert.equal(branchRes.filesReviewed, 2)
  // Critical finding must sort before warning finding and promote verdict to 'blocking'
  assert.equal(branchRes.verdict, 'blocking')
  assert.equal(branchRes.findings[0]?.severity, 'critical')
  assert.equal(branchRes.findings[1]?.severity, 'warning')

  const fixPrompt = formatReviewFindingsPrompt(branchRes, [branchRes.findings[0]!.id])
  assert.match(fixPrompt, /\[CRITICAL\] `app\.ts:L2`/)
  assert.doesNotMatch(fixPrompt, /divide\.ts/)

  // Fallback parser test on plain text
  const fallback = parseCodeReviewResponse('Everything looks clean, no bugs found.')
  assert.equal(fallback.verdict, 'clean')
  assert.equal(fallback.findings.length, 0)
})
