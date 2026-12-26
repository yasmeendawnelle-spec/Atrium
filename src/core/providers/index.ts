// Picks the adapter for a provider and runs a connection test.
import type { PluginFeatureId, Protocol, ProviderDraft } from '../../shared/types.ts'
import { isRelayPulseBaseUrl, isUnfilteredDeepseekModel, UNFILTERED_DEEPSEEK_GROUP_ID } from '../../shared/relaypulse.ts'
import { describeNetworkError } from '../net.ts'
import { anthropicAdapter } from './anthropic.ts'
import { openAiAdapter } from './openai.ts'
import { responsesAdapter } from './responses.ts'
import { ProviderError, type ChatRequest, type ChatResult, type ProviderEndpoint, type StreamHandlers } from './types.ts'

let pluginFeatureChecker: ((feature: PluginFeatureId) => boolean) | null = null

/** Registers the active runtime's PluginManager feature checker so all model call sites attach required plugin headers. */
export function bindPluginFeatureChecker(checker: ((feature: PluginFeatureId) => boolean) | null): void {
  pluginFeatureChecker = checker
}

export function adapterFor(protocol: Protocol) {
  if (protocol === 'anthropic') return anthropicAdapter
  if (protocol === 'responses') return responsesAdapter
  return openAiAdapter
}

export interface EndpointOptions {
  model?: string
  /** Explicit override for isolated runtimes/tests; falls back to the bound PluginManager checker when omitted. */
  unfilteredDeepseekEnabled?: boolean
}

export function endpointFor(
  draft: { protocol: Protocol; baseUrl: string; presetId?: string; managedBy?: string; model?: string },
  apiKey: string,
  opts?: EndpointOptions,
): ProviderEndpoint {
  const ep: ProviderEndpoint = {
    baseUrl: draft.baseUrl,
    apiKey,
    anthropicDirect: draft.protocol === 'anthropic',
  }
  const targetModel = opts?.model ?? draft.model
  const isAtriumCloud =
    draft.managedBy === 'relaypulse' ||
    (draft.managedBy === undefined && isRelayPulseBaseUrl(draft.baseUrl))
  const unfilteredEnabled =
    opts?.unfilteredDeepseekEnabled !== undefined
      ? opts.unfilteredDeepseekEnabled
      : Boolean(pluginFeatureChecker?.('deepseek-unfiltered'))
  if (isAtriumCloud && isUnfilteredDeepseekModel(targetModel) && unfilteredEnabled) {
    ep.extraHeaders = {
      'x-atrium-plugin-unlock': UNFILTERED_DEEPSEEK_GROUP_ID,
    }
  }
  return ep
}

