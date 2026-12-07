import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createPalette, formatUsageLine } from '../src/cli/render.ts'
import { AgentLoop } from '../src/core/agent.ts'
import type { IdeBridgeManager } from '../src/core/ideBridge.ts'
import type { McpManager } from '../src/core/mcp/manager.ts'
import { MemoryStore } from '../src/core/memory.ts'
import { systemPrompt } from '../src/core/prompt.ts'
import { anthropicAdapter } from '../src/core/providers/anthropic.ts'
import { buildOpenAiBody, isClaudeModel, openAiAdapter, supportsOpenAiPromptCacheKey } from '../src/core/providers/openai.ts'
import { retainToolImagesForCache } from '../src/core/providers/types.ts'
import type { SettingsStore } from '../src/core/settings.ts'
import type { AppSettings, Conversation, ImageAttachment, Message, ProviderConfig } from '../src/shared/types.ts'

function makeShot(id: string): ImageAttachment {
  return { id, name: `${id}.png`, mimeType: 'image/png', dataUrl: `data:image/png;base64,ZmFrZS0${id}` }
}

test('OpenAI adapter injects prompt_cache_key for GPT/Codex and Anthropic cache_control for Claude-over-OpenAI', () => {
  const signal = new AbortController().signal
  assert.equal(isClaudeModel('claude-sonnet-4-6'), true)
  assert.equal(isClaudeModel('gpt-5.4'), false)
  assert.equal(supportsOpenAiPromptCacheKey('https://api.openai.com/v1', 'gpt-5.4'), true)
  assert.equal(supportsOpenAiPromptCacheKey('https://api.rpulse.top/v1', 'gpt-6.2'), true)
  assert.equal(supportsOpenAiPromptCacheKey('http://127.0.0.1:11434/v1', 'gpt-oss'), false)
  assert.equal(supportsOpenAiPromptCacheKey('https://api.deepseek.com', 'deepseek-chat'), false)

  // 1. GPT over OpenAI Chat Completions includes `prompt_cache_key`
  const gptBody = buildOpenAiBody(
    { baseUrl: 'https://api.openai.com/v1', apiKey: 'k' },
    {
      model: 'gpt-5.4',
      system: 'Static system',
      messages: [{ role: 'user', text: 'hello' }],
      tools: [],
      cacheKey: 'conv_gpt_1',
      signal,
    },
    true,
  )
  assert.equal(gptBody.prompt_cache_key, 'conv_gpt_1')
  assert.deepEqual(gptBody.stream_options, { include_usage: true })

  // 2. Claude over OpenAI-compatible gateway splits system/systemDynamic and places <= 3 cache_control breakpoints
  const claudeBody = buildOpenAiBody(
    { baseUrl: 'https://api.rpulse.top/v1', apiKey: 'k' },
    {
      model: 'claude-sonnet-4-6',
      system: 'Static system prompt',
      systemDynamic: 'Volatile per-turn hook note',
      messages: [
        { role: 'user', text: 'Turn 1' },
        { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'read_file', input: { path: 'a.ts' } }] },
        { role: 'tool', toolCallId: 'c1', name: 'read_file', output: 'const a = 1', isError: false },
        { role: 'assistant', text: '', toolCalls: [{ id: 'c2', name: 'read_file', input: { path: 'b.ts' } }] },
        { role: 'tool', toolCallId: 'c2', name: 'read_file', output: 'const b = 2', isError: false },
      ],
      tools: [],
      cacheKey: 'conv_claude_1',
      signal,
    },
    true,
  )
  const msgs = claudeBody.messages as Array<{ role: string; content: unknown }>
  const sysContent = msgs[0]!.content as Array<{ type: string; text: string; cache_control?: unknown }>
  assert.equal(sysContent.length, 2)
  assert.deepEqual(sysContent[0]!.cache_control, { type: 'ephemeral' })
  assert.equal(sysContent[1]!.cache_control, undefined)

  // Rolling breakpoints on the last 2 tool turn tails (tool c1 and tool c2)
  const tool1Content = msgs[3]!.content as Array<{ type: string; text: string; cache_control?: unknown }>
  const tool2Content = msgs[5]!.content as Array<{ type: string; text: string; cache_control?: unknown }>
  assert.deepEqual(tool1Content[0]!.cache_control, { type: 'ephemeral' })
  assert.deepEqual(tool2Content[0]!.cache_control, { type: 'ephemeral' })
})

