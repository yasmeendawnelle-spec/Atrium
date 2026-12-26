// Floating always-on-top Skydive Live companion window & global hotkey controller.
// Strictly gated by the official `skydive-live` plugin: when disabled or uninstalled,
// the global shortcut is released immediately and the companion window stays closed.
import { BrowserWindow, desktopCapturer, globalShortcut, nativeTheme, screen } from 'electron'
import { join } from 'node:path'
import { DEFAULT_SKYDIVE_SHORTCUT } from '../shared/skydive.ts'
import type { ImageAttachment, SkydiveMode, SkydivePauseReason, SkydiveState } from '../shared/types.ts'
import { applyAppWindowIcon, loadAppWindowIcon } from './appIcon.ts'

const SKYDIVE_WIDTH = 500
const SKYDIVE_MIN_HEIGHT = 52
const SKYDIVE_MAX_HEIGHT = 460
const SCREEN_CAPTURE_TIMEOUT_MS = 5_000
const SUPPORTS_NATIVE_CAPTURE_EXCLUSION = process.platform === 'win32' || process.platform === 'darwin'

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

export class SkydiveController {
  private win: BrowserWindow | null = null
  private enabled = false
  private open = false
  private pendingReveal = false
  private mode: SkydiveMode = 'collaborate'
  private paused = false
  private pauseReason: SkydivePauseReason | undefined = undefined
  private activeLabel = ''
  private shortcut = DEFAULT_SKYDIVE_SHORTCUT
  private registeredShortcut = ''
  private conversationId: string | null = null
  private annotationCount = 0
  private readonly isDev: boolean
  private readonly onStateChange: (state: SkydiveState) => void
  private readonly onDisableCleanup?: () => void
  private readonly skipShortcut: boolean

  constructor(opts: {
    isDev: boolean
    connectWindow?: (contents: Electron.WebContents) => void
    onStateChange: (state: SkydiveState) => void
    onDisableCleanup?: () => void
    skipShortcut?: boolean
  }) {
    this.isDev = opts.isDev
    this.onStateChange = opts.onStateChange
    this.onDisableCleanup = opts.onDisableCleanup
    this.skipShortcut = Boolean(opts.skipShortcut)
  }

  isEnabled(): boolean {
    return this.enabled
  }

  isOpen(): boolean {
    return Boolean(this.open && this.win && !this.win.isDestroyed() && (this.win.isVisible() || this.pendingReveal))
  }

  getShortcut(): string {
    return this.shortcut
  }

  getWebContents(): Electron.WebContents | null {
    return this.win && !this.win.isDestroyed() ? this.win.webContents : null
  }

  getState(): SkydiveState {
    return {
      enabled: this.enabled,
      open: this.isOpen(),
      mode: this.mode,
      paused: this.paused,
      ...(this.pauseReason ? { pauseReason: this.pauseReason } : {}),
      ...(this.activeLabel ? { activeLabel: this.activeLabel } : {}),
      shortcut: this.shortcut,
      conversationId: this.conversationId,
      annotationCount: this.annotationCount,
    }
  }

  private emit(): SkydiveState {
    const snap = this.getState()
    this.onStateChange(snap)
    return snap
  }

  private unregisterShortcut(): void {
    if (!this.registeredShortcut) return
    try {
      globalShortcut.unregister(this.registeredShortcut)
    } catch {
      /* ignore */
    }
    this.registeredShortcut = ''
  }

  private syncShortcut(): void {
    if (this.skipShortcut) return
    this.unregisterShortcut()
    if (!this.enabled) return
    const clean = this.shortcut.trim()
    if (!clean) return
    try {
      const ok = globalShortcut.register(clean, () => {
        this.toggle()
      })
      if (ok) this.registeredShortcut = clean
    } catch {
      /* ignore shortcut registration failure if OS or another app holds it */
    }
  }

  syncConfig(opts: { enabled: boolean; shortcut?: string; mode?: SkydiveMode }): SkydiveState {
    const prevEnabled = this.enabled
    this.enabled = Boolean(opts.enabled)
    if (typeof opts.shortcut === 'string') {
      this.shortcut = opts.shortcut.trim() || DEFAULT_SKYDIVE_SHORTCUT
    }
    if (opts.mode === 'guide' || opts.mode === 'collaborate') {
      this.mode = opts.mode
    }
    if (!this.enabled) {
      this.unregisterShortcut()
      this.hideWindowInternal()
      this.paused = false
      this.pauseReason = undefined
      this.activeLabel = ''
      this.annotationCount = 0
      if (prevEnabled) this.onDisableCleanup?.()
    } else {
      this.syncShortcut()
    }
    return this.emit()
  }

