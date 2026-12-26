// OS-level Desktop Computer Use tools for AgentLoop (screen capture, mouse, keyboard, window control).
import { readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import type {
  ComputerUseHudState,
  DesktopAnnotateInput,
  DesktopAnnotationItem,
  DesktopAnnotationKind,
  DesktopBatchInput,
  DesktopBatchStep,
  DesktopKeyboardInput,
  DesktopMouseAction,
  DesktopMouseInput,
  DesktopSnapshot,
  DesktopWindowInput,
  ImageAttachment,
  ToolInfo,
} from '../../shared/types.ts'
import { MAX_DESKTOP_BATCH_STEPS } from '../../shared/skydive.ts'

const MOUSE_ACTIONS = new Set<DesktopMouseAction>([
  'move',
  'click',
  'double_click',
  'right_click',
  'middle_click',
  'drag',
  'scroll',
  'down',
  'up',
])

const ANNOTATION_KINDS = new Set<DesktopAnnotationKind>(['circle', 'box', 'arrow', 'callout'])

export const SKYDIVE_GUIDE_TOOL_NAMES = new Set(['desktop_screenshot', 'desktop_annotate', 'desktop_wait'])

export const COMPUTER_TOOLS: ToolInfo[] = [
  {
    name: 'desktop_screenshot',
    description:
      'Capture the current OS desktop screen image, Atrium virtual cursor coordinates, display list, visible application windows, and interactive UI Automation element refs (`d1`, `d2`, ...) for the active window. Returned refs (`ref: "d1"`) and coordinates `(x, y)` map directly to `desktop_mouse`. Skip calling this when a fresh `[Live Desktop Snapshot]` is already attached to the current user message. ALWAYS use this instead of PowerShell/Python screen-capture scripts when Global OS Desktop Control is enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        displayIndex: { type: 'number', description: 'Display index (0 is primary display). Defaults to 0.' },
        hideAtrium: {
          type: 'boolean',
          description: 'Minimize the main Atrium window briefly so obscured desktop apps become visible (default false).',
        },
        som: {
          type: 'boolean',
          description: 'Stamp compact Set-of-Mark ([d1], [d2], ...) badges onto interactive controls in the returned screenshot copy (default true).',
        },
      },
    },
  },
  {
    name: 'desktop_mouse',
    description:
      'Move, click, double-click, right-click, drag, or scroll Atrium’s dedicated virtual desktop cursor using either an interactive UI element `ref` (e.g. `"d1"`) or screenshot pixel coordinates (`x`, `y`) reported by `desktop_screenshot`, without moving or hijacking the user’s physical OS mouse. ALWAYS use this instead of `run_command` / PowerShell / Python mouse scripts (`SetCursorPos`, `mouse_event`, `SendInput`, `pyautogui`, `xdotool`). Automatically returns an updated screenshot unless `captureAfter: false`.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'down', 'up'],
          description: 'Mouse action to perform on the OS desktop.',
        },
        ref: {
          type: 'string',
          description: 'Optional interactive UI element ref from `desktop_screenshot` (e.g. "d1"). Preferred over raw x/y when targeting listed controls.',
        },
        x: { type: 'number', description: 'Target X coordinate inside the screenshot (`0..shotWidth-1`). Optional when `ref` is provided.' },
        y: { type: 'number', description: 'Target Y coordinate inside the screenshot (`0..shotHeight-1`). Optional when `ref` is provided.' },
        endX: { type: 'number', description: 'Destination X coordinate for `drag`.' },
        endY: { type: 'number', description: 'Destination Y coordinate for `drag`.' },
        deltaX: { type: 'number', description: 'Horizontal scroll delta in pixels (positive scrolls right).' },
        deltaY: { type: 'number', description: 'Vertical scroll delta in pixels (positive scrolls down, negative scrolls up; default 360).' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Button for `down`/`up` (default left).' },
        displayIndex: { type: 'number', description: 'Display index (0 is primary). Defaults to 0.' },
        captureAfter: { type: 'boolean', description: 'Capture updated screenshot after action (default true).' },
      },
      required: ['action'],
    },
  },
  {
    name: 'desktop_keyboard',
    description:
      'Type full Unicode text cleanly or press single keys and shortcut hotkeys on the active OS desktop window. Automatically returns an updated screenshot unless `captureAfter: false`.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['type', 'key', 'hotkey'],
          description: '`type` inputs text cleanly (including CJK/symbols); `key` presses one named key; `hotkey` presses a key chord.',
        },
        text: { type: 'string', description: 'Text to type when `action` is `type`.' },
        key: {
          type: 'string',
          description: 'Key name for `key` (e.g. "Enter", "Tab", "Escape", "Backspace", "Delete", "Up", "Down", "Left", "Right", "F5").',
        },
        keys: {
          type: 'array',
          items: { type: 'string' },
          description: 'Key sequence held together for `hotkey`, e.g. ["ctrl", "c"], ["alt", "tab"], ["win", "r"].',
        },
        displayIndex: { type: 'number', description: 'Display index for post-action screenshot (default 0).' },
        captureAfter: { type: 'boolean', description: 'Capture updated screenshot after action (default true).' },
      },
      required: ['action'],
    },
  },
  {
    name: 'desktop_window',
    description:
      'List visible OS desktop windows or focus, minimize, maximize, or restore a window by handle, title substring, or process name.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'focus', 'minimize', 'maximize', 'restore'],
          description: 'Window operation to perform.',
        },
        handle: { type: 'string', description: 'Exact window handle (`hwnd`) returned in the window list.' },
        title: { type: 'string', description: 'Case-insensitive substring of the window title.' },
        processName: { type: 'string', description: 'Case-insensitive substring of the process name (e.g. "notepad", "explorer").' },
        displayIndex: { type: 'number', description: 'Display index for post-action screenshot (default 0).' },
        captureAfter: { type: 'boolean', description: 'Capture updated screenshot after state change (default true except for `list`).' },
      },
      required: ['action'],
    },
  },
  {
    name: 'desktop_wait',
    description: 'Pause briefly (0.2s–10s) for a desktop application to finish launching, loading, or animating, then return a fresh screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        seconds: { type: 'number', description: 'Wait duration in seconds (default 1.5, max 10).' },
        displayIndex: { type: 'number', description: 'Display index (default 0).' },
      },
    },
  },
  {
    name: 'desktop_annotate',
    description:
      'Draw click-through visual highlights (`circle`, `box`, `arrow`, `callout`) directly over the user’s OS desktop without clicking or hijacking focus, or clear active highlights. Ideal in Skydive Guide Mode to point out exact buttons/inputs by element `ref` (e.g. `"d1"`) or screenshot `(x, y)` coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['show', 'clear'],
          description: '`show` renders highlights on the transparent screen overlay; `clear` removes all highlights.',
        },
        items: {
          type: 'array',
          description: 'Up to 12 visual highlights to display when `action` is `show`.',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['circle', 'box', 'arrow', 'callout'] },
              ref: { type: 'string', description: 'Optional UI element ref from `desktop_screenshot` (e.g. "d1").' },
              x: { type: 'number', description: 'Screenshot X coordinate (or arrow start X).' },
              y: { type: 'number', description: 'Screenshot Y coordinate (or arrow start Y).' },
              width: { type: 'number', description: 'Optional width for `box` or diameter for `circle`.' },
              height: { type: 'number', description: 'Optional height for `box`.' },
              toX: { type: 'number', description: 'Destination X coordinate for `arrow`.' },
              toY: { type: 'number', description: 'Destination Y coordinate for `arrow`.' },
              label: { type: 'string', description: 'Short callout text or step label (e.g. "1. Click Save").' },
              color: {
                type: 'string',
                description: 'Accent color name (`accent`, `blue`, `green`, `amber`, `red`, `purple`) or `#RRGGBB`.',
              },
            },
            required: ['kind'],
          },
        },
        displayIndex: { type: 'number', description: 'Target display index (default 0).' },
        durationMs: {
          type: 'number',
          description: 'Auto-clear timeout in ms (default 8000, max 30000; 0 keeps highlights until cleared).',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'desktop_batch',
    description:
      'Execute a fast, ordered sequence of up to 8 OS desktop steps (`mouse`, `keyboard`, `window`, `wait`, `annotate`) with zero intermediate screenshots and ONE fresh screenshot + UI tree at the end, using Atrium’s dedicated virtual cursor while leaving the user’s physical mouse free to move. Prefer this for deterministic multi-step sequences (e.g. focus input -> type text -> press Enter).',
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'Ordered sequence of 1–8 steps to execute.',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['mouse', 'keyboard', 'window', 'wait', 'annotate'] },
              mouse: { type: 'object', description: 'Arguments for `mouse` step (same as `desktop_mouse` without `captureAfter`).' },
              keyboard: { type: 'object', description: 'Arguments for `keyboard` step (same as `desktop_keyboard` without `captureAfter`).' },
              window: { type: 'object', description: 'Arguments for `window` step (same as `desktop_window` without `captureAfter`).' },
              seconds: { type: 'number', description: 'Wait duration in seconds for `wait` step (0.1–5).' },
              annotate: { type: 'object', description: 'Arguments for `annotate` step (same as `desktop_annotate`).' },
            },
            required: ['kind'],
          },
        },
        displayIndex: { type: 'number', description: 'Default display index for all steps and final screenshot (default 0).' },
        stepDelayMs: { type: 'number', description: 'Delay between consecutive steps in ms (default 55, range 20–1000).' },
        captureAfter: { type: 'boolean', description: 'Capture one fresh screenshot at the end (default true).' },
      },
      required: ['steps'],
    },
  },
]

