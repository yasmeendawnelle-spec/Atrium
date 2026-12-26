// Pure, platform-agnostic helpers for Skydive live desktop companion mode:
// physical mouse takeover detection, double-Esc emergency stop detection,
// continuous VAD (Voice Activity Detection) segmentation state machine, and
// annotation color sanitization.

export const DEFAULT_SKYDIVE_SHORTCUT = 'CommandOrControl+Shift+Space'
export const HUMAN_MOUSE_TAKEOVER_THRESHOLD_PX = 24
export const DOUBLE_ESC_WINDOW_MS = 1000
export const MAX_DESKTOP_BATCH_STEPS = 8

export interface ScreenPoint {
  x: number
  y: number
}

/**
 * Detects whether the user intentionally moved their physical OS mouse past the
 * jitter threshold while Atrium's cursorless virtual desktop automation is active.
 */
export function detectHumanMouseMovement(
  baseline: ScreenPoint | null | undefined,
  current: ScreenPoint | null | undefined,
  thresholdPx = HUMAN_MOUSE_TAKEOVER_THRESHOLD_PX,
): boolean {
  if (!baseline || !current) return false
  const dx = current.x - baseline.x
  const dy = current.y - baseline.y
  return Math.hypot(dx, dy) >= Math.max(4, thresholdPx)
}

export interface DoubleTapDetector {
  /** Records a tap at `now` (ms). Returns true when two taps land within `windowMs`. */
  tap(now?: number): boolean
  /** Clears any pending first tap. */
  reset(): void
}

/** Detects a rapid double-press (e.g. double-Esc emergency abort within 1000 ms). */
export function createDoubleTapDetector(windowMs = DOUBLE_ESC_WINDOW_MS): DoubleTapDetector {
  let lastTapAt = 0
  return {
    tap(now = Date.now()): boolean {
      if (lastTapAt > 0 && now - lastTapAt <= windowMs) {
        lastTapAt = 0
        return true
      }
      lastTapAt = now
      return false
    },
    reset(): void {
      lastTapAt = 0
    },
  }
}

export interface VadOptions {
  /** Base/minimum RMS energy threshold above which audio counts as speech (default 0.022). */
  speechThreshold?: number
  /** Lower hysteresis threshold while already speaking (default 0.014). */
  sustainThreshold?: number
  /** Enable adaptive ambient noise-floor calibration while idle (default false for deterministic tests). */
  adaptive?: boolean
  /** Consecutive silence duration (ms) required to finalize an utterance (default 650). */
  silenceMs?: number
  /** Minimum cumulative active speech duration (ms) to avoid clicks/pops (default 220). */
  minSpeechMs?: number
  /** Maximum utterance duration (ms) before force-committing (default 15000). */
  maxUtteranceMs?: number
}

export type VadTransition = 'idle' | 'speech_start' | 'speaking' | 'commit' | 'discard'

export interface VadProcessOptions {
  /** Optional multiplier applied to speech/sustain thresholds (e.g. 1.45x while AI is busy). */
  thresholdScale?: number
}

export interface VadStateMachine {
  /** Processes one audio frame with its RMS amplitude and duration in milliseconds. */
  process(rms: number, chunkMs: number, opts?: VadProcessOptions): VadTransition
  /** Resets active utterance state back to idle. */
  reset(): void
  /** Whether speech is currently being captured. */
  isSpeaking(): boolean
  /** Current estimated ambient RMS noise floor (when adaptive mode is active). */
  getNoiseFloor(): number
  /** Current effective speech-onset RMS threshold (for given optional scale). */
  getSpeechThreshold(scale?: number): number
  /** Current effective sustain RMS threshold (for given optional scale). */
  getSustainThreshold(scale?: number): number
}

/**
 * Energy-based Voice Activity Detection state machine with hysteresis and asymmetric
 * adaptive ambient noise-floor calibration for continuous hands-free Live voice commands.
 *
 * Unlike naive startup-averaging VADs (which swallow immediate speech as "ambient noise"),
 * this state machine starts with a quiet baseline so speaking on frame 0 always triggers
 * immediately, decays downward rapidly on silence, drifts upward only slowly on quiet idle
 * frames, and explicitly detects flat continuous fan/AC hum without deafening on speech.
 */
