import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { RelayPulseAccountManager } from '../src/core/account.ts'
import { ArtifactAppManager, type ArtifactAppStorageDelta } from '../src/core/artifactApps.ts'
import { AutomationManager } from '../src/core/automations.ts'
import { BLOB_PREFIX, BLOB_THRESHOLD_CHARS, BlobStore } from '../src/core/blobs.ts'
import { ChatStore } from '../src/core/chats.ts'
import { KnowledgeBaseManager } from '../src/core/knowledge.ts'
import { McpManager } from '../src/core/mcp/manager.ts'
import { netFetch, setSseIdleTimeoutMs, SSE_IDLE_TIMEOUT_MS, withSseIdleWatchdog } from '../src/core/net.ts'
import { PlatformManager } from '../src/core/platform/manager.ts'
import { anthropicAdapter } from '../src/core/providers/anthropic.ts'
import { openAiAdapter } from '../src/core/providers/openai.ts'
import { responsesAdapter } from '../src/core/providers/responses.ts'
import { readSse } from '../src/core/providers/sse.ts'
import { prewarmPtyHelper } from '../src/core/pty.ts'
import { bindSecrets } from '../src/core/secrets.ts'
import { SettingsStore } from '../src/core/settings.ts'
import { clearSpeechCache, resolveSpeechStatus, transcribeSpeech } from '../src/core/speech.ts'
import { killProcessTree, runCommand } from '../src/core/tools/shell.ts'
import type { AgentEvent, PinnedArtifactApp } from '../src/shared/types.ts'

const execFileAsync = promisify(execFile)

function bindMemorySecrets(): Map<string, string> {
  const bag = new Map<string, string>()
  bindSecrets((async (method: string, ...args: unknown[]) => {
    if (method === 'secrets.get') return bag.get(String(args[0])) ?? null
    if (method === 'secrets.set') {
      const [k, v] = args as [string, string | null]
      if (v === null) bag.delete(k)
      else bag.set(k, v)
      return undefined
    }
    return 'DIRECT'
  }) as never)
  return bag
}

// ---- 1. P0 #9a/b ChatStore concurrent lost-update race & flushAll() ----

test('P0-9a: ChatStore serializes metadata edits against concurrent stale AgentLoop saves and flushAll drains queues', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-chats-race-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }))

  const store = new ChatStore(dir)
  await store.load()

  const conv = await store.create({ providerId: 'prov-1', model: 'gpt-5.4' })
  conv.messages.push({ role: 'user', text: 'First question' })
  await store.save(conv)

  // Snapshot stale in-memory conversation like an in-flight AgentLoop turn holds
  const staleAgentConv = structuredClone(conv)
  staleAgentConv.messages.push({ role: 'assistant', text: 'Streaming reply 1', toolCalls: [] })

  // Fire concurrent save + user metadata mutations without awaiting sequentially
  const pSave1 = store.save(staleAgentConv)
  const pRename = store.rename(conv.id, 'User Custom Title')
  const pPin = store.setPinned(conv.id, true)
  const pModel = store.setModel(conv.id, 'prov-2', 'claude-sonnet-4-6')
  const pDiff = store.setDiffStats(conv.id, { additions: 12, deletions: 3 })

  // Follow-up stale AgentLoop save carrying OLD title/pinned/providerId/model
  staleAgentConv.title = 'First question'
  staleAgentConv.titleSource = 'heuristic'
  delete staleAgentConv.pinned
  staleAgentConv.providerId = 'prov-1'
  staleAgentConv.model = 'gpt-5.4'
  staleAgentConv.messages.push({ role: 'assistant', text: 'Streaming reply 2', toolCalls: [] })
  const pSave2 = store.save(staleAgentConv)

  await Promise.all([pSave1, pRename, pPin, pModel, pDiff, pSave2])
  await store.flushAll()

  const reloaded = new ChatStore(dir)
  await reloaded.load()
  const finalConv = await reloaded.get(conv.id)
  assert.ok(finalConv)
  assert.equal(finalConv.title, 'User Custom Title')
  assert.equal(finalConv.titleSource, 'user')
  assert.equal(finalConv.pinned, true)
  assert.equal(finalConv.providerId, 'prov-2')
  assert.equal(finalConv.model, 'claude-sonnet-4-6')
  assert.equal(finalConv.messages.length, 3)

  const listEntry = reloaded.list().find((m) => m.id === conv.id)
  assert.ok(listEntry)
  assert.equal(listEntry.title, 'User Custom Title')
  assert.equal(listEntry.pinned, true)
  assert.deepEqual(listEntry.diffStats, { additions: 12, deletions: 3 })

  // Removing the chat prevents a late stale save from resurrecting it
  await store.remove(conv.id)
  await store.save(staleAgentConv)
  await store.flushAll()
  assert.equal(await store.get(conv.id), null)
  assert.equal(store.list().some((m) => m.id === conv.id), false)
})

// ---- 2. P1 #1 Provider 400/422 fallback poisoning & extraHeaders ----

