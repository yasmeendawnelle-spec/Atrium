// Main-process OS Desktop Computer Use controller: multi-monitor screen capture,
// coordinate translation, dedicated Atrium virtual desktop cursor overlay, cursorless input dispatch,
// floating always-on-top stop HUD, and panic shortcut.
import { app, BrowserWindow, desktopCapturer, globalShortcut, nativeTheme, screen, type Display } from 'electron'
import {
  computeScreenshotDimensions,
  mapDipPointToScreenshot,
  mapDipRectToScreenshot,
  mapScreenshotPointToDip,
} from '../shared/desktopGeometry.ts'
import type {
  ComputerUseHudState,
  DesktopDisplayInfo,
  DesktopElementInfo,
  DesktopKeyboardInput,
  DesktopMouseAction,
  DesktopMouseInput,
  DesktopSnapshot,
  DesktopWindowInfo,
  DesktopWindowInput,
} from '../shared/types.ts'
import { DesktopWorker } from './desktopDriver.ts'

const EMERGENCY_STOP_SHORTCUT = 'Alt+Shift+X'
const CURSOR_WIN_WIDTH = 240
const CURSOR_WIN_HEIGHT = 80
const CURSOR_HOTSPOT_X = 20
const CURSOR_HOTSPOT_Y = 20

type VirtualCursorAction = DesktopMouseAction | 'type' | 'key' | 'hotkey' | 'capture' | 'window' | 'idle'

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;',
  )
}

function formatCursorActionTag(action: VirtualCursorAction, zh: boolean): string {
  if (zh) {
    switch (action) {
      case 'click':
        return '点击'
      case 'double_click':
        return '双击'
      case 'right_click':
        return '右键'
      case 'middle_click':
        return '中键'
      case 'drag':
        return '拖拽'
      case 'scroll':
        return '滚动'
      case 'down':
        return '按下'
      case 'up':
        return '松开'
      case 'type':
        return '输入'
      case 'key':
      case 'hotkey':
        return '按键'
      case 'move':
        return '移动'
      case 'capture':
        return '截屏'
      case 'window':
        return '窗口'
      default:
        return '就绪'
    }
  }
  switch (action) {
    case 'double_click':
      return 'Double Click'
    case 'right_click':
      return 'Right Click'
    case 'middle_click':
      return 'Middle Click'
    case 'click':
      return 'Click'
    case 'drag':
      return 'Drag'
    case 'scroll':
      return 'Scroll'
    case 'down':
      return 'Mouse Down'
    case 'up':
      return 'Mouse Up'
    case 'type':
      return 'Type'
    case 'key':
    case 'hotkey':
      return 'Key'
    case 'move':
      return 'Move'
    case 'capture':
      return 'Scan'
    case 'window':
      return 'Window'
    default:
      return 'Ready'
  }
}

