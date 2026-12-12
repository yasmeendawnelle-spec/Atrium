import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createPalette, createRenderer, formatUsageLine } from '../src/cli/render.ts'
import { AgentLoop } from '../src/core/agent.ts'
import { computeConversationUsage } from '../src/core/chats.ts'
import type { IdeBridgeManager } from '../src/core/ideBridge.ts'
import type { McpManager } from '../src/core/mcp/manager.ts'
import { MemoryStore } from '../src/core/memory.ts'
import { systemPrompt } from '../src/core/prompt.ts'
import { anthropicAdapter } from '../src/core/providers/anthropic.ts'
import { buildOpenAiBody, isClaudeModel, openAiAdapter, supportsOpenAiPromptCacheKey } from '../src/core/providers/openai.ts'
import { retainToolImagesForCache } from '../src/core/providers/types.ts'
import type { SettingsStore } from '../src/core/settings.ts'
import { computeContextBreakdown } from '../src/renderer/src/lib/contextUsage.ts'
import type { AppSettings, Conversation, ImageAttachment, Message, ProviderConfig } from '../src/shared/types.ts'
import { aggregateTurnUsage } from '../src/shared/usage.ts'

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
    { inputTokens: 10_000, outputTokens: 200, cacheReadTokens: 9_000, cacheWriteTokens: 500 },
    createPalette(false),
    undefined,
    3,
    undefined,
    4,
  )
  assert.ok(line)
  assert.match(line, /4 calls/)
  assert.match(line, /3 tools/)
  assert.match(line, /cache 9k \(90%\)/)
  assert.match(line, /write 500/)
})

test('aggregateTurnUsage sums multi-step tool calls + subagent usage while keeping context window on last parent call', () => {
  const messages: Message[] = [
    { role: 'user', text: 'Turn 1' },
    {
      role: 'assistant',
      text: 'Done 1',
      toolCalls: [],
      workScene: 'code',
      usage: { inputTokens: 2000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 1500 },
      telemetry: { durationMs: 800, ttftMs: 250, tokensPerSec: 120 },
    },
    { role: 'user', text: 'Turn 2 multi-step' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [{ id: 'c1', name: 'run_subagent', input: { role: 'explorer', task: 'inspect' } }],
      workScene: 'code',
      usage: { inputTokens: 10_000, outputTokens: 200, cacheReadTokens: 8_000 },
      telemetry: { durationMs: 1200, ttftMs: 300, tokensPerSec: 100 },
    },
    {
      role: 'tool',
      toolCallId: 'c1',
      name: 'run_subagent',
      output: 'Explorer summary',
      isError: false,
      subagentUsage: { inputTokens: 6_000, outputTokens: 400, cacheReadTokens: 4_000, cacheWriteTokens: 500 },
      subagentCalls: 2,
    },
    {
      role: 'assistant',
      text: 'Final answer for turn 2',
      toolCalls: [],
      workScene: 'code',
      usage: { inputTokens: 12_000, outputTokens: 300, cacheReadTokens: 11_000 },
      telemetry: { durationMs: 1500, ttftMs: 200, tokensPerSec: 150 },
    },
  ]

  // Turn 2 ends at index 5 and MUST NOT include Turn 1 (index 1).
  const turn2 = aggregateTurnUsage(messages, 5)
  assert.ok(turn2)
  assert.equal(turn2.inputTokens, 28_000)
  assert.equal(turn2.outputTokens, 900)
  assert.equal(turn2.cacheReadTokens, 23_000)
  assert.equal(turn2.cacheWriteTokens, 500)
  assert.equal(turn2.uncachedInputTokens, 4_500)
  assert.equal(turn2.cacheHitRate, Math.round((23_000 / 28_000) * 100))
  assert.equal(turn2.modelCalls, 2)
  assert.equal(turn2.subagentCalls, 2)
  assert.equal(turn2.subagentInputTokens, 6_000)
  assert.equal(turn2.subagentOutputTokens, 400)
  assert.equal(turn2.totalDurationMs, 2700)

  // Conversation total usage includes BOTH parent turns AND subagent tokens.
  const conv: Conversation = {
    id: 'c_turn_agg',
    title: 'Turn agg',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages,
  }
  const convTotals = computeConversationUsage(conv)
  assert.equal(convTotals.inputTokens, 30_000)
  assert.equal(convTotals.outputTokens, 1_000)
  assert.equal(convTotals.cacheReadTokens, 23_000)
  assert.equal(convTotals.cacheWriteTokens, 2_000)

  // Context window indicator STILL uses last parent API call (12,000 + 300 = 12,300), NOT cumulative 30,000!
  const ctx = computeContextBreakdown({ conversation: conv, model: 'gpt-5.4' })
  assert.equal(ctx.totalTokens, 12_300)
  assert.equal(ctx.cacheReadTokens, 11_000)
})