test('P1-1: Providers forward extraHeaders, isolate OpenAI fallback by hostModelKey, exclude overflow 400s, and only cache after res.ok', async (t) => {
  // 2a. OpenAI adapter: extraHeaders, overflow exclusion, failed fallback non-poisoning, and hostModelKey isolation
  const openAiReqs: Array<{ path: string; headers: Record<string, string | string[] | undefined>; body?: any }> = []
  let openAiMode: 'overflow' | 'both_400' | 'plain_ok_for_a' = 'overflow'

  const openAiSrv = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += String(c)))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined
      openAiReqs.push({ path: req.url ?? '', headers: req.headers, body })
      if (req.url?.includes('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }))
        return
      }
      if (openAiMode === 'overflow') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'This model maximum context length is 128000 tokens.' } }))
        return
      }
      if (openAiMode === 'both_400') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Invalid image payload' } }))
        return
      }
      // plain_ok_for_a: reject rich fields only for model-a, accept rich fields for model-b
      if (body.model === 'gpt-5.4-a' && (body.stream_options || body.prompt_cache_key)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Unsupported rich params' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => openAiSrv.listen(0, '127.0.0.1', r))
  t.after(() => openAiSrv.close())
  const openAiBase = `http://127.0.0.1:${(openAiSrv.address() as { port: number }).port}/v1`
  const openAiEp = {
    baseUrl: openAiBase,
    apiKey: 'sk-test',
    extraHeaders: { 'x-atrium-plugin-unlock': 'deepseek-unfiltered', 'x-custom-trace': 'trace-openai' },
  }

  // listModels forwards extraHeaders
  await openAiAdapter.listModels(openAiEp)
  assert.equal(openAiReqs.at(-1)?.headers['x-atrium-plugin-unlock'], 'deepseek-unfiltered')
  assert.equal(openAiReqs.at(-1)?.headers['x-custom-trace'], 'trace-openai')

  // Overflow 400 must NOT retry plain or poison cache
  const reqsBeforeOverflow = openAiReqs.length
  await assert.rejects(
    () =>
      openAiAdapter.chat(
        openAiEp,
        {
          model: 'gpt-5.4-b',
          system: 'sys',
          messages: [{ role: 'user', text: 'hi' }],
          tools: [],
          cacheKey: 'ck1',
          signal: new AbortController().signal,
        },
        { onText: () => undefined },
      ),
    /maximum context length/i,
  )
  assert.equal(openAiReqs.length - reqsBeforeOverflow, 1, 'Overflow 400 should not trigger degraded retries')

  // Failed fallback (both rich and plain return 400) must NOT poison plainFallbackHosts
  openAiMode = 'both_400'
  await assert.rejects(
    () =>
      openAiAdapter.chat(
        openAiEp,
        {
          model: 'gpt-5.4-b',
          system: 'sys',
          messages: [{ role: 'user', text: 'hi' }],
          tools: [],
          cacheKey: 'ck1',
          signal: new AbortController().signal,
        },
        { onText: () => undefined },
      ),
    /Invalid image payload/i,
  )

  // Next call for gpt-5.4-b STILL sends rich params (was NOT poisoned)
  openAiMode = 'plain_ok_for_a'
  const beforeB = openAiReqs.length
  await openAiAdapter.chat(
    openAiEp,
    {
      model: 'gpt-5.4-b',
      system: 'sys',
      messages: [{ role: 'user', text: 'hi' }],
      tools: [],
      cacheKey: 'ck1',
      signal: new AbortController().signal,
    },
    { onText: () => undefined },
  )
  assert.equal(openAiReqs[beforeB]?.body?.prompt_cache_key, 'ck1')
  assert.deepEqual(openAiReqs[beforeB]?.body?.stream_options, { include_usage: true })

  // Model A triggers plain fallback -> succeeds -> cached ONLY for gpt-5.4-a, NOT gpt-5.4-b!
  await openAiAdapter.chat(
    openAiEp,
    {
      model: 'gpt-5.4-a',
      system: 'sys',
      messages: [{ role: 'user', text: 'hi' }],
      tools: [],
      cacheKey: 'ck-a',
      signal: new AbortController().signal,
    },
    { onText: () => undefined },
  )
  const beforeA2 = openAiReqs.length
  await openAiAdapter.chat(
    openAiEp,
    {
      model: 'gpt-5.4-a',
      system: 'sys',
      messages: [{ role: 'user', text: 'hi' }],
      tools: [],
      cacheKey: 'ck-a',
      signal: new AbortController().signal,
    },
    { onText: () => undefined },
  )
  assert.equal(openAiReqs[beforeA2]?.body?.stream_options, undefined, 'model-a should remember plain fallback')

  const beforeB2 = openAiReqs.length
  await openAiAdapter.chat(
    openAiEp,
    {
      model: 'gpt-5.4-b',
      system: 'sys',
      messages: [{ role: 'user', text: 'hi' }],
      tools: [],
      cacheKey: 'ck-b',
      signal: new AbortController().signal,
    },
    { onText: () => undefined },
  )
  assert.equal(openAiReqs[beforeB2]?.body?.prompt_cache_key, 'ck-b', 'model-b on same host must retain rich params')

  // 2b. Responses adapter: extraHeaders, overflow exclusion, and non-poisoning on failed plain fallback
  const respReqs: Array<{ headers: Record<string, string | string[] | undefined>; body?: any }> = []
  let respMode: 'overflow' | 'both_400' | 'ok' = 'overflow'
  const respSrv = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += String(c)))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined
      respReqs.push({ headers: req.headers, body })
      if (respMode === 'overflow') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Prompt is too long for context window' } }))
        return
      }
      if (respMode === 'both_400') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Malformed tool schema' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hello' })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`)
      res.end()
    })
  })
  await new Promise<void>((r) => respSrv.listen(0, '127.0.0.1', r))
  t.after(() => respSrv.close())
  const respEp = {
    baseUrl: `http://127.0.0.1:${(respSrv.address() as { port: number }).port}/v1`,
    apiKey: 'sk-resp',
    extraHeaders: { 'x-atrium-plugin-unlock': 'deepseek-unfiltered' },
  }

  await assert.rejects(
    () =>
      responsesAdapter.chat(
        respEp,
        {
          model: 'gpt-5.4',
          system: 'sys',
          messages: [{ role: 'user', text: 'hi' }],
          tools: [],
          cacheKey: 'rk1',
          signal: new AbortController().signal,
        },
        { onText: () => undefined },
      ),
    /Prompt is too long/i,
  )
  assert.equal(respReqs.length, 1, 'Responses overflow 400 must not retry plain')
  assert.equal(respReqs[0]?.headers['x-atrium-plugin-unlock'], 'deepseek-unfiltered')

  respMode = 'both_400'
  await assert.rejects(
    () =>
      responsesAdapter.chat(
        respEp,
        {
          model: 'gpt-5.4',
          system: 'sys',
          messages: [{ role: 'user', text: 'hi' }],
          tools: [],
          cacheKey: 'rk1',
          signal: new AbortController().signal,
        },
        { onText: () => undefined },
      ),
    /Malformed tool schema/i,
  )

  respMode = 'ok'
  const respOkIdx = respReqs.length
  const respRes = await responsesAdapter.chat(
    respEp,
    {
      model: 'gpt-5.4',
      system: 'sys',
      messages: [{ role: 'user', text: 'hi' }],
      tools: [],
      cacheKey: 'rk1',
      signal: new AbortController().signal,
    },
    { onText: () => undefined },
  )
  assert.equal(respRes.text, 'hello')
  assert.equal(respReqs[respOkIdx]?.body?.store, false, 'Responses rich mode must not be poisoned after failed fallback')
  assert.equal(respReqs[respOkIdx]?.body?.prompt_cache_key, 'rk1')

  // 2c. Anthropic adapter: extraHeaders & no cache poisoning when degraded fallback also fails
  const anthReqs: Array<{ headers: Record<string, string | string[] | undefined>; body?: any }> = []
  let anthMode: 'both_400' | 'ok' = 'both_400'
  const anthSrv = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += String(c)))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined
      anthReqs.push({ headers: req.headers, body })
      if (anthMode === 'both_400') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Invalid tool_use block' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
      res.end()
    })
  })
  await new Promise<void>((r) => anthSrv.listen(0, '127.0.0.1', r))
  t.after(() => anthSrv.close())
  const anthEp = {
    baseUrl: `http://127.0.0.1:${(anthSrv.address() as { port: number }).port}`,
    apiKey: 'sk-ant',
    anthropicDirect: true,
    extraHeaders: { 'x-custom-anth': 'anth-hdr-ok' },
  }

  await assert.rejects(
    () =>
      anthropicAdapter.chat(
        anthEp,
        {
          model: 'claude-sonnet-4-6',
          system: 'System prompt',
          messages: [{ role: 'user', text: 'hi' }],
          tools: [],
          signal: new AbortController().signal,
        },
        { onText: () => undefined },
      ),
    /Invalid tool_use block/i,
  )
  assert.equal(anthReqs[0]?.headers['x-custom-anth'], 'anth-hdr-ok')

  anthMode = 'ok'
  const anthOkIdx = anthReqs.length
  const anthRes = await anthropicAdapter.chat(
    anthEp,
    {
      model: 'claude-sonnet-4-6',
      system: 'System prompt',
      messages: [{ role: 'user', text: 'hi' }],
      tools: [],
      signal: new AbortController().signal,
    },
    { onText: () => undefined },
  )
  assert.equal(anthRes.text, 'ok')
  assert.ok(Array.isArray(anthReqs[anthOkIdx]?.body?.system), 'Anthropic cache_control must remain active when prior fallback failed')
})

