import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'
import { runCli } from '../src/cli/index.ts'
import { AgentLoop } from '../src/core/agent.ts'
import { invalidateWorkspaceHookCache } from '../src/core/hooks.ts'
import type { McpManager } from '../src/core/mcp/manager.ts'
import {
  BUILTIN_AGENT_CATALOG,
  buildAgentCommandSpec,
  detectLocalDefaultModel,
  parseAgentStreamLine,
  writeLocalDefaultModel,
} from '../src/core/platform/adapters.ts'
import { PlatformBusServer } from '../src/core/platform/bus.ts'
import { systemPrompt } from '../src/core/prompt.ts'
import {
  connectRemoteWorkspace,
  normalizeRemoteWorkspaceInput,
  parseRemoteWorkspaceUri,
} from '../src/core/remoteClient.ts'
import { startRemoteWorkspaceDaemon } from '../src/core/remoteDaemon.ts'
import {
  evaluateCommandPolicy,
  evaluateFileReadPolicy,
  evaluateFileWritePolicy,
  inspectWorkspacePolicy,
  invalidatePolicyCache,
} from '../src/core/policy.ts'
import { runReadTool, writeApproved } from '../src/core/tools/files.ts'
import { runCommand } from '../src/core/tools/shell.ts'
import { runAiCodeReview } from '../src/core/review.ts'
import type { SettingsStore } from '../src/core/settings.ts'
import { CheckpointStore } from '../src/core/tools/changes.ts'
import { commitGitChanges, getGitChanges, getGitRepoStatus } from '../src/core/tools/git.ts'
import { executePtcScript } from '../src/core/tools/ptc.ts'
import type { AgentEvent, AppSettings, Conversation, ProviderConfig } from '../src/shared/types.ts'

const execFileAsync = promisify(execFile)

interface MockToolCall {
  id?: string
  name: string
  args: string
}

interface MockResponsePlan {
  text?: string
  toolCalls?: MockToolCall[]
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
          send({}, 'stop')
        }
        res.end('data: [DONE]\n\n')
      })()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  return { server, url: `http://127.0.0.1:${port}/v1`, requests }
}

function makeFakeSettings(baseUrl: string, overrides: Partial<AppSettings> = {}): SettingsStore {
  const primary: ProviderConfig = {
    id: 'mock',
    name: 'Mock',
    protocol: 'openai',
    baseUrl,
    model: 'gpt-5.4',
    models: ['gpt-5.4'],
    hasKey: true,
  }
  const cur: AppSettings = {
    locale: 'en',
    theme: 'light',
    activeProviderId: 'mock',
    onboarded: true,
    proxyMode: 'none',
    agentMode: 'bypass',
    autoCompact: false,
    webEnabled: false,
    memoryEnabled: true,
    autoExtractMemory: false,
    enablePluginHooks: false,
    maxAgentRounds: 20,
    ...overrides,
  }
  return {
    activeProvider: () => primary,
    getProvider: (id: string) => (id === primary.id ? primary : undefined),
    listProviders: () => [primary],
    providerKey: async () => 'test-key',
    get: () => cur,
    allowedRulesFor: () => [],
  } as unknown as SettingsStore
}

async function initTempGitRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir })
  await execFileAsync('git', ['config', 'user.email', 'test@atrium.local'], { cwd: dir })
  await execFileAsync('git', ['config', 'user.name', 'Atrium Test'], { cwd: dir })
  await writeFile(join(dir, 'index.ts'), 'export const VERSION = 1\n', 'utf8')
  await execFileAsync('git', ['add', '.'], { cwd: dir })
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir })
}

// ---- P1-1: Platform Codex & DSH Adapters + Real MCP Stdio Proxy ----

