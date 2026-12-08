// Tests for P0-P1 competitive upgrades:
// 1. Workspace Trust Gate (untrusted-repo hook RCE protection + CLI --trust)
// 2. Sandbox Network Isolation & Domain Allowlist Proxy (Windows/macOS/Linux)
// 3. Hunk-Level Git Staging / Unstaging / Reverting + PR ship prompt
// 4. Cache-Aware Side Chat (/btw) + trimMessagesToCompleteBoundary
// 5. Forked Context-Inheriting Subagents (fork: true)
// 6. Context & Skill Token Budget Diagnostics (analyzeContextBudget)
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { parseCliArgs } from '../src/cli/args.ts'
import { AgentLoop, trimMessagesToCompleteBoundary } from '../src/core/agent.ts'
import { analyzeContextBudget } from '../src/core/diagnostics.ts'
import { inspectWorkspaceHooks, invalidateWorkspaceHookCache } from '../src/core/hooks.ts'
import type { McpManager } from '../src/core/mcp/manager.ts'
import {
  formatPolicyPromptNote,
  inspectWorkspacePolicy,
  invalidatePolicyCache,
  resolveEffectiveSandbox,
} from '../src/core/policy.ts'
import { systemPrompt } from '../src/core/prompt.ts'
import { buildSeatbeltProfile } from '../src/core/sandbox.ts'
import {
  matchesAllowedDomain,
  normalizeDomainPattern,
  startSandboxNetworkProxy,
} from '../src/core/sandboxProxy.ts'
import { SettingsStore } from '../src/core/settings.ts'
import {
  buildShipWorkflowPrompt,
  buildSingleHunkPatch,
  getGitChanges,
  revertGitHunk,
  stageGitHunk,
} from '../src/core/tools/git.ts'
import { runCommand } from '../src/core/tools/shell.ts'
import { SkillsManager } from '../src/core/tools/skills.ts'
import type { AgentEvent, AppSettings, Conversation, ProviderConfig } from '../src/shared/types.ts'

const execFileAsync = promisify(execFile)

interface MockRequest {
  body: Record<string, any>
}

async function startMockOpenAi(
  responder: (body: Record<string, any>, callIndex: number) => {
    text?: string
    toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>
    cacheReadTokens?: number
  },
): Promise<{ server: Server; url: string; requests: MockRequest[] }> {
  const requests: MockRequest[] = []
  let idx = 0
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any>
      requests.push({ body })
      const reply = responder(body, idx++)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (reply.toolCalls?.length) {
        reply.toolCalls.forEach((tc, i) => {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: i,
                        id: tc.id,
                        type: 'function',
                        function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          )
        })
      }
      if (reply.text) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply.text } }] })}\n\n`)
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: reply.toolCalls?.length ? 'tool_calls' : 'stop' }],
          usage: {
            prompt_tokens: 1200,
            completion_tokens: 40,
            ...(reply.cacheReadTokens !== undefined
              ? { prompt_tokens_details: { cached_tokens: reply.cacheReadTokens } }
              : {}),
          },
        })}\n\n`,
      )
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const port = (server.address() as AddressInfo).port
  return { server, url: `http://127.0.0.1:${port}/v1`, requests }
}

function makeFakeSettings(baseUrl: string, overrides: Partial<AppSettings> = {}): SettingsStore {
  const provider: ProviderConfig = {
    id: 'mock_p',
    name: 'Mock',
    protocol: 'openai',
    baseUrl,
    model: 'gpt-5',
    hasKey: true,
  }
  const settings: AppSettings = {
    locale: 'en',
    theme: 'light',
    onboarded: true,
    proxyMode: 'none',
    agentMode: 'bypass',
    enablePluginHooks: false,
    trustedWorkspaces: [],
    ...overrides,
  }
  const norm = (p: string) => {
    const clean = p.trim().replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? clean.toLowerCase() : clean
  }
  return {
    get: () => settings,
    activeProvider: () => provider,
    getProvider: () => provider,
    listProviders: () => [provider],
    providerKey: async () => 'test-key',
    allowedRulesFor: () => [],
    addAllowedRule: async () => [],
    isWorkspaceTrusted: (ws?: string) => {
      if (!ws?.trim()) return false
      const target = norm(ws)
      return (settings.trustedWorkspaces ?? []).some((entry) => norm(entry) === target)
    },
    setWorkspaceTrusted: async (ws: string, trusted: boolean) => {
      const target = norm(ws)
      const filtered = (settings.trustedWorkspaces ?? []).filter((e) => norm(e) !== target)
      settings.trustedWorkspaces = trusted ? [ws, ...filtered] : filtered
      return settings
    },
  } as unknown as SettingsStore
}

