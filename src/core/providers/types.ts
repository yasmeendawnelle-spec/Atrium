import type { ImageAttachment, Message, ReasoningEffort, ResponseTelemetry, ResponsesReasoning, ThinkingBlock, TokenUsage, ToolCall } from '../../shared/types.ts'

export interface ToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface ChatRequest {
  model: string
  system: string
  /** Optional volatile per-turn system instructions placed AFTER the cached static system prefix. */
  systemDynamic?: string
  messages: Message[]
  tools: ToolDef[]
  signal: AbortSignal
  maxTokens?: number
  effort?: ReasoningEffort
  cacheKey?: string
}

export interface RetryWaitInfo {
  attempt: number
  maxAttempts: number
  delayMs: number
  status?: number
  reason: string
}

export interface StreamHandlers {
  onText(delta: string): void
  onReasoning?(delta: string): void
  onRetryWait?(info: RetryWaitInfo): void
}

export interface ChatResult {
  text: string
  reasoning?: string
  /** Anthropic thinking blocks (and redacted_thinking), signatures/data included, for verbatim replay. */
  thinking?: ThinkingBlock[]
  /** OpenAI Responses API reasoning items, for verbatim stateless replay. */
  reasoningItems?: ResponsesReasoning[]
  toolCalls: ToolCall[]
  /** Tool calls whose arguments were not valid JSON, keyed by call id. */
  badArguments: Record<string, string>
  stopReason: string
  /** True when the SSE stream reached EOF without receiving a terminal completion marker or finish reason. */
  incompleteStream?: boolean
  /** Set when the model refused. The turn must end without running any tools. */
  refusal?: string
  usage?: TokenUsage
  telemetry?: ResponseTelemetry
}

export interface ProviderEndpoint {
  baseUrl: string
  apiKey: string
  /** First-party api.anthropic.com only. Third-party proxies reject Anthropic-only fields. */
  anthropicDirect?: boolean
  /** Optional extra request headers (e.g. official plugin unlock context). */
  extraHeaders?: Record<string, string>
}

export interface ProviderAdapter {
  chat(endpoint: ProviderEndpoint, req: ChatRequest, handlers: StreamHandlers): Promise<ChatResult>
  listModels(endpoint: ProviderEndpoint, signal?: AbortSignal): Promise<string[]>
}