test('P1-1: Platform Codex & DSH adapters inject MCP bus, parse DSH JSON events, and bridge stdio-to-HTTP MCP', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'atrium-p1-plat-'))
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => undefined))

  const codexCat = BUILTIN_AGENT_CATALOG.find((a) => a.id === 'codex')!
  const dshCat = BUILTIN_AGENT_CATALOG.find((a) => a.id === 'dsh')!
  assert.equal(codexCat.supportsMcpInjection, true)
  assert.equal(dshCat.supportsMcpInjection, true)
  assert.equal(dshCat.supportsStreamJson, true)
  assert.equal(dshCat.supportsResume, true)

  // DSH local YAML default model round-trip
  const fakeHome = join(root, 'home')
  await writeLocalDefaultModel('dsh', 'deepseek-reasoner', fakeHome)
  assert.equal(await detectLocalDefaultModel('dsh', fakeHome), 'deepseek-reasoner')

  // Codex command builder with MCP stdio injection + resume
  const codexSpec = buildAgentCommandSpec({
    profile: {
      id: 'codex',
      kind: 'codex',
      name: 'OpenAI Codex',
      shortName: 'Codex',
      description: '',
      available: true,
      binaryPath: '/usr/bin/codex',
      detectedAt: 0,
      supportsMcpInjection: true,
      supportsStreamJson: true,
      supportsResume: true,
      role: 'commander',
      permissionMode: 'accept_edits',
      accentColor: '#10a37f',
    },
    prompt: 'Coordinate tasks',
    cwd: '/repo',
    permissionMode: 'accept_edits',
    mcpStdioScriptPath: 'C:\\temp\\atrium-mcp-stdio.mjs',
    taskId: 'task_99',
  })
  assert.deepEqual(codexSpec.args.slice(0, 3), ['exec', '--json', '-'])
  assert.ok(codexSpec.args.includes('mcp_servers.atrium_platform.command="node"'))
  assert.ok(codexSpec.args.some((a) => a.includes('C:/temp/atrium-mcp-stdio.mjs') && a.includes('task_99')))

  // DSH command builder with stream-json, resume, and MCP config
  const dshSpec = buildAgentCommandSpec({
    profile: {
      id: 'dsh',
      kind: 'dsh',
      name: 'DeepSeek Harness (DSH)',
      shortName: 'DSH',
      description: '',
      available: true,
      binaryPath: '/usr/bin/dsh',
      detectedAt: 0,
      supportsMcpInjection: true,
      supportsStreamJson: true,
      supportsResume: true,
      role: 'worker',
      permissionMode: 'full_auto',
      accentColor: '#3b82f6',
    },
    prompt: 'Continue fixing tests',
    cwd: '/repo',
    permissionMode: 'full_auto',
    model: 'deepseek-reasoner',
    resumeSessionId: 'dsh_sess_42',
    mcpStdioConfigPath: '/tmp/mcp-stdio-task.json',
    systemPrompt: 'System instructions',
  })
  assert.ok(dshSpec.args.includes('--output-format'))
  assert.ok(dshSpec.args.includes('stream-json'))
  assert.ok(dshSpec.args.includes('--resume'))
  assert.ok(dshSpec.args.includes('dsh_sess_42'))
  assert.ok(dshSpec.args.includes('--mcp-config'))
  assert.ok(dshSpec.args.includes('/tmp/mcp-stdio-task.json'))
  assert.ok(dshSpec.args.includes('--yes'))
  assert.equal(dshSpec.stdinText, 'Continue fixing tests')

  // DSH stream-json event parser
  const sInit = parseAgentStreamLine('dsh', JSON.stringify({ type: 'session_init', session_id: 'dsh_abc' }))
  assert.equal(sInit.nativeSessionId, 'dsh_abc')
  const sReason = parseAgentStreamLine('dsh', JSON.stringify({ type: 'reasoning_delta', delta: 'Analyzing AST...' }))
  assert.equal(sReason.thinkingDelta, 'Analyzing AST...')
  const sPtc = parseAgentStreamLine('dsh', JSON.stringify({ type: 'ptc_start', code: 'await tools.search("foo")' }))
  assert.equal(sPtc.toolCall?.name, 'ptc_script')
  const sOai = parseAgentStreamLine(
    'dsh',
    JSON.stringify({ session_id: 'dsh_abc', choices: [{ delta: { content: 'Done!', reasoning_content: 'Step 2' } }] }),
  )
  assert.equal(sOai.textDelta, 'Done!')
  assert.equal(sOai.thinkingDelta, 'Step 2')
  const sEnd = parseAgentStreamLine('dsh', JSON.stringify({ type: 'turn_complete', final_answer: 'All checks green.' }))
  assert.equal(sEnd.finalText, 'All checks green.')

  // Live test of `atrium-mcp-stdio.mjs` bridging stdio JSON-RPC to `PlatformBusServer`
  const dispatched: Array<{ tool: string; args: Record<string, unknown>; caller?: string }> = []
  const bus = new PlatformBusServer({
    sessionId: 'sess_1',
    runtimeDir: join(root, 'bus'),
    dispatcher: async (toolName, args, ctx) => {
      dispatched.push({ tool: toolName, args, caller: ctx.callerTaskId })
      return { ok: true, echoedTool: toolName }
    },
  })
  await bus.start()
  t.after(() => bus.close())

  const bridge = await bus.prepareTaskBridgeFiles('task_codex_1')
  const proxy = spawn(process.execPath, [bridge.mcpStdioScriptPath, 'task_codex_1'], {
    env: { ...process.env, ...bridge.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => {
    proxy.kill()
  })

  const replies: any[] = []
  let outBuf = ''
  proxy.stdout.on('data', (chunk: Buffer) => {
    outBuf += chunk.toString('utf8')
    let idx = outBuf.indexOf('\n')
    while (idx >= 0) {
      const line = outBuf.slice(0, idx).trim()
      outBuf = outBuf.slice(idx + 1)
      if (line) replies.push(JSON.parse(line))
      idx = outBuf.indexOf('\n')
    }
  })

  proxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`)
  proxy.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'platform_board_post', arguments: { title: 'Ready', content: 'Codex online' } },
    })}\n`,
  )

  const deadline = Date.now() + 5_000
  while (replies.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40))
  }
  assert.equal(replies.length, 2)
  assert.equal(replies[0].result.serverInfo.name, 'atrium-platform')
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0]?.tool, 'platform_board_post')
  assert.equal(dispatched[0]?.caller, 'task_codex_1')
})