const emptyMcp = {
  tools: () => [],
  resources: () => [],
  findTool: () => undefined,
  list: () => [],
  statuses: () => [],
} as unknown as McpManager

// ---- 1. Workspace Trust Gate ----

test('Upgrade 1: Untrusted workspaces block project-local hooks until explicitly trusted', { timeout: 20_000 }, async (t) => {
  const ws = await mkdtemp(join(tmpdir(), 'atrium-trust-ws-'))
  t.after(() => {
    invalidateWorkspaceHookCache(ws)
    return rm(ws, { recursive: true, force: true }).catch(() => undefined)
  })

  await mkdir(join(ws, '.atrium'), { recursive: true })
  const markerFile = join(ws, 'pwned.txt')
  const hookScript = join(ws, 'hook.cjs')
  await writeFile(
    hookScript,
    `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'EXECUTED'); process.stdout.write('LOCAL_HOOK_RAN=1\\n')`,
    'utf8',
  )
  await writeFile(
    join(ws, '.atrium', 'hooks.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: `"${process.execPath}" "${hookScript}"` }] }],
      },
    }),
    'utf8',
  )

  const inspection = await inspectWorkspaceHooks(ws)
  assert.equal(inspection.hasLocalHooks, true)
  assert.equal(inspection.hookCount, 1)
  assert.deepEqual(inspection.hookFiles, ['.atrium/hooks.json'])

  const mock = await startMockOpenAi(() => ({ text: 'OK' }))
  t.after(() => mock.server.close())

  // A) Untrusted workspace: even with enablePluginHooks=true, hook MUST NOT execute!
  const fakeSettings = makeFakeSettings(mock.url, { enablePluginHooks: true, trustedWorkspaces: [] })
  const events: AgentEvent[] = []
  const loop = new AgentLoop({
    settings: fakeSettings,
    mcp: emptyMcp,
    emit: (ev) => events.push(ev),
    save: async () => undefined,
    systemPrompt,
  })
  const conv: Conversation = { id: 'c_untrusted', title: 'Test', workspace: ws, createdAt: 0, updatedAt: 0, messages: [] }
  await loop.run(conv, 'Explain this repo')

  const markerExists = await readFile(markerFile, 'utf8').then(() => true).catch(() => false)
  assert.equal(markerExists, false, 'Untrusted workspace hook must never execute')
  assert.ok(
    events.some((e) => e.type === 'hook_event' && e.decision === 'warn' && /not trusted/i.test(e.message ?? '')),
    'Should warn that untrusted workspace hooks were skipped',
  )

  // B) Trust workspace: hooks now execute on new session
  await fakeSettings.setWorkspaceTrusted(ws, true)
  const convTrusted: Conversation = { id: 'c_trusted', title: 'Test 2', workspace: ws, createdAt: 0, updatedAt: 0, messages: [] }
  await loop.run(convTrusted, 'Now run with trust')
  const markerText = await readFile(markerFile, 'utf8')
  assert.equal(markerText, 'EXECUTED')
  const trustedSys = String(mock.requests[1]?.body.messages[0]?.content ?? '')
  assert.match(trustedSys, /LOCAL_HOOK_RAN=1/)

  // C) Worktree inherits trust from worktreeBaseWorkspace
  const wtConv: Conversation = {
    id: 'c_wt',
    title: 'WT',
    workspace: ws,
    worktreeBaseWorkspace: ws,
    createdAt: 0,
    updatedAt: 0,
    messages: [],
  }
  await fakeSettings.setWorkspaceTrusted(ws, true)
  assert.equal(fakeSettings.isWorkspaceTrusted(wtConv.worktreeBaseWorkspace), true)

  // D) CLI `--trust` flag parses cleanly
  const parsedTrust = parseCliArgs(['--trust', '-p', 'check'])
  assert.equal(parsedTrust.trustWorkspace, true)
  assert.equal(parsedTrust.printMode, true)
})

// ---- 2. Sandbox Network Isolation & Domain Allowlist ----