export class ProviderError extends Error {
  readonly status?: number
  readonly retryAfterMs?: number
  constructor(message: string, status?: number, retryAfterMs?: number) {
    super(message)
    this.name = 'ProviderError'
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}

/** Parses Retry-After / rate-limit reset headers into a bounded retry delay in ms. */
export function parseRetryAfterMs(headers: Pick<Headers, 'get'>): number | undefined {
  const clamp = (ms: number): number | undefined => {
    if (!Number.isFinite(ms) || ms <= 0) return undefined
    return Math.max(250, Math.min(60_000, Math.round(ms)))
  }
  const rawMs = headers.get('retry-after-ms')
  if (rawMs) {
    const parsed = Number(rawMs.trim())
    if (Number.isFinite(parsed) && parsed > 0) return clamp(parsed)
  }
  const raw = headers.get('retry-after')
  if (raw) {
    const trimmed = raw.trim()
    const secs = Number(trimmed)
    if (Number.isFinite(secs) && secs > 0) return clamp(secs * 1000)
    const dateMs = Date.parse(trimmed)
    if (Number.isFinite(dateMs)) {
      const delta = dateMs - Date.now()
      if (delta > 0) return clamp(delta)
    }
  }
  const reset = headers.get('x-ratelimit-reset-requests') ?? headers.get('x-ratelimit-reset-tokens')
  if (reset) {
    const m = /^(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/i.exec(reset.trim())
    if (m && (m[1] || m[2] || m[3])) {
      const total = (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 1000 + Number(m[3] ?? 0)
      if (total > 0) return clamp(total)
    }
  }
  return undefined
}

/** Builds a readable error from a non-2xx HTTP response. */
export async function httpError(res: Response, label: string): Promise<ProviderError> {
  let detail = ''
  try {
    const text = await res.text()
    try {
      const json = JSON.parse(text) as { error?: { message?: string } | string; message?: string }
      detail =
        (typeof json.error === 'string' ? json.error : json.error?.message) || json.message || text.slice(0, 300)
    } catch {
      detail = text.slice(0, 300)
    }
  } catch {
    /* ignore */
  }
  const hint =
    res.status === 401 || res.status === 403
      ? 'The API key was rejected. Check the key in Settings > Models.'
      : res.status === 404
        ? 'The model or address was not found. Check the base URL and model name.'
        : res.status === 429
          ? 'The provider is rate limiting requests or your quota ran out. Wait a moment or check your plan.'
          : res.status >= 500
            ? 'The provider had a server error. Try again in a moment.'
            : ''
  const msg = [`${label} returned ${res.status}.`, hint, detail && `Details: ${detail}`].filter(Boolean).join(' ')
  const retryAfterMs = res.status === 429 || res.status === 503 ? parseRetryAfterMs(res.headers) : undefined
  return new ProviderError(msg, res.status, retryAfterMs)
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`
}

/** Formats a user message with turn context, parsed legacy documents, and original file references. */
export function formatUserMessagePrompt(m: Extract<Message, { role: 'user' }>): string {
  const turnCtx = m.turnContext?.trim()
  if (!turnCtx && !m.documents?.length && !m.files?.length) return m.text
  const docBlocks = (m.documents ?? []).map((doc) => {
    const attrs = [
      `name="${doc.name.replace(/"/g, "'")}"`,
      `kind="${doc.docKind}"`,
      ...(doc.path ? [`path="${doc.path.replace(/"/g, "'")}"`] : []),
      ...(doc.pageCount ? [`pages="${doc.pageCount}"`] : []),
      ...(doc.sheetCount ? [`sheets="${doc.sheetCount}"`] : []),
      ...(doc.slideCount ? [`slides="${doc.slideCount}"`] : []),
      ...(doc.truncated ? ['truncated="true"'] : []),
    ].join(' ')
    return `<attached_document ${attrs}>\n${doc.content}\n</attached_document>`
  })
  const fileBlocks = (m.files ?? []).map((file) => {
    const attrs = [
      `name="${file.name.replace(/"/g, "'")}"`,
      `path="${(file.relativePath ?? file.path).replace(/"/g, "'")}"`,
      ...(file.docKind ? [`kind="${file.docKind}"`] : []),
      ...(file.byteSize !== undefined ? [`bytes="${file.byteSize}"`] : []),
      ...(file.mimeType ? [`mime="${file.mimeType}"`] : []),
      ...(file.binary ? ['binary="true"'] : []),
    ].join(' ')
    return `<attached_file ${attrs} />`
  })
  return [turnCtx, ...docBlocks, ...fileBlocks, m.text.trim()].filter(Boolean).join('\n\n')
}

/** Extracts media type and base64 payload from an `ImageAttachment.dataUrl`. */
export function parseDataUrl(dataUrl: string): { mediaType: string; data: string } | null {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(dataUrl)
  if (!m?.[1] || !m[2]) return null
  return { mediaType: m[1], data: m[2] }
}

/**
 * Pairs every assistant tool call with a result. A turn that was stopped
 * mid-way leaves calls without results, which both APIs reject.
 */
export function repairHistory(messages: Message[]): Message[] {
  const out: Message[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!
    out.push(m)
    if (m.role !== 'assistant' || m.toolCalls.length === 0) continue
    const answered = new Set<string>()
    let j = i + 1
    while (j < messages.length && messages[j]!.role === 'tool') {
      answered.add((messages[j] as Extract<Message, { role: 'tool' }>).toolCallId)
      j++
    }
    // Copy the existing results, then add placeholders for the missing ones.
    for (let k = i + 1; k < j; k++) out.push(messages[k]!)
    for (const call of m.toolCalls) {
      if (!answered.has(call.id)) {
        out.push({ role: 'tool', toolCallId: call.id, name: call.name, output: 'Cancelled by the user.', isError: true })
      }
    }
    i = j - 1
  }
  return out
}

