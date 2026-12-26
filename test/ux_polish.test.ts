import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentLoop, classifyAgentError } from '../src/core/agent.ts'
import type { McpManager } from '../src/core/mcp/manager.ts'
import { parseRetryAfterMs, ProviderError } from '../src/core/providers/types.ts'
import type { SettingsStore } from '../src/core/settings.ts'
import { CheckpointStore } from '../src/core/tools/changes.ts'
import { buildUnifiedDiff } from '../src/core/tools/files.ts'
import { loadCliHistory, saveCliHistory } from '../src/cli/history.ts'
import { rankFuzzyPaths } from '../src/shared/fuzzy.ts'
import type { AgentEvent, Conversation } from '../src/shared/types.ts'

test('UX 1: buildUnifiedDiff produces distinct multi-hunk diffs instead of replacing unchanged middle lines', () => {
  const base = Array.from({ length: 36 }, (_, i) => `line ${i + 1}`)
  const next = [...base]
  next[1] = 'line 2 UPDATED_TOP'
  next[33] = 'line 34 UPDATED_BOTTOM'

  const diff = buildUnifiedDiff('src/demo.ts', base.join('\n'), next.join('\n'))
  const hunks = diff.split('\n').filter((l) => l.startsWith('@@ '))
  assert.equal(hunks.length, 2, `expected 2 hunks, got:\n${diff}`)
  assert.match(diff, /\+line 2 UPDATED_TOP/)
  assert.match(diff, /\+line 34 UPDATED_BOTTOM/)
  assert.doesNotMatch(diff, /-line 18/)
  assert.doesNotMatch(diff, /\+line 18/)
})

test('UX 2: Denying a tool approval with feedback passes the user explanation to the model', { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-ux-feedback-'))
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => undefined))
  await writeFile(join(dir, 'sample.txt'), 'hello world\n', 'utf8')

  let reqCount = 0
  const seenToolOutputs: string[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      reqCount++
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{ role: string; content?: string }>
      }
      for (const m of body.messages) {
        if (m.role === 'tool' && typeof m.content === 'string') seenToolOutputs.push(m.content)
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (reqCount === 1) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tc_edit_1',
                      type: 'function',
                      function: {
                        name: 'edit_file',
                        arguments: JSON.stringify({ path: 'sample.txt', old_string: 'hello', new_string: 'goodbye' }),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })}\n\n`,
        )
        res.end('data: [DONE]\n\n')
        return
      }
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Understood, keeping hello.' }, finish_reason: 'stop' }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`

  const settings = {
    activeProvider: () => ({ id: 'p', name: 'Mock', protocol: 'openai', baseUrl, model: 'mock', hasKey: true }),
    providerKey: async () => 'k',
    get: () => ({ workspace: dir, agentMode: 'manual' }),
  } as unknown as SettingsStore
  const mcp = { tools: () => [], findTool: () => undefined } as unknown as McpManager

  const loop = new AgentLoop({
    settings,
    mcp,
    emit: (ev) => {
      if (ev.type === 'approval') {
        loop.approve(ev.request.approvalId, 'deny', 'Keep the greeting as hello, edit README instead.')
      }
    },
    save: async () => undefined,
    systemPrompt: () => 'test',
  })

  const conv: Conversation = { id: 'c_fb', title: 'Feedback', createdAt: Date.now(), updatedAt: Date.now(), messages: [] }
  await loop.run(conv, 'Change hello to goodbye')
  assert.ok(seenToolOutputs.some((o) => o.includes('User feedback: Keep the greeting as hello, edit README instead.')))
  assert.equal(await readFile(join(dir, 'sample.txt'), 'utf8'), 'hello world\n')
})

