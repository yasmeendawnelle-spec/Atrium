import type { Message, ResponseTelemetry, TokenUsage } from './types.ts'

export interface TurnUsageSummary {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  uncachedInputTokens: number
  /** Weighted cache hit rate across the whole turn (0..100). */
  cacheHitRate: number
  /** Number of parent model calls with reported usage in this turn. */
  modelCalls: number
  /** Number of subagent model calls executed during this turn. */
  subagentCalls: number
  subagentInputTokens: number
  subagentOutputTokens: number
  subagentCacheReadTokens: number
  subagentCacheWriteTokens: number
  /** Total model generation duration summed across the turn (ms). */
  totalDurationMs: number
  /** Estimated USD API cost for this turn when model pricing is known (undefined for local/unknown models). */
  estimatedCostUsd?: number
  /** Aggregated telemetry for display (duration summed across the turn; TTFT/tok/s from turn calls). */
  telemetry?: ResponseTelemetry
}

interface ModelRateCard {
  /** USD per 1M uncached input tokens. */
  in: number
  /** USD per 1M output tokens. */
  out: number
  /** USD per 1M cached-read input tokens. */
  cacheRead: number
  /** USD per 1M cache-creation input tokens. */
  cacheWrite: number
}

function lookupModelRate(model?: string): ModelRateCard | null {
  const m = (model ?? '').trim().toLowerCase()
  if (!m) return null
  if (m.includes('ollama') || m.includes(':latest') || m.startsWith('llama') || m.startsWith('mistral')) {
    return null
  }
  // Anthropic Claude family
  if (m.includes('opus')) {
    const is45Plus = /opus[-_ ]?(4[._-][56]|[5-9])/.test(m)
    const inp = is45Plus ? 5 : 15
    const out = is45Plus ? 25 : 75
    return { in: inp, out, cacheRead: inp * 0.1, cacheWrite: inp * 1.25 }
  }
  if (m.includes('sonnet')) {
    return { in: 3, out: 15, cacheRead: 0.3, cacheWrite: 3.75 }
  }
  if (m.includes('haiku')) {
    const is45 = /haiku[-_ ]?4/.test(m)
    const inp = is45 ? 1 : 0.8
    const out = is45 ? 5 : 4
    return { in: inp, out, cacheRead: inp * 0.1, cacheWrite: inp * 1.25 }
  }
  // OpenAI GPT / o-series / Codex
  if (m.includes('gpt-6')) {
    if (m.includes('nano') || m.includes('luna')) return { in: 0.2, out: 0.8, cacheRead: 0.02, cacheWrite: 0.2 }
    if (m.includes('mini')) return { in: 0.5, out: 2, cacheRead: 0.05, cacheWrite: 0.5 }
    if (m.includes('sol') || m.includes('terra')) return { in: 1.25, out: 5, cacheRead: 0.125, cacheWrite: 1.25 }
    if (m.includes('astra')) return { in: 5, out: 25, cacheRead: 0.5, cacheWrite: 5 }
    return { in: 2.5, out: 10, cacheRead: 0.25, cacheWrite: 2.5 }
  }
  if (m.includes('gpt-5') || m.includes('codex')) {
    if (m.includes('nano')) return { in: 0.1, out: 0.4, cacheRead: 0.01, cacheWrite: 0.1 }
    if (m.includes('mini')) return { in: 0.4, out: 1.6, cacheRead: 0.04, cacheWrite: 0.4 }
    return { in: 2.5, out: 10, cacheRead: 0.25, cacheWrite: 2.5 }
  }
  if (m.includes('gpt-4.1')) {
    if (m.includes('nano')) return { in: 0.1, out: 0.4, cacheRead: 0.025, cacheWrite: 0.1 }
    if (m.includes('mini')) return { in: 0.4, out: 1.6, cacheRead: 0.1, cacheWrite: 0.4 }
    return { in: 2, out: 8, cacheRead: 0.5, cacheWrite: 2 }
  }
  if (m.includes('gpt-4o')) {
    if (m.includes('mini')) return { in: 0.15, out: 0.6, cacheRead: 0.075, cacheWrite: 0.15 }
    return { in: 2.5, out: 10, cacheRead: 1.25, cacheWrite: 2.5 }
  }
  if (/^o[134](?:-|$)|\/o[134](?:-|$)/.test(m)) {
    if (m.includes('mini')) return { in: 1.1, out: 4.4, cacheRead: 0.275, cacheWrite: 1.1 }
    return { in: 2, out: 8, cacheRead: 0.5, cacheWrite: 2 }
  }
  // DeepSeek family
  if (m.includes('deepseek')) {
    if (m.includes('abliterated')) {
      return { in: 3.2, out: 12.8, cacheRead: 0.064, cacheWrite: 3.2 }
    }
    if (m.includes('r1') || m.includes('reasoner')) {
      return { in: 0.55, out: 2.19, cacheRead: 0.14, cacheWrite: 0.55 }
    }
    return { in: 0.28, out: 0.42, cacheRead: 0.028, cacheWrite: 0.28 }
  }
  // Google Gemini family
  if (m.includes('gemini')) {
    if (m.includes('flash')) return { in: 0.3, out: 2.5, cacheRead: 0.075, cacheWrite: 0.3 }
    return { in: 1.25, out: 10, cacheRead: 0.31, cacheWrite: 1.25 }
  }
  // Qwen / GLM / Kimi
  if (m.includes('qwen')) return { in: 0.4, out: 1.2, cacheRead: 0.08, cacheWrite: 0.4 }
  if (m.includes('glm')) return { in: 0.5, out: 2.0, cacheRead: 0.1, cacheWrite: 0.5 }
  if (m.includes('kimi') || m.includes('moonshot')) return { in: 0.6, out: 2.5, cacheRead: 0.15, cacheWrite: 0.6 }
  return null
}