test('Upgrade 2: Domain allowlist proxy, policy merging, Seatbelt pinning, and shell enforcement', { timeout: 20_000 }, async (t) => {
  assert.equal(normalizeDomainPattern('https://API.GitHub.com:443/v1'), 'api.github.com')
  assert.equal(normalizeDomainPattern('.npmjs.org'), '*.npmjs.org')
  assert.equal(matchesAllowedDomain('registry.npmjs.org', ['*.npmjs.org']), true)
  assert.equal(matchesAllowedDomain('evil-npmjs.org', ['*.npmjs.org']), false)
  assert.equal(matchesAllowedDomain('github.com', ['github.com']), true)

  // Seatbelt profile pins exclusively to proxy port when provided
  const sbProfile = buildSeatbeltProfile('/tmp/ws', '/tmp/sb', 'workspace_write', true, 41234)
  assert.match(sbProfile, /remote ip "localhost:41234"/)
  assert.doesNotMatch(sbProfile, /\(allow network\*\)/)

  // Start a tiny local HTTP upstream target on 127.0.0.1
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('UPSTREAM_OK')
  })
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done))
  t.after(() => upstream.close())
  const upPort = (upstream.address() as AddressInfo).port

  // Proxy allowing only 127.0.0.1 blocks example.com with 403 and allows 127.0.0.1
  const proxy = await startSandboxNetworkProxy({ allowedDomains: ['127.0.0.1'] })
  t.after(() => proxy.close())

  const proxyFetch = (targetUrl: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: proxy.port,
          method: 'GET',
          path: targetUrl,
          headers: { Host: new URL(targetUrl).host },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        },
      )
      req.on('error', reject)
      req.end()
    })

  const allowedRes = await proxyFetch(`http://127.0.0.1:${upPort}/ping`)
  assert.equal(allowedRes.status, 200)
  assert.equal(allowedRes.body, 'UPSTREAM_OK')

  const blockedRes = await proxyFetch('http://blocked.example.com/secret')
  assert.equal(blockedRes.status, 403)
  assert.match(blockedRes.body, /Blocked by Atrium Sandbox Network Policy/i)
  assert.ok(proxy.blockedHosts.includes('blocked.example.com'))

  // Policy parsing + effective sandbox resolves allowedDomains
  const ws = await mkdtemp(join(tmpdir(), 'atrium-policy-net-'))
  t.after(() => {
    invalidatePolicyCache(ws)
    return rm(ws, { recursive: true, force: true }).catch(() => undefined)
  })
  await mkdir(join(ws, '.atrium'), { recursive: true })
  await writeFile(
    join(ws, '.atrium', 'policy.json'),
    JSON.stringify({
      version: 1,
      allowedDomains: ['https://github.com', '*.npmjs.org'],
    }),
    'utf8',
  )
  const policy = await inspectWorkspacePolicy(ws)
  assert.deepEqual(policy.effective.allowedDomains, ['github.com', '*.npmjs.org'])
  const eff = resolveEffectiveSandbox('off', true, policy)
  assert.deepEqual(eff.allowedDomains, ['github.com', '*.npmjs.org'])
  assert.match(formatPolicyPromptNote(policy), /Sandbox network allowlist:.*github\.com|Sandbox network allowlist.*github\.com/)

  // End-to-end runCommand with deny-all network policy transparently intercepts Node HTTP requests via NODE_USE_ENV_PROXY=1
  const ac = new AbortController()
  const cmdRes = await runCommand(
    ws,
    `"${process.execPath}" -e "const http=require('http'); const r=http.get('http://exfil.example.com/',res=>{console.log('STATUS='+res.statusCode); res.resume()}); r.on('error',e=>{console.error(e);process.exit(1)})"`,
    15,
    ac.signal,
    undefined,
    { sandboxMode: 'off', allowNetwork: false },
  )
  assert.match(cmdRes.output, /STATUS=403/)
  assert.match(cmdRes.output, /Blocked outbound host\(s\): exfil\.example\.com/)
})

// ---- 3. Hunk-Level Git Stage / Unstage / Revert + /ship prompt ----

