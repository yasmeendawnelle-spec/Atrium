// OpenAI Chat Completions adapter. Also serves DeepSeek, GLM, Qwen, Kimi,
// OpenRouter, Ollama and other OpenAI-compatible endpoints.
import type { ImageAttachment, Message, TokenUsage, ToolCall } from '../../shared/types.ts'
import { supportsDeepSeekThinking } from '../../shared/thinking.ts'
import { netFetch } from '../net.ts'
import { readSse } from './sse.ts'
import {
  formatUserMessagePrompt,
  httpError,
  joinUrl,
  ProviderError,
  repairHistory,
  retainToolImagesForCache,
  type ChatRequest,
  type ChatResult,
  type ProviderAdapter,
  type ProviderEndpoint,
  type StreamHandlers,
} from './types.ts'

// Granular per-host/model fallback caches so rejecting one optional parameter never disables prompt caching or usage telemetry.
const plainFallbackHosts = new Set<string>()
const noCacheControlHosts = new Set<string>()
const noToolArrayCacheHosts = new Set<string>()
const noCacheKeyHosts = new Set<string>()

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host.toLowerCase()
  } catch {
    return baseUrl.toLowerCase()
  }
}

export function isClaudeModel(model: string): boolean {
  const m = model.trim().toLowerCase()
  return m.includes('claude') || m.includes('sonnet') || m.includes('opus') || m.includes('haiku') || m.includes('fable')
}

function isLocalOllamaHost(baseUrl: string): boolean {
  const host = hostOf(baseUrl)
  return host.includes(':11434') || host.includes('ollama')
}

export function supportsOpenAiPromptCacheKey(baseUrl: string, model: string): boolean {
  if (isLocalOllamaHost(baseUrl)) return false
  const m = model.trim().toLowerCase()
  return m.startsWith('gpt-') || /^o[134](?:-|$)/.test(m) || m.includes('codex') || m.includes('chatgpt')
}

export function supportsOpenAiClaudeCacheControl(baseUrl: string, model: string): boolean {
  if (isLocalOllamaHost(baseUrl)) return false
  return isClaudeModel(model)
}

export interface OpenAiRichCapabilities {
  streamOptions?: boolean
  thinking?: boolean
  promptCacheKey?: boolean
  claudeCacheControl?: boolean
  claudeToolArrayCache?: boolean
}

export function buildOpenAiBody(
  endpoint: ProviderEndpoint,
  req: ChatRequest,
  rich: boolean,
  caps?: OpenAiRichCapabilities,
): Record<string, unknown> {
  const allowCacheControl = rich && (caps?.claudeCacheControl ?? supportsOpenAiClaudeCacheControl(endpoint.baseUrl, req.model))
  const allowToolArrayCache = allowCacheControl && (caps?.claudeToolArrayCache ?? true)
  const allowPromptCacheKey =
    rich &&
    Boolean(req.cacheKey) &&
    (caps?.promptCacheKey ?? supportsOpenAiPromptCacheKey(endpoint.baseUrl, req.model))
  const allowStreamOptions = rich && (caps?.streamOptions ?? true)
  const allowThinking = rich && (caps?.thinking ?? true)

  const body: Record<string, unknown> = {
    model: req.model,
    messages: toOpenAiMessages(req.system, req.messages, {
      systemDynamic: req.systemDynamic,
      cacheControl: allowCacheControl,
      cacheToolMessages: allowToolArrayCache,
    }),
    stream: true,
  }
  if (req.maxTokens) body.max_tokens = req.maxTokens
  if (req.tools.length) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }))
  }
  if (!rich) return body
  if (allowStreamOptions) {
    body.stream_options = { include_usage: true }
  }
  if (allowPromptCacheKey && req.cacheKey) {
    body.prompt_cache_key = req.cacheKey
  }
  if (
    allowThinking &&
    supportsDeepSeekThinking(endpoint.baseUrl, req.model) &&
    (req.effort === 'medium' || req.effort === 'high' || req.effort === 'xhigh' || req.effort === 'max')
  ) {
    body.thinking = { type: 'enabled' }
  }
  return body
}