export function createVadStateMachine(opts?: VadOptions): VadStateMachine {
  const baseSpeechThreshold = opts?.speechThreshold ?? 0.022
  const baseSustainThreshold = opts?.sustainThreshold ?? Math.min(baseSpeechThreshold * 0.65, 0.014)
  const adaptive = Boolean(opts?.adaptive)
  const silenceMsLimit = opts?.silenceMs ?? 650
  const minSpeechMs = opts?.minSpeechMs ?? 220
  const maxUtteranceMs = opts?.maxUtteranceMs ?? 15_000

  let speaking = false
  let speechMs = 0
  let utteranceMs = 0
  let trailingSilenceMs = 0
  let utterancePeakRms = 0
  let utteranceMinRms = Infinity
  let noiseFloor = Math.min(0.004, baseSpeechThreshold * 0.35)

  const getSpeechThreshold = (scale = 1): number => {
    const mult = Number.isFinite(scale) && scale > 0 ? scale : 1
    const base = adaptive
      ? Math.max(baseSpeechThreshold, Math.min(0.055, noiseFloor * 2.4 + 0.005))
      : baseSpeechThreshold
    return Math.min(0.12, base * mult)
  }

  const getSustainThreshold = (scale = 1): number => {
    const mult = Number.isFinite(scale) && scale > 0 ? scale : 1
    const base = adaptive
      ? Math.max(baseSustainThreshold, Math.min(0.036, noiseFloor * 1.5 + 0.003))
      : baseSustainThreshold
    return Math.min(0.08, base * mult)
  }

  const reset = () => {
    speaking = false
    speechMs = 0
    utteranceMs = 0
    trailingSilenceMs = 0
    utterancePeakRms = 0
    utteranceMinRms = Infinity
  }

  return {
    process(rawRms: number, rawChunkMs: number, procOpts?: VadProcessOptions): VadTransition {
      const rms = Number.isFinite(rawRms) && rawRms > 0 ? rawRms : 0
      const chunkMs = Number.isFinite(rawChunkMs) && rawChunkMs > 0 ? rawChunkMs : 0
      const scale = procOpts?.thresholdScale ?? 1

      const speechThreshold = getSpeechThreshold(scale)
      const sustainThreshold = getSustainThreshold(scale)

      if (!speaking) {
        if (rms >= speechThreshold) {
          speaking = true
          speechMs = chunkMs
          utteranceMs = chunkMs
          trailingSilenceMs = 0
          utterancePeakRms = rms
          utteranceMinRms = rms
          return 'speech_start'
        }
        if (adaptive) {
          // Asymmetric ambient tracking: follow quieter gaps quickly, rise only very slowly
          // on steady low background noise (capped well below normal speech levels).
          const clampedSample = Math.min(rms, 0.024)
          const alpha = clampedSample < noiseFloor ? 0.25 : 0.035
          noiseFloor = Math.max(0.0012, Math.min(0.024, noiseFloor * (1 - alpha) + clampedSample * alpha))
        }
        return 'idle'
      }

      utteranceMs += chunkMs
      if (rms > utterancePeakRms) utterancePeakRms = rms
      if (rms < utteranceMinRms) utteranceMinRms = rms

      if (rms >= sustainThreshold) {
        speechMs += chunkMs
        trailingSilenceMs = 0
      } else {
        trailingSilenceMs += chunkMs
      }

      // Steady fan / AC hum rejection: real speech fluctuates dynamically across syllables,
      // whereas continuous fan hum stays flat (min >= 65% of peak) at low energy for >= 1.1s.
      if (
        adaptive &&
        utteranceMs >= 1100 &&
        trailingSilenceMs === 0 &&
        utterancePeakRms < Math.max(speechThreshold * 1.45, 0.028) &&
        utteranceMinRms >= utterancePeakRms * 0.65
      ) {
        const steadyFloor = Math.min(0.024, utteranceMinRms)
        noiseFloor = Math.max(noiseFloor, steadyFloor)
        reset()
        return 'discard'
      }

      if (utteranceMs >= maxUtteranceMs) {
        const hasPeakSnr = !adaptive || utterancePeakRms >= speechThreshold * 1.08
        const ok = speechMs >= minSpeechMs && hasPeakSnr
        reset()
        return ok ? 'commit' : 'discard'
      }

      if (trailingSilenceMs >= silenceMsLimit) {
        const hasPeakSnr = !adaptive || utterancePeakRms >= speechThreshold * 1.08
        const ok = speechMs >= minSpeechMs && hasPeakSnr
        reset()
        return ok ? 'commit' : 'discard'
      }

      return 'speaking'
    },
    reset,
    isSpeaking: () => speaking,
    getNoiseFloor: () => noiseFloor,
    getSpeechThreshold,
    getSustainThreshold,
  }
}

