// OS-level Desktop Computer Use tools for AgentLoop (screen capture, mouse, keyboard, window control).
import { readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import type {
  ComputerUseHudState,
  DesktopKeyboardInput,
  DesktopMouseAction,
  DesktopMouseInput,
  DesktopSnapshot,
  DesktopWindowInput,
  ImageAttachment,
  ToolInfo,
} from '../../shared/types.ts'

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

export const COMPUTER_TOOLS: ToolInfo[] = [
  {
    name: 'desktop_screenshot',
    description:
      'Capture the current OS desktop screen image, Atrium virtual cursor coordinates, display list, visible application windows, and interactive UI Automation element refs (`d1`, `d2`, ...) for the active window. Returned refs (`ref: "d1"`) and coordinates `(x, y)` map directly to `desktop_mouse`. ALWAYS use this instead of PowerShell/Python screen-capture scripts when Global OS Desktop Control is enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        displayIndex: { type: 'number', description: 'Display index (0 is primary display). Defaults to 0.' },
        hideAtrium: {
          type: 'boolean',
          description: 'Minimize the main Atrium window briefly so obscured desktop apps become visible (default false).',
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
]

export interface ComputerHostBridge {
  screenshot(opts?: { displayIndex?: number; hideAtrium?: boolean }): Promise<DesktopSnapshot>
  mouse(input: DesktopMouseInput): Promise<DesktopSnapshot>
  keyboard(input: DesktopKeyboardInput): Promise<DesktopSnapshot>
  window(input: DesktopWindowInput): Promise<DesktopSnapshot>
  wait(opts?: { seconds?: number; displayIndex?: number }): Promise<DesktopSnapshot>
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
      lines.push(`  [${el.ref}] ${el.role}${label} (x=${el.centerX}, y=${el.centerY}, ${el.width}x${el.height})`)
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
  return name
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

    return { output: `Unknown computer tool "${name}".`, isError: true }
  } catch (err) {
    return { output: err instanceof Error ? err.message : String(err), isError: true }
  }
}