export const SKYDIVE_GUIDE_TOOLS: ToolInfo[] = COMPUTER_TOOLS.filter((t) => SKYDIVE_GUIDE_TOOL_NAMES.has(t.name))

export interface ComputerHostBridge {
  screenshot(opts?: { displayIndex?: number; hideAtrium?: boolean; som?: boolean }): Promise<DesktopSnapshot>
  mouse(input: DesktopMouseInput): Promise<DesktopSnapshot>
  keyboard(input: DesktopKeyboardInput): Promise<DesktopSnapshot>
  window(input: DesktopWindowInput): Promise<DesktopSnapshot>
  wait(opts?: { seconds?: number; displayIndex?: number }): Promise<DesktopSnapshot>
  annotate?(input: DesktopAnnotateInput): Promise<DesktopSnapshot>
  batch?(input: DesktopBatchInput): Promise<DesktopSnapshot>
  resume?(): Promise<void>
  setAutoPauseOnMouse?(enabled: boolean): Promise<void>
  setHud(state: ComputerUseHudState): Promise<void>
  prewarm?(): Promise<void>
  abort?(): Promise<void>
}

const SAFE_DEV_RUNNER_RE =
  /^\s*(?:(?:cd|pushd|set|export)\b[^;&|\n]*[;&|]\s*)*(?:npm|pnpm|yarn|bun|npx|git|tsc|rg|grep|findstr|Select-String|Get-Content|cat|type|head|tail|vitest|jest|pytest|cargo|go|dotnet)\b/i