const NAMED_ANNOTATION_COLORS: Record<string, string> = {
  accent: '#d96b43',
  orange: '#d96b43',
  blue: '#2f7df6',
  green: '#2b9e66',
  amber: '#d99124',
  yellow: '#d99124',
  red: '#dc453b',
  purple: '#845ef7',
}

const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

/** Resolves a named Skydive highlight color or safe 6-digit hex color. */
export function sanitizeAnnotationColor(raw?: string): string {
  if (!raw || typeof raw !== 'string') return NAMED_ANNOTATION_COLORS.accent!
  const clean = raw.trim().toLowerCase()
  if (NAMED_ANNOTATION_COLORS[clean]) return NAMED_ANNOTATION_COLORS[clean]!
  if (SAFE_HEX_COLOR_RE.test(clean)) return clean
  return NAMED_ANNOTATION_COLORS.accent!
}

// ---- Zero-Model Instant Local Commands & App-Aware Live Hints ----

export const INSTANT_REPEAT_WINDOW_MS = 15_000

export type InstantLiveCommand =
  | { kind: 'pause'; labelZh: string; labelEn: string; safeInGuide: true }
  | { kind: 'clear_annotations'; labelZh: string; labelEn: string; safeInGuide: true }
  | { kind: 'scroll'; deltaX: number; deltaY: number; labelZh: string; labelEn: string; safeInGuide: false }
  | { kind: 'hotkey'; keys: string[]; labelZh: string; labelEn: string; safeInGuide: false }

export interface InstantCommandContext {
  platform?: string
  lastScroll?: { deltaX: number; deltaY: number; at: number } | null
  now?: number
}

const MULTI_CLAUSE_RE = /(?:然后|并且|接着|之后|再帮我|顺便|并|and\s+|then\s+|after\s+that|[?？])/i

/**
 * Matches unambiguous, reversible, single-intent short voice/text commands that can execute
 * locally in ~20ms without an LLM round-trip. Complex or multi-clause requests return `null`
 * so they always route through the full vision model.
 */