test('UX 3: Non-destructive mid-turn steering injects between tool rounds while preserving plan, and Stop emits queue_restored', { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-ux-steer-'))
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => undefined))

  let reqCount = 0
  const userMsgsSeenPerReq: string[][] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      reqCount++
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{ role: string; content?: string }>
      }
      userMsgsSeenPerReq.push(
        body.messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '')),
      )
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (reqCount === 1) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'tc_cmd_1',
                      type: 'function',
                      function: {
                        name: 'run_command',
                        arguments: JSON.stringify({ command: `"${process.execPath}" -e "setTimeout(()=>console.log('TOOL_DONE'), 250)"` }),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })}\n\n`,
        )
        res.end('data: [DONE]\n\n')
        return
      }
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Steered cleanly.' }, finish_reason: 'stop' }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`

  const settings = {
    activeProvider: () => ({ id: 'p', name: 'Mock', protocol: 'openai', baseUrl, model: 'mock', hasKey: true }),
    providerKey: async () => 'k',
    get: () => ({ workspace: dir, agentMode: 'auto' }),
  } as unknown as SettingsStore
  const mcp = { tools: () => [], findTool: () => undefined } as unknown as McpManager

  const events: AgentEvent[] = []
  let steeredMidTool = false
  const conv: Conversation = {
    id: 'c_steer',
    title: 'Steer',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }

  const loop = new AgentLoop({
    settings,
    mcp,
    emit: (ev) => {
      events.push(ev)
      if (ev.type === 'tool_status' && ev.status === 'running' && !steeredMidTool) {
        steeredMidTool = true
        // Simulate an active plan created during this turn.
        conv.plan = {
          id: 'plan_keep',
          focus: 'Keep this active plan',
          steps: [{ title: 'Run tool', status: 'in_progress' }],
          updatedAt: Date.now(),
        }
        const q = loop.enqueue(conv, 'Actually focus on TypeScript output only')
        loop.steerQueued(conv, q[0]!.id)
      }
    },
    save: async () => undefined,
    systemPrompt: () => 'test',
  })

  await loop.run(conv, 'Run command')
  assert.equal(steeredMidTool, true)
  assert.equal(reqCount, 2)
  assert.ok(userMsgsSeenPerReq[1]?.some((m) => m.includes('Actually focus on TypeScript output only')))
  // Plan created during this turn must NOT be wiped by non-destructive mid-tool steering.
  assert.ok(conv.plan !== undefined)
  assert.ok(!events.some((e) => e.type === 'turn_end' && e.reason === 'aborted'))

  // Also verify explicit Stop emits queue_restored so the composer preserves queued drafts.
  const restoredEvents: Array<Extract<AgentEvent, { type: 'queue_restored' }>> = []
  const slowServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Working...' }, finish_reason: null }] })}\n\n`)
  })
  await new Promise<void>((r) => slowServer.listen(0, '127.0.0.1', r))
  t.after(() => slowServer.close())
  const slowUrl = `http://127.0.0.1:${(slowServer.address() as { port: number }).port}/v1`
  const slowSettings = {
    activeProvider: () => ({ id: 'p2', name: 'Slow', protocol: 'openai', baseUrl: slowUrl, model: 'mock', hasKey: true }),
    providerKey: async () => 'k',
    get: () => ({ workspace: dir, agentMode: 'auto' }),
  } as unknown as SettingsStore
  const slowLoop = new AgentLoop({
    settings: slowSettings,
    mcp,
    emit: (ev) => {
      if (ev.type === 'queue_restored') restoredEvents.push(ev)
      if (ev.type === 'text_delta') {
        slowLoop.enqueue(conv2, 'Do not lose my queued prompt')
        slowLoop.stop(conv2.id)
      }
    },
    save: async () => undefined,
    systemPrompt: () => 'test',
  })
  const conv2: Conversation = { id: 'c_stop_restore', title: 'Stop', createdAt: Date.now(), updatedAt: Date.now(), messages: [] }
  await slowLoop.run(conv2, 'Start slow')
  assert.equal(restoredEvents.length, 1)
  assert.equal(restoredEvents[0]!.items[0]?.text, 'Do not lose my queued prompt')
})