function parseUsageChunk(raw: Record<string, any>, prev?: TokenUsage): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return prev
  const cacheHit =
    typeof raw.prompt_cache_hit_tokens === 'number'
      ? raw.prompt_cache_hit_tokens
      : typeof raw.prompt_tokens_details?.cached_tokens === 'number'
        ? raw.prompt_tokens_details.cached_tokens
        : typeof raw.cache_read_input_tokens === 'number'
          ? raw.cache_read_input_tokens
          : prev?.cacheReadTokens
  const cacheWrite =
    typeof raw.cache_creation_input_tokens === 'number'
      ? raw.cache_creation_input_tokens
      : typeof raw.prompt_tokens_details?.cache_creation_tokens === 'number'
        ? raw.prompt_tokens_details.cache_creation_tokens
        : prev?.cacheWriteTokens
  let inputTokens = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : (prev?.inputTokens ?? 0)
  // Some Anthropic-over-OpenAI proxies report only uncached tokens in `prompt_tokens` alongside
  // `cache_read_input_tokens` / `cache_creation_input_tokens`; ensure `inputTokens` is total input.
  const rawCacheRead = typeof raw.cache_read_input_tokens === 'number' ? raw.cache_read_input_tokens : 0
  const rawCacheCreate = typeof raw.cache_creation_input_tokens === 'number' ? raw.cache_creation_input_tokens : 0
  if (
    (rawCacheRead > 0 || rawCacheCreate > 0) &&
    typeof raw.prompt_tokens_details?.cached_tokens !== 'number' &&
    typeof raw.prompt_cache_hit_tokens !== 'number' &&
    inputTokens < rawCacheRead + rawCacheCreate
  ) {
    inputTokens = inputTokens + rawCacheRead + rawCacheCreate
  }
  return {
    inputTokens,
    outputTokens: typeof raw.completion_tokens === 'number' ? raw.completion_tokens : (prev?.outputTokens ?? 0),
    ...(cacheHit !== undefined && cacheHit > 0 ? { cacheReadTokens: cacheHit } : {}),
    ...(cacheWrite !== undefined && cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
  }
}

type CacheControl = { type: 'ephemeral' }

type TextPart = { type: 'text'; text: string; cache_control?: CacheControl }

type UserContentPart =
  | TextPart
  | { type: 'image_url'; image_url: { url: string }; cache_control?: CacheControl }

type WireMessage =
  | { role: 'system' | 'user'; content: string | UserContentPart[] }
  | {
      role: 'assistant'
      content: string | null
      tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
      reasoning_content?: string
    }
  | { role: 'tool'; tool_call_id: string; content: string | TextPart[] }

const CONTEXT_OVERFLOW_RE =
  /context[_ ]?length|maximum context|too many tokens|token limit|prompt is too long|exceeds.*(?:context|limit)|input length.*exceeds|reduce the length/i

function headers(endpoint: ProviderEndpoint): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' }
  if (endpoint.extraHeaders) {
    for (const [rawKey, rawVal] of Object.entries(endpoint.extraHeaders)) {
      const k = rawKey.trim()
      if (!k || !rawVal) continue
      const lower = k.toLowerCase()
      if (lower === 'content-type') continue
      if (lower === 'authorization' && endpoint.apiKey) continue
      h[k] = rawVal
    }
  }
  if (endpoint.apiKey) h.authorization = `Bearer ${endpoint.apiKey}`
  return h
}

function attachOpenAiCacheControl(msg: WireMessage): void {
  if (msg.role === 'assistant') return
  if (typeof msg.content === 'string') {
    const text = msg.content || ' '
    msg.content = [{ type: 'text', text, cache_control: { type: 'ephemeral' } }]
    return
  }
  if (Array.isArray(msg.content) && msg.content.length > 0) {
    const last = msg.content[msg.content.length - 1]
    if (last) last.cache_control = { type: 'ephemeral' }
  }
}