const INLINE_MOUSE_HIJACK_RULES: Array<{ label: string; re: RegExp }> = [
  { label: 'SetCursorPos/mouse_event', re: /\b(?:SetCursorPos|mouse_event)\b/i },
  { label: 'Cursor.Position', re: /\[(?:System\.Windows\.Forms\.)?Cursor\]::Position\s*=/i },
  { label: 'SendInput(MOUSE)', re: /\bSendInput\b[\s\S]{0,240}\b(?:MOUSEEVENTF_|INPUT_MOUSE)\b/i },
  {
    label: 'pyautogui mouse',
    re: /\bpyautogui\.(?:moveTo|moveRel|click|doubleClick|tripleClick|rightClick|middleClick|mouseDown|mouseUp|dragTo|dragRel|scroll)\b/i,
  },
  { label: 'pynput.mouse', re: /\bpynput\.mouse\b/i },
  { label: 'xdotool mouse', re: /\bxdotool\s+(?:mousemove|mousemove_relative|click|mousedown|mouseup)\b/i },
  { label: 'cliclick', re: /\bcliclick\b/i },
]

const SCRIPT_PATH_RE = /(?:'([^'\r\n]+\.(?:ps1|py|vbs|ahk|au3))'|"([^"\r\n]+\.(?:ps1|py|vbs|ahk|au3))"|([^\s'"&|;]+\.(?:ps1|py|vbs|ahk|au3)))/gi
const SKIP_SCRIPT_DIRS_RE = /(?:^|[\\/])(?:src|test|tests|__tests__|scripts|node_modules|dist|out|build)[\\/]/i

/**
 * Detects shell commands or helper scripts that directly hijack the user's physical OS mouse
 * (`SetCursorPos`, `mouse_event`, `Cursor.Position`, `pyautogui`, `xdotool`, etc.) when Global
 * OS Desktop Computer Use (`desktop_*` with Atrium's dedicated virtual cursor) is active.
 */
export async function detectPhysicalMouseShellHijack(command: string, workspace?: string): Promise<string | null> {
  const trimmed = command.trim()
  if (!trimmed) return null
  if (SAFE_DEV_RUNNER_RE.test(trimmed)) return null
  if (/\bnode\s+--test\b|\bnpm\s+(?:run\s+)?test\b/i.test(trimmed)) return null

  for (const rule of INLINE_MOUSE_HIJACK_RULES) {
    if (rule.re.test(trimmed)) {
      return `inline ${rule.label}`
    }
  }

  // Also inspect referenced local automation scripts (e.g., `& 'D:\workspace\gui.ps1' -Action click`)
  // unless they live in standard source/test/tooling directories.
  const isRemoteWs = Boolean(workspace && /^(?:atrium-remote|ssh):\/\//i.test(workspace))
  const seenPaths = new Set<string>()
  SCRIPT_PATH_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SCRIPT_PATH_RE.exec(trimmed)) !== null) {
    const rawPath = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (!rawPath || rawPath.startsWith('http://') || rawPath.startsWith('https://')) continue
    if (SKIP_SCRIPT_DIRS_RE.test(rawPath)) continue
    let resolvedPath = ''
    if (isAbsolute(rawPath)) {
      resolvedPath = rawPath
    } else if (workspace && !isRemoteWs) {
      resolvedPath = resolve(workspace, rawPath)
    } else {
      continue
    }
    const key = process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath
    if (seenPaths.has(key) || SKIP_SCRIPT_DIRS_RE.test(resolvedPath)) continue
    seenPaths.add(key)
    try {
      const info = await stat(resolvedPath)
      if (!info.isFile() || info.size === 0 || info.size > 65_536) continue
      const content = await readFile(resolvedPath, 'utf8')
      for (const rule of INLINE_MOUSE_HIJACK_RULES) {
        if (rule.re.test(content)) {
          return `script "${basename(resolvedPath)}" uses ${rule.label}`
        }
      }
    } catch {
      /* file does not exist or cannot be read — ignore */
    }
  }

  return null
}