/**
 * Estimates USD cost for one token usage record based on standard per-1M model list rates.
 * Returns `undefined` for unknown/local models so Atrium never displays fabricated prices.
 */
export function estimateTokenCostUsd(usage: TokenUsage | undefined, model?: string): number | undefined {
  if (!usage) return undefined
  const rate = lookupModelRate(model)
  if (!rate) return undefined
  const inTok = Math.max(0, usage.inputTokens || 0)
  const outTok = Math.max(0, usage.outputTokens || 0)
  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0)
  const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0)
  if (inTok === 0 && outTok === 0) return 0
  const uncachedIn = Math.max(0, inTok - cacheRead - cacheWrite)
  const usd = (uncachedIn * rate.in + cacheRead * rate.cacheRead + cacheWrite * rate.cacheWrite + outTok * rate.out) / 1_000_000
  return Number.isFinite(usd) && usd >= 0 ? usd : undefined
}

export function formatCostUsd(usd: number | undefined): string | null {
  if (usd === undefined || !Number.isFinite(usd) || usd <= 0) return null
  if (usd < 0.0005) return '<$0.001'
  if (usd < 0.01) return `~$${usd.toFixed(4)}`
  if (usd < 1) return `~$${usd.toFixed(3)}`
  return `~$${usd.toFixed(2)}`
}

/** Computes a bounded 0..100 integer cache hit percentage using total input tokens as denominator. */
export function computeCacheHitRate(inputTokens: number, cacheReadTokens?: number): number {
  const read = Math.max(0, cacheReadTokens ?? 0)
  if (read <= 0) return 0
  const denom = Math.max(Math.max(0, inputTokens), read)
  if (denom <= 0) return 0
  return Math.min(100, Math.round((read / denom) * 100))
}

/** Adds one TokenUsage record into a mutable accumulator. */
export function addTokenUsage(acc: TokenUsage, part: TokenUsage): TokenUsage {
  const inputTokens = (acc.inputTokens || 0) + Math.max(0, part.inputTokens || 0)
  const outputTokens = (acc.outputTokens || 0) + Math.max(0, part.outputTokens || 0)
  const cacheReadTokens = (acc.cacheReadTokens ?? 0) + Math.max(0, part.cacheReadTokens ?? 0)
  const cacheWriteTokens = (acc.cacheWriteTokens ?? 0) + Math.max(0, part.cacheWriteTokens ?? 0)
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
  }
}

/**
 * Sums all assistant + nested subagent token usage in `messages[startIndex..endIndex]` (inclusive).
 * Used for both subagent child conversations and whole-turn desktop/CLI summaries.
 */