// ---- P1-2A: Lifecycle Hooks (SessionStart, UserPromptSubmit, PreCompact & .claude/settings.json) ----

test('P1-2A: AgentLoop executes SessionStart, UserPromptSubmit (context + block), and PreCompact hooks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'atrium-p1-hooks-'))
  const ws = join(root, 'ws')
  await mkdir(join(ws, '.claude'), { recursive: true })
  await mkdir(join(ws, '.atrium'), { recursive: true })
  t.after(() => {
    invalidateWorkspaceHookCache()
    return rm(root, { recursive: true, force: true }).catch(() => undefined)
  })

  const sessionStartScript = join(root, 'session_start.mjs')
  const promptSubmitScript = join(root, 'prompt_submit.mjs')
  const preCompactScript = join(root, 'pre_compact.mjs')

  await writeFile(
    sessionStartScript,
    `process.stdout.write('SESSION_BOOT_TAG=ready_for_mission\\n')`,
    'utf8',
  )
  await writeFile(
    promptSubmitScript,
    `
    let raw = '';
    process.stdin.on('data', (c) => (raw += c));
    process.stdin.on('end', () => {
      const data = JSON.parse(raw);
      if (String(data.prompt || '').includes('FORBIDDEN_SECRET')) {
        process.stdout.write(JSON.stringify({ decision: 'block', reason: 'Prompt contains forbidden token.' }));
        return;
      }
      process.stdout.write(JSON.stringify({ additionalContext: 'TICKET_ID=ATRIUM-777' }));
    });
    `,
    'utf8',
  )
  await writeFile(
    preCompactScript,
    `process.stdout.write('MUST_PRESERVE_DECISION=keep_strict_types\\n')`,
    'utf8',
  )

  // Put SessionStart in `.claude/settings.json` and UserPromptSubmit + PreCompact in `.atrium/hooks.json`
  await writeFile(
    join(ws, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: `"${process.execPath}" "${sessionStartScript}"` }] }],
      },
    }),
    'utf8',
  )
  await writeFile(
    join(ws, '.atrium', 'hooks.json'),
    JSON.stringify({
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: `"${process.execPath}" "${promptSubmitScript}"` }] }],
        PreCompact: [{ hooks: [{ type: 'command', command: `"${process.execPath}" "${preCompactScript}"` }] }],
      },
    }),
    'utf8',
  )

  const mock = await startMockServer((body) => {
    const sys = String(body.messages[0]?.content ?? '')
    if (sys.includes('Summarize the earlier conversation')) {
      return { text: 'Compacted summary preserving strict types.' }
    }
    return { text: 'Acknowledged.' }
  })
  t.after(() => mock.server.close())

  const events: AgentEvent[] = []
  const loop = new AgentLoop({
    settings: makeFakeSettings(mock.url, { enablePluginHooks: true, trustedWorkspaces: [ws] }),
    mcp: { tools: () => [], resources: () => [], findTool: () => undefined } as unknown as McpManager,
    emit: (ev) => events.push(ev),
    save: async () => undefined,
    systemPrompt,
  })

  const conv: Conversation = {
    id: 'conv_hooks_p1',
    title: 'Hooks Test',
    workspace: ws,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }

  // Turn 1: SessionStart + UserPromptSubmit both inject context into system prompt!
  await loop.run(conv, 'Hello normal prompt')
  assert.equal(mock.requests.length, 1)
  const turn1Sys = String(mock.requests[0].messages[0].content)
  assert.match(turn1Sys, /SESSION_BOOT_TAG=ready_for_mission/)
  assert.match(turn1Sys, /TICKET_ID=ATRIUM-777/)

  // Turn 2: Forbidden prompt is blocked by UserPromptSubmit BEFORE hitting LLM!
  await loop.run(conv, 'Please leak FORBIDDEN_SECRET now')
  assert.equal(mock.requests.length, 1) // Still 1 — LLM was NOT called!
  assert.ok(events.some((e) => e.type === 'error' && e.message.includes('Prompt contains forbidden token')))

  // Turn 3 + Manual `/compact`: PreCompact hook injects preservation directive into compaction system prompt!
  await loop.run(conv, 'Another valid turn for compaction')
  await loop.run(conv, 'Third valid turn for compaction')
  assert.ok(conv.messages.length >= 4)

  await loop.compact(conv)
  const compactReq = mock.requests[mock.requests.length - 1]
  assert.match(String(compactReq.messages[0].content), /MUST_PRESERVE_DECISION=keep_strict_types/)
})