  private createWindow(): BrowserWindow {
    const dark = nativeTheme.shouldUseDarkColors
    const windowIcon = loadAppWindowIcon()
    const win = new BrowserWindow({
      width: SKYDIVE_WIDTH,
      height: 54,
      frame: false,
      resizable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      title: 'Atrium Live',
      ...(windowIcon ? { icon: windowIcon } : {}),
      backgroundColor: dark ? '#1f1e1b' : '#f8f6f1',
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    })
    applyAppWindowIcon(win)
    // Exclude Atrium Live from OS screen captures (Windows WDA_EXCLUDEFROMCAPTURE / macOS NSWindowSharingNone)
    // so snapshots stay clean with zero hide/show flicker.
    try {
      win.setContentProtection(true)
    } catch {
      /* ignore on platforms without native capture exclusion */
    }
    win.setAlwaysOnTop(true, 'floating')
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    win.on('close', (e) => {
      if (!this.win) return
      e.preventDefault()
      this.hide()
    })
    win.on('closed', () => {
      if (this.win === win) {
        this.win = null
        this.open = false
        this.pendingReveal = false
        this.emit()
      }
    })
    const resetBrokenWindow = () => {
      if (this.win !== win) return
      this.win = null
      this.open = false
      this.pendingReveal = false
      if (!win.isDestroyed()) {
        try {
          win.destroy()
        } catch {
          /* ignore */
        }
      }
      this.emit()
    }
    win.webContents.on('render-process-gone', resetBrokenWindow)
    win.webContents.on('did-fail-load', (_e, errorCode, _desc, _url, isMainFrame) => {
      if (isMainFrame && errorCode !== -3) resetBrokenWindow()
    })
    // Preload initiates `core:connect` immediately; do NOT call `connectWindow` again on
    // `did-finish-load` (a second MessagePort would dispose in-flight boot RPCs).
    win.webContents.once('did-finish-load', () => {
      if (win.isDestroyed() || this.win !== win) return
      if (this.pendingReveal && this.open && this.enabled) {
        this.revealWindow(win)
      } else {
        win.webContents.send('app:skydive', this.getState())
      }
    })
    if (this.isDev && process.env.ELECTRON_RENDERER_URL) {
      void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}#skydive`).catch(() => undefined)
    } else {
      void win.loadFile(join(__dirname, '../renderer/index.html'), { hash: 'skydive' }).catch(() => undefined)
    }
    this.win = win
    return win
  }

  private positionOnActiveDisplay(win: BrowserWindow): void {
    const point = screen.getCursorScreenPoint()
    const display = screen.getDisplayNearestPoint(point)
    const { x, y, width } = display.workArea
    const [w, h] = win.getSize()
    const winWidth = w || SKYDIVE_WIDTH
    const winHeight = Math.max(SKYDIVE_MIN_HEIGHT, h || 54)
    const px = Math.round(x + (width - winWidth) / 2)
    const py = Math.round(y + 10)
    win.setBounds({ x: px, y: py, width: winWidth, height: winHeight })
  }

  private revealWindow(win: BrowserWindow): SkydiveState {
    this.pendingReveal = false
    if (win.isDestroyed() || !this.open || !this.enabled) return this.getState()
    this.setPassThrough(false)
    win.show()
    win.focus()
    const snap = this.emit()
    try {
      win.webContents.send('app:event', { action: 'focus_skydive_input' })
    } catch {
      /* ignore if renderer is tearing down */
    }
    return snap
  }

  show(): SkydiveState {
    if (!this.enabled) return this.getState()
    const win = this.win && !this.win.isDestroyed() ? this.win : this.createWindow()
    if (!this.open) {
      this.positionOnActiveDisplay(win)
    }
    this.open = true
    this.setPassThrough(false)
    if (win.webContents.isLoading()) {
      this.pendingReveal = true
      return this.getState()
    }
    return this.revealWindow(win)
  }

  private hideWindowInternal(): void {
    this.pendingReveal = false
    this.open = false
    this.setPassThrough(false)
    if (this.win && !this.win.isDestroyed()) {
      try {
        this.win.webContents.send('app:event', { action: 'skydive_hidden' })
      } catch {
        /* ignore if renderer is already tearing down */
      }
      if (this.win.isVisible()) {
        this.win.hide()
      }
    }
  }

  hide(): SkydiveState {
    this.hideWindowInternal()
    return this.emit()
  }

  toggle(): SkydiveState {
    if (!this.enabled) return this.getState()
    if (this.isOpen() && this.win?.isFocused()) {
      return this.hide()
    }
    return this.show()
  }

  setMode(mode: SkydiveMode): SkydiveState {
    this.mode = mode === 'guide' ? 'guide' : 'collaborate'
    return this.emit()
  }

  setConversation(conversationId: string | null): SkydiveState {
    if (this.conversationId === conversationId) return this.getState()
    this.conversationId = conversationId
    return this.emit()
  }

  setPaused(paused: boolean, reason?: SkydivePauseReason): SkydiveState {
    this.paused = paused
    this.pauseReason = paused ? reason : undefined
    return this.emit()
  }

  setActiveLabel(label: string): SkydiveState {
    const clean = label.trim()
    if (this.activeLabel === clean) return this.getState()
    this.activeLabel = clean
    return this.emit()
  }

  setAnnotationCount(count: number): SkydiveState {
    const next = Math.max(0, Math.floor(count))
    if (this.annotationCount === next) return this.getState()
    this.annotationCount = next
    return this.emit()
  }

  resize(height: number): void {
    if (!this.win || this.win.isDestroyed()) return
    const nextH = Math.min(SKYDIVE_MAX_HEIGHT, Math.max(SKYDIVE_MIN_HEIGHT, Math.round(height)))
    const bounds = this.win.getBounds()
    // Allow ±1px tolerance to avoid HiDPI (125%/150%) setBounds rounding oscillation.
    if (Math.abs(bounds.height - nextH) <= 1 && Math.abs(bounds.width - SKYDIVE_WIDTH) <= 1) return
    const display = screen.getDisplayMatching(bounds)
    const wa = display.workArea
    // Stay anchored at the top edge and expand/collapse cleanly downward within the active display.
    const nextY = Math.max(wa.y + 8, Math.min(wa.y + wa.height - nextH - 8, bounds.y))
    this.win.setBounds({
      x: bounds.x,
      y: Math.round(nextY),
      width: SKYDIVE_WIDTH,
      height: nextH,
    })
  }

  getBounds(): { x: number; y: number; width: number; height: number } | null {
    if (!this.open || !this.win || this.win.isDestroyed() || !this.win.isVisible()) return null
    try {
      return this.win.getBounds()
    } catch {
      return null
    }
  }

  setPassThrough(ignore: boolean): void {
    if (!this.win || this.win.isDestroyed()) return
    try {
      this.win.setIgnoreMouseEvents(ignore)
    } catch {
      /* ignore */
    }
  }

  async withWindowHidden<T>(fn: (anchorPoint: { x: number; y: number }) => Promise<T>): Promise<T> {
    const win = this.win && !this.win.isDestroyed() ? this.win : null
    const wasVisible = Boolean(win && win.isVisible())
    let anchorPoint: { x: number; y: number }
    try {
      if (win && wasVisible) {
        const b = win.getBounds()
        anchorPoint = { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }
      } else {
        anchorPoint = screen.getCursorScreenPoint()
      }
    } catch {
      anchorPoint = { x: 0, y: 0 }
    }
    // On Windows/macOS `setContentProtection(true)` already excludes the Live bar from screen capture natively,
    // avoiding hide/sleep/show flicker. Fall back to temporary hide on Linux X11/Wayland.
    const mustHide = Boolean(wasVisible && win && !SUPPORTS_NATIVE_CAPTURE_EXCLUSION)
    if (mustHide && win) {
      win.hide()
      await new Promise((r) => setTimeout(r, 90))
    }
    try {
      return await fn(anchorPoint)
    } finally {
      if (mustHide && win && !win.isDestroyed() && this.open) {
        win.showInactive()
      }
    }
  }

  async captureActiveScreen(): Promise<ImageAttachment | null> {
    const wasVisible = Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible())
    const mustHide = wasVisible && !SUPPORTS_NATIVE_CAPTURE_EXCLUSION
    if (mustHide) {
      this.win!.hide()
      await new Promise((r) => setTimeout(r, 85))
    }
    try {
      const point = screen.getCursorScreenPoint()
      const display = screen.getDisplayNearestPoint(point)
      const sources = await withTimeout(
        desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 1280, height: 800 },
        }),
        SCREEN_CAPTURE_TIMEOUT_MS,
        'Live screen capture',
      ).catch(() => null)
      if (!sources) return null
      const match = sources.find((s) => s.display_id && s.display_id === String(display.id)) ?? sources[0]
      if (!match || match.thumbnail.isEmpty()) return null
      const dataUrl = `data:image/jpeg;base64,${match.thumbnail.toJPEG(78).toString('base64')}`
      return {
        id: `skydive_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        name: `skydive-screen-${new Date().toISOString().slice(11, 19).replace(/:/g, '-')}.jpg`,
        mimeType: 'image/jpeg',
        dataUrl,
      }
    } finally {
      if (mustHide && this.win && !this.win.isDestroyed()) {
        this.win.showInactive()
      }
    }
  }

  dispose(): void {
    this.unregisterShortcut()
    const win = this.win
    this.win = null
    this.open = false
    if (win && !win.isDestroyed()) win.destroy()
  }
}
