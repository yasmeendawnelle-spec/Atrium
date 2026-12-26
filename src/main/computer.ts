// Main-process OS Desktop Computer Use controller: multi-monitor screen capture,
// coordinate translation, dedicated Atrium virtual desktop cursor overlay, cursorless input dispatch,
// floating always-on-top stop HUD, and panic shortcut.
import { app, BrowserWindow, desktopCapturer, globalShortcut, nativeImage, nativeTheme, screen, type Display } from 'electron'
import {
  computeScreenshotDimensions,
  mapDipPointToScreenshot,
  mapDipRectToScreenshot,
  mapScreenshotPointToDip,
} from '../shared/desktopGeometry.ts'
import {
  computeFrameFingerprint,
  isFrameEffectivelyUnchanged,
  renderSetOfMarkOverlay,
} from '../shared/somOverlay.ts'
import type {
  ComputerUseHudState,
  DesktopAnnotateInput,
  DesktopBatchInput,
  DesktopDisplayInfo,
  DesktopElementInfo,
  DesktopKeyboardInput,
  DesktopMouseAction,
  DesktopMouseInput,
  DesktopSnapshot,
  DesktopWindowInfo,
  DesktopWindowInput,
  SkydivePauseReason,
} from '../shared/types.ts'
import {
  MAX_DESKTOP_BATCH_STEPS,
  sanitizeAnnotationColor,
} from '../shared/skydive.ts'
import { DesktopWorker } from './desktopDriver.ts'