function isAutoLiveScreenshot(img: ImageAttachment): boolean {
  return (
    img.id.startsWith('desktop_') ||
    img.id.startsWith('skydive_') ||
    img.name.startsWith('live-screen-') ||
    img.name.startsWith('skydive-screen-')
  )
}

function stripAutoLiveImages(m: Extract<Message, { role: 'user' }>): Message {
  if (!m.images?.length) return m
  const kept = m.images.filter((img) => !isAutoLiveScreenshot(img))
  if (kept.length === m.images.length) return m
  if (kept.length === 0) {
    const { images: _dropped, ...rest } = m
    return rest
  }
  return { ...m, images: kept }
}

/**
 * Keeps only the most recent `keepCount` tool screenshots (and latest auto-captured Live
 * user screenshot) when preparing API requests or estimating tokens, while preserving
 * all manually attached user images.
 */
export function retainRecentToolImages(messages: Message[], keepCount = 3): Message[] {
  let remaining = Math.max(0, Math.floor(keepCount))
  const keepIndices = new Set<number>()
  let liveUserRemaining = 1
  const keepLiveUserIndices = new Set<number>()
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role === 'tool' && m.images && m.images.length > 0 && remaining > 0) {
      keepIndices.add(i)
      remaining--
    } else if (m.role === 'user' && liveUserRemaining > 0 && m.images?.some(isAutoLiveScreenshot)) {
      keepLiveUserIndices.add(i)
      liveUserRemaining--
    }
  }
  return messages.map((m, idx) => {
    if (m.role === 'tool' && m.images?.length && !keepIndices.has(idx)) {
      const { images: _dropped, ...rest } = m
      return rest
    }
    if (m.role === 'user' && m.images?.length && !keepLiveUserIndices.has(idx)) {
      return stripAutoLiveImages(m)
    }
    return m
  })
}

/**
 * Cache-friendly quantized tool-screenshot retention for API request serialization.
 * Instead of evicting 1 image on every single step (which mutates the early prefix and
 * busts 100% of prompt cache on every frame after `keepMin`), retains between `keepMin`
 * and `keepMin + batchStep - 1` screenshots and evicts only at fixed `batchStep` boundaries.
 * Also applies quantized eviction (keepMin=1, batchStep=2) to auto-captured Live desktop
 * user screenshots while leaving manually attached user images untouched.
 */
export function retainToolImagesForCache(messages: Message[], keepMin = 3, batchStep = 3): Message[] {
  const safeMin = Math.max(1, Math.floor(keepMin))
  const safeStep = Math.max(1, Math.floor(batchStep))
  const maxBeforeEvict = safeMin + safeStep - 1
  const toolImageMsgIndices: number[] = []
  const liveUserImageMsgIndices: number[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!
    if (m.role === 'tool' && m.images && m.images.length > 0) {
      toolImageMsgIndices.push(i)
    } else if (m.role === 'user' && m.images?.some(isAutoLiveScreenshot)) {
      liveUserImageMsgIndices.push(i)
    }
  }

  const dropToolSet = new Set<number>()
  if (toolImageMsgIndices.length > maxBeforeEvict) {
    const evictCount = Math.floor((toolImageMsgIndices.length - safeMin) / safeStep) * safeStep
    for (let i = 0; i < evictCount; i++) dropToolSet.add(toolImageMsgIndices[i]!)
  }

  const liveKeepMin = 1
  const liveBatchStep = 2
  const dropLiveUserSet = new Set<number>()
  if (liveUserImageMsgIndices.length > liveKeepMin + liveBatchStep - 1) {
    const evictLive = Math.floor((liveUserImageMsgIndices.length - liveKeepMin) / liveBatchStep) * liveBatchStep
    for (let i = 0; i < evictLive; i++) dropLiveUserSet.add(liveUserImageMsgIndices[i]!)
  }

  if (dropToolSet.size === 0 && dropLiveUserSet.size === 0) return messages
  return messages.map((m, idx) => {
    if (m.role === 'tool' && dropToolSet.has(idx)) {
      const { images: _dropped, ...rest } = m
      return rest
    }
    if (m.role === 'user' && dropLiveUserSet.has(idx)) {
      return stripAutoLiveImages(m)
    }
    return m
  })
}