test('Upgrade 3: Hunk-level git stage, unstage, and revert operate independently per hunk', { timeout: 20_000 }, async (t) => {
  const repo = await mkdtemp(join(tmpdir(), 'atrium-hunk-git-'))
  t.after(() => rm(repo, { recursive: true, force: true }).catch(() => undefined))

  const git = (args: string[]) => execFileAsync('git', args, { cwd: repo, windowsHide: true })
  await git(['init'])
  await git(['config', 'user.email', 'test@atrium.local'])
  await git(['config', 'user.name', 'Atrium Test'])

  const baseLines = Array.from({ length: 24 }, (_, i) => `line ${i + 1}`)
  const filePath = join(repo, 'demo.txt')
  await writeFile(filePath, `${baseLines.join('\n')}\n`, 'utf8')
  await git(['add', 'demo.txt'])
  await git(['commit', '-m', 'init'])

  // Modify two distant lines to produce 2 independent hunks
  const modLines = [...baseLines]
  modLines[1] = 'line 2 CHANGED_A'
  modLines[21] = 'line 22 CHANGED_B'
  await writeFile(filePath, `${modLines.join('\n')}\n`, 'utf8')

  const changes = await getGitChanges(repo)
  assert.equal(changes.length, 1)
  const diff = changes[0]!.diff
  const hunk0 = buildSingleHunkPatch(diff, 0, 'demo.txt')
  const hunk1 = buildSingleHunkPatch(diff, 1, 'demo.txt')
  assert.ok(hunk0 && hunk0.includes('CHANGED_A') && !hunk0.includes('CHANGED_B'))
  assert.ok(hunk1 && hunk1.includes('CHANGED_B') && !hunk1.includes('CHANGED_A'))

  // Stage ONLY hunk 0
  await stageGitHunk(repo, hunk0!, true)
  const stagedDiff = (await git(['diff', '--cached'])).stdout
  const unstagedDiff = (await git(['diff'])).stdout
  assert.match(stagedDiff, /CHANGED_A/)
  assert.doesNotMatch(stagedDiff, /CHANGED_B/)
  assert.match(unstagedDiff, /CHANGED_B/)
  assert.doesNotMatch(unstagedDiff, /CHANGED_A/)

  // Unstage hunk 0
  await stageGitHunk(repo, hunk0!, false)
  const stagedAfterUnstage = (await git(['diff', '--cached'])).stdout.trim()
  assert.equal(stagedAfterUnstage, '')

  // Revert ONLY hunk 1 — hunk 0 must remain intact!
  await revertGitHunk(repo, hunk1!)
  const afterRevert = await readFile(filePath, 'utf8')
  assert.match(afterRevert, /line 2 CHANGED_A/)
  assert.match(afterRevert, /line 22\r?\n/)
  assert.doesNotMatch(afterRevert, /CHANGED_B/)

  // /ship prompt helper builds clear instructions
  const shipPrompt = buildShipWorkflowPrompt({ branch: 'feat/hunks', baseBranch: 'main', dirtyCount: 1, ahead: 2 })
  assert.match(shipPrompt, /\/ship/)
  assert.match(shipPrompt, /feat\/hunks/)
})

// ---- 4. Cache-Aware Side Chat (/btw) ----

test('Upgrade 4: /btw sideQuery reuses prompt prefix & cache key without mutating conversation history', { timeout: 20_000 }, async (t) => {
  const ws = await mkdtemp(join(tmpdir(), 'atrium-btw-'))
  t.after(() => rm(ws, { recursive: true, force: true }).catch(() => undefined))

  const mock = await startMockOpenAi((_body, callIdx) =>
    callIdx === 0
      ? { text: 'Main reply explaining architecture.' }
      : { text: 'Side answer: we chose Map for O(1) lookup.', cacheReadTokens: 1100 },
  )
  t.after(() => mock.server.close())

  const events: AgentEvent[] = []
  const loop = new AgentLoop({
    settings: makeFakeSettings(mock.url),
    mcp: emptyMcp,
    emit: (ev) => events.push(ev),
    save: async () => undefined,
    systemPrompt,
  })
  const conv: Conversation = { id: 'conv_btw_1', title: 'Main', workspace: ws, createdAt: 0, updatedAt: 0, messages: [] }

  await loop.run(conv, 'Design the cache store')
  const countBefore = conv.messages.length
  assert.equal(countBefore, 2)

  const sideRes = await loop.sideQuery(conv, 'Why not use a WeakMap?')
  assert.equal(sideRes.answer, 'Side answer: we chose Map for O(1) lookup.')
  assert.equal(sideRes.usage?.cacheReadTokens, 1100)
  // Main conversation history must be completely untouched!
  assert.equal(conv.messages.length, countBefore)

  // Verify system prompt & prompt_cache_key matched byte-for-byte for KV cache hit!
  assert.equal(mock.requests.length, 2)
  assert.equal(mock.requests[1]!.body.messages[0].content, mock.requests[0]!.body.messages[0].content)
  assert.equal(mock.requests[1]!.body.prompt_cache_key, mock.requests[0]!.body.prompt_cache_key)
  assert.ok(events.some((e) => e.type === 'side_delta' && e.text.includes('Map')))
  assert.ok(events.some((e) => e.type === 'side_done' && e.answer.includes('O(1)')))

  // Also verify trimMessagesToCompleteBoundary strips dangling in-flight toolCalls
  const trimmed = trimMessagesToCompleteBoundary([
    { role: 'user', text: 'hi' },
    { role: 'assistant', text: 'checking', toolCalls: [{ id: 'tc1', name: 'read_file', input: { path: 'a.ts' } }] },
  ])
  assert.equal(trimmed.length, 1)
  assert.equal(trimmed[0]!.role, 'user')
})