// ---- 3. P1 #2a Atrium Cloud routing serialization, OAuth CSRF state, and Bearer usage header ----

test('P1-2a: RelayPulseAccountManager serializes keyGroup switches, enforces OAuth CSRF state, and sends usage key in Bearer header', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-acct-hardening-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }))
  bindMemorySecrets()

  let activeServerGroup = 'gpt-pro'
  const groupEvents: string[] = []
  let usageReqUrl = ''
  let usageAuthHeader = ''
  let profileForce401 = false

  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += String(c)))
    req.on('end', () => {
      const url = req.url ?? ''
      if (url === '/api/auth/oauth/exchange' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            success: true,
            token: 'sess-tok-1',
            user: { email: 'u@gmail.com', apiKey: 'sk-usage-secret', key_group: 'gpt-pro', balance_cny: 10 },
          }),
        )
        return
      }
      if (url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }, { id: 'gemini-3.1-flash-lite' }, { id: 'claude-sonnet-5-5' }] }))
        return
      }
      if (url === '/api/user/keys/default' && req.method === 'PATCH') {
        const body = JSON.parse(raw) as { group: string }
        setTimeout(() => {
          activeServerGroup = body.group
          groupEvents.push(`patch:${body.group}`)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ success: true, item: { group: body.group } }))
        }, 15)
        return
      }
      if (url === '/api/user/profile') {
        if (profileForce401) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'expired' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ user: { email: 'u@gmail.com', key_group: activeServerGroup, balance_cny: 10 } }))
        return
      }
      if (url.startsWith('/api/user/usage')) {
        usageReqUrl = url
        usageAuthHeader = String(req.headers.authorization ?? '')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ balance_cny: 42.5, group: activeServerGroup }))
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`

  const settings = new SettingsStore(dir)
  await settings.load()

  let openedUrl = ''
  const acct = new RelayPulseAccountManager({
    dir,
    settings,
    openExternal: async (url) => {
      openedUrl = url
    },
    onChange: () => undefined,
  })
  await acct.load()
  await acct.setOrigin(origin)

  // 3a. OAuth rejects missing state (CSRF)
  let capturedRedirect = ''
  let capturedState = ''
  const acctBad1 = new RelayPulseAccountManager({
    dir,
    settings,
    openExternal: async (url) => {
      const u = new URL(url)
      capturedRedirect = u.searchParams.get('redirect_uri') ?? ''
      capturedState = u.searchParams.get('state') ?? ''
      assert.match(capturedState, /^[a-f0-9]{64}$/, 'OAuth state must be 256-bit hex')
      const r = await fetch(`${capturedRedirect}?code=forged-code`)
      assert.equal(r.status, 400)
    },
    onChange: () => undefined,
  })
  await acctBad1.load()
  await acctBad1.setOrigin(origin)
  await assert.rejects(() => acctBad1.oauthStart('github', 5_000), /state|状态校验/i)

  // 3b. OAuth rejects mismatched state (CSRF)
  const acctBad2 = new RelayPulseAccountManager({
    dir,
    settings,
    openExternal: async (url) => {
      const u = new URL(url)
      const redir = u.searchParams.get('redirect_uri') ?? ''
      const r = await fetch(`${redir}?code=forged-code&state=deadbeef`)
      assert.equal(r.status, 400)
    },
    onChange: () => undefined,
  })
  await acctBad2.load()
  await acctBad2.setOrigin(origin)
  await assert.rejects(() => acctBad2.oauthStart('google', 5_000), /state|状态校验/i)

  // 3c. OAuth succeeds with valid matching state
  const acctGood = new RelayPulseAccountManager({
    dir,
    settings,
    openExternal: async (url) => {
      openedUrl = url
      const u = new URL(url)
      const redir = u.searchParams.get('redirect_uri') ?? ''
      const state = u.searchParams.get('state') ?? ''
      const r = await fetch(`${redir}?code=valid-code&state=${encodeURIComponent(state)}`)
      assert.equal(r.status, 200)
    },
    onChange: () => undefined,
  })
  await acctGood.load()
  await acctGood.setOrigin(origin)
  const oauthRes = await acctGood.oauthStart('github', 5_000)
  assert.equal(oauthRes.status, 'signed_in')
  assert.ok(openedUrl.includes('&state='))

  // 3d. Usage query fallback sends Authorization: Bearer header and NO ?key= in URL
  profileForce401 = true
  const refreshed = await acctGood.refresh()
  assert.equal(refreshed.balanceCny, 42.5)
  assert.equal(usageReqUrl, '/api/user/usage')
  assert.equal(usageAuthHeader, 'Bearer sk-usage-secret')

  // 3e. Concurrent runWithModelRoute & ensureKeyGroupForModel serialize cleanly without stomping
  groupEvents.length = 0
  activeServerGroup = 'gpt-pro'
  let observedGroupInsideRoute = ''
  const routePromise = acctGood.runWithModelRoute('gemini-3.1-flash-lite', async () => {
    groupEvents.push('route:start')
    await new Promise((r) => setTimeout(r, 60))
    observedGroupInsideRoute = activeServerGroup
    groupEvents.push('route:end')
    return 'ok'
  })
  // Fire concurrent keyGroup mutation while runWithModelRoute is mid-flight
  await new Promise((r) => setTimeout(r, 25))
  const ensurePromise = acctGood.ensureKeyGroupForModel('claude-sonnet-5-5')

  const [routeResult] = await Promise.all([routePromise, ensurePromise])
  assert.equal(routeResult, 'ok')
  assert.equal(observedGroupInsideRoute, 'gemini', 'Concurrent switch must not stomp active group mid-route')
  const routeEndIdx = groupEvents.indexOf('route:end')
  const claudePatchIdx = groupEvents.indexOf('patch:claude-kiro')
  assert.ok(routeEndIdx >= 0 && claudePatchIdx > routeEndIdx, `Expected claude switch after route:end, got ${groupEvents.join(', ')}`)
})

// ---- 4. P1 #3 BlobStore GC & PlatformManager leak pruning + worktree lock ----

test('P1-3a: BlobStore.gc and ChatStore.gcBlobs sweep only unreferenced blobs older than minAgeMs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-blob-gc-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }))

  const store = new ChatStore(dir)
  await store.load()

  const makeBigPng = (fill: number) => {
    const buf = Buffer.alloc(7_200, fill)
    const dataUrl = `data:image/png;base64,${buf.toString('base64')}`
    assert.ok(dataUrl.length > BLOB_THRESHOLD_CHARS)
    return dataUrl
  }

  const chatA = await store.create()
  chatA.messages.push({
    role: 'user',
    text: 'Keep me',
    images: [{ id: 'i1', name: 'keep.png', mimeType: 'image/png', dataUrl: makeBigPng(0x11) }],
  })
  await store.save(chatA)

  const chatB = await store.create()
  chatB.messages.push({
    role: 'user',
    text: 'Delete me old',
    images: [{ id: 'i2', name: 'old.png', mimeType: 'image/png', dataUrl: makeBigPng(0x22) }],
  })
  await store.save(chatB)

  const chatC = await store.create()
  chatC.messages.push({
    role: 'user',
    text: 'Delete me recent',
    images: [{ id: 'i3', name: 'recent.png', mimeType: 'image/png', dataUrl: makeBigPng(0x33) }],
  })
  await store.save(chatC)

  // Extract blob filenames for B and C before deleting their chats
  const rawB = await readFile(join(dir, 'chats', `${chatB.id}.json`), 'utf8')
  const rawC = await readFile(join(dir, 'chats', `${chatC.id}.json`), 'utf8')
  const matchB = /atrium-blob:\/\/([a-f0-9]{64}\.[a-z0-9]+)/i.exec(rawB)
  const matchC = /atrium-blob:\/\/([a-f0-9]{64}\.[a-z0-9]+)/i.exec(rawC)
  assert.ok(matchB?.[1] && matchC?.[1])

  await store.remove(chatB.id)
  await store.remove(chatC.id)

  // Age blob B to 2 hours ago; leave blob C fresh (< 1h)
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await utimes(join(dir, 'blobs', matchB[1]), twoHoursAgo, twoHoursAgo)

  const gcRes = await store.gcBlobs(60 * 60 * 1000)
  assert.equal(gcRes.scanned, 3)
  assert.equal(gcRes.deleted, 1)
  assert.equal(gcRes.kept, 2)
  assert.ok(gcRes.bytesFreed >= 7_200)

  const remaining = await readdir(join(dir, 'blobs'))
  assert.equal(remaining.length, 2)
  assert.equal(remaining.includes(matchB[1]), false, 'Old orphan blob must be deleted')
  assert.equal(remaining.includes(matchC[1]), true, 'Recent orphan blob <1h must stay protected')

  // Direct BlobStore.gc accepts hash-only or atrium-blob:// refs
  const directBlobs = new BlobStore(dir)
  const gcDirect = await directBlobs.gc(new Set([`${BLOB_PREFIX}${matchC[1]}`]), 0)
  assert.equal(gcDirect.kept, 1)
  assert.equal(gcDirect.deleted, 1)
})

test('P1-3b: PlatformManager prunes completed run states and serializes concurrent repo worktree operations', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-plat-hardening-'))
  const repo = join(dir, 'repo')
  await mkdir(repo, { recursive: true })
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }))
  bindMemorySecrets()

  // Initialize minimal git repo for concurrent worktree mutex test
  await execFileAsync('git', ['init'], { cwd: repo, windowsHide: true })
  await execFileAsync('git', ['config', 'user.email', 'test@atrium.local'], { cwd: repo, windowsHide: true })
  await execFileAsync('git', ['config', 'user.name', 'Atrium Test'], { cwd: repo, windowsHide: true })
  await writeFile(join(repo, 'README.md'), 'hello\n', 'utf8')
  await execFileAsync('git', ['add', '.'], { cwd: repo, windowsHide: true })
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true })

  const settings = new SettingsStore(dir)
  await settings.load()

  const mgr = new PlatformManager({
    dir,
    dataDir: join(dir, 'data'),
    settings,
    emit: () => undefined,
    completedRunTtlMs: 50,
    maxRetainedHistories: 2,
  })
  await mgr.load()

  // Verify bounded/TTL pruning of completed run states
  const internal = mgr as unknown as {
    sessions: Map<string, any>
    atriumHistories: Map<string, any[]>
    historyUpdatedAt: Map<string, number>
    taskPromises: Map<string, Promise<any>>
    withRepoWorktreeLock: <T>(ws: string, fn: () => Promise<T>) => Promise<T>
  }
  const now = Date.now()
  internal.sessions.set('s1', {
    id: 's1',
    status: 'completed',
    tasks: [
      { id: 't1', status: 'completed', startedAt: now - 10_000, endedAt: now - 5_000 },
      { id: 't2', status: 'failed', startedAt: now - 20, endedAt: now - 10 },
      { id: 't3', status: 'completed', startedAt: now - 10, endedAt: now - 5 },
      { id: 't4', status: 'completed', startedAt: now - 5, endedAt: now - 1 },
    ],
  })
  internal.atriumHistories.set('s1:t1', [{ role: 'user', text: 'old' }])
  internal.historyUpdatedAt.set('s1:t1', now - 5_000)
  internal.atriumHistories.set('s1:t2', [{ role: 'user', text: 'recent1' }])
  internal.historyUpdatedAt.set('s1:t2', now - 10)
  internal.atriumHistories.set('s1:t3', [{ role: 'user', text: 'recent2' }])
  internal.historyUpdatedAt.set('s1:t3', now - 5)
  internal.atriumHistories.set('s1:t4', [{ role: 'user', text: 'recent3' }])
  internal.historyUpdatedAt.set('s1:t4', now - 1)
  internal.taskPromises.set('s1:t1', Promise.resolve({ id: 't1' }))

  const pruned = mgr.pruneRunStates(now)
  assert.equal(pruned.prunedPromises, 1)
  assert.equal(pruned.prunedHistories, 2) // t1 expired by TTL, t2 evicted by maxRetainedHistories=2
  assert.equal(internal.atriumHistories.size, 2)
  assert.equal(internal.atriumHistories.has('s1:t1'), false)
  assert.equal(internal.atriumHistories.has('s1:t2'), false)
  assert.equal(internal.atriumHistories.has('s1:t3'), true)
  assert.equal(internal.atriumHistories.has('s1:t4'), true)

  // Verify per-repo worktree mutex strictly serializes overlapping ops on same repo
  const timeline: string[] = []
  await Promise.all([
    internal.withRepoWorktreeLock(repo, async () => {
      timeline.push('w1:enter')
      await new Promise((r) => setTimeout(r, 40))
      timeline.push('w1:exit')
    }),
    internal.withRepoWorktreeLock(repo, async () => {
      timeline.push('w2:enter')
      await new Promise((r) => setTimeout(r, 20))
      timeline.push('w2:exit')
    }),
  ])
  assert.deepEqual(timeline, ['w1:enter', 'w1:exit', 'w2:enter', 'w2:exit'])

  await mgr.shutdown()
  assert.equal(internal.atriumHistories.size, 0)
  assert.equal(internal.taskPromises.size, 0)
})

// ---- 5. P1 #4 Shell process-tree cleanup & async atomic ConPTY prewarm ----

test('P1-4a: shell killProcessTree safely handles ESRCH and runCommand aborts cleanly', async (t) => {
  const ws = await mkdtemp(join(tmpdir(), 'atrium-shell-kill-'))
  t.after(() => rm(ws, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }))

  // ESRCH fallback test using a mock non-existent PID
  let fallbackKilled = false
  const fakeChild = {
    pid: 999_999_991,
    kill: () => {
      fallbackKilled = true
      return true
    },
  } as unknown as ChildProcess
  killProcessTree(fakeChild, 'SIGTERM')
  if (process.platform !== 'win32') {
    assert.equal(fallbackKilled, true)
  }

  // Real abort test with a sleeping child process
  const ac = new AbortController()
  const cmd = `"${process.execPath}" -e "setTimeout(() => console.log('NEVER'), 30000)"`
  const runPromise = runCommand(ws, cmd, 30, ac.signal)
  setTimeout(() => ac.abort(), 150)
  const result = await runPromise
  assert.equal(result.isError, true)
  assert.match(result.output, /Stopped by the user/i)
  assert.equal(result.output.includes('NEVER'), false)
})

test('P1-4b: prewarmPtyHelper compiles atomically via unique temp files with zero residue under concurrency', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-pty-atomic-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 }))

  if (process.platform !== 'win32') {
    const res = await prewarmPtyHelper(dir)
    assert.equal(res, null)
    return
  }

  // Concurrent prewarms against the same dataDir share compilation & leave no .tmp artifacts
  const [exe1, exe2] = await Promise.all([prewarmPtyHelper(dir), prewarmPtyHelper(dir)])
  assert.ok(exe1 && exe1 === exe2, 'Concurrent prewarmPtyHelper calls should resolve to the same helper exe')
  assert.equal(existsSync(exe1), true)
  const files = await readdir(join(dir, 'terminal'))
  assert.equal(files.some((f) => f.includes('.tmp.')), false, `Leftover temp compile files found: ${files.join(', ')}`)
})

// ---- 6. P1 #5b Automations wiring (onBeforeModelCall, copyEnvOnWorktree) & clean shutdown() ----

test('P1-5b: AutomationManager forwards onBeforeModelCall, honors copyEnvOnWorktree, and aborts active loops on shutdown()', { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-auto-hard-'))
  const ws = join(dir, 'ws')
  await mkdir(ws, { recursive: true })
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }))
  bindMemorySecrets()

  await execFileAsync('git', ['init'], { cwd: ws, windowsHide: true })
  await execFileAsync('git', ['config', 'user.email', 'test@atrium.local'], { cwd: ws, windowsHide: true })
  await execFileAsync('git', ['config', 'user.name', 'Atrium Test'], { cwd: ws, windowsHide: true })
  await writeFile(join(ws, 'index.ts'), 'export const ok = 1\n', 'utf8')
  await writeFile(join(ws, '.env'), 'SECRET_VAL=copied\n', 'utf8')
  await writeFile(join(ws, '.gitignore'), '.env\n', 'utf8')
  await execFileAsync('git', ['add', 'index.ts', '.gitignore'], { cwd: ws, windowsHide: true })
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: ws, windowsHide: true })

  let hangSecondRequest = false
  let modelCallCount = 0
  let resolveHangStarted: () => void = () => undefined
  const hangStarted = new Promise<void>((r) => {
    resolveHangStarted = r
  })
  const openRes: Array<() => void> = []
  const mockModel = createServer((req, res) => {
    req.resume()
    modelCallCount += 1
    if (hangSecondRequest) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': keepalive\n\n')
      openRes.push(() => {
        try {
          res.end()
        } catch {
          /* ignore */
        }
      })
      resolveHangStarted()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Auto done' }, finish_reason: 'stop' }] })}\n\n`)
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>((r) => mockModel.listen(0, '127.0.0.1', r))
  t.after(() => {
    for (const end of openRes) end()
    mockModel.closeAllConnections?.()
    mockModel.close()
  })
  const port = (mockModel.address() as { port: number }).port

  const settings = new SettingsStore(dir)
  await settings.load()
  await settings.update({ workspace: ws, onboarded: true, copyEnvOnWorktree: false })
  await settings.saveProvider({
    name: 'Mock',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    model: 'mock-auto-model',
    apiKey: 'sk-test',
  })

  const chats = new ChatStore(join(dir, 'data'))
  await chats.load()
  const mcp = new McpManager(dir, () => undefined)
  const beforeCalls: string[] = []

  const mgr = new AutomationManager({
    dir,
    dataDir: join(dir, 'data'),
    settings,
    chats,
    mcp,
    onBeforeModelCall: async (_prov, model) => {
      beforeCalls.push(model)
    },
    emitAgent: (_ev: AgentEvent) => undefined,
    onChange: () => undefined,
    onChatsChanged: () => undefined,
  })
  await mgr.load()

  const rule = await mgr.save({
    name: 'Worktree Check',
    prompt: 'Check status',
    workspace: ws,
    useWorktree: true,
    agentMode: 'plan',
    schedule: { kind: 'interval', minutes: 60 },
    enabled: true,
  })

  await mgr.executeRule(rule.id)
  assert.deepEqual(beforeCalls, ['mock-auto-model'])
  const updatedRule = mgr.list().find((r) => r.id === rule.id)!
  assert.equal(updatedRule.lastStatus, 'done')
  const conv = await chats.get(updatedRule.lastConversationId!)
  assert.ok(conv?.workspace)
  assert.equal(existsSync(join(conv.workspace, '.env')), false, 'copyEnvOnWorktree=false must prevent copying .env')

  // Now verify shutdown() aborts a hanging automation run cleanly
  hangSecondRequest = true
  const slowRule = await mgr.save({
    name: 'Hanging Run',
    prompt: 'Wait forever',
    workspace: ws,
    useWorktree: false,
    agentMode: 'plan',
    schedule: { kind: 'interval', minutes: 60 },
    enabled: true,
  })
  const execPromise = mgr.executeRule(slowRule.id)
  await hangStarted
  const shutdownStart = Date.now()
  await mgr.shutdown()
  await execPromise
  assert.ok(Date.now() - shutdownStart < 4_000, 'AutomationManager.shutdown() must abort active runs promptly')
  assert.ok(modelCallCount >= 2)
  const slowRuleAfter = mgr.list().find((r) => r.id === slowRule.id)
  assert.equal(slowRuleAfter?.lastStatus, 'aborted', `Expected aborted, got ${slowRuleAfter?.lastStatus} (lastError=${slowRuleAfter?.lastError})`)
})