export function parseInstantLiveCommand(rawText: string, ctx?: InstantCommandContext): InstantLiveCommand | null {
  const cleaned = rawText
    .trim()
    .replace(/^[，。,.!！\s]+|[，。,.!！\s]+$/g, '')
    .replace(/\s+/g, ' ')
  if (!cleaned || cleaned.length > 36) return null
  if (MULTI_CLAUSE_RE.test(cleaned)) return null
  const lower = cleaned.toLowerCase()
  const isMac = (ctx?.platform ?? 'win32') === 'darwin'
  const mod = isMac ? 'cmd' : 'ctrl'

  // Pause / stop (safe in both Collaborate and Guide modes)
  if (/^(?:暂停|停|停下|先停一下|停止操控|pause|stop|hold on)$/i.test(lower)) {
    return { kind: 'pause', labelZh: '已暂停操控', labelEn: 'Paused', safeInGuide: true }
  }

  // Clear annotations (safe in both modes)
  if (/^(?:清除标注|清掉标注|清空标注|取消标注|关闭标注|clear annotations?|clear highlights?|clear overlay)$/i.test(lower)) {
    return { kind: 'clear_annotations', labelZh: '已清除屏幕标注', labelEn: 'Cleared annotations', safeInGuide: true }
  }

  // Repeat last scroll ("再来一点", "again", "a little more") within 15s window
  if (/^(?:再来一点|再滚一点|多滚一点|继续滚一点|a little more|bit more|scroll a bit more)$/i.test(lower)) {
    const last = ctx?.lastScroll
    const now = ctx?.now ?? Date.now()
    if (last && now - last.at <= INSTANT_REPEAT_WINDOW_MS) {
      return {
        kind: 'scroll',
        deltaX: Math.round(last.deltaX * 0.65),
        deltaY: Math.round(last.deltaY * 0.65),
        labelZh: last.deltaY < 0 ? '再向上滚一点' : last.deltaY > 0 ? '再向下滚一点' : '再滚动一点',
        labelEn: 'Scroll a bit more',
        safeInGuide: false,
      }
    }
    return null
  }
  if (/^(?:继续滚|再滚一次|再来一次|again|more|scroll more)$/i.test(lower)) {
    const last = ctx?.lastScroll
    const now = ctx?.now ?? Date.now()
    if (last && now - last.at <= INSTANT_REPEAT_WINDOW_MS) {
      return {
        kind: 'scroll',
        deltaX: last.deltaX,
        deltaY: last.deltaY,
        labelZh: last.deltaY < 0 ? '继续向上滚动' : last.deltaY > 0 ? '继续向下滚动' : '继续滚动',
        labelEn: 'Repeat scroll',
        safeInGuide: false,
      }
    }
    return null
  }

  // Vertical scrolling
  if (/^(?:往下滚一点|向下滚一点|往下滑一点|向下滑一点|scroll down a bit|scroll down slightly|scroll down little)$/i.test(lower)) {
    return { kind: 'scroll', deltaX: 0, deltaY: 220, labelZh: '向下微滚', labelEn: 'Scroll down slightly', safeInGuide: false }
  }
  if (/^(?:往下滚|向下滚|向下滚动|往下翻|向下翻|向下翻页|往下翻页|往下滑|向下滑|滚下去|scroll down|page down)$/i.test(lower)) {
    const big = /(?:翻页|page down)/i.test(lower)
    return {
      kind: 'scroll',
      deltaX: 0,
      deltaY: big ? 640 : 420,
      labelZh: big ? '向下翻页' : '向下滚动',
      labelEn: big ? 'Page down' : 'Scroll down',
      safeInGuide: false,
    }
  }
  if (/^(?:往上滚一点|向上滚一点|往上滑一点|向上滑一点|scroll up a bit|scroll up slightly|scroll up little)$/i.test(lower)) {
    return { kind: 'scroll', deltaX: 0, deltaY: -220, labelZh: '向上微滚', labelEn: 'Scroll up slightly', safeInGuide: false }
  }
  if (/^(?:往上滚|向上滚|向上滚动|往上翻|向上翻|向上翻页|往上翻页|往上滑|向上滑|滚上去|scroll up|page up)$/i.test(lower)) {
    const big = /(?:翻页|page up)/i.test(lower)
    return {
      kind: 'scroll',
      deltaX: 0,
      deltaY: big ? -640 : -420,
      labelZh: big ? '向上翻页' : '向上滚动',
      labelEn: big ? 'Page up' : 'Scroll up',
      safeInGuide: false,
    }
  }
  if (/^(?:往左滚|向左滚|向左滚动|scroll left)$/i.test(lower)) {
    return { kind: 'scroll', deltaX: -360, deltaY: 0, labelZh: '向左滚动', labelEn: 'Scroll left', safeInGuide: false }
  }
  if (/^(?:往右滚|向右滚|向右滚动|scroll right)$/i.test(lower)) {
    return { kind: 'scroll', deltaX: 360, deltaY: 0, labelZh: '向右滚动', labelEn: 'Scroll right', safeInGuide: false }
  }

  // Safe, reversible navigation & view hotkeys
  if (/^(?:回顶部|回到顶部|滚到顶部|翻到顶部|scroll to top|go to top|top of page)$/i.test(lower)) {
    return {
      kind: 'hotkey',
      keys: isMac ? ['cmd', 'up'] : ['ctrl', 'home'],
      labelZh: '回到顶部',
      labelEn: 'Scroll to top',
      safeInGuide: false,
    }
  }
  if (/^(?:到底部|回到底部|滚到底部|翻到底部|scroll to bottom|go to bottom|bottom of page)$/i.test(lower)) {
    return {
      kind: 'hotkey',
      keys: isMac ? ['cmd', 'down'] : ['ctrl', 'end'],
      labelZh: '滚到底部',
      labelEn: 'Scroll to bottom',
      safeInGuide: false,
    }
  }
  if (/^(?:下一个标签|下一个标签页|切到下一个标签|切下一个标签|next tab)$/i.test(lower)) {
    return { kind: 'hotkey', keys: ['ctrl', 'tab'], labelZh: '下一个标签页', labelEn: 'Next tab', safeInGuide: false }
  }
  if (/^(?:上一个标签|上一个标签页|切到上一个标签|切上一个标签|previous tab|prev tab)$/i.test(lower)) {
    return {
      kind: 'hotkey',
      keys: ['ctrl', 'shift', 'tab'],
      labelZh: '上一个标签页',
      labelEn: 'Previous tab',
      safeInGuide: false,
    }
  }
  if (/^(?:后退|返回上一页|上一页|go back|navigate back)$/i.test(lower)) {
    return {
      kind: 'hotkey',
      keys: isMac ? ['cmd', '['] : ['alt', 'left'],
      labelZh: '返回上一页',
      labelEn: 'Go back',
      safeInGuide: false,
    }
  }
  if (/^(?:前进|下一页|前进一页|go forward|navigate forward)$/i.test(lower)) {
    return {
      kind: 'hotkey',
      keys: isMac ? ['cmd', ']'] : ['alt', 'right'],
      labelZh: '前进一页',
      labelEn: 'Go forward',
      safeInGuide: false,
    }
  }
  if (/^(?:刷新|刷新页面|重新加载|refresh|reload|reload page)$/i.test(lower)) {
    return { kind: 'hotkey', keys: [mod, 'r'], labelZh: '刷新页面', labelEn: 'Refresh', safeInGuide: false }
  }
  if (/^(?:放大|放大页面|放大一点|zoom in)$/i.test(lower)) {
    return { kind: 'hotkey', keys: [mod, '='], labelZh: '放大视图', labelEn: 'Zoom in', safeInGuide: false }
  }
  if (/^(?:缩小|缩小页面|缩小一点|zoom out)$/i.test(lower)) {
    return { kind: 'hotkey', keys: [mod, '-'], labelZh: '缩小视图', labelEn: 'Zoom out', safeInGuide: false }
  }
  if (/^(?:重置缩放|恢复缩放|默认缩放|reset zoom)$/i.test(lower)) {
    return { kind: 'hotkey', keys: [mod, '0'], labelZh: '重置缩放', labelEn: 'Reset zoom', safeInGuide: false }
  }

  return null
}

