// Standalone desktop micro-app window controller for Pinned Artifacts ("Pin as App").
import { BrowserWindow, nativeTheme, screen, shell, type WebContents } from 'electron'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { applyAppWindowIcon, loadAppWindowIcon } from './appIcon.ts'

export interface SavedAppBounds {
  width: number
  height: number
  x?: number
  y?: number
}

export interface DisplayWorkArea {
  x: number
  y: number
  width: number
  height: number
}

export const ARTIFACT_APP_TITLEBAR_HEIGHT = 40
const TITLEBAR_HEIGHT = ARTIFACT_APP_TITLEBAR_HEIGHT
const MIN_APP_WIDTH = 420
const MIN_APP_HEIGHT = 340
const mac = process.platform === 'darwin'
const win32 = process.platform === 'win32'
const chrome = (dark: boolean) =>
  dark ? { color: '#00000000', symbolColor: '#edece6' } : { color: '#00000000', symbolColor: '#22211f' }

export function clampBoundsToWorkAreas(
  bounds: SavedAppBounds,
  workAreas: readonly DisplayWorkArea[],
  minWidth = MIN_APP_WIDTH,
  minHeight = MIN_APP_HEIGHT,
): SavedAppBounds {
  const baseWidth = Math.max(minWidth, Math.round(bounds.width))
  const baseHeight = Math.max(minHeight, Math.round(bounds.height))
  if (workAreas.length === 0) {
    return { width: baseWidth, height: baseHeight }
  }

  const primary = workAreas[0]!
  if (typeof bounds.x !== 'number' || typeof bounds.y !== 'number' || !Number.isFinite(bounds.x) || !Number.isFinite(bounds.y)) {
    const width = Math.min(baseWidth, Math.max(1, primary.width))
    const height = Math.min(baseHeight, Math.max(1, primary.height))
    return { width, height }
  }

  const rx = Math.round(bounds.x)
  const ry = Math.round(bounds.y)
  let bestArea = 0
  let bestDisplay: DisplayWorkArea | null = null
  for (const wa of workAreas) {
    const ix1 = Math.max(rx, wa.x)
    const iy1 = Math.max(ry, wa.y)
    const ix2 = Math.min(rx + baseWidth, wa.x + wa.width)
    const iy2 = Math.min(ry + baseHeight, wa.y + wa.height)
    const iw = ix2 - ix1
    const ih = iy2 - iy1
    if (iw >= 80 && ih >= 40) {
      const area = iw * ih
      if (area > bestArea) {
        bestArea = area
        bestDisplay = wa
      }
    }
  }

  if (bestDisplay) {
    const width = Math.min(baseWidth, Math.max(1, bestDisplay.width))
    const height = Math.min(baseHeight, Math.max(1, bestDisplay.height))
    const x = Math.max(bestDisplay.x, Math.min(bestDisplay.x + bestDisplay.width - width, rx))
    const y = Math.max(bestDisplay.y, Math.min(bestDisplay.y + bestDisplay.height - height, ry))
    return { width, height, x, y }
  }

  const width = Math.min(baseWidth, Math.max(1, primary.width))
  const height = Math.min(baseHeight, Math.max(1, primary.height))
  const x = Math.round(primary.x + Math.max(0, (primary.width - width) / 2))
  const y = Math.round(primary.y + Math.max(0, (primary.height - height) / 2))
  return { width, height, x, y }
}

export class ArtifactAppWindowController {
  private readonly wins = new Map<string, BrowserWindow>()
  private readonly isDev: boolean
  private readonly userDataDir: string
  private readonly connectWindow: (contents: WebContents) => void
  private readonly onAllClosed?: () => void

  constructor(opts: {
    isDev: boolean
    userDataDir: string
    connectWindow: (contents: WebContents) => void
    onAllClosed?: () => void
  }) {
    this.isDev = opts.isDev
    this.userDataDir = opts.userDataDir
    this.connectWindow = opts.connectWindow
    this.onAllClosed = opts.onAllClosed
  }

  private boundsFilePath(): string {
    return join(this.userDataDir, 'artifact-app-bounds.json')
  }