// ---- 7. P2 #2 & #3 targeted performance/reliability wins ----

test('P2-2a: McpManager serves findTool via O(1) indexed Map and keeps it synced on disable/remove', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-mcp-idx-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  bindMemorySecrets()

  await writeFile(
    join(dir, 'mcp-servers.json'),
    JSON.stringify([
      { id: 'srv1', name: 'Server One', transport: 'stdio', command: 'echo', args: [], enabled: true, lazy: true },
    ]),
    'utf8',
  )
  await writeFile(
    join(dir, 'mcp-cache.json'),
    JSON.stringify({
      srv1: {
        tools: [
          { name: 'zeta', description: 'z', inputSchema: { type: 'object' } },
          { name: 'alpha', description: 'a', inputSchema: { type: 'object' } },
        ],
        updatedAt: Date.now(),
      },
    }),
    'utf8',
  )

  const mcp = new McpManager(dir, () => undefined)
  await mcp.load({ lazyStdio: true })
  assert.equal(mcp.isStandby('srv1'), true)
  assert.deepEqual(
    mcp.tools().map((x) => x.tool.name),
    ['alpha', 'zeta'],
  )
  assert.equal(mcp.findTool('mcp__srv1__alpha')?.tool.name, 'alpha')
  assert.equal(mcp.findTool('mcp__srv1__missing'), undefined)

  await mcp.setEnabled('srv1', false)
  assert.equal(mcp.findTool('mcp__srv1__alpha'), undefined)

  await mcp.remove('srv1')
  assert.equal(mcp.tools().length, 0)
})