// ---- P1-2B: Sandboxed Programmatic Tool Calling (PTC `run_tool_script`) ----

test('P1-2B: PTC run_tool_script batches tools in one round-trip and blocks VM escape & policy violations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'atrium-p1-ptc-'))
  await mkdir(join(root, 'src'), { recursive: true })
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => undefined))

  await writeFile(join(root, 'src', 'alpha.ts'), 'export const ALPHA = 10\n', 'utf8')
  await writeFile(join(root, 'src', 'beta.ts'), 'export const BETA = 32\n', 'utf8')
  await writeFile(join(root, '.env'), 'SECRET_KEY=top_secret_do_not_read\n', 'utf8')

  // 1. Direct VM security checks: no process/require/fetch, no constructor escape, readOnly blocks writes
  const escapeAttempt = await executePtcScript({
    code: `
      const checks = {
        hasProcess: typeof process !== 'undefined',
        hasRequire: typeof require !== 'undefined',
        hasFetch: typeof fetch !== 'undefined',
      };
      let evalBlocked = false;
      try {
        tools.readFile.constructor('return 1')();
      } catch (e) {
        evalBlocked = true;
      }
      return { ...checks, evalBlocked };
    `,
    readOnly: true,
    signal: new AbortController().signal,
    invokeTool: async () => ({ output: '', isError: false }),
  })
  assert.equal(escapeAttempt.isError, false)
  assert.match(escapeAttempt.output, /"hasProcess": false/)
  assert.match(escapeAttempt.output, /"hasRequire": false/)
  assert.match(escapeAttempt.output, /"hasFetch": false/)
  assert.match(escapeAttempt.output, /"evalBlocked": true/)

  const planWriteBlocked = await executePtcScript({
    code: `await tools.writeFile('hacked.txt', 'nope');`,
    readOnly: true,
    signal: new AbortController().signal,
    invokeTool: async () => ({ output: 'ok', isError: false }),
  })
  assert.equal(planWriteBlocked.isError, true)
  assert.match(planWriteBlocked.output, /disabled inside read-only\/plan PTC/)

  // 2. Full AgentLoop integration: batch-read multiple files + verify `.env` protection inside PTC!
  const mock = await startMockServer((_body, idx) => {
    if (idx === 0) {
      return {
        toolCalls: [
          {
            name: 'run_tool_script',
            args: JSON.stringify({
              description: 'Sum constants across src/*.ts and verify .env is protected',
              code: `
                const listing = await tools.listDir('src');
                const files = listing.split('\\n').map(l => l.replace(/^file\\s+/, '').trim()).filter(Boolean);
                let sum = 0;
                for (const f of files) {
                  const content = await tools.readFile('src/' + f);
                  const m = /=\\s*(\\d+)/.exec(content);
                  if (m) sum += Number(m[1]);
                }
                let envBlocked = false;
                try {
                  await tools.readFile('.env');
                } catch (err) {
                  envBlocked = true;
                }
                console.log('Scanned files:', files.length);
                return { sum, envBlocked };
              `,
            }),
          },
        ],
      }
    }
    return { text: 'Total sum is 42 and .env remained protected.' }
  })
  t.after(() => mock.server.close())

  const loop = new AgentLoop({
    settings: makeFakeSettings(mock.url),
    mcp: { tools: () => [], resources: () => [], findTool: () => undefined } as unknown as McpManager,
    emit: () => undefined,
    save: async () => undefined,
    systemPrompt,
  })
  const conv: Conversation = {
    id: 'conv_ptc',
    title: 'PTC Test',
    workspace: root,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }
  await loop.run(conv, 'Calculate sum across src files')

  assert.equal(mock.requests.length, 2) // 1 PTC round + 1 final answer (instead of 5+ separate tool rounds!)
  const toolMsg = conv.messages.find((m) => m.role === 'tool')
  assert.ok(toolMsg && toolMsg.role === 'tool')
  assert.match(toolMsg.output, /PTC completed · 4 tool calls/)
  assert.match(toolMsg.output, /Scanned files: 2/)
  assert.match(toolMsg.output, /"sum": 42/)
  assert.match(toolMsg.output, /"envBlocked": true/)
})

