// Doom-loop circuit breaker: detects degenerate repetitive tool calls or repeated
// identical-tool failures within a turn, nudges once to recover, and pauses cleanly
// before runaway token burn.

const POLLING_EXEMPT_TOOLS = new Set([
  'desktop_wait',
  'desktop_screenshot',
  'browser_screenshot',
  'read_background',
  'preview_logs',
  'update_plan',
])

export type DoomLoopDecision =
  | { action: 'ok' }
  | { action: 'nudge'; reason: string; notice: string }
  | { action: 'break'; reason: string; notice: string }

function canonicalizeValue(val: unknown, depth = 0): unknown {
  if (depth > 8 || val === null || typeof val !== 'object') return val
  if (Array.isArray(val)) return val.map((item) => canonicalizeValue(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(val as Record<string, unknown>).sort()) {
    out[key] = canonicalizeValue((val as Record<string, unknown>)[key], depth + 1)
  }
  return out
}

export function canonicalToolSignature(name: string, input: Record<string, unknown> | undefined): string {
  try {
    return `${name}::${JSON.stringify(canonicalizeValue(input ?? {}))}`
  } catch {
    return `${name}::[unserializable]`
  }
}

export interface DoomLoopThresholds {
  /** Consecutive identical (tool, args) calls before injecting a recovery nudge (default 3). */
  identicalNudgeAt?: number
  /** Consecutive identical (tool, args) calls before breaking the turn (default 4). */
  identicalBreakAt?: number
  /** Consecutive errors from the same tool before injecting a recovery nudge (default 4). */
  errorNudgeAt?: number
  /** Consecutive errors from the same tool before breaking the turn (default 6). */
  errorBreakAt?: number
}

export class DoomLoopGuard {
  private readonly identicalNudgeAt: number
  private readonly identicalBreakAt: number
  private readonly errorNudgeAt: number
  private readonly errorBreakAt: number

  private lastSignature = ''
  private identicalStreak = 0
  private lastErrorTool = ''
  private errorStreak = 0
  private trippedReason: string | null = null

  constructor(thresholds?: DoomLoopThresholds) {
    this.identicalNudgeAt = thresholds?.identicalNudgeAt ?? 3
    this.identicalBreakAt = thresholds?.identicalBreakAt ?? 4
    this.errorNudgeAt = thresholds?.errorNudgeAt ?? 4
    this.errorBreakAt = thresholds?.errorBreakAt ?? 6
  }

  get tripped(): string | null {
    return this.trippedReason
  }

  record(name: string, input: Record<string, unknown> | undefined, isError: boolean): DoomLoopDecision {
    const sig = canonicalToolSignature(name, input)
    const isExemptPoll = POLLING_EXEMPT_TOOLS.has(name) && !isError

    if (isExemptPoll) {
      this.lastSignature = ''
      this.identicalStreak = 0
    } else if (sig === this.lastSignature) {
      this.identicalStreak += 1
    } else {
      this.lastSignature = sig
      this.identicalStreak = 1
    }

    if (isError) {
      if (name === this.lastErrorTool) {
        this.errorStreak += 1
      } else {
        this.lastErrorTool = name
        this.errorStreak = 1
      }
    } else {
      this.lastErrorTool = ''
      this.errorStreak = 0
    }

    if (this.identicalStreak >= this.identicalBreakAt) {
      const reason = `\`${name}\` was called ${this.identicalStreak} consecutive times with identical arguments.`
      this.trippedReason = reason
      return {
        action: 'break',
        reason,
        notice: `Paused automatically to prevent a tool doom-loop: ${reason} Review the latest tool output or send guidance to continue.`,
      }
    }

    if (this.errorStreak >= this.errorBreakAt) {
      const reason = `\`${name}\` failed ${this.errorStreak} consecutive times without recovery.`
      this.trippedReason = reason
      return {
        action: 'break',
        reason,
        notice: `Paused automatically to prevent a tool doom-loop: ${reason} Review the latest error or send guidance to continue.`,
      }
    }

    if (this.identicalStreak === this.identicalNudgeAt) {
      const reason = `\`${name}\` repeated ${this.identicalStreak} consecutive times with identical arguments`
      return {
        action: 'nudge',
        reason,
        notice:
          `\n\n[Atrium Doom-Loop Warning]: You have invoked \`${name}\` ${this.identicalStreak} consecutive times with identical arguments. ` +
          'STOP repeating the same call — inspect the output carefully, try a different tool or strategy, or explain the blocker to the user. Repeating once more will automatically pause this turn.',
      }
    }

    if (this.errorStreak === this.errorNudgeAt) {
      const reason = `\`${name}\` failed ${this.errorStreak} consecutive times`
      return {
        action: 'nudge',
        reason,
        notice:
          `\n\n[Atrium Doom-Loop Warning]: \`${name}\` has failed ${this.errorStreak} consecutive times in a row. ` +
          'STOP retrying blindly — re-read the target file/error carefully, change your approach, or report the blocker concisely to the user.',
      }
    }

    return { action: 'ok' }
  }
}