/**
 * Produces a concise, app-aware keyboard shortcut hint for the currently focused desktop window.
 * Kept on ephemeral turnContext so the system prompt prefix stays 100% KV-cache invariant.
 */
export function inferAppLiveHints(
  windows: Array<{ title: string; processName: string; foreground?: boolean }>,
  platform = 'win32',
): string | null {
  const active = windows.find((w) => w.foreground) ?? windows[0]
  if (!active) return null
  const proc = (active.processName || '').toLowerCase()
  const title = (active.title || '').toLowerCase()
  const mod = platform === 'darwin' ? 'Cmd' : 'Ctrl'

  if (/(?:chrome|msedge|edge|firefox|brave|arc|safari|opera|vivaldi|chromium)/.test(proc)) {
    return `Active app hint (Browser): Use ${mod}+L for address bar, ${mod}+F to find on page, ${mod}+T/${mod}+W for tabs, ${platform === 'darwin' ? 'Cmd+[' : 'Alt+Left'} to go back.`
  }
  if (/(?:code|cursor|windsurf|antigravity|kiro|zed|idea|pycharm|webstorm)/.test(proc)) {
    return `Active app hint (IDE/Editor): Use ${mod}+P (Quick Open file), ${mod}+Shift+P (Command Palette), ${mod}+F (Find), ${mod}+G (Go to line).`
  }
  if (/(?:explorer|finder)/.test(proc) || /\bfile explorer\b/.test(title)) {
    return `Active app hint (File Manager): Use ${platform === 'darwin' ? 'Cmd+Shift+G' : 'Alt+D'} for path bar, ${mod}+F to search, ${platform === 'darwin' ? 'Enter' : 'F2'} to rename.`
  }
  if (/(?:excel|et|calc|numbers)/.test(proc) || /\bexcel\b/.test(title)) {
    return `Active app hint (Spreadsheet): Click or use arrow keys/Tab/Enter to navigate cells, F2 to edit cell inline, ${mod}+Z to undo.`
  }
  if (/(?:figma|photoshop|illustrator|blender)/.test(proc) || /\bfigma\b/.test(title)) {
    return `Active app hint (Design Canvas): Canvas items rarely appear in UIA trees — rely on exact screenshot coordinates and ${mod}+K / quick actions when available.`
  }
  if (/(?:windowsterminal|wt|powershell|pwsh|cmd|iterm|terminal|wezterm|alacritty|kitty)/.test(proc)) {
    return `Active app hint (Terminal): Prefer typing commands cleanly with \`desktop_keyboard\`; use ${mod}+Shift+C / ${mod}+Shift+V for copy/paste on Windows/Linux.`
  }
  if (/(?:wechat|weixin|slack|discord|telegram|teams|lark|feishu|qq|dingtalk)/.test(proc)) {
    return `Active app hint (Messaging): Focus the message input carefully and NEVER press Enter to send an irreversible message unless the user explicitly asked to send it.`
  }
  return null
}