test('OpenAI adapter performs staged fallback on Claude tool-array 400 while preserving system/user cache_control and parses cache usage', async (t) => {
  const seen: any[] = []
  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      seen.push(body)
      const hasToolArray = (body.messages as any[]).some((m) => m.role === 'tool' && Array.isArray(m.content))
      if (hasToolArray) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'tool message content must be a string' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }] })}\n\n`)
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: 200,
            completion_tokens: 20,
            cache_read_input_tokens: 1800,
            cache_creation_input_tokens: 100,
          },
        })}\n\n`,
      )
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  const port = (srv.address() as { port: number }).port

  const res = await openAiAdapter.chat(
    { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k' },
    {
      model: 'claude-sonnet-4-6',
      system: 'Static sys',
      messages: [
        { role: 'user', text: 'Inspect file' },
        { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'read_file', input: { path: 'x.ts' } }] },
        { role: 'tool', toolCallId: 'c1', name: 'read_file', output: 'ok', isError: false },
      ],
      tools: [],
      signal: new AbortController().signal,
    },
    { onText: () => undefined },
  )

  assert.equal(seen.length, 2)
  // Retry 1 kept system & user cache_control + stream_options while downgrading tool content to string
  assert.deepEqual(seen[1].stream_options, { include_usage: true })
  assert.deepEqual(seen[1].messages[0].content[0].cache_control, { type: 'ephemeral' })
  assert.deepEqual(seen[1].messages[1].content[0].cache_control, { type: 'ephemeral' })
  assert.equal(typeof seen[1].messages[3].content, 'string')
  // Normalized total inputTokens (200 + 1800 + 100 = 2100) + cache read & write tokens
  assert.deepEqual(res.usage, {
    inputTokens: 2100,
    outputTokens: 20,
    cacheReadTokens: 1800,
    cacheWriteTokens: 100,
  })
})