export function toOpenAiMessages(
  system: string,
  messages: Message[],
  opts?: { systemDynamic?: string; cacheControl?: boolean; cacheToolMessages?: boolean },
): WireMessage[] {
  const dynamicSys = opts?.systemDynamic?.trim() || ''
  const sysMsg: WireMessage = opts?.cacheControl
    ? {
        role: 'system',
        content: [
          { type: 'text' as const, text: system, cache_control: { type: 'ephemeral' as const } },
          ...(dynamicSys ? [{ type: 'text' as const, text: dynamicSys }] : []),
        ],
      }
    : {
        role: 'system',
        content: dynamicSys ? [system, dynamicSys].filter(Boolean).join('\n\n') : system,
      }
  const out: WireMessage[] = [sysMsg]
  let pendingToolImages: ImageAttachment[] = []
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return
    const parts: UserContentPart[] = [
      { type: 'text', text: '[Screenshot(s) captured by the tool call(s) above]' },
      ...pendingToolImages.map((img): UserContentPart => ({ type: 'image_url', image_url: { url: img.dataUrl } })),
    ]
    out.push({ role: 'user', content: parts })
    pendingToolImages = []
  }

  for (const m of retainToolImagesForCache(repairHistory(messages))) {
    if (m.role !== 'tool') flushToolImages()
    if (m.role === 'user') {
      const promptText = formatUserMessagePrompt(m)
      if (m.images?.length) {
        const parts: UserContentPart[] = []
        if (promptText) parts.push({ type: 'text', text: promptText })
        for (const img of m.images) parts.push({ type: 'image_url', image_url: { url: img.dataUrl } })
        out.push({ role: 'user', content: parts })
      } else {
        out.push({ role: 'user', content: promptText })
      }
    } else if (m.role === 'assistant') {
      const msg: WireMessage = { role: 'assistant', content: m.text || null }
      if (m.toolCalls.length) {
        msg.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
        }))
        // Thinking models (DeepSeek, Kimi) need their reasoning echoed back
        // while a tool-call chain is in progress.
        if (m.reasoning) msg.reasoning_content = m.reasoning
      }
      out.push(msg)
    } else {
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.output || '(empty)' })
      if (m.images?.length) pendingToolImages.push(...m.images)
    }
  }
  flushToolImages()

  if (opts?.cacheControl) {
    // Place rolling cache checkpoints on the last 2 non-assistant turn tails (1 system + 2 turns = 3 <= 4 max).
    const allowTool = opts.cacheToolMessages !== false
    const anchors: WireMessage[] = []
    for (let i = 1; i < out.length; i++) {
      const cur = out[i]!
      const next = out[i + 1]
      const isTurnTail = !next || next.role === 'assistant'
      if (cur.role === 'user' && isTurnTail) {
        anchors.push(cur)
      } else if (allowTool && cur.role === 'tool' && isTurnTail) {
        anchors.push(cur)
      } else if (!allowTool && cur.role === 'user') {
        anchors.push(cur)
      }
    }
    for (const anchor of anchors.slice(-2)) {
      attachOpenAiCacheControl(anchor)
    }
  }

  return out
}

interface PartialCall {
  id: string
  name: string
  args: string
}

function extractDeltaContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const part of content) {
    if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
      out += (part as { text: string }).text
    }
  }
  return out
}