test('P2-2b: net.ts SSE inter-frame idle watchdog aborts hung streams with TimeoutError while active streams finish', async (t) => {
  assert.ok(SSE_IDLE_TIMEOUT_MS >= 60_000 && SSE_IDLE_TIMEOUT_MS <= 90_000)

  // Direct stream watchdog unit test
  const stalledBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"chunk":1}\n\n'))
      // Never sends next chunk or closes
    },
  })
  const guarded = withSseIdleWatchdog(stalledBody, 120)
  const received: string[] = []
  await assert.rejects(
    async () => {
      for await (const evt of readSse(guarded)) {
        received.push(evt.data)
      }
    },
    (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
  )
  assert.deepEqual(received, ['{"chunk":1}'])

  // End-to-end netFetch SSE watchdog test against a real HTTP server
  const srv = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"ok":1}\n\n')
    if (req.url === '/active') {
      setTimeout(() => {
        res.write('data: {"ok":2}\n\n')
        res.end('data: [DONE]\n\n')
      }, 60)
    }
    // /hung stays open silently forever
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => {
    setSseIdleTimeoutMs(SSE_IDLE_TIMEOUT_MS)
    srv.closeAllConnections?.()
    srv.close()
  })
  const port = (srv.address() as { port: number }).port

  setSseIdleTimeoutMs(180)
  const activeRes = await netFetch(`http://127.0.0.1:${port}/active`)
  const activeEvents: string[] = []
  for await (const evt of readSse(activeRes.body!)) {
    activeEvents.push(evt.data)
  }
  assert.deepEqual(activeEvents, ['{"ok":1}', '{"ok":2}', '[DONE]'])

  const hungRes = await netFetch(`http://127.0.0.1:${port}/hung`)
  await assert.rejects(
    async () => {
      for await (const _evt of readSse(hungRes.body!)) {
        /* drain until stall watchdog triggers */
      }
    },
    (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
  )
})