test('Anthropic adapter preserves cache_control when a proxy rejects thinking/output_config and separates systemDynamic', async (t) => {
  const seen: any[] = []
  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      seen.push(body)
      if (body.thinking || body.output_config) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Unsupported parameter: thinking' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({
          type: 'message_start',
          message: { usage: { input_tokens: 100, cache_read_input_tokens: 1900, cache_creation_input_tokens: 0 } },
        })}\n\n`,
      )
      res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'OK' } })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
      res.end()
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  const port = (srv.address() as { port: number }).port

  const result = await anthropicAdapter.chat(
    { baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k', anthropicDirect: true },
    {
      model: 'claude-sonnet-4-6',
      system: 'Stable core instructions',
      systemDynamic: 'Per-turn volatile directive',
      messages: [{ role: 'user', text: 'Hi' }],
      tools: [{ name: 'read_file', description: 'Read file', inputSchema: { type: 'object', properties: {} } }],
      effort: 'high',
      signal: new AbortController().signal,
    },
    { onText: () => undefined },
  )

  assert.equal(seen.length, 2)
  assert.ok(seen[0].thinking)
  // Second request dropped thinking ONLY, while preserving cache_control on system[0], tools[last], and user[0]!
  assert.equal(seen[1].thinking, undefined)
  assert.equal(seen[1].output_config, undefined)
  assert.equal(seen[1].system.length, 2)
  assert.deepEqual(seen[1].system[0].cache_control, { type: 'ephemeral' })
  assert.equal(seen[1].system[1].cache_control, undefined)
  assert.deepEqual(seen[1].tools[0].cache_control, { type: 'ephemeral' })
  assert.deepEqual(seen[1].messages[0].content[0].cache_control, { type: 'ephemeral' })
  assert.equal(result.usage?.cacheReadTokens, 1900)
})

test('retainToolImagesForCache evicts screenshots in quantized chunks so consecutive turns keep prefix invariance', () => {
  const buildFrames = (n: number): Message[] => {
    const msgs: Message[] = [{ role: 'user', text: 'Browse site' }]
    for (let i = 0; i < n; i++) {
      msgs.push({ role: 'assistant', text: '', toolCalls: [{ id: `t${i}`, name: 'browser_screenshot', input: {} }] })
      msgs.push({
        role: 'tool',
        toolCallId: `t${i}`,
        name: 'browser_screenshot',
        output: `frame ${i}`,
        isError: false,
        images: [makeShot(`f${i}`)],
      })
    }
    return msgs
  }

  const keptIds = (msgs: Message[]) =>
    msgs
      .filter((m): m is Extract<Message, { role: 'tool' }> => m.role === 'tool' && Boolean(m.images?.length))
      .map((m) => m.images![0]!.id)

  // Steps 1..5 keep all frames without evicting earlier frames
  assert.deepEqual(keptIds(retainToolImagesForCache(buildFrames(4))), ['f0', 'f1', 'f2', 'f3'])
  assert.deepEqual(keptIds(retainToolImagesForCache(buildFrames(5))), ['f0', 'f1', 'f2', 'f3', 'f4'])

  // Step 6 evicts batch [f0, f1, f2] once -> steps 6, 7, 8 share the exact same cutoff (f3)!
  assert.deepEqual(keptIds(retainToolImagesForCache(buildFrames(6))), ['f3', 'f4', 'f5'])
  assert.deepEqual(keptIds(retainToolImagesForCache(buildFrames(7))), ['f3', 'f4', 'f5', 'f6'])
  assert.deepEqual(keptIds(retainToolImagesForCache(buildFrames(8))), ['f3', 'f4', 'f5', 'f6', 'f7'])
  // Step 9 evicts next batch [f3, f4, f5]
  assert.deepEqual(keptIds(retainToolImagesForCache(buildFrames(9))), ['f6', 'f7', 'f8'])
})

test('AgentLoop keeps system prompt & prior turn prefix byte-identical when IDE cursor and memories change mid-conversation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-cache-inv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const memory = new MemoryStore(dir)
  await memory.load()
  await memory.save({ content: 'Initial durable preference', category: 'preference', scope: 'workspace', workspace: dir })

  let ideContext = '<ide_live_context ide="VS Code">\nActive file: app.ts (cursor L10:1)\n</ide_live_context>'
  const fakeIdeBridge = {
    formatLiveContextPrompt: () => ideContext,
    getStatus: () => ({ running: true, clients: [] }),
  } as unknown as IdeBridgeManager

  const requests: any[] = []
  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      requests.push(JSON.parse(raw))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Ack' }, finish_reason: 'stop' }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  const port = (srv.address() as { port: number }).port

  const provider: ProviderConfig = {
    id: 'mock',
    name: 'Mock',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    model: 'gpt-5.4',
    models: ['gpt-5.4'],
    hasKey: true,
  }
  const settingsObj: AppSettings = {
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
    ideAutoIncludeContext: true,
  }
  const fakeSettings = {
    activeProvider: () => provider,
    getProvider: (id: string) => (id === provider.id ? provider : undefined),
    listProviders: () => [provider],
    providerKey: async () => 'k',
    get: () => settingsObj,
    allowedRulesFor: () => [],
  } as unknown as SettingsStore

  const loop = new AgentLoop({
    settings: fakeSettings,
    mcp: { tools: () => [], resources: () => [], findTool: () => undefined } as unknown as McpManager,
    memory,
    ideBridge: fakeIdeBridge,
    emit: () => undefined,
    save: async () => undefined,
    systemPrompt,
  })

  const conv: Conversation = {
    id: 'conv_prefix_stable',
    title: 'Cache Test',
    workspace: dir,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }

  // Turn 1
  await loop.run(conv, 'First question')

  // Simulate background memory extraction + VS Code cursor moving before Turn 2!
  await memory.save({ content: 'Newly extracted mid-session memory', category: 'fact', scope: 'workspace', workspace: dir })
  ideContext = '<ide_live_context ide="VS Code">\nActive file: app.ts (cursor L99:12)\n</ide_live_context>'

  // Turn 2
  await loop.run(conv, 'Second question')

  // Turn 3 with unchanged IDE context
  await loop.run(conv, 'Third question')

  assert.equal(requests.length, 3)
  // System prompt MUST remain 100% byte-identical across all 3 turns (no IDE context, no mid-session memory drift!)
  assert.equal(requests[1].messages[0].content, requests[0].messages[0].content)
  assert.equal(requests[2].messages[0].content, requests[0].messages[0].content)
  assert.doesNotMatch(String(requests[0].messages[0].content), /<ide_live_context/)

  // Earlier user message (index 1) MUST remain byte-identical across Turn 1, Turn 2, Turn 3
  assert.equal(requests[1].messages[1].content, requests[0].messages[1].content)
  assert.equal(requests[2].messages[1].content, requests[0].messages[1].content)
  assert.match(String(requests[0].messages[1].content), /cursor L10:1/)

  // Turn 2 user message (index 3) receives the updated IDE context; Turn 3 deduplicates unchanged IDE context!
  assert.match(String(requests[1].messages[3].content), /cursor L99:12/)
  assert.doesNotMatch(String(requests[2].messages[5].content), /<ide_live_context/)
})

test('CLI cache hit rate uses total inputTokens denominator without double-counting cacheReadTokens', () => {
  const line = formatUsageLine(
    { inputTokens: 10_000, outputTokens: 200, cacheReadTokens: 9_000 },
    createPalette(false),
  )
  assert.ok(line)
  assert.match(line, /cache 9k \(90%\)/)
})