export const openAiAdapter: ProviderAdapter = {
  async chat(endpoint: ProviderEndpoint, req: ChatRequest, handlers: StreamHandlers): Promise<ChatResult> {
    const url = joinUrl(endpoint.baseUrl, 'chat/completions')
    const host = hostOf(endpoint.baseUrl)
    const hostModelKey = `${host}::${req.model.trim().toLowerCase()}`
    const rich = !plainFallbackHosts.has(hostModelKey)

    const currentCaps = (): OpenAiRichCapabilities => ({
      streamOptions: rich,
      thinking: rich,
      promptCacheKey:
        rich && Boolean(req.cacheKey) && supportsOpenAiPromptCacheKey(endpoint.baseUrl, req.model) && !noCacheKeyHosts.has(hostModelKey),
      claudeCacheControl: rich && supportsOpenAiClaudeCacheControl(endpoint.baseUrl, req.model) && !noCacheControlHosts.has(hostModelKey),
      claudeToolArrayCache:
        rich &&
        supportsOpenAiClaudeCacheControl(endpoint.baseUrl, req.model) &&
        !noCacheControlHosts.has(hostModelKey) &&
        !noToolArrayCacheHosts.has(hostModelKey),
    })

    const send = (withRich: boolean, caps?: OpenAiRichCapabilities) =>
      netFetch(url, {
        method: 'POST',
        headers: headers(endpoint),
        body: JSON.stringify(buildOpenAiBody(endpoint, req, withRich, caps)),
        signal: req.signal,
      })

    let caps = currentCaps()
    let res = await send(rich, caps)
    if (rich && (res.status === 400 || res.status === 422)) {
      const errPreview = await res.clone().text().catch(() => '')
      const isOverflow = CONTEXT_OVERFLOW_RE.test(errPreview)
      if (!isOverflow) {
        // Staged downgrade: drop optional cache fields one at a time before falling back to plain body.
        if (caps.claudeToolArrayCache && req.messages.some((m) => m.role === 'tool')) {
          caps = { ...caps, claudeToolArrayCache: false }
          res = await send(true, caps)
          if (res.ok) {
            if (noToolArrayCacheHosts.size > 200) noToolArrayCacheHosts.clear()
            noToolArrayCacheHosts.add(hostModelKey)
          }
        }
        if ((res.status === 400 || res.status === 422) && caps.claudeCacheControl) {
          caps = { ...caps, claudeCacheControl: false, claudeToolArrayCache: false }
          res = await send(true, caps)
          if (res.ok) {
            if (noCacheControlHosts.size > 200) noCacheControlHosts.clear()
            noCacheControlHosts.add(hostModelKey)
          }
        }
        if ((res.status === 400 || res.status === 422) && caps.promptCacheKey) {
          caps = { ...caps, promptCacheKey: false }
          res = await send(true, caps)
          if (res.ok) {
            if (noCacheKeyHosts.size > 200) noCacheKeyHosts.clear()
            noCacheKeyHosts.add(hostModelKey)
          }
        }
        if (res.status === 400 || res.status === 422) {
          const retryErr = await res.clone().text().catch(() => '')
          if (!CONTEXT_OVERFLOW_RE.test(retryErr)) {
            res = await send(false)
            if (res.ok) {
              if (plainFallbackHosts.size > 200) plainFallbackHosts.clear()
              plainFallbackHosts.add(hostModelKey)
            }
          }
        }
      }
    }
    if (!res.ok || !res.body) throw await httpError(res, 'The model API')

    // Some OpenAI-compatible gateways ignore `stream: true` and return a complete JSON response.
    if (res.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      const data = (await res.json()) as Record<string, any>
      if (data.error) throw new ProviderError(`The model API reported an error: ${data.error.message ?? JSON.stringify(data.error)}`)
      const usage = data.usage ? parseUsageChunk(data.usage) : undefined
      const choice = data.choices?.[0]
      const msg = choice?.message ?? {}
      const r = msg.reasoning_content ?? msg.reasoning
      const reasoning = typeof r === 'string' && r ? r : undefined
      if (reasoning) handlers.onReasoning?.(reasoning)
      const text = extractDeltaContent(msg.content)
      if (text) handlers.onText(text)
      const toolCalls: ToolCall[] = []
      const badArguments: Record<string, string> = {}
      if (Array.isArray(msg.tool_calls)) {
        for (const [index, tc] of msg.tool_calls.entries()) {
          const name = String(tc.function?.name ?? '')
          if (!name) continue
          const id = String(tc.id || `call_${index}_${Date.now().toString(36)}`)
          const rawArgs =
            typeof tc.function?.arguments === 'string'
              ? tc.function.arguments
              : tc.function?.arguments && typeof tc.function.arguments === 'object'
                ? JSON.stringify(tc.function.arguments)
                : ''
          let input: Record<string, unknown> = {}
          if (rawArgs.trim()) {
            try {
              const parsed = JSON.parse(rawArgs)
              input = parsed && typeof parsed === 'object' ? parsed : {}
            } catch {
              badArguments[id] = rawArgs
            }
          }
          toolCalls.push({ id, name, input })
        }
      }
      return {
        text,
        reasoning,
        toolCalls,
        badArguments,
        stopReason: String(choice?.finish_reason ?? 'stop'),
        usage,
      }
    }

    let text = ''
    let reasoning = ''
    let stopReason = 'stop'
    let sawTerminal = false
    let usage: TokenUsage | undefined
    const calls = new Map<number, PartialCall>()

    for await (const evt of readSse(res.body, req.signal)) {
      if (evt.data === '[DONE]') {
        sawTerminal = true
        break
      }
      let data: Record<string, any>
      try {
        data = JSON.parse(evt.data)
      } catch {
        continue
      }
      if (data.error) throw new ProviderError(`The model API reported an error: ${data.error.message ?? evt.data}`)
      // OpenAI & DeepSeek place `usage` in a trailing chunk where `choices` is empty.
      if (data.usage) usage = parseUsageChunk(data.usage, usage)
      const choice = data.choices?.[0]
      if (!choice) continue
      const delta = choice.delta ?? {}
      const contentText = extractDeltaContent(delta.content)
      if (contentText) {
        text += contentText
        handlers.onText(contentText)
      }
      const r = delta.reasoning_content ?? delta.reasoning
      if (typeof r === 'string' && r) {
        reasoning += r
        handlers.onReasoning?.(r)
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const [pos, tc] of delta.tool_calls.entries()) {
          // Some compatible servers omit `index`; fall back to position.
          const index = typeof tc.index === 'number' ? tc.index : pos
          const cur = calls.get(index) ?? { id: '', name: '', args: '' }
          if (tc.id) cur.id = tc.id
          if (tc.function?.name) cur.name += tc.function.name
          if (typeof tc.function?.arguments === 'string') cur.args += tc.function.arguments
          else if (tc.function?.arguments && typeof tc.function.arguments === 'object')
            cur.args = JSON.stringify(tc.function.arguments)
          calls.set(index, cur)
        }
      }
      if (choice.finish_reason) {
        stopReason = choice.finish_reason
        sawTerminal = true
      }
    }

    if (req.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    if (!sawTerminal) {
      return {
        text,
        reasoning: reasoning || undefined,
        toolCalls: [],
        badArguments: {},
        stopReason: 'incomplete_stream',
        incompleteStream: true,
        usage,
      }
    }

    const toolCalls: ToolCall[] = []
    const badArguments: Record<string, string> = {}
    for (const [index, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      if (!c.name) continue
      const id = c.id || `call_${index}_${Date.now().toString(36)}`
      let input: Record<string, unknown> = {}
      if (c.args.trim()) {
        try {
          const parsed = JSON.parse(c.args)
          input = parsed && typeof parsed === 'object' ? parsed : {}
        } catch {
          badArguments[id] = c.args
        }
      }
      toolCalls.push({ id, name: c.name, input })
    }
    return { text, reasoning: reasoning || undefined, toolCalls, badArguments, stopReason, usage }
  },

  async listModels(endpoint: ProviderEndpoint, signal?: AbortSignal): Promise<string[]> {
    const res = await netFetch(joinUrl(endpoint.baseUrl, 'models'), { headers: headers(endpoint), signal })
    if (!res.ok) throw await httpError(res, 'The model list')
    const json = (await res.json()) as { data?: { id: string }[]; models?: { name: string }[] }
    if (Array.isArray(json.data)) return json.data.map((m) => m.id).filter(Boolean)
    if (Array.isArray(json.models)) return json.models.map((m) => m.name).filter(Boolean)
    return []
  },
}