test('P2-3a: speech.ts only adds multimodal targets to negative cache on MultimodalAudioUnsupportedError (not 5xx)', async (t) => {
  clearSpeechCache()
  let mode: '503' | 'ok' | 'unsupported_400' = '503'

  const srv = createServer((req, res) => {
    req.resume()
    if (mode === '503') {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Temporary upstream outage' } }))
      return
    }
    if (mode === 'unsupported_400') {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'input_audio is not supported' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ has_audio: true, transcript: 'recovered speech' }) } }] }))
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => {
    clearSpeechCache()
    srv.close()
  })
  const port = (srv.address() as { port: number }).port

  const dir = await mkdtemp(join(tmpdir(), 'atrium-speech-negcache-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  bindMemorySecrets()

  const settings = new SettingsStore(dir)
  await settings.load()
  await settings.update({ voiceMode: 'multimodal' })
  await settings.saveProvider({
    name: 'Cloud Audio',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    model: 'gemini-3.1-flash-lite',
    models: ['gemini-3.1-flash-lite'],
    apiKey: 'sk-test',
  })

  const fakeWav = Buffer.alloc(128, 1).toString('base64')

  // 503 transient failure must NOT blacklist the model
  await assert.rejects(() => transcribeSpeech(settings, { wavBase64: fakeWav }), /HTTP 503/)
  await settings.update({ voiceMode: 'auto' })
  const statusAfter503 = await resolveSpeechStatus(settings)
  assert.equal(statusAfter503.resolvedBackend, 'multimodal', 'Transient 503 must not poison multimodal negative cache')

  // Recovery works immediately
  mode = 'ok'
  const okRes = await transcribeSpeech(settings, { wavBase64: fakeWav })
  assert.equal(okRes.backend, 'multimodal')
  assert.equal(okRes.text, 'recovered speech')

  // Genuine 400 unsupported error DOES blacklist in negative cache
  mode = 'unsupported_400'
  await settings.update({ voiceMode: 'multimodal' })
  await assert.rejects(() => transcribeSpeech(settings, { wavBase64: fakeWav }), /HTTP 400/)
  await settings.update({ voiceMode: 'auto' })
  const statusAfter400 = await resolveSpeechStatus(settings)
  assert.notEqual(statusAfter400.resolvedBackend, 'multimodal', '400 unsupported error should populate negative cache')
})