export function formatDesktopSnapshotText(snap: DesktopSnapshot): string {
  const activeDisplay = snap.displays.find((d) => d.index === snap.displayIndex) ?? snap.displays[0]
  const lines: string[] = []
  if (activeDisplay) {
    lines.push(
      `Display #${activeDisplay.index}${activeDisplay.primary ? ' (Primary)' : ''}: screenshot ${snap.shotWidth}x${snap.shotHeight} ` +
        `(valid x: 0..${Math.max(0, snap.shotWidth - 1)}, y: 0..${Math.max(0, snap.shotHeight - 1)}; ` +
        `logical ${activeDisplay.bounds.width}x${activeDisplay.bounds.height} @ ${Math.round(activeDisplay.scaleFactor * 100)}%)`,
    )
  } else {
    lines.push(`Display #${snap.displayIndex}: screenshot ${snap.shotWidth}x${snap.shotHeight}`)
  }
  if (snap.displays.length > 1) {
    lines.push(
      `All displays (${snap.displays.length}): ` +
        snap.displays.map((d) => `#${d.index}${d.primary ? '*' : ''} ${d.shotWidth}x${d.shotHeight}`).join(', '),
    )
  }
  const actionTag = snap.cursor.action && snap.cursor.action !== 'idle' ? ` [${snap.cursor.action}]` : ''
  lines.push(
    snap.cursor.inDisplay
      ? `Atrium Cursor: (${snap.cursor.x}, ${snap.cursor.y})${actionTag}`
      : `Atrium Cursor: (${snap.cursor.x}, ${snap.cursor.y})${actionTag} [outside display #${snap.displayIndex}]`,
  )
  if (snap.error) lines.push(`Error: ${snap.error}`)
  if (snap.staleTargetWarning) lines.push(`WARNING: ${snap.staleTargetWarning}`)
  if (snap.frameUnchanged) {
    lines.push('Screen delta: UNCHANGED since previous capture — verify whether your last click/key took effect or adjust target.')
  }
  if (snap.somRendered && snap.somRendered > 0) {
    lines.push(
      `Visual Set-of-Mark tags: ${snap.somRendered} badge(s) ([d1]..[d${snap.somRendered}]) are stamped directly onto this screenshot copy. Match the visible tag and pass \`ref\` to \`desktop_mouse\` or \`desktop_annotate\`.`,
    )
  }
  if (typeof snap.completedSteps === 'number' && typeof snap.totalSteps === 'number') {
    const partialNote =
      snap.completedSteps < snap.totalSteps && snap.pauseReason === 'human_mouse'
        ? ' (paused mid-batch after user moved physical mouse; inspect this fresh screenshot before continuing)'
        : snap.completedSteps < snap.totalSteps && snap.pauseReason === 'human_keyboard'
          ? ' (paused mid-batch after user pressed a physical key; inspect this fresh screenshot before continuing)'
          : ''
    lines.push(`Batch progress: ${snap.completedSteps}/${snap.totalSteps} step(s)${partialNote}`)
  } else if (snap.paused) {
    lines.push(`Paused (${snap.pauseReason ?? 'manual'}): user took over — wait for resume or inspect fresh state.`)
  }
  if (typeof snap.annotationCount === 'number') {
    lines.push(
      snap.annotationCount > 0
        ? `Screen annotations active: ${snap.annotationCount} highlight(s) displayed on overlay.`
        : 'Screen annotations: cleared.',
    )
  }
  if (snap.windows.length > 0) {
    lines.push(`Open windows (${snap.windows.length}):`)
    for (const win of snap.windows.slice(0, 16)) {
      const flags = [
        win.foreground ? 'ACTIVE' : null,
        win.minimized ? 'minimized' : null,
        win.maximized ? 'maximized' : null,
      ]
        .filter(Boolean)
        .join(',')
      const stateTag = flags ? ` [${flags}]` : ''
      const shortTitle = win.title.length > 72 ? `${win.title.slice(0, 69)}...` : win.title
      lines.push(
        `  [hwnd=${win.hwnd}]${stateTag} "${shortTitle}" (${win.processName || 'app'}, x=${win.x} y=${win.y} w=${win.width} h=${win.height})`,
      )
    }
  } else {
    lines.push('Open windows: (none detected)')
  }
  if (snap.elements && snap.elements.length > 0) {
    const winLabel = snap.elements[0]?.windowTitle ? ` in "${snap.elements[0].windowTitle}"` : ''
    lines.push(`Interactive UI elements (${snap.elements.length}${winLabel}) — pass \`ref\` to \`desktop_mouse\`:`)
    for (const el of snap.elements.slice(0, 40)) {
      const label = el.name ? ` "${el.name}"` : ''
      const pwdTag = el.isPassword || el.role === 'PasswordEdit' ? ' [SENSITIVE]' : ''
      lines.push(`  [${el.ref}] ${el.role}${label}${pwdTag} (x=${el.centerX}, y=${el.centerY}, ${el.width}x${el.height})`)
    }
  }
  return lines.join('\n')
}