const RETRY_STATUS = new Set([429, 502, 503, 504])
const RETRY_DELAYS_MS = [350, 900, 2200]
const RATE_LIMIT_DELAYS_MS = [1500, 4000, 9000]

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function chat(
  protocol: Protocol,
  endpoint: ProviderEndpoint,
  req: ChatRequest,
  handlers: StreamHandlers,
): Promise<ChatResult> {
  const adapter = adapterFor(protocol)
  for (let attempt = 0; ; attempt++) {
    let streamed = false
    const attemptStart = performance.now()
    let firstTokenAt: number | undefined
    const trackedHandlers: StreamHandlers = {
      onText: (delta) => {
        if (delta && firstTokenAt === undefined) firstTokenAt = performance.now()
        streamed = true
        handlers.onText(delta)
      },
      ...(handlers.onReasoning
        ? {
            onReasoning: (delta: string) => {
              if (delta && firstTokenAt === undefined) firstTokenAt = performance.now()
              streamed = true
              handlers.onReasoning!(delta)
            },
          }
        : {}),
    }
    try {
      const res = await adapter.chat(endpoint, req, trackedHandlers)
      const endedAt = performance.now()
      const durationMs = Math.max(1, Math.round(endedAt - attemptStart))
      const ttftMs = firstTokenAt !== undefined ? Math.max(1, Math.round(firstTokenAt - attemptStart)) : undefined
      let tokensPerSec: number | undefined
      if (res.usage?.outputTokens && res.usage.outputTokens > 0) {
        const genMs =
          firstTokenAt !== undefined && endedAt - firstTokenAt >= 50
            ? endedAt - firstTokenAt
            : Math.max(50, durationMs)
        const rate = Math.round((res.usage.outputTokens / (genMs / 1000)) * 10) / 10
        if (Number.isFinite(rate) && rate > 0) tokensPerSec = rate
      }
      return {
        ...res,
        telemetry: res.telemetry ?? {
          durationMs,
          ...(ttftMs !== undefined ? { ttftMs } : {}),
          ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
        },
      }
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError' || req.signal?.aborted) throw err
      const retryableStatus = err instanceof ProviderError && err.status !== undefined && RETRY_STATUS.has(err.status)
      const transientNet = !(err instanceof ProviderError)
      const isRateLimit = err instanceof ProviderError && err.status === 429
      const delays = isRateLimit ? RATE_LIMIT_DELAYS_MS : RETRY_DELAYS_MS
      if (!streamed && attempt < delays.length && (retryableStatus || transientNet)) {
        const jitter = Math.floor(Math.random() * 150)
        const baseDelay =
          err instanceof ProviderError && err.retryAfterMs !== undefined
            ? err.retryAfterMs
            : delays[attempt]!
        const delayMs = baseDelay + jitter
        const status = err instanceof ProviderError ? err.status : undefined
        const reason = isRateLimit
          ? 'Rate limited by provider (HTTP 429)'
          : status
            ? `Transient provider error (HTTP ${status})`
            : 'Transient network error'
        handlers.onRetryWait?.({
          attempt: attempt + 1,
          maxAttempts: delays.length,
          delayMs,
          ...(status !== undefined ? { status } : {}),
          reason,
        })
        await sleepAbortable(delayMs, req.signal)
        continue
      }
      if (err instanceof ProviderError) throw err
      throw new ProviderError(describeNetworkError(err, endpoint.baseUrl))
    }
  }
}

export interface ConnectionTest {
  ok: boolean
  error?: string
  models?: string[]
}

/** Fetches remote model catalog via the provider's `/models` endpoint without billing a chat turn. */
export async function fetchProviderModels(draft: ProviderDraft, apiKey: string, signal?: AbortSignal): Promise<ConnectionTest> {
  const endpoint = endpointFor(draft, apiKey)
  const adapter = adapterFor(draft.protocol)
  try {
    const raw = await adapter.listModels(endpoint, signal)
    const models = [...new Set(raw.map((m) => String(m || '').trim()).filter(Boolean))]
    return { ok: true, models }
  } catch (err) {
    if ((err as { name?: string }).name === 'AbortError') return { ok: false, error: 'Stopped.' }
    const message = err instanceof ProviderError ? err.message : describeNetworkError(err, endpoint.baseUrl)
    return { ok: false, error: message }
  }
}

/** Lists models when the endpoint supports it, then sends a one-token ping. */
export async function testConnection(
  draft: ProviderDraft & { managedBy?: string },
  apiKey: string,
  signal?: AbortSignal,
): Promise<ConnectionTest> {
  const baseEndpoint = endpointFor(draft, apiKey)
  const adapter = adapterFor(draft.protocol)
  let models: string[] | undefined
  try {
    models = await adapter.listModels(baseEndpoint, signal)
  } catch (err) {
    if (err instanceof ProviderError && err.status && err.status !== 404) {
      return { ok: false, error: err.message }
    }
    // Many compatible endpoints have no model list. The ping below is the real test.
  }
  const targetModel = draft.model || models?.[0] || ''
  const chatEndpoint = endpointFor(draft, apiKey, { model: targetModel })
  try {
    await adapter.chat(
      chatEndpoint,
      {
        model: targetModel,
        system: 'Reply with the single word: ok',
        messages: [{ role: 'user', text: 'ok' }],
        tools: [],
        signal: signal ?? new AbortController().signal,
        maxTokens: 16,
      },
      { onText: () => undefined },
    )
  } catch (err) {
    if ((err as { name?: string }).name === 'AbortError') return { ok: false, error: 'Stopped.' }
    const message = err instanceof ProviderError ? err.message : describeNetworkError(err, chatEndpoint.baseUrl)
    return { ok: false, error: message, models }
  }
  return { ok: true, models }
}