function buildDesktopVirtualCursorHtml(initialPillText: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Atrium Virtual Cursor</title><style>
    *{box-sizing:border-box;margin:0;padding:0}
    html,body{width:100%;height:100%;overflow:hidden;background:transparent;pointer-events:none;user-select:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
    @keyframes atriumRipple{
      0%{transform:translate(-50%,-50%) scale(0.32);opacity:0.95}
      100%{transform:translate(-50%,-50%) scale(2.15);opacity:0}
    }
    .root{position:relative;width:100%;height:100%}
    .ripple{
      position:absolute;
      left:${CURSOR_HOTSPOT_X}px;
      top:${CURSOR_HOTSPOT_Y}px;
      width:26px;
      height:26px;
      border-radius:999px;
      border:2px solid #d96b43;
      background:rgba(217,107,67,0.18);
      animation:atriumRipple 540ms ease-out forwards;
    }
    .pointer{
      position:absolute;
      left:${CURSOR_HOTSPOT_X - 4}px;
      top:${CURSOR_HOTSPOT_Y - 3}px;
      filter:drop-shadow(0 2px 5px rgba(0,0,0,0.38));
    }
    .badge{
      position:absolute;
      left:${CURSOR_HOTSPOT_X + 14}px;
      top:${CURSOR_HOTSPOT_Y + 15}px;
      max-width:${CURSOR_WIN_WIDTH - CURSOR_HOTSPOT_X - 18}px;
      overflow:hidden;
      text-overflow:ellipsis;
      padding:2px 8px;
      border-radius:999px;
      background:#1d1c1a;
      color:#fbfaf7;
      border:1px solid rgba(255,255,255,0.24);
      font-size:10.5px;
      font-weight:600;
      line-height:15px;
      white-space:nowrap;
      box-shadow:0 2px 8px rgba(0,0,0,0.28);
    }
  </style></head><body>
    <div class="root" id="root">
      <svg class="pointer" width="22" height="22" viewBox="0 0 24 24" fill="none">
        <path d="M4 3L11.2 20.2L13.7 13.7L20.2 11.2L4 3Z" fill="#d96b43" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/>
      </svg>
      <span class="badge" id="badge">${escapeHtml(initialPillText)}</span>
    </div>
    <script>
      window.__updateAtriumDesktopCursor = function(pillText, pulse) {
        var b = document.getElementById('badge');
        if (b) b.textContent = pillText;
        var root = document.getElementById('root');
        if (!root) return;
        var old = root.querySelector('.ripple');
        if (old) old.remove();
        if (pulse) {
          var r = document.createElement('span');
          r.className = 'ripple';
          root.insertBefore(r, root.firstChild);
        }
      };
    </script>
  </body></html>`
}

function buildHudHtml(label: string, dark: boolean, zh: boolean): string {
  const bg = dark ? '#1f1e1b' : '#ffffff'
  const fg = dark ? '#f0efe9' : '#22211f'
  const border = dark ? 'rgba(255,255,255,0.16)' : 'rgba(28,25,20,0.14)'
  const badgeBg = dark ? 'rgba(255,255,255,0.08)' : 'rgba(28,25,20,0.06)'
  const title = label || (zh ? 'Atrium 专用光标正在操控桌面' : 'Atrium Virtual Cursor Active')
  const stopText = zh ? '紧急停止' : 'Stop'
  return `<!doctype html><html><head><meta charset="utf-8"><title>Atrium HUD</title><style>
    *{box-sizing:border-box;margin:0;padding:0}
    html,body{width:100%;height:100%;overflow:hidden;background:transparent;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;user-select:none}
    .pill{width:100%;height:100%;display:flex;align-items:center;gap:8px;padding:0 10px 0 12px;border-radius:999px;background:${bg};color:${fg};border:1px solid ${border};font-size:12px}
    .dot{width:8px;height:8px;border-radius:50%;background:#d96b43;flex:none;animation:pulse 1.3s ease-in-out infinite}
    @keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:0.45;transform:scale(0.82)}}
    .label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
    .kbd{font-size:10px;opacity:0.75;background:${badgeBg};padding:2px 6px;border-radius:6px;font-family:ui-monospace,Consolas,monospace;flex:none}
    .stop{display:inline-flex;align-items:center;height:24px;padding:0 10px;border-radius:999px;background:#d9483b;color:#fff;font-size:11px;font-weight:600;text-decoration:none;flex:none}
    .stop:hover{background:#c23b2f}
  </style></head><body>
    <div class="pill">
      <span class="dot"></span>
      <span class="label" id="lbl">${escapeHtml(title)}</span>
      <span class="kbd">${EMERGENCY_STOP_SHORTCUT}</span>
      <a class="stop" href="hud://stop">${stopText}</a>
    </div>
  </body></html>`
}

export function matchTargetWindow(
  windows: DesktopWindowInfo[],
  query: Pick<DesktopWindowInput, 'handle' | 'title' | 'processName'>,
): DesktopWindowInfo | undefined {
  if (query.handle?.trim()) {
    const clean = query.handle.trim()
    const exact = windows.find((w) => w.hwnd === clean)
    if (exact) return exact
  }
  const titleNeedle = query.title?.trim().toLowerCase()
  const procNeedle = query.processName?.trim().toLowerCase()
  if (titleNeedle && procNeedle) {
    const both = windows.find(
      (w) => w.title.toLowerCase().includes(titleNeedle) && w.processName.toLowerCase().includes(procNeedle),
    )
    if (both) return both
  }
  if (titleNeedle) {
    const byTitle = windows.find((w) => w.title.toLowerCase().includes(titleNeedle))
    if (byTitle) return byTitle
  }
  if (procNeedle) {
    const byProc = windows.find((w) => w.processName.toLowerCase().includes(procNeedle))
    if (byProc) return byProc
  }
  return undefined
}

export class ComputerController {
  private readonly worker: DesktopWorker
  private readonly getMainWindows: () => BrowserWindow[]
  private readonly onEmergencyStop: () => void
  private readonly skipHud: boolean
  private readonly displayMeta = new Map<number, DesktopDisplayInfo>()
  private readonly lastElements = new Map<string, { x: number; y: number; displayIndex: number; role: string; name: string }>()
  private hudWin: BrowserWindow | null = null
  private hudVisible = false
  private hudLabel = ''
  private cursorWin: BrowserWindow | null = null
  private cursorVisible = false
  private virtualCursor: {
    dipX: number
    dipY: number
    action: VirtualCursorAction
    updatedAt: number
  } | null = null
  private shortcutArmed = false
  private aborted = false

  constructor(opts: {
    userDataDir: string
    getMainWindows: () => BrowserWindow[]
    onEmergencyStop: () => void
    skipHud?: boolean
  }) {
    this.worker = new DesktopWorker(opts.userDataDir)
    this.getMainWindows = opts.getMainWindows
    this.onEmergencyStop = opts.onEmergencyStop
    this.skipHud = Boolean(opts.skipHud)
  }

  private orderedDisplays(): Display[] {
    const primary = screen.getPrimaryDisplay()
    const all = screen.getAllDisplays()
    const others = all
      .filter((d) => d.id !== primary.id)
      .sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y)
    return [primary, ...others]
  }

  private resolveDisplay(displayIndex?: number): { index: number; display: Display; all: DesktopDisplayInfo[] } {
    const ordered = this.orderedDisplays()
    const idx =
      typeof displayIndex === 'number' && Number.isFinite(displayIndex) && displayIndex >= 0 && displayIndex < ordered.length
        ? Math.floor(displayIndex)
        : 0
    const all: DesktopDisplayInfo[] = ordered.map((d, index) => {
      const cached = this.displayMeta.get(index)
      const scaled = computeScreenshotDimensions(d.bounds.width, d.bounds.height, 1280)
      return {
        index,
        id: String(d.id),
        primary: index === 0,
        bounds: { ...d.bounds },
        scaleFactor: d.scaleFactor || 1,
        shotWidth: cached && cached.id === String(d.id) ? cached.shotWidth : scaled.width,
        shotHeight: cached && cached.id === String(d.id) ? cached.shotHeight : scaled.height,
      }
    })
    return { index: idx, display: ordered[idx]!, all }
  }

  private toDipPoint(pt: { x: number; y: number }): { x: number; y: number } {
    if (process.platform === 'darwin') {
      return { x: Math.round(pt.x), y: Math.round(pt.y) }
    }
    try {
      return screen.screenToDipPoint(pt)
    } catch {
      return { x: Math.round(pt.x), y: Math.round(pt.y) }
    }
  }

  private toWorkerPoint(dip: { x: number; y: number }): { x: number; y: number } {
    if (process.platform === 'darwin') {
      return { x: Math.round(dip.x), y: Math.round(dip.y) }
    }
    try {
      return screen.dipToScreenPoint(dip)
    } catch {
      return { x: Math.round(dip.x), y: Math.round(dip.y) }
    }
  }

  private resolveVirtualCursorDip(display: Display): { x: number; y: number } {
    if (this.virtualCursor) {
      return { x: this.virtualCursor.dipX, y: this.virtualCursor.dipY }
    }
    return {
      x: display.bounds.x + Math.round(display.bounds.width / 2),
      y: display.bounds.y + Math.round(display.bounds.height / 2),
    }
  }

  async prewarm(): Promise<void> {
    if (this.skipHud) return
    await this.worker.prewarm().catch(() => undefined)
  }

  private moveCursorWindow(win: BrowserWindow, dipX: number, dipY: number): void {
    if (win.isDestroyed()) return
    // Use setBounds (not setPosition) to prevent Electron Windows HiDPI transparent-window sizing drift.
    win.setBounds({
      x: Math.round(dipX - CURSOR_HOTSPOT_X),
      y: Math.round(dipY - CURSOR_HOTSPOT_Y),
      width: CURSOR_WIN_WIDTH,
      height: CURSOR_WIN_HEIGHT,
    })
  }

  private keepCursorOnTop(win?: BrowserWindow | null): void {
    const target = win ?? this.cursorWin
    if (!target || target.isDestroyed() || !this.cursorVisible) return
    try {
      target.setAlwaysOnTop(true, 'screen-saver')
      target.moveTop()
    } catch {
      /* ignore */
    }
  }

  private async ensureCursorWindow(initialDip: { x: number; y: number }, pillText: string): Promise<BrowserWindow | null> {
    if (this.skipHud) return null
    if (this.cursorWin && !this.cursorWin.isDestroyed()) {
      return this.cursorWin
    }
    const win = new BrowserWindow({
      title: 'Atrium Virtual Cursor',
      width: CURSOR_WIN_WIDTH,
      height: CURSOR_WIN_HEIGHT,
      x: Math.round(initialDip.x - CURSOR_HOTSPOT_X),
      y: Math.round(initialDip.y - CURSOR_HOTSPOT_Y),
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    })
    // Pure click-through (WITHOUT { forward: true }): keeps WS_EX_LAYERED | WS_EX_TRANSPARENT permanently
    // set on Windows so WindowFromPoint and real physical clicks pass straight through the virtual cursor.
    win.setIgnoreMouseEvents(true)
    win.setAlwaysOnTop(true, 'screen-saver')
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    this.cursorWin = win
    const html = buildDesktopVirtualCursorHtml(pillText)
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => undefined)
    return !win.isDestroyed() ? win : null
  }

  private async updateVirtualCursorOverlay(
    targetDip: { x: number; y: number },
    action: VirtualCursorAction,
    opts?: { animate?: boolean; detail?: string },
  ): Promise<void> {
    const prev = this.virtualCursor
    this.virtualCursor = {
      dipX: Math.round(targetDip.x),
      dipY: Math.round(targetDip.y),
      action,
      updatedAt: Date.now(),
    }
    if (this.skipHud) return

    const zh = app.getLocale().toLowerCase().startsWith('zh')
    const tag = formatCursorActionTag(action, zh)
    const cleanDetail = opts?.detail?.trim()
    const pillText = cleanDetail ? `Atrium · ${tag} · ${cleanDetail.slice(0, 18)}` : `Atrium · ${tag}`
    const isPulse =
      action === 'click' ||
      action === 'double_click' ||
      action === 'right_click' ||
      action === 'middle_click' ||
      action === 'drag' ||
      action === 'scroll' ||
      action === 'down' ||
      action === 'type'

    const startDip = prev ? { x: prev.dipX, y: prev.dipY } : targetDip
    const win = await this.ensureCursorWindow(startDip, pillText)
    if (!win || win.isDestroyed() || this.aborted) return

    if (!this.cursorVisible) {
      this.moveCursorWindow(win, startDip.x, startDip.y)
      win.showInactive()
      this.cursorVisible = true
      this.keepCursorOnTop(win)
    }

    const dx = targetDip.x - startDip.x
    const dy = targetDip.y - startDip.y
    const dist = Math.hypot(dx, dy)
    if (opts?.animate !== false && prev && dist > 12) {
      const steps = 6
      for (let i = 1; i <= steps; i++) {
        if (this.aborted || win.isDestroyed()) return
        const t = 1 - Math.pow(1 - i / steps, 3)
        this.moveCursorWindow(win, startDip.x + dx * t, startDip.y + dy * t)
        if (i < steps) await new Promise((r) => setTimeout(r, 12))
      }
    } else {
      this.moveCursorWindow(win, targetDip.x, targetDip.y)
    }
    this.keepCursorOnTop(win)

    if (!win.isDestroyed()) {
      await win.webContents
        .executeJavaScript(
          `window.__updateAtriumDesktopCursor && window.__updateAtriumDesktopCursor(${JSON.stringify(pillText)}, ${
            isPulse ? 'true' : 'false'
          });`,
        )
        .catch(() => undefined)
    }
  }

  private hideVirtualCursor(): void {
    this.cursorVisible = false
    if (this.cursorWin && !this.cursorWin.isDestroyed()) {
      this.cursorWin.hide()
    }
  }

  private async listMappedWindows(meta: DesktopDisplayInfo): Promise<DesktopWindowInfo[]> {
    let raw: DesktopWindowInfo[] = []
    try {
      raw = await this.worker.listWindows()
    } catch {
      return []
    }
    return raw
      .filter((w) => w.title !== 'Atrium Virtual Cursor' && w.title !== 'Atrium HUD')
      .map((w) => {
        const topLeftDip = this.toDipPoint({ x: w.x, y: w.y })
        const botRightDip = this.toDipPoint({ x: w.x + w.width, y: w.y + w.height })
        const dipRect = {
          x: topLeftDip.x,
          y: topLeftDip.y,
          width: Math.max(1, botRightDip.x - topLeftDip.x),
          height: Math.max(1, botRightDip.y - topLeftDip.y),
        }
        const mapped = mapDipRectToScreenshot(dipRect, meta)
        return { ...w, x: mapped.x, y: mapped.y, width: mapped.width, height: mapped.height }
      })
  }

  private async listMappedElements(meta: DesktopDisplayInfo, windows: DesktopWindowInfo[]): Promise<DesktopElementInfo[]> {
    const activeWin = windows.find((w) => w.foreground) ?? windows[0]
    let raw: Array<{ role: string; name: string; x: number; y: number; width: number; height: number; windowTitle?: string }> = []
    try {
      raw = await this.worker.listElements({ hwnd: activeWin?.hwnd, maxCount: 50 })
    } catch {
      return []
    }
    this.lastElements.clear()
    const out: DesktopElementInfo[] = []
    for (const el of raw) {
      const topLeftDip = this.toDipPoint({ x: el.x, y: el.y })
      const botRightDip = this.toDipPoint({ x: el.x + el.width, y: el.y + el.height })
      const dipRect = {
        x: topLeftDip.x,
        y: topLeftDip.y,
        width: Math.max(1, botRightDip.x - topLeftDip.x),
        height: Math.max(1, botRightDip.y - topLeftDip.y),
      }
      const mapped = mapDipRectToScreenshot(dipRect, meta)
      const centerX = Math.max(0, Math.min(meta.shotWidth - 1, Math.round(mapped.x + mapped.width / 2)))
      const centerY = Math.max(0, Math.min(meta.shotHeight - 1, Math.round(mapped.y + mapped.height / 2)))
      const ref = `d${out.length + 1}`
      this.lastElements.set(ref, {
        x: centerX,
        y: centerY,
        displayIndex: meta.index,
        role: el.role,
        name: el.name,
      })
      out.push({
        ref,
        role: el.role,
        name: el.name,
        x: mapped.x,
        y: mapped.y,
        width: mapped.width,
        height: mapped.height,
        centerX,
        centerY,
        ...(el.windowTitle ? { windowTitle: el.windowTitle } : {}),
      })
    }
    return out
  }

  async capture(opts?: {
    displayIndex?: number
    hideAtrium?: boolean
    captureImage?: boolean
  }): Promise<DesktopSnapshot> {
    this.aborted = false
    if (opts?.hideAtrium) {
      for (const win of this.getMainWindows()) {
        if (!win.isDestroyed() && win.isVisible() && !win.isMinimized()) {
          win.minimize()
        }
      }
      await new Promise((r) => setTimeout(r, 220))
    }

    const { index, display, all } = this.resolveDisplay(opts?.displayIndex)
    if (opts?.captureImage !== false && this.hudVisible && !this.cursorVisible && !this.aborted) {
      await this.updateVirtualCursorOverlay(this.resolveVirtualCursorDip(display), 'capture', { animate: false })
    }
    const targetDims = computeScreenshotDimensions(display.bounds.width, display.bounds.height, 1280)
    let screenshotDataUrl: string | undefined
    let shotWidth = targetDims.width
    let shotHeight = targetDims.height
    let error: string | undefined

    if (opts?.captureImage !== false) {
      try {
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: targetDims,
        })
        const match =
          sources.find((s) => s.display_id && s.display_id === String(display.id)) ??
          sources[index] ??
          sources[0]
        if (match && !match.thumbnail.isEmpty()) {
          const size = match.thumbnail.getSize()
          if (size.width > 0 && size.height > 0) {
            shotWidth = size.width
            shotHeight = size.height
            screenshotDataUrl = `data:image/jpeg;base64,${match.thumbnail.toJPEG(88).toString('base64')}`
          }
        } else {
          error = 'Desktop screen source returned an empty capture.'
        }
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
      }
    }

    const meta: DesktopDisplayInfo = {
      index,
      id: String(display.id),
      primary: index === 0,
      bounds: { ...display.bounds },
      scaleFactor: display.scaleFactor || 1,
      shotWidth,
      shotHeight,
    }
    this.displayMeta.set(index, meta)
    const displays = all.map((d) => (d.index === index ? meta : d))

    const cursorDip = this.resolveVirtualCursorDip(display)
    const windows = await this.listMappedWindows(meta)
    const elements = opts?.captureImage !== false ? await this.listMappedElements(meta, windows) : []
    const mappedCursor = mapDipPointToScreenshot(cursorDip.x, cursorDip.y, meta)

    return {
      displayIndex: index,
      displays,
      shotWidth,
      shotHeight,
      cursor: {
        ...mappedCursor,
        action: this.virtualCursor?.action ?? 'idle',
        virtual: true,
      },
      windows,
      ...(elements.length > 0 ? { elements } : {}),
      screenshotDataUrl,
      ...(error ? { error } : {}),
    }
  }

  async mouse(input: DesktopMouseInput): Promise<DesktopSnapshot> {
    this.aborted = false
    let targetX = input.x
    let targetY = input.y
    let displayIndex = input.displayIndex ?? 0
    if (input.ref?.trim()) {
      const refKey = input.ref.trim().toLowerCase()
      const hit = this.lastElements.get(refKey)
      if (!hit) {
        throw new Error(
          `Unknown desktop element ref "${input.ref}". Call desktop_screenshot first to refresh interactive UI element refs.`,
        )
      }
      targetX = hit.x
      targetY = hit.y
      if (input.displayIndex === undefined) displayIndex = hit.displayIndex
    }
    const { index, display } = this.resolveDisplay(displayIndex)
    const cached = this.displayMeta.get(index)
    const scaled = computeScreenshotDimensions(display.bounds.width, display.bounds.height, 1280)
    const meta: DesktopDisplayInfo =
      cached && cached.id === String(display.id)
        ? cached
        : {
            index,
            id: String(display.id),
            primary: index === 0,
            bounds: { ...display.bounds },
            scaleFactor: display.scaleFactor || 1,
            shotWidth: scaled.width,
            shotHeight: scaled.height,
          }

    const startDip = mapScreenshotPointToDip(targetX, targetY, meta)
    const startPhys = this.toWorkerPoint(startDip)
    let endDip: { x: number; y: number } | undefined
    let endPhys: { x: number; y: number } | undefined
    if (input.action === 'drag') {
      endDip = mapScreenshotPointToDip(input.endX ?? targetX, input.endY ?? targetY, meta)
      endPhys = this.toWorkerPoint(endDip)
    }

    // Move Atrium's dedicated desktop virtual cursor overlay without touching physical OS mouse.
    await this.updateVirtualCursorOverlay(startDip, input.action === 'drag' ? 'move' : input.action)
    if (this.aborted) {
      return this.capture({ displayIndex: index, captureImage: false })
    }

    const dispatchPromise = this.worker.mouse({
      action: input.action,
      x: startPhys.x,
      y: startPhys.y,
      endX: endPhys?.x,
      endY: endPhys?.y,
      deltaX: input.deltaX ?? 0,
      deltaY: input.action === 'scroll' ? (input.deltaY ?? 360) : (input.deltaY ?? 0),
      button: input.button,
    })

    if (input.action === 'drag' && endDip) {
      await Promise.all([dispatchPromise, this.updateVirtualCursorOverlay(endDip, 'drag')])
    } else {
      await dispatchPromise
    }
    this.keepCursorOnTop()

    if (input.captureAfter === false) {
      return this.capture({ displayIndex: index, captureImage: false })
    }
    await new Promise((r) => setTimeout(r, 220))
    if (this.aborted) {
      return this.capture({ displayIndex: index, captureImage: false })
    }
    return this.capture({ displayIndex: index, captureImage: true })
  }

  async keyboard(input: DesktopKeyboardInput): Promise<DesktopSnapshot> {
    this.aborted = false
    const displayIndex = input.displayIndex ?? 0
    const { display } = this.resolveDisplay(displayIndex)
    const curDip = this.resolveVirtualCursorDip(display)
    const detail =
      input.action === 'hotkey'
        ? (input.keys ?? []).join('+')
        : input.action === 'key'
          ? input.key
          : input.text?.replace(/\s+/g, ' ').trim()
    await this.updateVirtualCursorOverlay(curDip, input.action, { animate: false, detail })

    if (input.action === 'type') {
      await this.worker.typeText(input.text ?? '')
    } else if (input.action === 'key') {
      await this.worker.keyChordTokens([input.key ?? ''])
    } else if (input.action === 'hotkey') {
      await this.worker.keyChordTokens(input.keys ?? [])
    } else {
      throw new Error(`Unsupported keyboard action "${String(input.action)}".`)
    }

    if (input.captureAfter === false) {
      return this.capture({ displayIndex, captureImage: false })
    }
    await new Promise((r) => setTimeout(r, 200))
    if (this.aborted) {
      return this.capture({ displayIndex, captureImage: false })
    }
    return this.capture({ displayIndex, captureImage: true })
  }

  async window(input: DesktopWindowInput): Promise<DesktopSnapshot> {
    this.aborted = false
    const displayIndex = input.displayIndex ?? 0
    if (input.action === 'list') {
      return this.capture({ displayIndex, captureImage: Boolean(input.captureAfter) })
    }

    const windows = await this.worker.listWindows()
    const target = matchTargetWindow(windows, input)
    if (!target) {
      throw new Error(
        `No matching desktop window found for ${JSON.stringify({
          handle: input.handle,
          title: input.title,
          processName: input.processName,
        })}.`,
      )
    }
    if (input.action === 'focus') {
      await this.worker.focusWindow(target.hwnd)
    } else {
      await this.worker.setWindowState(target.hwnd, input.action)
    }
    if (input.action !== 'minimize' && target.width > 0 && target.height > 0) {
      const centerDip = this.toDipPoint({
        x: Math.round(target.x + target.width / 2),
        y: Math.round(target.y + target.height / 2),
      })
      await this.updateVirtualCursorOverlay(centerDip, 'window', { detail: target.processName || target.title })
    } else {
      this.keepCursorOnTop()
    }
    if (input.captureAfter === false) {
      return this.capture({ displayIndex, captureImage: false })
    }
    await new Promise((r) => setTimeout(r, 220))
    if (this.aborted) {
      return this.capture({ displayIndex, captureImage: false })
    }
    return this.capture({ displayIndex, captureImage: true })
  }

  async wait(opts?: { seconds?: number; displayIndex?: number }): Promise<DesktopSnapshot> {
    this.aborted = false
    const ms = Math.max(200, Math.min(10_000, Math.round((opts?.seconds ?? 1.5) * 1000)))
    const deadline = Date.now() + ms
    while (!this.aborted && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(150, Math.max(20, deadline - Date.now()))))
    }
    return this.capture({ displayIndex: opts?.displayIndex, captureImage: !this.aborted })
  }

  async setHud(state: ComputerUseHudState): Promise<void> {
    if (this.skipHud) return
    if (!state.active) {
      this.hideHud()
      return
    }
    this.aborted = false
    this.hudLabel = state.label ?? ''
    this.armShortcut(true)
    const zh = app.getLocale().toLowerCase().startsWith('zh')
    const html = buildHudHtml(this.hudLabel, nativeTheme.shouldUseDarkColors, zh)

    if (!this.hudWin || this.hudWin.isDestroyed()) {
      const workArea = screen.getPrimaryDisplay().workArea
      const width = 384
      const height = 40
      const x = workArea.x + Math.round((workArea.width - width) / 2)
      const y = workArea.y + 8
      const win = new BrowserWindow({
        title: 'Atrium HUD',
        width,
        height,
        x,
        y,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        closable: false,
        skipTaskbar: true,
        focusable: false,
        alwaysOnTop: true,
        hasShadow: true,
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          spellcheck: false,
        },
      })
      win.setAlwaysOnTop(true, 'screen-saver')
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      win.webContents.on('will-navigate', (event, url) => {
        if (url.startsWith('hud://stop')) {
          event.preventDefault()
          this.triggerEmergencyStop()
        }
      })
      this.hudWin = win
      await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      if (!win.isDestroyed()) {
        win.showInactive()
        this.hudVisible = true
      }
      if (!this.cursorVisible && !this.aborted) {
        const primary = screen.getPrimaryDisplay()
        await this.updateVirtualCursorOverlay(this.resolveVirtualCursorDip(primary), 'idle', { animate: false })
      }
      return
    }

    if (!this.hudVisible && !this.hudWin.isDestroyed()) {
      const workArea = screen.getPrimaryDisplay().workArea
      this.hudWin.setBounds({
        x: workArea.x + Math.round((workArea.width - 384) / 2),
        y: workArea.y + 8,
        width: 384,
        height: 40,
      })
      this.hudWin.showInactive()
      this.hudVisible = true
    }
    if (!this.cursorVisible && !this.aborted) {
      const primary = screen.getPrimaryDisplay()
      await this.updateVirtualCursorOverlay(this.resolveVirtualCursorDip(primary), 'idle', { animate: false })
    }
    if (!this.hudWin.isDestroyed()) {
      await this.hudWin.webContents
        .executeJavaScript(
          `(() => { const el = document.getElementById('lbl'); if (el) el.textContent = ${JSON.stringify(
            this.hudLabel || (zh ? 'Atrium 专用光标正在操控桌面' : 'Atrium Virtual Cursor Active'),
          )}; })()`,
        )
        .catch(() => undefined)
    }
  }

  private hideHud(): void {
    this.hudVisible = false
    this.armShortcut(false)
    this.hideVirtualCursor()
    if (this.hudWin && !this.hudWin.isDestroyed()) {
      this.hudWin.hide()
    }
  }

  private armShortcut(enable: boolean): void {
    if (this.skipHud) return
    if (enable && !this.shortcutArmed) {
      try {
        this.shortcutArmed = globalShortcut.register(EMERGENCY_STOP_SHORTCUT, () => this.triggerEmergencyStop())
      } catch {
        this.shortcutArmed = false
      }
    } else if (!enable && this.shortcutArmed) {
      try {
        globalShortcut.unregister(EMERGENCY_STOP_SHORTCUT)
      } catch {
        /* ignore */
      }
      this.shortcutArmed = false
    }
  }

  abortExecution(): void {
    this.aborted = true
    this.hideHud()
  }

  triggerEmergencyStop(): void {
    this.abortExecution()
    this.onEmergencyStop()
  }

  dispose(): void {
    this.armShortcut(false)
    if (this.cursorWin && !this.cursorWin.isDestroyed()) {
      try {
        this.cursorWin.destroy()
      } catch {
        /* ignore */
      }
    }
    this.cursorWin = null
    if (this.hudWin && !this.hudWin.isDestroyed()) {
      try {
        this.hudWin.destroy()
      } catch {
        /* ignore */
      }
    }
    this.hudWin = null
    this.worker.dispose()
  }
}