export function toDesktopImageAttachment(snap: DesktopSnapshot, label = 'desktop'): ImageAttachment | undefined {
  if (!snap.screenshotDataUrl) return undefined
  const isPng = snap.screenshotDataUrl.startsWith('data:image/png')
  return {
    id: `desktop_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name: `${label}-${snap.shotWidth}x${snap.shotHeight}.${isPng ? 'png' : 'jpg'}`,
    mimeType: isPng ? 'image/png' : 'image/jpeg',
    dataUrl: snap.screenshotDataUrl,
  }
}

export function describeComputerAction(name: string, input: Record<string, unknown>): string {
  if (name === 'desktop_screenshot') {
    const d = typeof input.displayIndex === 'number' ? input.displayIndex : 0
    return `Screenshot display #${d}`
  }
  if (name === 'desktop_mouse') {
    const action = String(input.action ?? 'click')
    const ref = typeof input.ref === 'string' && input.ref.trim() ? input.ref.trim() : ''
    if (ref) return `Mouse ${action} [${ref}]`
    const x = Math.round(Number(input.x ?? 0))
    const y = Math.round(Number(input.y ?? 0))
    if (action === 'drag') {
      return `Mouse drag (${x},${y}) -> (${Math.round(Number(input.endX ?? 0))},${Math.round(Number(input.endY ?? 0))})`
    }
    if (action === 'scroll') return `Mouse scroll at (${x},${y})`
    return `Mouse ${action} at (${x},${y})`
  }
  if (name === 'desktop_keyboard') {
    const action = String(input.action ?? 'type')
    if (action === 'hotkey' && Array.isArray(input.keys)) {
      return `Hotkey ${input.keys.map((k) => String(k)).join('+')}`
    }
    if (action === 'key') return `Key ${String(input.key ?? '')}`
    const text = String(input.text ?? '').replace(/\s+/g, ' ').trim()
    return `Type "${text.slice(0, 40)}${text.length > 40 ? '…' : ''}"`
  }
  if (name === 'desktop_window') {
    const action = String(input.action ?? 'list')
    const target = String(input.title ?? input.processName ?? input.handle ?? '').trim()
    return target ? `Window ${action}: ${target}` : `Window ${action}`
  }
  if (name === 'desktop_wait') {
    return `Wait ${Number(input.seconds ?? 1.5)}s`
  }
  if (name === 'desktop_annotate') {
    if (String(input.action ?? '') === 'clear') return 'Clear screen annotations'
    const count = Array.isArray(input.items) ? input.items.length : 0
    return count > 0 ? `Annotate screen (${count})` : 'Annotate screen'
  }
  if (name === 'desktop_batch') {
    const count = Array.isArray(input.steps) ? Math.min(MAX_DESKTOP_BATCH_STEPS, input.steps.length) : 0
    return `Desktop batch (${count} step${count === 1 ? '' : 's'})`
  }
  return name
}

const HIGH_RISK_HOTKEYS = new Set([
  'alt+f4',
  'win+l',
  'meta+l',
  'ctrl+alt+del',
  'ctrl+alt+delete',
  'ctrl+shift+delete',
  'cmd+q',
  'command+q',
  'cmd+opt+esc',
  'cmd+alt+esc',
])

const HIGH_RISK_ELEMENT_RE =
  /(?:\b(?:pay now|confirm payment|checkout|place order|purchase|delete permanently|permanent delete|erase all|format disk|factory reset|uninstall)\b|立即支付|确认支付|确认付款|提交订单|确认购买|永久删除|清空全部|格式化磁盘|恢复出厂)/i

export interface DesktopActionRisk {
  level: 'safe' | 'normal' | 'high'
  reason?: string
}

/**
 * Evaluates whether a desktop tool call is read-only/safe, normal interactive input, or a
 * high-risk credential/destructive/financial action that must retain an explicit confirmation floor.
 */
export function assessDesktopActionRisk(
  name: string,
  input: Record<string, unknown>,
  lastSnapshot?: DesktopSnapshot,
): DesktopActionRisk {
  if (name === 'desktop_screenshot' || name === 'desktop_wait' || name === 'desktop_annotate') {
    return { level: 'safe' }
  }
  if (name === 'desktop_window') {
    return String(input.action ?? '') === 'list' ? { level: 'safe' } : { level: 'normal' }
  }
  if (name === 'desktop_mouse') {
    const action = String(input.action ?? '')
    if (action === 'move' || action === 'scroll') return { level: 'safe' }
    const ref = typeof input.ref === 'string' ? input.ref.trim().toLowerCase() : ''
    if (ref && lastSnapshot?.elements) {
      const el = lastSnapshot.elements.find((e) => e.ref.toLowerCase() === ref)
      if (el) {
        if (el.isPassword || el.role === 'PasswordEdit') {
          return { level: 'high', reason: `Targeting password/credential field [${el.ref}]` }
        }
        if (el.name && HIGH_RISK_ELEMENT_RE.test(el.name)) {
          return { level: 'high', reason: `Targeting sensitive control [${el.ref}] "${el.name}"` }
        }
      }
    }
    return { level: 'normal' }
  }
  if (name === 'desktop_keyboard') {
    const action = String(input.action ?? '')
    if (action === 'hotkey' && Array.isArray(input.keys)) {
      const normalized = input.keys.map((k) => String(k).trim().toLowerCase()).filter(Boolean).join('+')
      if (HIGH_RISK_HOTKEYS.has(normalized)) {
        return { level: 'high', reason: `System/destructive shortcut (${normalized})` }
      }
    }
    return { level: 'normal' }
  }
  if (name === 'desktop_batch' && Array.isArray(input.steps)) {
    for (const rawStep of input.steps) {
      if (!rawStep || typeof rawStep !== 'object') continue
      const step = rawStep as Record<string, unknown>
      if (step.kind === 'mouse' && step.mouse && typeof step.mouse === 'object') {
        const sub = assessDesktopActionRisk('desktop_mouse', step.mouse as Record<string, unknown>, lastSnapshot)
        if (sub.level === 'high') return sub
      } else if (step.kind === 'keyboard' && step.keyboard && typeof step.keyboard === 'object') {
        const sub = assessDesktopActionRisk('desktop_keyboard', step.keyboard as Record<string, unknown>, lastSnapshot)
        if (sub.level === 'high') return sub
      }
    }
    return { level: 'normal' }
  }
  return { level: 'normal' }
}