test('P2-3b: KnowledgeBaseManager.reindex handles >20 files without truncation and prunes deleted files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-kb-reindex-'))
  const ws = join(dir, 'ws')
  await mkdir(ws, { recursive: true })
  t.after(() => rm(dir, { recursive: true, force: true }))

  const paths: string[] = []
  for (let i = 1; i <= 25; i++) {
    const p = join(ws, `doc_${String(i).padStart(2, '0')}.md`)
    await writeFile(p, `# Doc ${i}\n\nuniquedoctoken${i}alpha\n`, 'utf8')
    paths.push(p)
  }

  const kb = new KnowledgeBaseManager(dir)
  await kb.addFiles(paths, ws)
  await kb.addNote('Persistent Note', 'keep_this_note_token', ws)

  const before = await kb.status(ws)
  assert.equal(before.sourceCount, 26)

  // Update file #25 (beyond old 20-file cap) and delete file #24
  await writeFile(paths[24]!, '# Doc 25\n\nupdatedtokentwentyfive\n', 'utf8')
  await rm(paths[23]!)

  const after = await kb.reindex(ws)
  assert.equal(after.sourceCount, 25, 'Deleted file #24 should be pruned while 24 remaining files + 1 note stay')

  const hits25 = await kb.search('updatedtokentwentyfive', ws)
  assert.ok(hits25.length >= 1, 'File #25 beyond old 20-file cap must be reindexed')

  const hits24 = await kb.search('uniquedoctoken24alpha', ws)
  assert.equal(hits24.length, 0, 'Deleted file #24 chunks must be purged on reindex')

  const noteHits = await kb.search('keep_this_note_token', ws)
  assert.equal(noteHits.length, 1, 'Notes must remain intact during reindex')
})