const EMERGENCY_STOP_SHORTCUT = 'Alt+Shift+X'
const CURSOR_WIN_WIDTH = 240
const CURSOR_WIN_HEIGHT = 80
const CURSOR_HOTSPOT_X = 20
const CURSOR_HOTSPOT_Y = 20
const OVERLAY_LOAD_TIMEOUT_MS = 3_000
const OVERLAY_JS_TIMEOUT_MS = 1_500
const SCREEN_CAPTURE_TIMEOUT_MS = 5_000
const SCREENSHOT_JPEG_QUALITY = 78

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms.`)), ms)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

type VirtualCursorAction = DesktopMouseAction | 'type' | 'key' | 'hotkey' | 'capture' | 'window' | 'annotate' | 'idle'

interface RenderedAnnotation {
  kind: 'circle' | 'box' | 'arrow' | 'callout'
  x: number
  y: number
  width?: number
  height?: number
  toX?: number
  toY?: number
  label?: string
  color: string
}

function buildDesktopAnnotationOverlayHtml(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Atrium Screen Annotations</title><style>
    *{box-sizing:border-box;margin:0;padding:0}
    html,body{width:100%;height:100%;overflow:hidden;background:transparent;pointer-events:none;user-select:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
    #layer{position:fixed;inset:0;width:100%;height:100%;overflow:visible}
    #labels{position:fixed;inset:0;width:100%;height:100%;pointer-events:none}
    @keyframes skydivePop{0%{opacity:0;transform:scale(0.86)}100%{opacity:1;transform:scale(1)}}
    @keyframes skydivePulse{0%,100%{opacity:0.95;stroke-width:3}50%{opacity:0.48;stroke-width:5}}
    .ann-pulse{animation:skydivePulse 1.4s ease-in-out infinite}
    .ann-box{animation:skydivePop 180ms cubic-bezier(0.2,0.8,0.2,1) forwards}
    .ann-pill{
      position:absolute;
      transform:translate(-50%, -100%);
      max-width:260px;
      padding:4px 10px;
      border-radius:999px;
      background:rgba(24,23,21,0.92);
      color:#fbfaf7;
      border:1.5px solid var(--c, #d96b43);
      font-size:12px;
      font-weight:600;
      line-height:1.3;
      white-space:nowrap;
      overflow:hidden;
      text-overflow:ellipsis;
      box-shadow:0 4px 16px rgba(0,0,0,0.34);
      animation:skydivePop 180ms cubic-bezier(0.2,0.8,0.2,1) forwards;
    }
    .ann-callout-dot{
      position:absolute;
      width:12px;
      height:12px;
      border-radius:999px;
      transform:translate(-50%,-50%);
      border:2px solid #fff;
      box-shadow:0 2px 8px rgba(0,0,0,0.4);
    }
  </style></head><body>
    <svg id="layer" xmlns="http://www.w3.org/2000/svg"></svg>
    <div id="labels"></div>
    <script>
      window.__setAtriumAnnotations = function(items) {
        var svg = document.getElementById('layer');
        var labels = document.getElementById('labels');
        if (!svg || !labels) return;
        svg.innerHTML = '';
        labels.innerHTML = '';
        if (!Array.isArray(items) || items.length === 0) return;
        var ns = 'http://www.w3.org/2000/svg';
        var defs = document.createElementNS(ns, 'defs');
        svg.appendChild(defs);
        items.forEach(function(it, idx) {
          var color = it.color || '#d96b43';
          var x = Math.round(Number(it.x) || 0);
          var y = Math.round(Number(it.y) || 0);
          var w = Math.max(0, Math.round(Number(it.width) || 0));
          var h = Math.max(0, Math.round(Number(it.height) || 0));
          if (it.kind === 'box') {
            var bw = Math.max(24, w || 96);
            var bh = Math.max(24, h || 40);
            var rect = document.createElementNS(ns, 'rect');
            rect.setAttribute('x', String(x));
            rect.setAttribute('y', String(y));
            rect.setAttribute('width', String(bw));
            rect.setAttribute('height', String(bh));
            rect.setAttribute('rx', '8');
            rect.setAttribute('fill', color + '22');
            rect.setAttribute('stroke', color);
            rect.setAttribute('stroke-width', '3');
            rect.setAttribute('class', 'ann-box');
            svg.appendChild(rect);
            if (it.label) {
              var pill = document.createElement('div');
              pill.className = 'ann-pill';
              pill.style.setProperty('--c', color);
              pill.style.left = Math.round(x + bw / 2) + 'px';
              pill.style.top = Math.max(30, y - 8) + 'px';
              pill.textContent = it.label;
              labels.appendChild(pill);
            }
          } else if (it.kind === 'circle') {
            var r = Math.max(20, Math.min(180, Math.round(Math.max(w, h) / 2) || 28));
            var outer = document.createElementNS(ns, 'circle');
            outer.setAttribute('cx', String(x));
            outer.setAttribute('cy', String(y));
            outer.setAttribute('r', String(r + 6));
            outer.setAttribute('fill', 'none');
            outer.setAttribute('stroke', color);
            outer.setAttribute('stroke-opacity', '0.45');
            outer.setAttribute('class', 'ann-pulse');
            svg.appendChild(outer);
            var ring = document.createElementNS(ns, 'circle');
            ring.setAttribute('cx', String(x));
            ring.setAttribute('cy', String(y));
            ring.setAttribute('r', String(r));
            ring.setAttribute('fill', color + '1e');
            ring.setAttribute('stroke', color);
            ring.setAttribute('stroke-width', '3');
            svg.appendChild(ring);
            if (it.label) {
              var cpill = document.createElement('div');
              cpill.className = 'ann-pill';
              cpill.style.setProperty('--c', color);
              cpill.style.left = x + 'px';
              cpill.style.top = Math.max(30, y - r - 10) + 'px';
              cpill.textContent = it.label;
              labels.appendChild(cpill);
            }
          } else if (it.kind === 'arrow') {
            var tx = Math.round(Number(it.toX !== undefined ? it.toX : x + 80));
            var ty = Math.round(Number(it.toY !== undefined ? it.toY : y + 40));
            var mid = 'ah_' + idx;
            var marker = document.createElementNS(ns, 'marker');
            marker.setAttribute('id', mid);
            marker.setAttribute('markerWidth', '10');
            marker.setAttribute('markerHeight', '10');
            marker.setAttribute('refX', '7');
            marker.setAttribute('refY', '3.5');
            marker.setAttribute('orient', 'auto');
            var poly = document.createElementNS(ns, 'polygon');
            poly.setAttribute('points', '0 0, 8 3.5, 0 7');
            poly.setAttribute('fill', color);
            marker.appendChild(poly);
            defs.appendChild(marker);
            var line = document.createElementNS(ns, 'line');
            line.setAttribute('x1', String(x));
            line.setAttribute('y1', String(y));
            line.setAttribute('x2', String(tx));
            line.setAttribute('y2', String(ty));
            line.setAttribute('stroke', color);
            line.setAttribute('stroke-width', '3.5');
            line.setAttribute('stroke-linecap', 'round');
            line.setAttribute('marker-end', 'url(#' + mid + ')');
            svg.appendChild(line);
            if (it.label) {
              var apill = document.createElement('div');
              apill.className = 'ann-pill';
              apill.style.setProperty('--c', color);
              apill.style.left = Math.round((x + tx) / 2) + 'px';
              apill.style.top = Math.max(30, Math.min(y, ty) - 10) + 'px';
              apill.textContent = it.label;
              labels.appendChild(apill);
            }
          } else {
            var dot = document.createElement('div');
            dot.className = 'ann-callout-dot';
            dot.style.background = color;
            dot.style.left = x + 'px';
            dot.style.top = y + 'px';
            labels.appendChild(dot);
            if (it.label) {
              var lpill = document.createElement('div');
              lpill.className = 'ann-pill';
              lpill.style.setProperty('--c', color);
              lpill.style.left = x + 'px';
              lpill.style.top = Math.max(30, y - 14) + 'px';
              lpill.textContent = it.label;
              labels.appendChild(lpill);
            }
          }
        });
      };
    </script>
  </body></html>`
}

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
  private readonly lastFrameFingerprints = new Map<number, { width: number; height: number; fp: Uint8Array }>()
  private readonly lastElements = new Map<
    string,
    {
      x: number
      y: number
      width: number
      height: number
      centerX: number
      centerY: number
      displayIndex: number
      role: string
      name: string
      windowTitle?: string
      windowHwnd?: string
      isPassword?: boolean
      capturedAt: number
    }
  >()
  private hudWin: BrowserWindow | null = null
  private hudWinInit: Promise<BrowserWindow | null> | null = null
  private hudVisible = false
  private hudSeq = 0
  private virtualSessionActive = false
  private hudLabel = ''
  private cursorWin: BrowserWindow | null = null
  private cursorWinInit: Promise<BrowserWindow | null> | null = null
  private cursorVisible = false
  private cursorAnimSeq = 0
  private lastCursorWinPos: { x: number; y: number } | null = null
  private lastCursorPillText = ''
  private cursorTopAt = 0
  private oneShotCursorTimer: ReturnType<typeof setTimeout> | null = null
  private annotationWin: BrowserWindow | null = null
  private annotationWinInit: Promise<BrowserWindow | null> | null = null
  private annotationVisible = false
  private annotationCount = 0
  private annotationTimer: ReturnType<typeof setTimeout> | null = null
  private virtualCursor: {
    dipX: number
    dipY: number
    action: VirtualCursorAction
    updatedAt: number
  } | null = null
  private shortcutArmed = false
  private abortGen = 0
  private disposed = false
  private paused = false
  private pauseReason: SkydivePauseReason | undefined = undefined
  private pauseWaiters: Array<() => void> = []
  private heldMouseButton = false
  private onPauseChange?: (paused: boolean, reason?: SkydivePauseReason) => void
  private onHudLabelChange?: (label: string) => void
  private onAnnotationCountChange?: (count: number) => void
  private isSkydiveOpenFn?: () => boolean
  private getSkydiveBoundsFn?: () => { x: number; y: number; width: number; height: number } | null
  private setSkydivePassThroughFn?: (ignore: boolean) => void

  constructor(opts: {
    userDataDir: string
    getMainWindows: () => BrowserWindow[]
    onEmergencyStop: () => void
    skipHud?: boolean
    onPauseChange?: (paused: boolean, reason?: SkydivePauseReason) => void
    onHudLabelChange?: (label: string) => void
    onAnnotationCountChange?: (count: number) => void
    isSkydiveOpen?: () => boolean
  }) {
    this.worker = new DesktopWorker(opts.userDataDir)
    this.getMainWindows = opts.getMainWindows
    this.onEmergencyStop = opts.onEmergencyStop
    this.skipHud = Boolean(opts.skipHud)
    this.onPauseChange = opts.onPauseChange
    this.onHudLabelChange = opts.onHudLabelChange
    this.onAnnotationCountChange = opts.onAnnotationCountChange
    this.isSkydiveOpenFn = opts.isSkydiveOpen
  }

  setSkydiveHooks(hooks: {
    onPauseChange?: (paused: boolean, reason?: SkydivePauseReason) => void
    onHudLabelChange?: (label: string) => void
    onAnnotationCountChange?: (count: number) => void
    isSkydiveOpen?: () => boolean
    getSkydiveBounds?: () => { x: number; y: number; width: number; height: number } | null
    setSkydivePassThrough?: (ignore: boolean) => void
  }): void {
    if (hooks.onPauseChange) this.onPauseChange = hooks.onPauseChange
    if (hooks.onHudLabelChange) this.onHudLabelChange = hooks.onHudLabelChange
    if (hooks.onAnnotationCountChange) this.onAnnotationCountChange = hooks.onAnnotationCountChange
    if (hooks.isSkydiveOpen) this.isSkydiveOpenFn = hooks.isSkydiveOpen
    if (hooks.getSkydiveBounds) this.getSkydiveBoundsFn = hooks.getSkydiveBounds
    if (hooks.setSkydivePassThrough) this.setSkydivePassThroughFn = hooks.setSkydivePassThrough
  }

  getDisplayIndexForPoint(pt: { x: number; y: number }): number {
    const ordered = this.orderedDisplays()
    const nearest = screen.getDisplayNearestPoint(pt)
    const idx = ordered.findIndex((d) => d.id === nearest.id)
    return idx >= 0 ? idx : 0
  }

  private pointInLiveBar(pt?: { x: number; y: number }): boolean {
    if (!pt || !this.getSkydiveBoundsFn) return false
    const b = this.getSkydiveBoundsFn()
    if (!b) return false
    return pt.x >= b.x - 4 && pt.x <= b.x + b.width + 4 && pt.y >= b.y - 4 && pt.y <= b.y + b.height + 4
  }

  /** Retained for IPC compatibility; physical mouse movement never pauses Live so the user's cursor stays free. */
  setAutoPauseOnMouse(_enabled: boolean): void {
    /* intentionally no-op: user physical mouse is always free to move during Live virtual-cursor control */
  }

  isPaused(): boolean {
    return this.paused
  }

  getPauseReason(): SkydivePauseReason | undefined {
    return this.pauseReason
  }

  getAnnotationCount(): number {
    return this.annotationCount
  }

  pauseExecution(reason: SkydivePauseReason = 'manual'): void {
    if (this.paused) return
    this.paused = true
    this.pauseReason = reason
    if (reason === 'human_mouse' || reason === 'human_keyboard') {
      const releaseMouse = this.heldMouseButton
      this.heldMouseButton = false
      void this.worker.releaseHeldInputs(releaseMouse)
    }
    this.onPauseChange?.(true, reason)
  }

  resumeExecution(): void {
    if (!this.paused) return
    this.paused = false
    this.pauseReason = undefined
    const waiters = this.pauseWaiters.splice(0)
    for (const wake of waiters) wake()
    this.onPauseChange?.(false, undefined)
  }

  private isAborted(opGen: number): boolean {
    return this.abortGen !== opGen
  }

  private async waitIfPaused(opGen: number): Promise<boolean> {
    if (!this.paused || this.isAborted(opGen)) return false
    await new Promise<void>((resolve) => {
      this.pauseWaiters.push(resolve)
    })
    return !this.isAborted(opGen)
  }

  private async sleepInterruptible(ms: number, opGen: number): Promise<void> {
    const deadline = Date.now() + Math.max(0, ms)
    while (!this.isAborted(opGen) && !this.paused && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(40, Math.max(10, deadline - Date.now()))))
    }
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
    const tasks: Array<Promise<unknown>> = [this.worker.prewarm().catch(() => undefined)]
    try {
      if (app.isReady() && !this.cursorWin && !this.cursorWinInit) {
        const primary = screen.getPrimaryDisplay()
        const zh = app.getLocale().toLowerCase().startsWith('zh')
        const initDip = this.resolveVirtualCursorDip(primary)
        tasks.push(
          this.ensureCursorWindow(initDip, `Atrium · ${formatCursorActionTag('idle', zh)}`).catch(() => undefined),
        )
      }
    } catch {
      /* ignore outside Electron runtime */
    }
    await Promise.all(tasks)
  }

  private moveCursorWindow(win: BrowserWindow, dipX: number, dipY: number): void {
    if (win.isDestroyed()) return
    const x = Math.round(dipX - CURSOR_HOTSPOT_X)
    const y = Math.round(dipY - CURSOR_HOTSPOT_Y)
    if (this.lastCursorWinPos && this.lastCursorWinPos.x === x && this.lastCursorWinPos.y === y) return
    this.lastCursorWinPos = { x, y }
    // Use setBounds (not setPosition) to prevent Electron Windows HiDPI transparent-window sizing drift.
    win.setBounds({
      x,
      y,
      width: CURSOR_WIN_WIDTH,
      height: CURSOR_WIN_HEIGHT,
    })
  }

  private keepCursorOnTop(win?: BrowserWindow | null, force = false): void {
    const target = win ?? this.cursorWin
    if (!target || target.isDestroyed() || !this.cursorVisible) return
    const now = Date.now()
    if (!force && now - this.cursorTopAt < 600) return
    this.cursorTopAt = now
    try {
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
    if (this.cursorWinInit) {
      return this.cursorWinInit
    }
    const initPromise = (async (): Promise<BrowserWindow | null> => {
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
      win.on('closed', () => {
        if (this.cursorWin === win) {
          this.cursorWin = null
          this.cursorVisible = false
          this.lastCursorWinPos = null
          this.lastCursorPillText = ''
        }
      })
      win.webContents.on('render-process-gone', () => {
        if (this.cursorWin === win) {
          this.cursorWin = null
          this.cursorVisible = false
          this.lastCursorWinPos = null
          this.lastCursorPillText = ''
        }
        if (!win.isDestroyed()) {
          try {
            win.destroy()
          } catch {
            /* ignore */
          }
        }
      })
      // Pure click-through (WITHOUT { forward: true }): keeps WS_EX_LAYERED | WS_EX_TRANSPARENT permanently
      // set on Windows so WindowFromPoint and real physical clicks pass straight through the virtual cursor.
      win.setIgnoreMouseEvents(true)
      try {
        win.setContentProtection(true)
      } catch {
        /* ignore on platforms without native capture exclusion */
      }
      win.setAlwaysOnTop(true, 'screen-saver')
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      const html = buildDesktopVirtualCursorHtml(pillText)
      await withTimeout(
        win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`),
        OVERLAY_LOAD_TIMEOUT_MS,
        'Virtual cursor overlay load',
      ).catch(() => undefined)
      if (this.disposed || win.isDestroyed()) {
        if (!win.isDestroyed()) win.destroy()
        return null
      }
      this.cursorWin = win
      this.lastCursorWinPos = {
        x: Math.round(initialDip.x - CURSOR_HOTSPOT_X),
        y: Math.round(initialDip.y - CURSOR_HOTSPOT_Y),
      }
      this.lastCursorPillText = pillText
      return win
    })().finally(() => {
      if (this.cursorWinInit === initPromise) this.cursorWinInit = null
    })
    this.cursorWinInit = initPromise
    return initPromise
  }

  private async updateVirtualCursorOverlay(
    targetDip: { x: number; y: number },
    action: VirtualCursorAction,
    opts?: { animate?: boolean; durationMs?: number; detail?: string; opGen?: number; hudSeq?: number; keepOnTop?: boolean },
  ): Promise<void> {
    const opGen = opts?.opGen ?? this.abortGen
    const animSeq = ++this.cursorAnimSeq
    const isStale = () =>
      animSeq !== this.cursorAnimSeq ||
      this.isAborted(opGen) ||
      (opts?.hudSeq !== undefined && (opts.hudSeq !== this.hudSeq || !this.virtualSessionActive))
    const prev = this.virtualCursor
    this.virtualCursor = {
      dipX: Math.round(targetDip.x),
      dipY: Math.round(targetDip.y),
      action,
      updatedAt: Date.now(),
    }
    if (this.skipHud || isStale()) return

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
    if (!win || win.isDestroyed() || isStale()) return

    if (!this.cursorVisible) {
      this.lastCursorWinPos = null
      this.moveCursorWindow(win, startDip.x, startDip.y)
      win.setAlwaysOnTop(true, 'screen-saver')
      win.showInactive()
      this.cursorVisible = true
      this.keepCursorOnTop(win, true)
    }

    // Update badge/ripple asynchronously (non-blocking) right away so text/pulse never delays movement or clicks.
    if (!win.isDestroyed() && (isPulse || pillText !== this.lastCursorPillText)) {
      this.lastCursorPillText = pillText
      void win.webContents
        .executeJavaScript(
          `window.__updateAtriumDesktopCursor && window.__updateAtriumDesktopCursor(${JSON.stringify(pillText)}, ${
            isPulse ? 'true' : 'false'
          });`,
        )
        .catch(() => undefined)
    }

    const dx = targetDip.x - startDip.x
    const dy = targetDip.y - startDip.y
    const dist = Math.hypot(dx, dy)
    if (opts?.animate !== false && prev && dist > 8) {
      // Wall-clock smoothstep interpolation keeps velocity fluid regardless of Windows timer quantization.
      const durationMs =
        typeof opts?.durationMs === 'number' && Number.isFinite(opts.durationMs)
          ? Math.max(24, Math.min(400, opts.durationMs))
          : Math.max(55, Math.min(145, Math.round(dist * 0.14)))
      const started = performance.now()
      while (true) {
        if (isStale() || win.isDestroyed()) return
        const elapsed = performance.now() - started
        const u = Math.min(1, elapsed / durationMs)
        const ease = u * u * (3 - 2 * u)
        this.moveCursorWindow(win, startDip.x + dx * ease, startDip.y + dy * ease)
        if (u >= 1) break
        await new Promise((r) => setTimeout(r, 8))
      }
    } else {
      this.moveCursorWindow(win, targetDip.x, targetDip.y)
    }
    if (isStale() || win.isDestroyed()) return
    if (opts?.keepOnTop !== false) {
      this.keepCursorOnTop(win)
    }
  }

  private hideVirtualCursor(): void {
    this.cursorAnimSeq += 1
    if (this.oneShotCursorTimer) {
      clearTimeout(this.oneShotCursorTimer)
      this.oneShotCursorTimer = null
    }
    this.cursorVisible = false
    this.lastCursorWinPos = null
    if (this.cursorWin && !this.cursorWin.isDestroyed()) {
      this.cursorWin.hide()
    }
  }

  private scheduleVirtualCursorAutoHideIfOneShot(): void {
    if (this.oneShotCursorTimer) {
      clearTimeout(this.oneShotCursorTimer)
      this.oneShotCursorTimer = null
    }
    if (this.virtualSessionActive) return
    this.oneShotCursorTimer = setTimeout(() => {
      this.oneShotCursorTimer = null
      if (!this.virtualSessionActive) this.hideVirtualCursor()
    }, 1400)
  }

  private mapRawWindows(raw: DesktopWindowInfo[], meta: DesktopDisplayInfo): DesktopWindowInfo[] {
    return raw
      .filter(
        (w) =>
          w.title !== 'Atrium Virtual Cursor' &&
          w.title !== 'Atrium HUD' &&
          w.title !== 'Atrium Screen Annotations' &&
          w.title !== 'Atrium Live' &&
          w.title !== 'Atrium Skydive',
      )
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

  private mapRawElements(
    raw: Array<{
      role: string
      name: string
      x: number
      y: number
      width: number
      height: number
      windowTitle?: string
      windowHwnd?: string
      isPassword?: boolean
    }>,
    meta: DesktopDisplayInfo,
    windows: DesktopWindowInfo[],
  ): DesktopElementInfo[] {
    const activeWin = windows.find((w) => w.foreground) ?? windows[0]
    this.lastElements.clear()
    const capturedAt = Date.now()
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
      const windowHwnd = el.windowHwnd || activeWin?.hwnd
      this.lastElements.set(ref, {
        x: mapped.x,
        y: mapped.y,
        width: mapped.width,
        height: mapped.height,
        centerX,
        centerY,
        displayIndex: meta.index,
        role: el.role,
        name: el.name,
        windowTitle: el.windowTitle,
        windowHwnd,
        isPassword: el.isPassword,
        capturedAt,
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
        ...(windowHwnd ? { windowHwnd } : {}),
        ...(el.isPassword ? { isPassword: true } : {}),
      })
    }
    return out
  }

  private async listMappedWindows(meta: DesktopDisplayInfo): Promise<DesktopWindowInfo[]> {
    try {
      const raw = await this.worker.listWindows()
      return this.mapRawWindows(raw, meta)
    } catch {
      return []
    }
  }

  async capture(opts?: {
    displayIndex?: number
    hideAtrium?: boolean
    captureImage?: boolean
    som?: boolean
    includeWindows?: boolean
  }): Promise<DesktopSnapshot> {
    const opGen = this.abortGen
    if (opts?.hideAtrium) {
      for (const win of this.getMainWindows()) {
        if (!win.isDestroyed() && win.isVisible() && !win.isMinimized()) {
          win.minimize()
        }
      }
      await this.sleepInterruptible(140, opGen)
    }

    const { index, display, all } = this.resolveDisplay(opts?.displayIndex)
    const wantImage = opts?.captureImage !== false
    if (wantImage && (this.hudVisible || this.virtualSessionActive) && !this.cursorVisible && !this.isAborted(opGen)) {
      void this.updateVirtualCursorOverlay(this.resolveVirtualCursorDip(display), 'capture', { animate: false, opGen }).catch(
        () => undefined,
      )
    }
    const targetDims = computeScreenshotDimensions(display.bounds.width, display.bounds.height, 1280)
    let screenshotDataUrl: string | undefined
    let shotWidth = targetDims.width
    let shotHeight = targetDims.height
    let error: string | undefined
    let rawThumbnail: Electron.NativeImage | null = null
    let rawBitmap: Buffer | null = null
    let frameUnchanged = false

    // Run screen capture and Windows window+UIA metadata fetch concurrently so worker I/O is hidden behind DXGI/WGC capture.
    const sourcesPromise = wantImage
      ? withTimeout(
          desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: targetDims,
          }),
          SCREEN_CAPTURE_TIMEOUT_MS,
          'Desktop screen capture',
        )
          .then((sources) => ({ sources, err: undefined as string | undefined }))
          .catch((err) => ({ sources: null, err: err instanceof Error ? err.message : String(err) }))
      : Promise.resolve({ sources: null, err: undefined as string | undefined })

    const metaPromise = wantImage
      ? this.worker.snapshotMeta({ includeElements: true, maxCount: 50 }).catch(() => ({ windows: [], elements: [] }))
      : opts?.includeWindows === false
        ? Promise.resolve({ windows: [] as DesktopWindowInfo[], elements: [] })
        : this.worker
            .listWindows()
            .then((windows) => ({ windows, elements: [] }))
            .catch(() => ({ windows: [] as DesktopWindowInfo[], elements: [] }))

    const [captureRes, workerMeta] = await Promise.all([sourcesPromise, metaPromise])

    if (wantImage) {
      if (captureRes.err) {
        error = captureRes.err
      } else if (captureRes.sources) {
        const sources = captureRes.sources
        const match =
          sources.find((s) => s.display_id && s.display_id === String(display.id)) ??
          sources[index] ??
          sources[0]
        if (match && !match.thumbnail.isEmpty()) {
          const size = match.thumbnail.getSize()
          if (size.width > 0 && size.height > 0) {
            shotWidth = size.width
            shotHeight = size.height
            rawThumbnail = match.thumbnail
            try {
              const bmp = match.thumbnail.toBitmap()
              if (bmp && bmp.length >= shotWidth * shotHeight * 4) {
                rawBitmap = bmp
                const fp = computeFrameFingerprint(bmp, shotWidth, shotHeight, { pixelFormat: 'bgra' })
                const prev = this.lastFrameFingerprints.get(index)
                if (prev && prev.width === shotWidth && prev.height === shotHeight) {
                  frameUnchanged = isFrameEffectivelyUnchanged(prev.fp, fp)
                }
                this.lastFrameFingerprints.set(index, { width: shotWidth, height: shotHeight, fp })
              }
            } catch {
              rawBitmap = null
            }
          }
        } else {
          error = 'Desktop screen source returned an empty capture.'
        }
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
    const windows = this.mapRawWindows(workerMeta.windows, meta)
    const elements = wantImage ? this.mapRawElements(workerMeta.elements, meta, windows) : []
    const mappedCursor = mapDipPointToScreenshot(cursorDip.x, cursorDip.y, meta)

    let somRendered = 0
    if (rawThumbnail) {
      const wantSom = opts?.som !== false && elements.length > 0 && rawBitmap !== null
      if (wantSom && rawBitmap) {
        try {
          const res = renderSetOfMarkOverlay(rawBitmap, shotWidth, shotHeight, elements, {
            pixelFormat: 'bgra',
            maxTags: 36,
          })
          somRendered = res.renderedCount
          if (somRendered > 0) {
            const tagged = nativeImage.createFromBitmap(rawBitmap, { width: shotWidth, height: shotHeight })
            screenshotDataUrl = `data:image/jpeg;base64,${tagged.toJPEG(SCREENSHOT_JPEG_QUALITY).toString('base64')}`
          }
        } catch {
          somRendered = 0
        }
      }
      if (!screenshotDataUrl) {
        screenshotDataUrl = `data:image/jpeg;base64,${rawThumbnail.toJPEG(SCREENSHOT_JPEG_QUALITY).toString('base64')}`
      }
    }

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
      ...(somRendered > 0 ? { somRendered } : {}),
      ...(frameUnchanged ? { frameUnchanged: true } : {}),
      screenshotDataUrl,
      ...(error ? { error } : {}),
    }
  }

  private async ensureAnnotationWindow(display: Display): Promise<BrowserWindow | null> {
    if (this.skipHud) return null
    const { x, y, width, height } = display.bounds
    if (this.annotationWin && !this.annotationWin.isDestroyed()) {
      this.annotationWin.setBounds({ x, y, width, height })
      return this.annotationWin
    }
    if (this.annotationWinInit) {
      const existing = await this.annotationWinInit
      if (existing && !existing.isDestroyed()) {
        existing.setBounds({ x, y, width, height })
        return existing
      }
      return null
    }
    const initPromise = (async (): Promise<BrowserWindow | null> => {
      const win = new BrowserWindow({
        title: 'Atrium Screen Annotations',
        x,
        y,
        width,
        height,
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
      win.on('closed', () => {
        if (this.annotationWin === win) {
          this.annotationWin = null
          this.annotationVisible = false
        }
      })
      win.webContents.on('render-process-gone', () => {
        if (this.annotationWin === win) {
          this.annotationWin = null
          this.annotationVisible = false
        }
        if (!win.isDestroyed()) {
          try {
            win.destroy()
          } catch {
            /* ignore */
          }
        }
      })
      win.setIgnoreMouseEvents(true)
      try {
        win.setContentProtection(true)
      } catch {
        /* ignore on platforms without native capture exclusion */
      }
      win.setAlwaysOnTop(true, 'screen-saver')
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      await withTimeout(
        win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildDesktopAnnotationOverlayHtml())}`),
        OVERLAY_LOAD_TIMEOUT_MS,
        'Annotation overlay load',
      ).catch(() => undefined)
      if (this.disposed || win.isDestroyed()) {
        if (!win.isDestroyed()) win.destroy()
        return null
      }
      this.annotationWin = win
      return win
    })().finally(() => {
      if (this.annotationWinInit === initPromise) this.annotationWinInit = null
    })
    this.annotationWinInit = initPromise
    return initPromise
  }

  clearAnnotations(): void {
    if (this.annotationTimer) {
      clearTimeout(this.annotationTimer)
      this.annotationTimer = null
    }
    const hadAny = this.annotationCount > 0 || this.annotationVisible
    this.annotationCount = 0
    this.annotationVisible = false
    if (this.annotationWin && !this.annotationWin.isDestroyed()) {
      void this.annotationWin.webContents
        .executeJavaScript('window.__setAtriumAnnotations && window.__setAtriumAnnotations([]);')
        .catch(() => undefined)
      this.annotationWin.hide()
    }
    if (hadAny) this.onAnnotationCountChange?.(0)
  }

  async annotate(input: DesktopAnnotateInput): Promise<DesktopSnapshot> {
    const displayIndex = input.displayIndex ?? 0
    if (input.action === 'clear') {
      this.clearAnnotations()
      const snap = await this.capture({ displayIndex, captureImage: false })
      return { ...snap, annotationCount: 0 }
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

    const rawItems = Array.isArray(input.items) ? input.items.slice(0, 12) : []
    const rendered: RenderedAnnotation[] = []
    for (const item of rawItems) {
      const color = sanitizeAnnotationColor(item.color)
      const label = typeof item.label === 'string' ? item.label.trim().slice(0, 80) : undefined
      let shotX = typeof item.x === 'number' && Number.isFinite(item.x) ? item.x : undefined
      let shotY = typeof item.y === 'number' && Number.isFinite(item.y) ? item.y : undefined
      let shotW = typeof item.width === 'number' && Number.isFinite(item.width) ? item.width : undefined
      let shotH = typeof item.height === 'number' && Number.isFinite(item.height) ? item.height : undefined

      if (item.ref?.trim()) {
        const hit = this.lastElements.get(item.ref.trim().toLowerCase())
        if (hit) {
          if (item.kind === 'box') {
            shotX = hit.x
            shotY = hit.y
            shotW = hit.width
            shotH = hit.height
          } else {
            shotX = hit.centerX
            shotY = hit.centerY
            shotW = hit.width
            shotH = hit.height
          }
        }
      }
      if (shotX === undefined || shotY === undefined) continue

      const dipStart = mapScreenshotPointToDip(shotX, shotY, meta)
      const relX = dipStart.x - display.bounds.x
      const relY = dipStart.y - display.bounds.y

      let relW: number | undefined
      let relH: number | undefined
      if (shotW !== undefined && shotW > 0) {
        const dipEnd = mapScreenshotPointToDip(shotX + shotW, shotY + (shotH ?? shotW), meta)
        relW = Math.max(12, dipEnd.x - dipStart.x)
        relH = Math.max(12, dipEnd.y - dipStart.y)
      }

      let relToX: number | undefined
      let relToY: number | undefined
      if (item.kind === 'arrow' && typeof item.toX === 'number' && typeof item.toY === 'number') {
        const dipTo = mapScreenshotPointToDip(item.toX, item.toY, meta)
        relToX = dipTo.x - display.bounds.x
        relToY = dipTo.y - display.bounds.y
      }

      rendered.push({
        kind: item.kind,
        x: relX,
        y: relY,
        ...(relW !== undefined ? { width: relW } : {}),
        ...(relH !== undefined ? { height: relH } : {}),
        ...(relToX !== undefined ? { toX: relToX } : {}),
        ...(relToY !== undefined ? { toY: relToY } : {}),
        ...(label ? { label } : {}),
        color,
      })
    }

    if (this.annotationTimer) {
      clearTimeout(this.annotationTimer)
      this.annotationTimer = null
    }

    if (rendered.length === 0) {
      this.clearAnnotations()
      const snap = await this.capture({ displayIndex: index, captureImage: false })
      return { ...snap, annotationCount: 0 }
    }

    this.annotationCount = rendered.length
    this.onAnnotationCountChange?.(rendered.length)
    const win = await this.ensureAnnotationWindow(display)
    if (win && !win.isDestroyed()) {
      await withTimeout(
        win.webContents.executeJavaScript(
          `window.__setAtriumAnnotations && window.__setAtriumAnnotations(${JSON.stringify(rendered)});`,
        ),
        OVERLAY_JS_TIMEOUT_MS,
        'Annotation overlay JS update',
      ).catch(() => undefined)
      if (!this.annotationVisible) {
        win.showInactive()
        this.annotationVisible = true
      }
      try {
        win.setAlwaysOnTop(true, 'screen-saver')
        win.moveTop()
      } catch {
        /* ignore */
      }
    }

    const durationMs =
      typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
        ? Math.max(0, Math.min(30_000, Math.round(input.durationMs)))
        : 8000
    if (durationMs > 0) {
      this.annotationTimer = setTimeout(() => this.clearAnnotations(), durationMs)
    }

    const snap = await this.capture({ displayIndex: index, captureImage: false })
    return {
      ...snap,
      cursor: { ...snap.cursor, action: 'annotate' },
      annotationCount: rendered.length,
    }
  }

  async batch(input: DesktopBatchInput): Promise<DesktopSnapshot> {
    const opGen = this.abortGen
    const steps = Array.isArray(input.steps) ? input.steps.slice(0, MAX_DESKTOP_BATCH_STEPS) : []
    const displayIndex = input.displayIndex ?? 0
    const stepDelayMs =
      typeof input.stepDelayMs === 'number' && Number.isFinite(input.stepDelayMs)
        ? Math.max(20, Math.min(1000, Math.round(input.stepDelayMs)))
        : 55

    if (steps.length === 0) {
      const snap = await this.capture({ displayIndex, captureImage: input.captureAfter !== false })
      return { ...snap, completedSteps: 0, totalSteps: 0 }
    }

    let completed = 0
    let pausedMidBatch = false
    let pauseReasonMidBatch: SkydivePauseReason | undefined
    for (let i = 0; i < steps.length; i++) {
      if (this.isAborted(opGen)) break
      if (this.paused) {
        pausedMidBatch = true
        pauseReasonMidBatch = this.pauseReason
        break
      }
      const step = steps[i]!
      if (step.kind === 'mouse') {
        await this.mouseInternal(
          {
            ...step.mouse,
            displayIndex: step.mouse.displayIndex ?? displayIndex,
            captureAfter: false,
          },
          true,
        )
      } else if (step.kind === 'keyboard') {
        await this.keyboardInternal(
          {
            ...step.keyboard,
            displayIndex: step.keyboard.displayIndex ?? displayIndex,
            captureAfter: false,
          },
          true,
        )
      } else if (step.kind === 'window') {
        await this.windowInternal(
          {
            ...step.window,
            displayIndex: step.window.displayIndex ?? displayIndex,
            captureAfter: false,
          },
          true,
        )
      } else if (step.kind === 'wait') {
        const waitMs = Math.max(100, Math.min(5000, Math.round((step.seconds ?? 0.6) * 1000)))
        await this.sleepInterruptible(waitMs, opGen)
      } else if (step.kind === 'annotate') {
        await this.annotate({
          ...step.annotate,
          displayIndex: step.annotate.displayIndex ?? displayIndex,
        })
      }
      completed += 1
      if (this.isAborted(opGen)) break
      if (this.paused) {
        pausedMidBatch = true
        pauseReasonMidBatch = this.pauseReason
        break
      }
      if (i < steps.length - 1) {
        await this.sleepInterruptible(stepDelayMs, opGen)
        if (this.paused) {
          pausedMidBatch = true
          pauseReasonMidBatch = this.pauseReason
          break
        }
      }
    }

    if (pausedMidBatch && !this.isAborted(opGen)) {
      const resumed = await this.waitIfPaused(opGen)
      const snap = await this.capture({ displayIndex, captureImage: resumed && !this.isAborted(opGen) })
      return {
        ...snap,
        completedSteps: completed,
        totalSteps: steps.length,
        paused: !resumed,
        pauseReason: pauseReasonMidBatch,
      }
    }

    if (input.captureAfter === false || this.isAborted(opGen)) {
      const snap = await this.capture({ displayIndex, captureImage: false })
      return { ...snap, completedSteps: completed, totalSteps: steps.length }
    }
    await this.sleepInterruptible(110, opGen)
    const snap = await this.capture({ displayIndex, captureImage: !this.isAborted(opGen) })
    return { ...snap, completedSteps: completed, totalSteps: steps.length }
  }

  async mouse(input: DesktopMouseInput): Promise<DesktopSnapshot> {
    return this.mouseInternal(input, false)
  }

  private async mouseInternal(input: DesktopMouseInput, skipPostSnapshot: boolean): Promise<DesktopSnapshot> {
    const opGen = this.abortGen
    if (this.paused) {
      const resumed = await this.waitIfPaused(opGen)
      if (!resumed || this.isAborted(opGen)) {
        return {
          ...(await this.capture({ displayIndex: input.displayIndex ?? 0, captureImage: false, includeWindows: !skipPostSnapshot })),
          paused: this.paused,
          pauseReason: this.pauseReason,
        }
      }
    }
    let targetX = input.x
    let targetY = input.y
    let displayIndex = input.displayIndex ?? 0
    let matchedRefEntry:
      | {
          ref: string
          windowHwnd?: string
          windowTitle?: string
        }
      | undefined
    if (input.ref?.trim()) {
      const refKey = input.ref.trim().toLowerCase()
      const hit = this.lastElements.get(refKey)
      if (!hit) {
        throw new Error(
          `Unknown desktop element ref "${input.ref}". Call desktop_screenshot first to refresh interactive UI element refs.`,
        )
      }
      targetX = hit.centerX
      targetY = hit.centerY
      if (input.displayIndex === undefined) displayIndex = hit.displayIndex
      matchedRefEntry = { ref: refKey, windowHwnd: hit.windowHwnd, windowTitle: hit.windowTitle }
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

    // Move Atrium's dedicated desktop virtual cursor overlay without locking the user's physical mouse.
    await this.updateVirtualCursorOverlay(startDip, input.action === 'drag' ? 'move' : input.action, { opGen })
    if (this.paused && !this.isAborted(opGen)) {
      const resumed = await this.waitIfPaused(opGen)
      if (!resumed || this.isAborted(opGen)) {
        const snap = await this.capture({ displayIndex: index, captureImage: false, includeWindows: !skipPostSnapshot })
        return { ...snap, paused: this.paused, pauseReason: this.pauseReason }
      }
    }
    if (this.isAborted(opGen)) {
      return this.capture({ displayIndex: index, captureImage: false, includeWindows: !skipPostSnapshot })
    }

    // Pre-click target drift guard is performed inside the single worker.mouse call on Windows
    // so ref-clicks avoid an extra resolvePoint IPC hop and duplicate EnumWindows scan.
    const expectedRootHwnd =
      matchedRefEntry?.windowHwnd &&
      process.platform === 'win32' &&
      input.action !== 'move' &&
      input.action !== 'scroll' &&
      input.action !== 'up'
        ? matchedRefEntry.windowHwnd
        : undefined

    // Temporarily allow clicks to pass straight through the floating Live bar if the target lies behind it.
    const passThroughLive = this.pointInLiveBar(startDip) || this.pointInLiveBar(endDip)
    if (passThroughLive) this.setSkydivePassThroughFn?.(true)
    if (input.action === 'down') this.heldMouseButton = true
    if (input.action === 'up') this.heldMouseButton = false
    let mouseRes: { staleTarget?: boolean; rootHwnd?: string; title?: string } = {}
    try {
      const driverPromise = this.worker.mouse({
        action: input.action,
        x: startPhys.x,
        y: startPhys.y,
        endX: endPhys?.x,
        endY: endPhys?.y,
        deltaX: input.deltaX ?? 0,
        deltaY: input.action === 'scroll' ? (input.deltaY ?? 360) : (input.deltaY ?? 0),
        button: input.button,
        ...(expectedRootHwnd ? { expectedRootHwnd } : {}),
      })
      if (input.action === 'drag' && endDip && !this.isAborted(opGen)) {
        // Glide the virtual cursor smoothly in parallel with the 16-step driver drag (~130ms).
        const [res] = await Promise.all([
          driverPromise,
          this.updateVirtualCursorOverlay(endDip, 'drag', {
            animate: true,
            durationMs: 130,
            opGen,
            keepOnTop: false,
          }).catch(() => undefined),
        ])
        mouseRes = res
      } else {
        mouseRes = await driverPromise
      }
    } finally {
      if (passThroughLive) this.setSkydivePassThroughFn?.(false)
    }

    if (mouseRes.staleTarget && matchedRefEntry) {
      const fresh = await this.capture({ displayIndex: index, captureImage: true })
      return {
        ...fresh,
        staleTargetWarning:
          `Aborted stale click on [${matchedRefEntry.ref}] because the window at (${Math.round(targetX)}, ${Math.round(targetY)}) changed ` +
          `from "${matchedRefEntry.windowTitle || matchedRefEntry.windowHwnd}" to "${mouseRes.title || mouseRes.rootHwnd}". ` +
          'Inspect this fresh screenshot and re-target using the updated refs.',
      }
    }

    if (input.action === 'drag') {
      this.keepCursorOnTop(null, true)
    }
    this.scheduleVirtualCursorAutoHideIfOneShot()

    if (input.captureAfter === false) {
      return this.capture({ displayIndex: index, captureImage: false, includeWindows: !skipPostSnapshot })
    }
    const settleMs =
      input.action === 'move' ? 35 : input.action === 'scroll' || input.action === 'down' || input.action === 'up' ? 65 : 110
    await this.sleepInterruptible(settleMs, opGen)
    if (this.isAborted(opGen)) {
      return this.capture({ displayIndex: index, captureImage: false })
    }
    const snap = await this.capture({ displayIndex: index, captureImage: true })
    return this.paused ? { ...snap, paused: true, pauseReason: this.pauseReason } : snap
  }

  async keyboard(input: DesktopKeyboardInput): Promise<DesktopSnapshot> {
    return this.keyboardInternal(input, false)
  }

  private async keyboardInternal(input: DesktopKeyboardInput, skipPostSnapshot: boolean): Promise<DesktopSnapshot> {
    const opGen = this.abortGen
    if (this.paused) {
      const resumed = await this.waitIfPaused(opGen)
      if (!resumed || this.isAborted(opGen)) {
        return {
          ...(await this.capture({ displayIndex: input.displayIndex ?? 0, captureImage: false, includeWindows: !skipPostSnapshot })),
          paused: this.paused,
          pauseReason: this.pauseReason,
        }
      }
    }
    const displayIndex = input.displayIndex ?? 0
    const { display } = this.resolveDisplay(displayIndex)
    const curDip = this.resolveVirtualCursorDip(display)
    const detail =
      input.action === 'hotkey'
        ? (input.keys ?? []).join('+')
        : input.action === 'key'
          ? input.key
          : input.text?.replace(/\s+/g, ' ').trim()
    void this.updateVirtualCursorOverlay(curDip, input.action, { animate: false, detail, opGen }).catch(() => undefined)
    if (this.isAborted(opGen) || this.paused) {
      const snap = await this.capture({ displayIndex, captureImage: false, includeWindows: !skipPostSnapshot })
      return this.paused ? { ...snap, paused: true, pauseReason: this.pauseReason } : snap
    }

    if (input.action === 'type') {
      await this.worker.typeText(input.text ?? '')
    } else if (input.action === 'key') {
      await this.worker.keyChordTokens([input.key ?? ''])
    } else if (input.action === 'hotkey') {
      await this.worker.keyChordTokens(input.keys ?? [])
    } else {
      throw new Error(`Unsupported keyboard action "${String(input.action)}".`)
    }
    this.scheduleVirtualCursorAutoHideIfOneShot()

    if (input.captureAfter === false) {
      return this.capture({ displayIndex, captureImage: false, includeWindows: !skipPostSnapshot })
    }
    const settleMs = input.action === 'type' ? 55 : 95
    await this.sleepInterruptible(settleMs, opGen)
    if (this.isAborted(opGen)) {
      return this.capture({ displayIndex, captureImage: false })
    }
    const snap = await this.capture({ displayIndex, captureImage: true })
    return this.paused ? { ...snap, paused: true, pauseReason: this.pauseReason } : snap
  }

  async window(input: DesktopWindowInput): Promise<DesktopSnapshot> {
    return this.windowInternal(input, false)
  }

  private async windowInternal(input: DesktopWindowInput, skipPostSnapshot: boolean): Promise<DesktopSnapshot> {
    const opGen = this.abortGen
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
      await this.updateVirtualCursorOverlay(centerDip, 'window', { detail: target.processName || target.title, opGen })
      this.keepCursorOnTop(null, true)
    } else {
      this.keepCursorOnTop(null, true)
    }
    if (input.captureAfter === false) {
      return this.capture({ displayIndex, captureImage: false, includeWindows: !skipPostSnapshot })
    }
    await this.sleepInterruptible(115, opGen)
    if (this.isAborted(opGen)) {
      return this.capture({ displayIndex, captureImage: false })
    }
    return this.capture({ displayIndex, captureImage: true })
  }

  async wait(opts?: { seconds?: number; displayIndex?: number }): Promise<DesktopSnapshot> {
    const opGen = this.abortGen
    const ms = Math.max(200, Math.min(10_000, Math.round((opts?.seconds ?? 1.5) * 1000)))
    const deadline = Date.now() + ms
    while (!this.isAborted(opGen) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(150, Math.max(20, deadline - Date.now()))))
    }
    return this.capture({ displayIndex: opts?.displayIndex, captureImage: !this.isAborted(opGen) })
  }

  private async ensureHudWindow(html: string): Promise<BrowserWindow | null> {
    if (this.skipHud) return null
    if (this.hudWin && !this.hudWin.isDestroyed()) return this.hudWin
    if (this.hudWinInit) return this.hudWinInit
    const initPromise = (async (): Promise<BrowserWindow | null> => {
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
      win.on('closed', () => {
        if (this.hudWin === win) {
          this.hudWin = null
          this.hudVisible = false
        }
      })
      win.webContents.on('render-process-gone', () => {
        if (this.hudWin === win) {
          this.hudWin = null
          this.hudVisible = false
        }
        if (!win.isDestroyed()) {
          try {
            win.destroy()
          } catch {
            /* ignore */
          }
        }
      })
      try {
        win.setContentProtection(true)
      } catch {
        /* ignore on platforms without native capture exclusion */
      }
      win.setAlwaysOnTop(true, 'screen-saver')
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      win.webContents.on('will-navigate', (event, url) => {
        if (url.startsWith('hud://stop')) {
          event.preventDefault()
          this.triggerEmergencyStop()
        }
      })
      await withTimeout(
        win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`),
        OVERLAY_LOAD_TIMEOUT_MS,
        'Desktop HUD load',
      ).catch(() => undefined)
      if (this.disposed || win.isDestroyed()) {
        if (!win.isDestroyed()) win.destroy()
        return null
      }
      this.hudWin = win
      return win
    })().finally(() => {
      if (this.hudWinInit === initPromise) this.hudWinInit = null
    })
    this.hudWinInit = initPromise
    return initPromise
  }

  async setHud(state: ComputerUseHudState): Promise<void> {
    if (this.skipHud) return
    const nextLabel = state.label ?? ''
    if (
      state.active &&
      this.virtualSessionActive &&
      nextLabel === this.hudLabel &&
      (this.isSkydiveOpenFn?.() ? this.cursorVisible : this.hudVisible && this.cursorVisible)
    ) {
      return
    }
    const seq = ++this.hudSeq
    if (!state.active) {
      this.virtualSessionActive = false
      this.hudLabel = ''
      this.onHudLabelChange?.('')
      this.hideHud()
      return
    }
    const opGen = this.abortGen
    this.virtualSessionActive = true
    if (this.oneShotCursorTimer) {
      clearTimeout(this.oneShotCursorTimer)
      this.oneShotCursorTimer = null
    }
    this.hudLabel = nextLabel
    this.onHudLabelChange?.(this.hudLabel)
    this.armShortcut(true)
    if (this.isSkydiveOpenFn?.()) {
      if (this.hudWin && !this.hudWin.isDestroyed() && this.hudVisible) {
        this.hudWin.hide()
        this.hudVisible = false
      }
      if (!this.cursorVisible && !this.isAborted(opGen) && seq === this.hudSeq) {
        const primary = screen.getPrimaryDisplay()
        await this.updateVirtualCursorOverlay(this.resolveVirtualCursorDip(primary), 'idle', {
          animate: false,
          opGen,
          hudSeq: seq,
        })
      }
      return
    }
    const zh = app.getLocale().toLowerCase().startsWith('zh')
    const needsCreate = !this.hudWin || this.hudWin.isDestroyed()
    const win = needsCreate
      ? await this.ensureHudWindow(buildHudHtml(this.hudLabel, nativeTheme.shouldUseDarkColors, zh))
      : this.hudWin
    if (!win || win.isDestroyed() || seq !== this.hudSeq || !this.virtualSessionActive || this.isAborted(opGen)) {
      return
    }

    if (!this.hudVisible) {
      const workArea = screen.getPrimaryDisplay().workArea
      win.setBounds({
        x: workArea.x + Math.round((workArea.width - 384) / 2),
        y: workArea.y + 8,
        width: 384,
        height: 40,
      })
      win.showInactive()
      this.hudVisible = true
    }
    if (!this.cursorVisible && !this.isAborted(opGen) && seq === this.hudSeq) {
      const primary = screen.getPrimaryDisplay()
      await this.updateVirtualCursorOverlay(this.resolveVirtualCursorDip(primary), 'idle', {
        animate: false,
        opGen,
        hudSeq: seq,
      })
    }
    if (!win.isDestroyed() && seq === this.hudSeq && this.virtualSessionActive) {
      void win.webContents
        .executeJavaScript(
          `(() => { const el = document.getElementById('lbl'); if (el) el.textContent = ${JSON.stringify(
            this.hudLabel || (zh ? 'Atrium 专用光标正在操控桌面' : 'Atrium Virtual Cursor Active'),
          )}; })()`,
        )
        .catch(() => undefined)
    }
  }

  private hideHud(): void {
    this.hudSeq += 1
    this.hudVisible = false
    this.virtualSessionActive = false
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
    this.abortGen += 1
    this.hudSeq += 1
    this.setSkydivePassThroughFn?.(false)
    const releaseMouse = this.heldMouseButton
    this.heldMouseButton = false
    this.worker.abortPending('Desktop operation aborted.')
    void this.worker.releaseHeldInputs(releaseMouse)
    if (this.paused) {
      this.paused = false
      this.pauseReason = undefined
      this.onPauseChange?.(false, undefined)
    }
    const waiters = this.pauseWaiters.splice(0)
    for (const wake of waiters) wake()
    this.onHudLabelChange?.('')
    this.clearAnnotations()
    this.hideHud()
  }

  triggerEmergencyStop(): void {
    this.abortExecution()
    this.onEmergencyStop()
  }

  dispose(): void {
    this.disposed = true
    this.abortGen += 1
    this.hudSeq += 1
    this.setSkydivePassThroughFn?.(false)
    this.armShortcut(false)
    if (this.oneShotCursorTimer) {
      clearTimeout(this.oneShotCursorTimer)
      this.oneShotCursorTimer = null
    }
    if (this.annotationTimer) {
      clearTimeout(this.annotationTimer)
      this.annotationTimer = null
    }
    if (this.annotationWin && !this.annotationWin.isDestroyed()) {
      try {
        this.annotationWin.destroy()
      } catch {
        /* ignore */
      }
    }
    this.annotationWin = null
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