export function aggregateUsageRange(
  messages: readonly Message[],
  startIndex: number,
  endIndex: number,
  fallbackModel?: string,
): TurnUsageSummary | undefined {
  const lo = Math.max(0, startIndex)
  const hi = Math.min(messages.length - 1, endIndex)
  if (lo > hi) return undefined

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let modelCalls = 0
  let subagentCalls = 0
  let subagentInputTokens = 0
  let subagentOutputTokens = 0
  let subagentCacheReadTokens = 0
  let subagentCacheWriteTokens = 0
  let totalDurationMs = 0
  let firstTtftMs: number | undefined
  let weightedGenMs = 0
  let weightedOutTokens = 0
  let lastTps: number | undefined
  let costSum = 0
  let pricedCalls = 0
  let lastModel = fallbackModel

  for (let i = lo; i <= hi; i++) {
    const m = messages[i]
    if (!m) continue
    if (m.role === 'assistant') {
      if (m.model) lastModel = m.model
      if (m.usage) {
        const inp = Math.max(0, m.usage.inputTokens || 0)
        const out = Math.max(0, m.usage.outputTokens || 0)
        const cr = Math.max(0, m.usage.cacheReadTokens ?? 0)
        const cw = Math.max(0, m.usage.cacheWriteTokens ?? 0)
        inputTokens += inp
        outputTokens += out
        cacheReadTokens += cr
        cacheWriteTokens += cw
        modelCalls += 1
        const c = estimateTokenCostUsd(m.usage, m.model ?? lastModel)
        if (c !== undefined) {
          costSum += c
          pricedCalls += 1
        }
      }
      if (m.telemetry) {
        const dur = Math.max(0, m.telemetry.durationMs || 0)
        totalDurationMs += dur
        if (firstTtftMs === undefined && m.telemetry.ttftMs !== undefined && m.telemetry.ttftMs > 0) {
          firstTtftMs = m.telemetry.ttftMs
        }
        if (m.telemetry.tokensPerSec !== undefined && m.telemetry.tokensPerSec > 0) {
          lastTps = m.telemetry.tokensPerSec
          if (m.usage && m.usage.outputTokens > 0) {
            const genSec = m.usage.outputTokens / m.telemetry.tokensPerSec
            if (Number.isFinite(genSec) && genSec > 0) {
              weightedOutTokens += m.usage.outputTokens
              weightedGenMs += genSec * 1000
            }
          }
        }
      }
    } else if (m.role === 'tool' && m.subagentUsage) {
      const su = m.subagentUsage
      const inp = Math.max(0, su.inputTokens || 0)
      const out = Math.max(0, su.outputTokens || 0)
      const cr = Math.max(0, su.cacheReadTokens ?? 0)
      const cw = Math.max(0, su.cacheWriteTokens ?? 0)
      inputTokens += inp
      outputTokens += out
      cacheReadTokens += cr
      cacheWriteTokens += cw
      subagentInputTokens += inp
      subagentOutputTokens += out
      subagentCacheReadTokens += cr
      subagentCacheWriteTokens += cw
      subagentCalls += Math.max(1, m.subagentCalls ?? 1)
      const c = estimateTokenCostUsd(su, lastModel)
      if (c !== undefined) {
        costSum += c
        pricedCalls += 1
      }
    }
  }

  if (modelCalls === 0 && subagentCalls === 0 && totalDurationMs === 0) {
    return undefined
  }

  const uncachedInputTokens = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens)
  const cacheHitRate = computeCacheHitRate(inputTokens, cacheReadTokens)

  let tokensPerSec = lastTps
  if (weightedOutTokens > 0 && weightedGenMs > 0) {
    const rate = Math.round((weightedOutTokens / (weightedGenMs / 1000)) * 10) / 10
    if (Number.isFinite(rate) && rate > 0) tokensPerSec = rate
  }

  const telemetry: ResponseTelemetry | undefined =
    totalDurationMs > 0 || firstTtftMs !== undefined || tokensPerSec !== undefined
      ? {
          durationMs: totalDurationMs,
          ...(firstTtftMs !== undefined ? { ttftMs: firstTtftMs } : {}),
          ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
        }
      : undefined

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    uncachedInputTokens,
    cacheHitRate,
    modelCalls,
    subagentCalls,
    subagentInputTokens,
    subagentOutputTokens,
    subagentCacheReadTokens,
    subagentCacheWriteTokens,
    totalDurationMs,
    ...(pricedCalls > 0 ? { estimatedCostUsd: costSum } : {}),
    ...(telemetry ? { telemetry } : {}),
  }
}

/**
 * Aggregates cumulative usage for the assistant turn ending at `endAssistantIndex`
 * (walking backwards until the preceding user message).
 */
export function aggregateTurnUsage(
  messages: readonly Message[],
  endAssistantIndex: number,
  fallbackModel?: string,
): TurnUsageSummary | undefined {
  if (endAssistantIndex < 0 || endAssistantIndex >= messages.length) return undefined
  let start = endAssistantIndex
  while (start > 0) {
    const prev = messages[start - 1]
    if (!prev || prev.role === 'user') break
    start -= 1
  }
  return aggregateUsageRange(messages, start, endAssistantIndex, fallbackModel)
}

export function estimateConversationCostUsd(messages: readonly Message[], fallbackModel?: string): number {
  const agg = aggregateUsageRange(messages, 0, messages.length - 1, fallbackModel)
  return agg?.estimatedCostUsd ?? 0
}