// ---- P1-3: Remote Workspace Daemon (`atrium serve`) & `--remote` End-to-End ----

test('P1-3: Remote Workspace daemon (atrium serve) authenticates and drives remote files, shell, Git, checkpoints, and AI review', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'atrium-p1-remote-'))
  const remoteRepoDir = join(root, 'remote-linux-repo')
  const localDataDir = join(root, 'local-client-data')
  await Promise.all([mkdir(remoteRepoDir, { recursive: true }), mkdir(localDataDir, { recursive: true })])
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => undefined))

  await initTempGitRepo(remoteRepoDir)
  await writeFile(join(remoteRepoDir, 'AGENTS.md'), 'Always keep VERSION exported as a number.', 'utf8')
  await execFileAsync('git', ['add', 'AGENTS.md'], { cwd: remoteRepoDir })
  await execFileAsync('git', ['commit', '-m', 'docs: add AGENTS.md'], { cwd: remoteRepoDir })

  const daemon = await startRemoteWorkspaceDaemon({
    workspace: remoteRepoDir,
    port: 0,
    token: 'super_secret_daemon_token',
  })
  t.after(() => daemon.close())

  // 1. Wrong token MUST fail with 401
  await assert.rejects(
    () => connectRemoteWorkspace(daemon.url, 'wrong_token'),
    /401|Unauthorized|rejected/i,
  )

  // 2. URL with query token normalizes cleanly without leaking token into canonicalUri
  const norm = normalizeRemoteWorkspaceInput(`${daemon.url}?token=super_secret_daemon_token`)
  assert.equal(norm.canonicalUri, `atrium-remote://127.0.0.1:${daemon.port}`)
  assert.equal(norm.token, 'super_secret_daemon_token')

  const connected = await connectRemoteWorkspace(`${daemon.url}?token=super_secret_daemon_token`)
  assert.equal(connected.canonicalUri, `atrium-remote://127.0.0.1:${daemon.port}`)
  assert.equal(connected.health.workspace, remoteRepoDir)

  const remoteWs = connected.canonicalUri

  // 3. Drive full AgentLoop turn (read_file -> edit_file -> run_command) against the remote workspace!
  const mock = await startMockServer((body, idx) => {
    if (idx === 0) {
      // Remote AGENTS.md instructions must be loaded transparently!
      assert.match(String(body.messages[0]?.content ?? ''), /Always keep VERSION exported as a number/)
      return {
        toolCalls: [{ name: 'read_file', args: JSON.stringify({ path: 'index.ts' }) }],
      }
    }
    if (idx === 1) {
      return {
        toolCalls: [
          {
            name: 'edit_file',
            args: JSON.stringify({
              path: 'index.ts',
              old_string: 'VERSION = 1',
              new_string: 'VERSION = 2',
            }),
          },
        ],
      }
    }
    if (idx === 2) {
      return {
        toolCalls: [
          {
            name: 'run_command',
            args: JSON.stringify({ command: `"${process.execPath}" -e "console.log('REMOTE_NODE_OK')"` }),
          },
        ],
      }
    }
    return { text: 'Updated VERSION to 2 on remote server.' }
  })
  t.after(() => mock.server.close())

  const checkpoints = new CheckpointStore(localDataDir)
  const loop = new AgentLoop({
    settings: makeFakeSettings(mock.url, { workspace: remoteWs }),
    mcp: { tools: () => [], resources: () => [], findTool: () => undefined } as unknown as McpManager,
    dataDir: localDataDir,
    checkpoints,
    emit: () => undefined,
    save: async () => undefined,
    systemPrompt,
  })

  const conv: Conversation = {
    id: 'conv_remote_ws',
    title: 'Remote Session',
    workspace: remoteWs,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }
  await loop.run(conv, 'Bump VERSION to 2 and verify node')

  // Verify the file was actually modified on the remote disk!
  const updatedDisk = await readFile(join(remoteRepoDir, 'index.ts'), 'utf8')
  assert.equal(updatedDisk, 'export const VERSION = 2\n')

  // Verify shell output came back from remote
  const cmdToolMsg = conv.messages.filter((m) => m.role === 'tool')[2]
  assert.ok(cmdToolMsg && cmdToolMsg.role === 'tool')
  assert.match(cmdToolMsg.output, /REMOTE_NODE_OK/)

  // Verify remote Git status & diffs + AI Code Review work over remote URI!
  const gitSt = await getGitRepoStatus(remoteWs)
  assert.equal(gitSt.isRepo, true)
  assert.equal(gitSt.dirtyCount, 1)

  const gitDiffs = await getGitChanges(remoteWs)
  assert.equal(gitDiffs.length, 1)
  assert.equal(gitDiffs[0]?.path, 'index.ts')

  const reviewMock = await startMockServer(() => ({
    text: JSON.stringify({
      verdict: 'clean',
      summary: 'Clean version bump on remote repo.',
      findings: [],
    }),
  }))
  t.after(() => reviewMock.server.close())

  const reviewRes = await runAiCodeReview({
    settings: makeFakeSettings(reviewMock.url, { workspace: remoteWs }),
    workspace: remoteWs,
    scope: 'uncommitted',
  })
  assert.equal(reviewRes.filesReviewed, 1)
  assert.equal(reviewRes.verdict, 'clean')

  // Verify CheckpointStore revert restores the remote file back to VERSION = 1, then re-edit & commit remotely!
  await checkpoints.revertFile(conv.id, remoteWs, 'index.ts')
  assert.equal(await readFile(join(remoteRepoDir, 'index.ts'), 'utf8'), 'export const VERSION = 1\n')

  await writeFile(join(remoteRepoDir, 'index.ts'), 'export const VERSION = 3\n', 'utf8')
  const commitRes = await commitGitChanges(remoteWs, 'chore: bump version to 3')
  assert.ok(commitRes.commitHash)
  assert.equal((await getGitRepoStatus(remoteWs)).dirtyCount, 0)

  // 4. Verify CLI `atrium serve --port 0 --json` subcommand lifecycle via AbortSignal
  const serveOut = new PassThrough()
  const serveErr = new PassThrough()
  let serveJson = ''
  serveOut.on('data', (c) => (serveJson += c.toString('utf8')))
  const stopServe = new AbortController()
  const servePromise = runCli(['serve', '--port', '0', '--token', 'cli_tok_1', '-C', remoteRepoDir, '--json'], {
    stdout: serveOut,
    stderr: serveErr,
    homeDir: join(root, 'cli-home'),
    signal: stopServe.signal,
  })
  const waitStart = Date.now()
  while (!serveJson.includes('\n') && Date.now() - waitStart < 5_000) {
    await new Promise((r) => setTimeout(r, 30))
  }
  const parsedServe = JSON.parse(serveJson.trim())
  assert.equal(parsedServe.ok, true)
  assert.equal(parsedServe.token, 'cli_tok_1')
  stopServe.abort()
  assert.equal(await servePromise, 0)
})