test('CLI renderer accumulates all model and subagent calls across a turn instead of keeping only the last call', () => {
  const stdout = new PassThrough()
  const stderr = new PassThrough() as PassThrough & { isTTY?: boolean }
  stderr.isTTY = true
  let errOut = ''
  stderr.on('data', (chunk) => {
    errOut += chunk.toString('utf8')
  })

  const renderer = createRenderer({ color: false, stdout, stderr, showUsageTelemetry: true })
  renderer.onEvent({ type: 'turn_start', conversationId: 'c1' })
  renderer.onEvent({
    type: 'message_saved',
    conversationId: 'c1',
    message: {
      role: 'assistant',
      text: '',
      toolCalls: [{ id: 't1', name: 'run_subagent', input: {} }],
      usage: { inputTokens: 10_000, outputTokens: 200, cacheReadTokens: 8_000 },
    },
  })
  renderer.onEvent({
    type: 'message_saved',
    conversationId: 'c1',
    message: {
      role: 'tool',
      toolCallId: 't1',
      name: 'run_subagent',
      output: 'ok',
      isError: false,
      subagentUsage: { inputTokens: 5_000, outputTokens: 300, cacheReadTokens: 4_000 },
      subagentCalls: 2,
    },
  })
  renderer.onEvent({
    type: 'message_saved',
    conversationId: 'c1',
    message: {
      role: 'assistant',
      text: 'All set',
      toolCalls: [],
      usage: { inputTokens: 15_000, outputTokens: 500, cacheReadTokens: 12_000 },
    },
  })
  renderer.onEvent({ type: 'turn_end', conversationId: 'c1', reason: 'done' })

  assert.match(errOut, /4 calls/)
  assert.match(errOut, /in 30k/)
  assert.match(errOut, /out 1k/)
  assert.match(errOut, /cache 24k \(80%\)/)
})

test('OpenAI adapter normalizes Anthropic-over-OpenAI first-turn cache_creation_input_tokens without double-counting', async () => {
  let reqIdx = 0
  const srv = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      reqIdx++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      // Call 1: proxy sends uncached-only prompt_tokens (50) + cache_creation_input_tokens (5000) -> total = 5050.
      // Call 2: gateway already includes cache_creation_input_tokens inside prompt_tokens (5050) -> stays 5050.
      const usagePayload =
        reqIdx === 1
          ? { prompt_tokens: 50, completion_tokens: 20, cache_creation_input_tokens: 5000 }
          : { prompt_tokens: 5050, completion_tokens: 20, cache_creation_input_tokens: 5000 }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [], usage: usagePayload })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  try {
    const endpoint = { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test' }
    const r1 = await openAiAdapter.chat(
      endpoint,
      { model: 'claude-sonnet-4-6', system: 'sys', messages: [{ role: 'user', text: 'hi' }], tools: [], signal: new AbortController().signal },
      { onText: () => undefined },
    )
    const r2 = await openAiAdapter.chat(
      endpoint,
      { model: 'claude-sonnet-4-6', system: 'sys', messages: [{ role: 'user', text: 'hi' }], tools: [], signal: new AbortController().signal },
      { onText: () => undefined },
    )
    assert.equal(r1.usage?.inputTokens, 5050)
    assert.equal(r1.usage?.cacheWriteTokens, 5000)
    assert.equal(r2.usage?.inputTokens, 5050)
    assert.equal(r2.usage?.cacheWriteTokens, 5000)
  } finally {
    srv.closeAllConnections?.()
    srv.close()
  }
})