  private readAllBounds(): Record<string, SavedAppBounds> {
    try {
      const parsed = JSON.parse(readFileSync(this.boundsFilePath(), 'utf8'))
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, SavedAppBounds>) : {}
    } catch {
      return {}
    }
  }

  private loadBounds(appId: string): SavedAppBounds {
    const map = this.readAllBounds()
    const item = map[appId]
    const raw: SavedAppBounds =
      item && typeof item.width === 'number' && typeof item.height === 'number'
        ? {
            width: Math.max(MIN_APP_WIDTH, Math.round(item.width)),
            height: Math.max(MIN_APP_HEIGHT, Math.round(item.height)),
            ...(typeof item.x === 'number' && typeof item.y === 'number'
              ? { x: Math.round(item.x), y: Math.round(item.y) }
              : {}),
          }
        : { width: 880, height: 660 }
    try {
      const displays = screen.getAllDisplays()
      const primary = screen.getPrimaryDisplay()
      const ordered = primary
        ? [primary.workArea, ...displays.filter((d) => d.id !== primary.id).map((d) => d.workArea)]
        : displays.map((d) => d.workArea)
      return clampBoundsToWorkAreas(raw, ordered)
    } catch {
      return raw
    }
  }

  private saveBounds(appId: string, win: BrowserWindow): void {
    if (win.isDestroyed()) return
    const b = win.getNormalBounds()
    const map = this.readAllBounds()
    map[appId] = { width: b.width, height: b.height, x: b.x, y: b.y }
    try {
      const file = this.boundsFilePath()
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify(map, null, 2))
    } catch {
      /* ignore non-critical geometry error */
    }
  }

  openCount(): number {
    let n = 0
    for (const w of this.wins.values()) {
      if (!w.isDestroyed()) n++
    }
    return n
  }

  ownsWindow(win: BrowserWindow | null | undefined): boolean {
    if (!win || win.isDestroyed()) return false
    for (const w of this.wins.values()) {
      if (w === win) return true
    }
    return false
  }

  allWebContents(): WebContents[] {
    const list: WebContents[] = []
    for (const w of this.wins.values()) {
      if (!w.isDestroyed()) list.push(w.webContents)
    }
    return list
  }

  open(appId: string, opts?: { title?: string; alwaysOnTop?: boolean }): BrowserWindow {
    const cleanId = (appId || '').trim()
    if (!cleanId) throw new Error('Artifact appId is required.')
    const existing = this.wins.get(cleanId)
    if (existing && !existing.isDestroyed()) {
      if (opts?.title) existing.setTitle(opts.title)
      if (opts?.alwaysOnTop !== undefined) existing.setAlwaysOnTop(Boolean(opts.alwaysOnTop))
      if (existing.isMinimized()) existing.restore()
      existing.show()
      existing.focus()
      return existing
    }

    const dark = nativeTheme.shouldUseDarkColors
    const windowIcon = loadAppWindowIcon()
    const saved = this.loadBounds(cleanId)
    const win = new BrowserWindow({
      width: saved.width,
      height: saved.height,
      ...(saved.x !== undefined && saved.y !== undefined ? { x: saved.x, y: saved.y } : {}),
      minWidth: 420,
      minHeight: 340,
      show: false,
      title: opts?.title || 'Atrium App',
      alwaysOnTop: Boolean(opts?.alwaysOnTop),
      ...(windowIcon ? { icon: windowIcon } : {}),
      autoHideMenuBar: true,
      backgroundColor: dark ? '#181614' : '#faf8f4',
      titleBarStyle: mac ? 'hiddenInset' : win32 ? 'hidden' : 'default',
      ...(mac
        ? { trafficLightPosition: { x: 14, y: 12 } }
        : win32
          ? { titleBarOverlay: { ...chrome(dark), height: TITLEBAR_HEIGHT } }
          : {}),
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    })
    applyAppWindowIcon(win)

    this.wins.set(cleanId, win)
    let saveTimer: ReturnType<typeof setTimeout> | null = null
    const queueSave = () => {
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = setTimeout(() => this.saveBounds(cleanId, win), 250)
    }
    win.on('resize', queueSave)
    win.on('move', queueSave)
    win.on('close', () => {
      if (saveTimer) clearTimeout(saveTimer)
      this.saveBounds(cleanId, win)
    })
    win.on('closed', () => {
      if (this.wins.get(cleanId) === win) this.wins.delete(cleanId)
      if (this.openCount() === 0) this.onAllClosed?.()
    })
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.show()
    })
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    win.webContents.on('will-navigate', (event, url) => {
      if (this.isDev && process.env.ELECTRON_RENDERER_URL && url.startsWith(process.env.ELECTRON_RENDERER_URL)) return
      event.preventDefault()
      if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    })

    const hash = `app=${encodeURIComponent(cleanId)}`
    if (this.isDev && process.env.ELECTRON_RENDERER_URL) {
      void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}#${hash}`)
    } else {
      void win.loadFile(join(__dirname, '../renderer/index.html'), { hash })
    }
    return win
  }

  setAlwaysOnTop(appId: string, alwaysOnTop: boolean): boolean {
    const win = this.wins.get(appId)
    if (!win || win.isDestroyed()) return Boolean(alwaysOnTop)
    win.setAlwaysOnTop(Boolean(alwaysOnTop))
    return win.isAlwaysOnTop()
  }

  syncCatalog(apps: Array<{ id: string; title: string; alwaysOnTop?: boolean }>): void {
    const byId = new Map(apps.map((a) => [a.id, a]))
    for (const [id, win] of this.wins.entries()) {
      if (win.isDestroyed()) {
        this.wins.delete(id)
        continue
      }
      const meta = byId.get(id)
      if (!meta) {
        win.close()
        continue
      }
      win.setTitle(meta.title)
    }
  }

  close(appId: string): void {
    const win = this.wins.get(appId)
    if (win && !win.isDestroyed()) win.close()
  }

  dispose(): void {
    for (const win of this.wins.values()) {
      if (!win.isDestroyed()) win.destroy()
    }
    this.wins.clear()
  }
}