export async function runComputerTool(
  bridge: ComputerHostBridge,
  name: string,
  input: Record<string, unknown>,
): Promise<{ output: string; isError: boolean; images?: ImageAttachment[]; snapshot?: DesktopSnapshot }> {
  try {
    const displayIndex =
      typeof input.displayIndex === 'number' && Number.isFinite(input.displayIndex) ? Math.max(0, Math.floor(input.displayIndex)) : undefined

    if (name === 'desktop_screenshot') {
      const snap = await bridge.screenshot({
        displayIndex,
        hideAtrium: Boolean(input.hideAtrium),
        ...(typeof input.som === 'boolean' ? { som: input.som } : {}),
      })
      const img = toDesktopImageAttachment(snap, 'desktop-screen')
      return {
        output: formatDesktopSnapshotText(snap),
        isError: Boolean(snap.error),
        images: img ? [img] : undefined,
        snapshot: snap,
      }
    }

    if (name === 'desktop_mouse') {
      const action = String(input.action ?? '') as DesktopMouseAction
      if (!MOUSE_ACTIONS.has(action)) {
        return { output: `Unsupported mouse action "${action}".`, isError: true }
      }
      const ref = typeof input.ref === 'string' && input.ref.trim() ? input.ref.trim() : undefined
      const rawX = Number(input.x)
      const rawY = Number(input.y)
      const hasCoords = Number.isFinite(rawX) && Number.isFinite(rawY)
      if (!ref && !hasCoords) {
        return { output: 'Either `ref` (e.g. "d1") or numeric `x` and `y` coordinates are required.', isError: true }
      }
      const snap = await bridge.mouse({
        action,
        x: hasCoords ? rawX : 0,
        y: hasCoords ? rawY : 0,
        ...(ref ? { ref } : {}),
        ...(typeof input.endX === 'number' && Number.isFinite(input.endX) ? { endX: input.endX } : {}),
        ...(typeof input.endY === 'number' && Number.isFinite(input.endY) ? { endY: input.endY } : {}),
        ...(typeof input.deltaX === 'number' && Number.isFinite(input.deltaX) ? { deltaX: input.deltaX } : {}),
        ...(typeof input.deltaY === 'number' && Number.isFinite(input.deltaY) ? { deltaY: input.deltaY } : {}),
        ...(input.button === 'left' || input.button === 'right' || input.button === 'middle' ? { button: input.button } : {}),
        displayIndex,
        captureAfter: input.captureAfter !== false,
      })
      const img = toDesktopImageAttachment(snap, `desktop-${action}`)
      return {
        output: formatDesktopSnapshotText(snap),
        isError: Boolean(snap.error),
        images: img ? [img] : undefined,
        snapshot: snap,
      }
    }

    if (name === 'desktop_keyboard') {
      const action = String(input.action ?? '')
      if (action !== 'type' && action !== 'key' && action !== 'hotkey') {
        return { output: '`action` must be `type`, `key`, or `hotkey`.', isError: true }
      }
      if (action === 'type' && (typeof input.text !== 'string' || input.text.length === 0)) {
        return { output: '`text` is required for `type`.', isError: true }
      }
      if (action === 'key' && (typeof input.key !== 'string' || !input.key.trim())) {
        return { output: '`key` is required for `key`.', isError: true }
      }
      const keys = Array.isArray(input.keys) ? input.keys.map((k) => String(k).trim()).filter(Boolean) : undefined
      if (action === 'hotkey' && (!keys || keys.length === 0)) {
        return { output: '`keys` array is required for `hotkey`.', isError: true }
      }
      const snap = await bridge.keyboard({
        action,
        ...(typeof input.text === 'string' ? { text: input.text } : {}),
        ...(typeof input.key === 'string' ? { key: input.key.trim() } : {}),
        ...(keys ? { keys } : {}),
        displayIndex,
        captureAfter: input.captureAfter !== false,
      })
      const img = toDesktopImageAttachment(snap, `desktop-${action}`)
      return {
        output: formatDesktopSnapshotText(snap),
        isError: Boolean(snap.error),
        images: img ? [img] : undefined,
        snapshot: snap,
      }
    }

    if (name === 'desktop_window') {
      const action = String(input.action ?? 'list')
      if (action !== 'list' && action !== 'focus' && action !== 'minimize' && action !== 'maximize' && action !== 'restore') {
        return { output: `Unsupported window action "${action}".`, isError: true }
      }
      const handle = typeof input.handle === 'string' ? input.handle.trim() : undefined
      const title = typeof input.title === 'string' ? input.title.trim() : undefined
      const processName = typeof input.processName === 'string' ? input.processName.trim() : undefined
      if (action !== 'list' && !handle && !title && !processName) {
        return { output: 'Specify `handle`, `title`, or `processName` to target a window.', isError: true }
      }
      const snap = await bridge.window({
        action,
        handle,
        title,
        processName,
        displayIndex,
        captureAfter: typeof input.captureAfter === 'boolean' ? input.captureAfter : action !== 'list',
      })
      const img = toDesktopImageAttachment(snap, `desktop-win-${action}`)
      return {
        output: formatDesktopSnapshotText(snap),
        isError: Boolean(snap.error),
        images: img ? [img] : undefined,
        snapshot: snap,
      }
    }

    if (name === 'desktop_wait') {
      const rawSec = typeof input.seconds === 'number' && Number.isFinite(input.seconds) ? input.seconds : 1.5
      const seconds = Math.max(0.2, Math.min(10, rawSec))
      const snap = await bridge.wait({ seconds, displayIndex })
      const img = toDesktopImageAttachment(snap, 'desktop-wait')
      return {
        output: formatDesktopSnapshotText(snap),
        isError: Boolean(snap.error),
        images: img ? [img] : undefined,
        snapshot: snap,
      }
    }

    if (name === 'desktop_annotate') {
      if (!bridge.annotate) {
        return { output: 'Screen annotation overlay is unavailable in this host.', isError: true }
      }
      const action = String(input.action ?? '')
      if (action !== 'show' && action !== 'clear') {
        return { output: '`action` must be `show` or `clear`.', isError: true }
      }
      if (action === 'clear') {
        const snap = await bridge.annotate({ action: 'clear', displayIndex })
        return { output: formatDesktopSnapshotText(snap), isError: Boolean(snap.error), snapshot: snap }
      }
      const rawItems = Array.isArray(input.items) ? input.items : []
      const items: DesktopAnnotationItem[] = []
      for (const raw of rawItems.slice(0, 12)) {
        if (!raw || typeof raw !== 'object') continue
        const obj = raw as Record<string, unknown>
        const kind = String(obj.kind ?? '') as DesktopAnnotationKind
        if (!ANNOTATION_KINDS.has(kind)) continue
        const ref = typeof obj.ref === 'string' && obj.ref.trim() ? obj.ref.trim() : undefined
        const x = typeof obj.x === 'number' && Number.isFinite(obj.x) ? obj.x : undefined
        const y = typeof obj.y === 'number' && Number.isFinite(obj.y) ? obj.y : undefined
        if (!ref && (x === undefined || y === undefined)) continue
        items.push({
          kind,
          ...(ref ? { ref } : {}),
          ...(x !== undefined ? { x } : {}),
          ...(y !== undefined ? { y } : {}),
          ...(typeof obj.width === 'number' && Number.isFinite(obj.width) ? { width: obj.width } : {}),
          ...(typeof obj.height === 'number' && Number.isFinite(obj.height) ? { height: obj.height } : {}),
          ...(typeof obj.toX === 'number' && Number.isFinite(obj.toX) ? { toX: obj.toX } : {}),
          ...(typeof obj.toY === 'number' && Number.isFinite(obj.toY) ? { toY: obj.toY } : {}),
          ...(typeof obj.label === 'string' && obj.label.trim() ? { label: obj.label.trim() } : {}),
          ...(typeof obj.color === 'string' && obj.color.trim() ? { color: obj.color.trim() } : {}),
        })
      }
      if (items.length === 0) {
        return {
          output: 'Provide at least one valid annotation item with `kind` and either `ref` or numeric `x`/`y`.',
          isError: true,
        }
      }
      const durationMs =
        typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
          ? Math.max(0, Math.min(30_000, Math.round(input.durationMs)))
          : undefined
      const snap = await bridge.annotate({ action: 'show', items, displayIndex, durationMs })
      return { output: formatDesktopSnapshotText(snap), isError: Boolean(snap.error), snapshot: snap }
    }

    if (name === 'desktop_batch') {
      if (!bridge.batch) {
        return { output: 'Desktop batch execution is unavailable in this host.', isError: true }
      }
      const rawSteps = Array.isArray(input.steps) ? input.steps : []
      if (rawSteps.length === 0) {
        return { output: '`steps` must contain at least 1 desktop step (max 8).', isError: true }
      }
      const steps: DesktopBatchStep[] = []
      for (const raw of rawSteps.slice(0, MAX_DESKTOP_BATCH_STEPS)) {
        if (!raw || typeof raw !== 'object') {
          return { output: 'Each step in `steps` must be an object with a `kind`.', isError: true }
        }
        const obj = raw as Record<string, unknown>
        const kind = String(obj.kind ?? '')
        if (kind === 'mouse') {
          const m = (obj.mouse && typeof obj.mouse === 'object' ? obj.mouse : obj) as Record<string, unknown>
          const action = String(m.action ?? '') as DesktopMouseAction
          if (!MOUSE_ACTIONS.has(action)) {
            return { output: `Invalid mouse action "${action}" in desktop_batch.`, isError: true }
          }
          const ref = typeof m.ref === 'string' && m.ref.trim() ? m.ref.trim() : undefined
          const x = Number(m.x)
          const y = Number(m.y)
          const hasCoords = Number.isFinite(x) && Number.isFinite(y)
          if (!ref && !hasCoords) {
            return { output: 'Batch mouse step requires `ref` or numeric `x` and `y`.', isError: true }
          }
          steps.push({
            kind: 'mouse',
            mouse: {
              action,
              x: hasCoords ? x : 0,
              y: hasCoords ? y : 0,
              ...(ref ? { ref } : {}),
              ...(typeof m.endX === 'number' && Number.isFinite(m.endX) ? { endX: m.endX } : {}),
              ...(typeof m.endY === 'number' && Number.isFinite(m.endY) ? { endY: m.endY } : {}),
              ...(typeof m.deltaX === 'number' && Number.isFinite(m.deltaX) ? { deltaX: m.deltaX } : {}),
              ...(typeof m.deltaY === 'number' && Number.isFinite(m.deltaY) ? { deltaY: m.deltaY } : {}),
              ...(m.button === 'left' || m.button === 'right' || m.button === 'middle' ? { button: m.button } : {}),
              ...(typeof m.displayIndex === 'number' && Number.isFinite(m.displayIndex)
                ? { displayIndex: Math.max(0, Math.floor(m.displayIndex)) }
                : {}),
            },
          })
        } else if (kind === 'keyboard') {
          const k = (obj.keyboard && typeof obj.keyboard === 'object' ? obj.keyboard : obj) as Record<string, unknown>
          const action = String(k.action ?? '')
          if (action !== 'type' && action !== 'key' && action !== 'hotkey') {
            return { output: `Invalid keyboard action "${action}" in desktop_batch.`, isError: true }
          }
          const keys = Array.isArray(k.keys) ? k.keys.map((v) => String(v).trim()).filter(Boolean) : undefined
          if (action === 'type' && (typeof k.text !== 'string' || k.text.length === 0)) {
            return { output: 'Batch keyboard `type` step requires `text`.', isError: true }
          }
          if (action === 'key' && (typeof k.key !== 'string' || !k.key.trim())) {
            return { output: 'Batch keyboard `key` step requires `key`.', isError: true }
          }
          if (action === 'hotkey' && (!keys || keys.length === 0)) {
            return { output: 'Batch keyboard `hotkey` step requires `keys`.', isError: true }
          }
          steps.push({
            kind: 'keyboard',
            keyboard: {
              action,
              ...(typeof k.text === 'string' ? { text: k.text } : {}),
              ...(typeof k.key === 'string' ? { key: k.key.trim() } : {}),
              ...(keys ? { keys } : {}),
            },
          })
        } else if (kind === 'window') {
          const w = (obj.window && typeof obj.window === 'object' ? obj.window : obj) as Record<string, unknown>
          const action = String(w.action ?? 'focus')
          if (action !== 'list' && action !== 'focus' && action !== 'minimize' && action !== 'maximize' && action !== 'restore') {
            return { output: `Invalid window action "${action}" in desktop_batch.`, isError: true }
          }
          steps.push({
            kind: 'window',
            window: {
              action,
              ...(typeof w.handle === 'string' && w.handle.trim() ? { handle: w.handle.trim() } : {}),
              ...(typeof w.title === 'string' && w.title.trim() ? { title: w.title.trim() } : {}),
              ...(typeof w.processName === 'string' && w.processName.trim() ? { processName: w.processName.trim() } : {}),
            },
          })
        } else if (kind === 'wait') {
          const sec = typeof obj.seconds === 'number' && Number.isFinite(obj.seconds) ? Math.max(0.1, Math.min(5, obj.seconds)) : 0.6
          steps.push({ kind: 'wait', seconds: sec })
        } else if (kind === 'annotate') {
          const a = (obj.annotate && typeof obj.annotate === 'object' ? obj.annotate : obj) as Record<string, unknown>
          const action = a.action === 'clear' ? 'clear' : 'show'
          steps.push({
            kind: 'annotate',
            annotate: {
              action,
              ...(Array.isArray(a.items) ? { items: a.items as DesktopAnnotationItem[] } : {}),
              ...(typeof a.durationMs === 'number' ? { durationMs: a.durationMs } : {}),
            },
          })
        } else {
          return { output: `Unsupported desktop_batch step kind "${kind}".`, isError: true }
        }
      }

      const stepDelayMs =
        typeof input.stepDelayMs === 'number' && Number.isFinite(input.stepDelayMs)
          ? Math.max(20, Math.min(1000, Math.round(input.stepDelayMs)))
          : undefined
      const snap = await bridge.batch({
        steps,
        displayIndex,
        stepDelayMs,
        captureAfter: input.captureAfter !== false,
      })
      const img = toDesktopImageAttachment(snap, 'desktop-batch')
      return {
        output: formatDesktopSnapshotText(snap),
        isError: Boolean(snap.error),
        images: img ? [img] : undefined,
        snapshot: snap,
      }
    }

    return { output: `Unknown computer tool "${name}".`, isError: true }
  } catch (err) {
    return { output: err instanceof Error ? err.message : String(err), isError: true }
  }
}