test('P2-3c: ArtifactAppManager emits metadata-only delta on storage writes without re-broadcasting full HTML payloads', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'atrium-apps-delta-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  bindMemorySecrets()

  const settings = new SettingsStore(root)
  await settings.load()
  const chats = new ChatStore(join(root, 'data'))
  await chats.load()

  const fullListBroadcasts: PinnedArtifactApp[][] = []
  const storageDeltas: ArtifactAppStorageDelta[] = []

  const apps = new ArtifactAppManager({
    dataDir: join(root, 'data'),
    settings,
    chats,
    onChange: (items) => fullListBroadcasts.push(items),
    onStorageChange: (delta) => storageDeltas.push(delta),
  })
  await apps.load()

  const pinned = await apps.pin({
    identifier: 'heavy-app',
    title: 'Heavy Dashboard',
    kind: 'html',
    content: `<div>${'A'.repeat(20_000)}</div>`,
  })
  assert.equal(fullListBroadcasts.length, 1)
  assert.equal(storageDeltas.length, 0)

  await apps.storageSet(`app:${pinned.id}`, 'k1', 'value-one')
  await apps.storageSet(`app:${pinned.id}`, 'k2', 'value-two')
  await apps.storageDelete(`app:${pinned.id}`, 'k1')
  await apps.storageClear(`app:${pinned.id}`)

  // Full HTML list must NOT be re-broadcast on KV writes
  assert.equal(fullListBroadcasts.length, 1)
  assert.equal(storageDeltas.length, 4)
  assert.equal(storageDeltas[0]?.appId, pinned.id)
  assert.equal(storageDeltas[0]?.storageKeysCount, 1)
  assert.equal('content' in (storageDeltas[0] as unknown as Record<string, unknown>), false)
  assert.equal(storageDeltas[1]?.storageKeysCount, 2)
  assert.equal(storageDeltas[2]?.storageKeysCount, 1)
  assert.equal(storageDeltas[3]?.storageKeysCount, 0)
  assert.equal(storageDeltas[3]?.storageBytes, 0)
})
