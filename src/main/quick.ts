// Floating always-on-top Quick Entry window toggled by global hotkey (e.g. Alt+Space).
import { BrowserWindow, desktopCapturer, globalShortcut, nativeTheme, screen } from 'electron'
import { join } from 'node:path'
import type { ImageAttachment } from '../shared/types.ts'
import { applyAppWindowIcon, loadAppWindowIcon } from './appIcon.ts'

const QUICK_WIDTH = 620
const QUICK_MIN_HEIGHT = 82
const QUICK_MAX_HEIGHT = 540
const SCREEN_CAPTURE_TIMEOUT_MS = 5_000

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

export class QuickEntryController {
  private win: BrowserWindow | null = null
  private currentShortcut = ''
  private readonly isDev: boolean
  private readonly skipShortcut: boolean

  constructor(opts: {
    isDev: boolean
    connectWindow?: (contents: Electron.WebContents) => void
    skipShortcut?: boolean
  }) {
    this.isDev = opts.isDev
    this.skipShortcut = Boolean(opts.skipShortcut)
  }

  getWebContents(): Electron.WebContents | null {
    return this.win && !this.win.isDestroyed() ? this.win.webContents : null
  }

  private create(): BrowserWindow {
    const dark = nativeTheme.shouldUseDarkColors
    const windowIcon = loadAppWindowIcon()
    const win = new BrowserWindow({
      width: QUICK_WIDTH,
      height: 92,
      frame: false,
      resizable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      title: 'Atrium Quick Entry',
      ...(windowIcon ? { icon: windowIcon } : {}),
      backgroundColor: dark ? '#242320' : '#f7f5f0',
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    })
    applyAppWindowIcon(win)
    win.on('close', (e) => {
      if (!this.win) return
      e.preventDefault()
      win.hide()
    })
    win.on('closed', () => {
      if (this.win === win) this.win = null
    })
    // Preload initiates `core:connect` immediately; do NOT call `connectWindow` again on
    // `did-finish-load` (a second MessagePort would dispose in-flight boot RPCs).
    if (this.isDev && process.env.ELECTRON_RENDERER_URL) {
      void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}#quick`)
    } else {
      void win.loadFile(join(__dirname, '../renderer/index.html'), { hash: 'quick' })
    }
    this.win = win
    return win
  }

  private positionOnActiveDisplay(win: BrowserWindow): void {
    const point = screen.getCursorScreenPoint()
    const display = screen.getDisplayNearestPoint(point)
    const { x, y, width, height } = display.workArea
    const winWidth = QUICK_WIDTH
    const px = Math.round(x + (width - winWidth) / 2)
    const py = Math.round(y + Math.max(48, height * 0.16))
    win.setPosition(px, py)
  }

  show(): void {
    const win = this.win && !this.win.isDestroyed() ? this.win : this.create()
    this.positionOnActiveDisplay(win)
    const showAndFocus = () => {
      if (win.isDestroyed()) return
      win.show()
      win.focus()
      win.webContents.send('app:event', { action: 'focus_quick_input' })
    }
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', showAndFocus)
    } else {
      showAndFocus()
    }
  }

  hide(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.win.hide()
    }
  }

  toggle(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible() && this.win.isFocused()) {
      this.hide()
    } else {
      this.show()
    }
  }

  resize(height: number): void {
    if (!this.win || this.win.isDestroyed()) return
    const next = Math.min(QUICK_MAX_HEIGHT, Math.max(QUICK_MIN_HEIGHT, Math.round(height)))
    const [w, curH] = this.win.getSize()
    if (w && (curH === undefined || Math.abs(curH - next) > 1)) this.win.setSize(w, next)
  }

  updateShortcut(shortcut: string): { ok: boolean; error?: string } {
    if (this.skipShortcut) return { ok: true }
    if (this.currentShortcut) {
      try {
        globalShortcut.unregister(this.currentShortcut)
      } catch {
        /* ignore */
      }
      this.currentShortcut = ''
    }
    const clean = shortcut.trim()
    if (!clean) return { ok: true }
    try {
      const ok = globalShortcut.register(clean, () => this.toggle())
      if (!ok) {
        return { ok: false, error: `Shortcut "${clean}" is already claimed by another app.` }
      }
      this.currentShortcut = clean
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async captureActiveScreen(): Promise<ImageAttachment | null> {
    const wasVisible = Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible())
    const point = screen.getCursorScreenPoint()
    const display = screen.getDisplayNearestPoint(point)
    if (wasVisible) {
      this.win!.hide()
      await new Promise((r) => setTimeout(r, 90))
    }
    try {
      const sources = await withTimeout(
        desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 1600, height: 1000 },
        }),
        SCREEN_CAPTURE_TIMEOUT_MS,
        'Quick Entry screen capture',
      ).catch(() => null)
      if (!sources || sources.length === 0) return null
      const match =
        sources.find((s) => s.display_id && s.display_id === String(display.id)) ??
        sources[0]
      if (!match || match.thumbnail.isEmpty()) return null
      const dataUrl = `data:image/jpeg;base64,${match.thumbnail.toJPEG(82).toString('base64')}`
      return {
        id: `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        name: `screen-${new Date().toISOString().slice(11, 19).replace(/:/g, '-')}.jpg`,
        mimeType: 'image/jpeg',
        dataUrl,
      }
    } finally {
      if (wasVisible && this.win && !this.win.isDestroyed()) {
        this.win.show()
        this.win.focus()
      }
    }
  }

  dispose(): void {
    if (this.currentShortcut) {
      try {
        globalShortcut.unregister(this.currentShortcut)
      } catch {
        /* ignore */
      }
      this.currentShortcut = ''
    }
    const win = this.win
    this.win = null
    if (win && !win.isDestroyed()) win.destroy()
  }
}