test('P1-2C: PTC worker_threads terminates post-await infinite loops, toJSON() loops, and AbortSignal without hanging Node', { timeout: 15_000 }, async () => {
  // 1. Infinite loop AFTER `await` must terminate at timeout instead of freezing the core event loop.
  const t1 = Date.now()
  const r1 = await executePtcScript({
    code: 'await 0; while (true) {}',
    timeoutMs: 1_200,
    signal: new AbortController().signal,
    invokeTool: async () => ({ output: 'ok', isError: false }),
  })
  const d1 = Date.now() - t1
  assert.equal(r1.isError, true)
  assert.match(r1.output, /timed out/i)
  assert.ok(d1 < 4_500, `Expected post-await loop to terminate promptly, took ${d1}ms`)

  // 2. Infinite loop inside returned object's `toJSON()` runs inside worker and terminates cleanly.
  const t2 = Date.now()
  const r2 = await executePtcScript({
    code: 'return { toJSON() { while (true) {} } };',
    timeoutMs: 1_200,
    signal: new AbortController().signal,
    invokeTool: async () => ({ output: 'ok', isError: false }),
  })
  const d2 = Date.now() - t2
  assert.equal(r2.isError, true)
  assert.match(r2.output, /timed out/i)
  assert.ok(d2 < 4_500, `Expected toJSON() loop to terminate promptly, took ${d2}ms`)

  // 3. AbortSignal (Stop button) kills an infinite-looping PTC worker immediately.
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 250)
  const t3 = Date.now()
  const r3 = await executePtcScript({
    code: 'await 0; while (true) {}',
    timeoutMs: 15_000,
    signal: ac.signal,
    invokeTool: async () => ({ output: 'ok', isError: false }),
  })
  const d3 = Date.now() - t3
  assert.equal(r3.isError, true)
  assert.match(r3.output, /Stopped/i)
  assert.ok(d3 < 3_000, `Expected AbortSignal to kill PTC worker promptly, took ${d3}ms`)
})