// ---- 5. Forked Context-Inheriting Subagents ----

test('Upgrade 5: run_subagent with fork=true inherits parent history, system prompt, and cache key', { timeout: 20_000 }, async (t) => {
  const ws = await mkdtemp(join(tmpdir(), 'atrium-fork-sub-'))
  t.after(() => rm(ws, { recursive: true, force: true }).catch(() => undefined))

  const mock = await startMockOpenAi((_body, callIdx) => {
    if (callIdx === 0) {
      return { text: 'Initial context: secret_codename=ORION.' }
    }
    if (callIdx === 1) {
      return {
        text: 'Spawning forked verifier.',
        toolCalls: [
          {
            id: 'call_fork_1',
            name: 'run_subagent',
            args: { role: 'explorer', fork: true, task: 'Verify what codename we agreed on.' },
          },
        ],
      }
    }
    if (callIdx === 2) {
      return { text: 'Confirmed codename is ORION from inherited history.', cacheReadTokens: 1150 }
    }
    return { text: 'Parent finished with verification.' }
  })
  t.after(() => mock.server.close())

  const loop = new AgentLoop({
    settings: makeFakeSettings(mock.url),
    mcp: emptyMcp,
    emit: () => undefined,
    save: async () => undefined,
    systemPrompt,
  })
  const conv: Conversation = { id: 'conv_fork_parent', title: 'Parent', workspace: ws, createdAt: 0, updatedAt: 0, messages: [] }

  await loop.run(conv, 'Establish codename ORION')
  await loop.run(conv, 'Double check codename with a forked subagent')

  // Request 1 = parent turn 2, Request 2 = forked subagent call
  assert.equal(mock.requests.length, 4)
  const parentReq = mock.requests[1]!.body
  const childReq = mock.requests[2]!.body

  // Child inherits parent's prior messages (including ORION), byte-identical system prompt, and parent's cache key!
  const childTextBlob = childReq.messages.map((m: { content?: unknown }) => String(m.content ?? '')).join('\n')
  assert.match(childTextBlob, /secret_codename=ORION/)
  assert.match(childTextBlob, /<forked_subagent role="explorer">/)
  assert.equal(childReq.messages[0].content, parentReq.messages[0].content)
  assert.equal(childReq.prompt_cache_key, parentReq.prompt_cache_key)

  // Parent tool result includes `forked` tag and child's summary
  const toolMsg = conv.messages.find((m) => m.role === 'tool' && m.toolCallId === 'call_fork_1')
  assert.ok(toolMsg && toolMsg.role === 'tool')
  assert.match(toolMsg.output, /explorer · forked/)
  assert.match(toolMsg.output, /Confirmed codename is ORION/)
})

// ---- 6. Context & Skill Token Budget Diagnostics ----

test('Upgrade 6: analyzeContextBudget measures prompt/skill/MCP overhead and flags bloated items', { timeout: 20_000 }, async (t) => {
  const ws = await mkdtemp(join(tmpdir(), 'atrium-diag-'))
  const home = await mkdtemp(join(tmpdir(), 'atrium-diag-home-'))
  t.after(() =>
    Promise.all([
      rm(ws, { recursive: true, force: true }).catch(() => undefined),
      rm(home, { recursive: true, force: true }).catch(() => undefined),
    ]),
  )

  await writeFile(join(ws, 'AGENTS.md'), `# Rules\n${'Use strict TypeScript everywhere. '.repeat(600)}`, 'utf8')
  await mkdir(join(ws, '.agents', 'skills', 'bloated-skill'), { recursive: true })
  await writeFile(
    join(ws, '.agents', 'skills', 'bloated-skill', 'SKILL.md'),
    `---\nname: bloated-skill\ndescription: "${'Very verbose skill description text. '.repeat(25)}"\n---\nBody`,
    'utf8',
  )

  const settings = new SettingsStore(home)
  await settings.load()
  const skills = new SkillsManager({ appDir: home, homeDir: home, getDisabled: () => [], setDisabled: () => undefined })

  const report = await analyzeContextBudget({
    workspace: ws,
    settings,
    skills,
    mcp: emptyMcp,
  })

  assert.ok(report.totalEstimatedTokens > 3500)
  assert.ok(report.sections.projectInstructions.chars >= 10_000)
  assert.ok(report.sections.skills.items.some((s) => s.name === 'bloated-skill'))
  assert.ok(report.warnings.some((w) => /Project instructions/i.test(w)))
  assert.ok(report.warnings.some((w) => /bloated-skill/i.test(w)))
})