test('AgentLoop records subagentUsage on run_subagent tool messages without double-counting forked parent history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-sub-usage-'))
  let callNum = 0
  const srv = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      callNum++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (callNum === 1) {
        // Turn 1: baseline assistant reply (2000 in / 100 out)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Turn 1 answer' }, finish_reason: 'stop' }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 2000, completion_tokens: 100 } })}\n\n`)
      } else if (callNum === 2) {
        // Turn 2 parent call 1: invokes forked explorer subagent
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_sub_1',
                      type: 'function',
                      function: {
                        name: 'run_subagent',
                        arguments: JSON.stringify({ role: 'explorer', fork: true, task: 'Check context' }),
                      },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
        )
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
        res.write(
          `data: ${JSON.stringify({
            choices: [],
            usage: { prompt_tokens: 3000, completion_tokens: 80, prompt_tokens_details: { cached_tokens: 2000 } },
          })}\n\n`,
        )
      } else if (callNum === 3) {
        // Subagent child call (forked from Turn 1)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Subagent found OK' }, finish_reason: 'stop' }] })}\n\n`)
        res.write(
          `data: ${JSON.stringify({
            choices: [],
            usage: { prompt_tokens: 4000, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 3000 } },
          })}\n\n`,
        )
      } else {
        // Turn 2 parent final call
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Turn 2 final' }, finish_reason: 'stop' }] })}\n\n`)
        res.write(
          `data: ${JSON.stringify({
            choices: [],
            usage: { prompt_tokens: 5000, completion_tokens: 150, prompt_tokens_details: { cached_tokens: 4000 } },
          })}\n\n`,
        )
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  try {
    const provider: ProviderConfig = {
      id: 'prov_sub_usage',
      name: 'Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'gpt-5.4',
      hasKey: true,
    }
    const appSettings: AppSettings = {
      locale: 'en',
      theme: 'system',
      onboarded: true,
      proxyMode: 'none',
      agentMode: 'bypass',
      webEnabled: false,
      memoryEnabled: false,
      computerUseEnabled: false,
    }
    const settings = {
      get: () => appSettings,
      activeProvider: () => provider,
      getProvider: () => provider,
      listProviders: () => [provider],
      providerKey: async () => 'test-key',
      allowedRulesFor: () => [],
      addAllowedRule: async () => undefined,
    } as unknown as SettingsStore
    const mcp = { tools: () => [], findTool: () => undefined, resources: () => [] } as unknown as McpManager
    const loop = new AgentLoop({
      settings,
      mcp,
      emit: () => undefined,
      save: async () => undefined,
      systemPrompt,
      enableAutoTitle: false,
    })
    const conv: Conversation = {
      id: 'chat_sub_usage',
      title: 'Subagent usage test',
      workspace: dir,
      providerId: provider.id,
      model: provider.model,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    }
    await loop.run(conv, 'First question')
    await loop.run(conv, 'Delegate to forked subagent')

    const toolMsg = conv.messages.find((m): m is Extract<Message, { role: 'tool' }> => m.role === 'tool' && m.name === 'run_subagent')
    assert.ok(toolMsg)
    // Forked Turn 1 (2000 in) MUST NOT be double-counted into subagentUsage!
    assert.deepEqual(toolMsg.subagentUsage, {
      inputTokens: 4000,
      outputTokens: 120,
      cacheReadTokens: 3000,
    })
    assert.equal(toolMsg.subagentCalls, 1)

    const turn2 = aggregateTurnUsage(conv.messages, conv.messages.length - 1)
    assert.ok(turn2)
    assert.equal(turn2.inputTokens, 12_000) // 3000 + 4000 (subagent) + 5000
    assert.equal(turn2.outputTokens, 350) // 80 + 120 + 150
    assert.equal(turn2.cacheReadTokens, 9_000) // 2000 + 3000 + 4000
    assert.equal(turn2.cacheHitRate, 75)
    assert.equal(turn2.modelCalls, 2)
    assert.equal(turn2.subagentCalls, 1)
  } finally {
    srv.closeAllConnections?.()
    srv.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }).catch(() => undefined)
  }
})