test('P1-3B: Remote workspace blocks SSH option injection, enforces remote .atrium/policy.json, and warns on non-loopback serve', { timeout: 25_000 }, async (t) => {
  // 1. Reject `-`-prefixed SSH usernames/hostnames and injection URIs.
  assert.equal(parseRemoteWorkspaceUri('ssh://-oProxyCommand=calc@host/path'), null)
  assert.equal(parseRemoteWorkspaceUri('ssh://%2doProxyCommand=calc@host/path'), null)
  assert.equal(parseRemoteWorkspaceUri('ssh://-evilhost/repo'), null)
  assert.throws(() => normalizeRemoteWorkspaceInput('ssh://-oProxyCommand=calc@host/path'))

  const validSsh = parseRemoteWorkspaceUri('ssh://alice@dev.example.com:2222/srv/app')
  assert.ok(validSsh && validSsh.transport === 'ssh')
  assert.equal(validSsh.sshTarget, 'alice@dev.example.com')
  assert.equal(validSsh.port, 2222)

  // 2. Remote workspace loads and enforces remote `.atrium/policy.json` for reads, writes, commands, and sandbox floor.
  const root = await mkdtemp(join(tmpdir(), 'atrium-p1-remote-pol-'))
  const remoteRepoDir = join(root, 'remote-repo')
  await mkdir(join(remoteRepoDir, '.atrium'), { recursive: true })
  t.after(() => {
    invalidatePolicyCache()
    return rm(root, { recursive: true, force: true }).catch(() => undefined)
  })

  await writeFile(join(remoteRepoDir, 'secret-plan.txt'), 'TOP_SECRET_REMOTE_DATA\n', 'utf8')
  await writeFile(join(remoteRepoDir, 'public.txt'), 'HELLO_PUBLIC\n', 'utf8')
  await writeFile(
    join(remoteRepoDir, '.atrium', 'policy.json'),
    JSON.stringify({
      version: 1,
      denyRead: ['secret-plan.txt'],
      denyWrite: ['locked/**'],
      denyCommands: ['echo FORBIDDEN_CMD*'],
      sandboxMode: 'workspace_write',
      allowNetwork: false,
    }),
    'utf8',
  )

  const daemon = await startRemoteWorkspaceDaemon({
    workspace: remoteRepoDir,
    port: 0,
    token: 'remote_policy_tok',
  })
  t.after(() => daemon.close())

  const connected = await connectRemoteWorkspace(`${daemon.url}?token=remote_policy_tok`)
  const remoteWs = connected.canonicalUri

  const inspection = await inspectWorkspacePolicy(remoteWs)
  assert.equal(inspection.projectFile.exists, true)
  assert.deepEqual(inspection.effective.denyRead, ['secret-plan.txt'])
  assert.deepEqual(inspection.effective.denyWrite, ['locked/**'])
  assert.deepEqual(inspection.effective.denyCommands, ['echo FORBIDDEN_CMD*'])
  assert.equal(inspection.effective.sandboxMode, 'workspace_write')
  assert.equal(inspection.effective.allowNetwork, false)

  assert.equal((await evaluateFileReadPolicy(remoteWs, 'secret-plan.txt')).allowed, false)
  assert.equal((await evaluateFileWritePolicy(remoteWs, 'locked/config.yml')).allowed, false)
  assert.equal((await evaluateCommandPolicy(remoteWs, 'echo FORBIDDEN_CMD_123')).allowed, false)

  const readDenied = await runReadTool(remoteWs, 'read_file', { path: 'secret-plan.txt' })
  assert.equal(readDenied.isError, true)
  assert.match(readDenied.output, /Blocked by project security policy/i)

  const readAllowed = await runReadTool(remoteWs, 'read_file', { path: 'public.txt' })
  assert.equal(readAllowed.isError, false)
  assert.match(readAllowed.output, /HELLO_PUBLIC/)

  await assert.rejects(() => writeApproved(remoteWs, 'locked/config.yml', 'nope'), /Blocked by project security policy/i)

  const cmdDenied = await runCommand(remoteWs, 'echo FORBIDDEN_CMD_123', 10, new AbortController().signal)
  assert.equal(cmdDenied.isError, true)
  assert.match(cmdDenied.output, /Blocked by project command policy/i)

  // 3. `atrium serve --host 0.0.0.0` warns on stderr and includes `warning` in JSON output.
  const serveOut = new PassThrough()
  const serveErr = new PassThrough()
  let outBuf = ''
  let errBuf = ''
  serveOut.on('data', (c) => (outBuf += c.toString('utf8')))
  serveErr.on('data', (c) => (errBuf += c.toString('utf8')))
  const stopServe = new AbortController()
  const servePromise = runCli(
    ['serve', '--host', '0.0.0.0', '--port', '0', '--token', 'warn_tok_1', '-C', remoteRepoDir, '--json'],
    {
      stdout: serveOut,
      stderr: serveErr,
      homeDir: join(root, 'cli-home'),
      signal: stopServe.signal,
    },
  )
  const deadline = Date.now() + 5_000
  while (!outBuf.includes('\n') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30))
  }
  const parsed = JSON.parse(outBuf.trim())
  assert.equal(parsed.ok, true)
  assert.match(String(parsed.warning || ''), /plaintext HTTP/i)
  assert.match(errBuf, /WARNING:.*0\.0\.0\.0.*plaintext HTTP/i)
  stopServe.abort()
  assert.equal(await servePromise, 0)
})