test('UX 4: 429 Retry-After parsing, visible retry_wait event, and error classification', { timeout: 20_000 }, async (t) => {
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': '2' })), 2000)
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after-ms': '450' })), 450)
  assert.equal(parseRetryAfterMs(new Headers({ 'x-ratelimit-reset-requests': '1.5s' })), 1500)

  assert.equal(classifyAgentError(new ProviderError('Unauthorized', 401)).errorKind, 'auth')
  assert.equal(classifyAgentError(new ProviderError('Insufficient quota', 402)).errorKind, 'quota')
  assert.equal(classifyAgentError(new ProviderError('Too many requests', 429)).errorKind, 'rate_limit')
  assert.equal(classifyAgentError(new ProviderError('maximum context length exceeded', 400)).errorKind, 'context_overflow')
  assert.equal(classifyAgentError(new ProviderError('Bad gateway', 502)).errorKind, 'server')
  assert.equal(classifyAgentError(new Error('fetch failed ETIMEDOUT')).errorKind, 'network')

  let calls = 0
  const server = createServer((_req, res) => {
    calls++
    if (calls === 1) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after-ms': '260' })
      res.end(JSON.stringify({ error: { message: 'Slow down' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Recovered after 429!' }, finish_reason: 'stop' }] })}\n\n`)
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`

  const settings = {
    activeProvider: () => ({ id: 'p', name: 'Mock', protocol: 'openai', baseUrl, model: 'mock', hasKey: true }),
    providerKey: async () => 'k',
    get: () => ({}),
  } as unknown as SettingsStore
  const mcp = { tools: () => [], findTool: () => undefined } as unknown as McpManager
  const retryWaits: Array<Extract<AgentEvent, { type: 'retry_wait' }>> = []

  const loop = new AgentLoop({
    settings,
    mcp,
    emit: (ev) => {
      if (ev.type === 'retry_wait') retryWaits.push(ev)
    },
    save: async () => undefined,
    systemPrompt: () => 'test',
  })

  const conv: Conversation = { id: 'c_429', title: '429', createdAt: Date.now(), updatedAt: Date.now(), messages: [] }
  await loop.run(conv, 'Ping')
  assert.equal(calls, 2)
  assert.equal(retryWaits.length, 1)
  assert.equal(retryWaits[0]!.status, 429)
  assert.equal(retryWaits[0]!.attempt, 1)
  assert.ok(retryWaits[0]!.delayMs >= 260)
  const last = conv.messages[conv.messages.length - 1]
  assert.equal(last?.role, 'assistant')
  assert.equal(last.text, 'Recovered after 429!')
})

test('UX 5: CheckpointStore.previewRewind, rankFuzzyPaths, and persistent CLI history work end-to-end', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-ux-helpers-'))
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => undefined))

  // Checkpoint previewRewind
  const cp = new CheckpointStore(dir)
  await cp.recordTurn('chat_1', 0, [{ path: 'a.ts', beforeExists: true, beforeContent: 'oldA' }])
  await cp.recordTurn('chat_1', 2, [
    { path: 'b.ts', beforeExists: false },
    { path: 'c.ts', fromPath: 'old_c.ts', beforeExists: true, beforeContent: 'oldC' },
  ])
  const preview = await cp.previewRewind('chat_1', 2)
  assert.deepEqual(preview, ['b.ts', 'c.ts', 'old_c.ts'])

  // Fuzzy path ranking
  const ranked = rankFuzzyPaths(
    [
      'src/core/agent.ts',
      'src/renderer/src/components/Composer.tsx',
      'src/renderer/src/views/ChatView.tsx',
      'src/core/chats.ts',
    ],
    'chatv',
    5,
  )
  assert.equal(ranked[0], 'src/renderer/src/views/ChatView.tsx')

  // Persistent CLI history round-trip
  await saveCliHistory(dir, ['second prompt', 'first prompt', '   '])
  const loaded = await loadCliHistory(dir)
  assert.deepEqual(loaded, ['second prompt', 'first prompt'])
})

test('CLI history never stores unlock passwords, secret flags or API keys', async (t) => {
  const { redactHistoryEntry, cliHistoryPath } = await import('../src/cli/history.ts')
  const { mkdtemp: mkd, readFile: rf, writeFile: wf, rm: rmDir } = await import('node:fs/promises')
  const { tmpdir: td } = await import('node:os')
  const { join: pj } = await import('node:path')

  assert.equal(redactHistoryEntry('/plugin unlock deepseek-unfiltered hunter2 extra'), '/plugin unlock deepseek-unfiltered')
  assert.equal(redactHistoryEntry('/plugins unlock deepseek-unfiltered'), '/plugins unlock deepseek-unfiltered')
  assert.equal(redactHistoryEntry('!atrium serve --token abc123 --port 4318'), '!atrium serve --token *** --port 4318')
  assert.equal(redactHistoryEntry('!tool --password="two words" --api-key=xyz'), '!tool --password=*** --api-key=***')
  assert.equal(redactHistoryEntry('!set OPENAI_API_KEY=sk-abcdefghijklmnop1234 && run'), '!set OPENAI_API_KEY=*** && run')
  assert.equal(redactHistoryEntry('explain the --keyboard shortcuts'), 'explain the --keyboard shortcuts')
  assert.equal(redactHistoryEntry('fix the tokenizer in src/lexer.ts'), 'fix the tokenizer in src/lexer.ts')

  // A history file written by an older version is scrubbed on the next load.
  const dir = await mkd(pj(td(), 'atrium-cli-history-'))
  t.after(() => rmDir(dir, { recursive: true, force: true }))
  await wf(cliHistoryPath(dir), JSON.stringify(['/plugin unlock deepseek-unfiltered s3cret', 'hello']))
  assert.deepEqual(await loadCliHistory(dir), ['/plugin unlock deepseek-unfiltered', 'hello'])
  assert.doesNotMatch(await rf(cliHistoryPath(dir), 'utf8'), /s3cret/)

  await saveCliHistory(dir, ['/plugin unlock x pw123', '!run --token t0ken'])
  const onDisk = await rf(cliHistoryPath(dir), 'utf8')
  assert.doesNotMatch(onDisk, /pw123|t0ken/)
})
