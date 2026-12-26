// Electron main process: the window, the core utility process, and the few
// things only main may do (encrypted secrets, folder picker, opening links).
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MessageChannelMain,
  nativeImage,
  nativeTheme,
  Notification,
  powerSaveBlocker,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  utilityProcess,
  type UtilityProcess,
  type WebContents,
} from 'electron'
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { classifyDocumentExt, extractDocument, MAX_DOCUMENT_BYTES } from '../core/tools/documents.ts'
import { RpcPeer } from '../shared/rpc.ts'
import { defaultBrowserModeForLocale } from '../shared/browserUrl.ts'
import type { PickedFileResult } from '../shared/types.ts'
import type { HostMethods } from '../shared/ipc.ts'
import { BuiltinBrowserController } from './browser.ts'
import { applyAppWindowIcon, ATRIUM_APP_USER_MODEL_ID, loadAppTrayIcon, loadAppWindowIcon } from './appIcon.ts'
import { ARTIFACT_APP_TITLEBAR_HEIGHT, ArtifactAppWindowController } from './artifactAppWindows.ts'
import { ComputerController } from './computer.ts'
import { applyLinuxAutostart, linuxLaunchPath } from './linuxAutostart.ts'
import { QuickEntryController } from './quick.ts'
import { SecretStore } from './secrets.ts'
import { prepareScreenshots, runScreenshots } from './screenshots.ts'
import { SkydiveController } from './skydive.ts'
import { AppUpdaterController, loadElectronAutoUpdater } from './updater.ts'

const isDev = Boolean(process.env.ELECTRON_RENDERER_URL)
let core: UtilityProcess | null = null
let coreRestartTimer: ReturnType<typeof setTimeout> | null = null
let quitting = false
let coreShutdownPromise: Promise<void> | null = null
let coreShutdownDone = false
let backgroundActive = false
let closeToTrayPref = false
let showTrayIconPref = false
let openAtLoginPref = false
let startMinimizedPref = false
let quickShortcutLabel = 'Alt+Space'
let trayHideHintShown = false
let powerSaveBlockerId: number | null = null
let pinnedTrayApps: Array<{ id: string; title: string; alwaysOnTop?: boolean }> = []
let tray: Tray | null = null
let restarts = 0
let updater: AppUpdaterController | null = null
const windows = new Set<BrowserWindow>()
const screenshotRun = prepareScreenshots()
const stagedArtifacts = new Map<string, string>()
let artifactSeq = 0
const builtinBrowser = new BuiltinBrowserController({
  userDataDir: app.getPath('userData'),
  preferCdp: false,
})
builtinBrowser.setOnStateChange((snap) => {
  for (const win of windows) {
    if (!win.isDestroyed()) win.webContents.send('app:browser', snap)
  }
})
const quickEntry = new QuickEntryController({
  isDev,
  connectWindow: (contents) => connectWindow(contents),
  skipShortcut: screenshotRun,
})
const artifactAppWindows = new ArtifactAppWindowController({
  isDev,
  userDataDir: app.getPath('userData'),
  connectWindow: (contents) => connectWindow(contents),
  onAllClosed: () => {
    if (windows.size === 0 && !shouldCloseToTray() && !quitting && process.platform !== 'darwin') {
      quitting = true
      app.quit()
    }
  },
})
const computer = new ComputerController({
  userDataDir: app.getPath('userData'),
  getMainWindows: () => [...windows],
  onEmergencyStop: () => core?.postMessage({ kind: 'emergency_stop' }),
  skipHud: screenshotRun,
})
let lastTraySkydiveKey = ''
const skydive = new SkydiveController({
  isDev,
  connectWindow: (contents) => connectWindow(contents),
  skipShortcut: screenshotRun,
  onDisableCleanup: () => {
    computer.clearAnnotations()
  },
  onStateChange: (state) => {
    for (const win of windows) {
      if (!win.isDestroyed()) win.webContents.send('app:skydive', state)
    }
    const swc = skydive.getWebContents()
    if (swc && !swc.isDestroyed()) swc.send('app:skydive', state)
    const trayKey = `${state.enabled}:${state.shortcut}`
    if (trayKey !== lastTraySkydiveKey) {
      lastTraySkydiveKey = trayKey
      updateTray()
    }
  },
})
computer.setSkydiveHooks({
  onPauseChange: (paused, reason) => {
    skydive.setPaused(paused, reason)
  },
  onHudLabelChange: (label) => {
    skydive.setActiveLabel(label)
  },
  onAnnotationCountChange: (count) => {
    skydive.setAnnotationCount(count)
  },
  isSkydiveOpen: () => skydive.isOpen(),
  getSkydiveBounds: () => skydive.getBounds(),
  setSkydivePassThrough: (ignore) => skydive.setPassThrough(ignore),
})

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'atrium-artifact',
    privileges: { standard: true, secure: true, bypassCSP: false },
  },
])

function focusOrCreateWindow(onReady?: (win: BrowserWindow) => void): void {
  const existing = [...windows].find((w) => !w.isDestroyed())
  if (existing) {
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    onReady?.(existing)
    return
  }
  const prevSize = windows.size
  createWindow()
  const created = [...windows].find((w) => !w.isDestroyed())
  if (created && windows.size > prevSize) {
    created.once('ready-to-show', () => onReady?.(created))
  }
}

function isMainLocaleZh(): boolean {
  try {
    const raw = readFileSync(join(app.getPath('userData'), 'settings.json'), 'utf8')
    const parsed = JSON.parse(raw) as { locale?: unknown }
    if (parsed.locale === 'zh') return true
    if (parsed.locale === 'en') return false
  } catch {
    /* fall back to system locale */
  }
  return app.getLocale().toLowerCase().startsWith('zh')
}

function loadInitialDesktopPrefs(): void {
  try {
    const raw = readFileSync(join(app.getPath('userData'), 'settings.json'), 'utf8')
    const parsed = JSON.parse(raw) as {
      runInBackground?: unknown
      showTrayIcon?: unknown
      openAtLogin?: unknown
      startMinimized?: unknown
      quickEntryShortcut?: unknown
    }
    closeToTrayPref = Boolean(parsed.runInBackground)
    showTrayIconPref = Boolean(parsed.showTrayIcon)
    openAtLoginPref = Boolean(parsed.openAtLogin)
    startMinimizedPref = Boolean(parsed.startMinimized)
    if (typeof parsed.quickEntryShortcut === 'string') {
      quickShortcutLabel = parsed.quickEntryShortcut.trim()
    }
  } catch {
    /* use defaults until settings.json exists */
  }
}

function shouldCloseToTray(): boolean {
  return !quitting && !screenshotRun && (closeToTrayPref || backgroundActive)
}

function hasVisibleMainWindow(): boolean {
  return [...windows].some((w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized())
}

function hasHiddenMainWindow(): boolean {
  return [...windows].some((w) => !w.isDestroyed() && !w.isVisible())
}

function hideMainWindowsToTray(): void {
  for (const win of windows) {
    if (!win.isDestroyed() && win.isVisible()) {
      saveWindowBounds(win)
      win.hide()
    }
  }
  updateTray()
}

function applyLoginItemSettings(): void {
  if (screenshotRun || !app.isPackaged) return
  const launchHidden = Boolean(openAtLoginPref && closeToTrayPref && startMinimizedPref)
  if (process.platform === 'linux') {
    try {
      applyLinuxAutostart({
        enabled: Boolean(openAtLoginPref),
        execPath: linuxLaunchPath(),
        args: launchHidden ? ['--start-minimized'] : [],
      })
    } catch {
      /* ignore an unwritable ~/.config/autostart */
    }
    return
  }
  if (process.platform !== 'win32' && process.platform !== 'darwin') return
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(openAtLoginPref),
      args: launchHidden ? ['--start-minimized'] : [],
    })
  } catch {
    /* ignore OS policy restrictions on login item registration */
  }
}

function updateTray(): void {
  if (screenshotRun) return
  const wantTray =
    closeToTrayPref ||
    showTrayIconPref ||
    backgroundActive ||
    pinnedTrayApps.length > 0 ||
    hasHiddenMainWindow()
  if (!wantTray) {
    if (tray) {
      tray.destroy()
      tray = null
    }
    return
  }
  if (!tray) {
    const img = loadAppTrayIcon()
    tray = new Tray(img)
    tray.setToolTip('Atrium')
    tray.on('click', () => focusOrCreateWindow())
    tray.on('double-click', () => focusOrCreateWindow())
  }
  const zh = isMainLocaleZh()
  const visible = hasVisibleMainWindow()
  const shortcutSuffix = quickShortcutLabel ? ` (${quickShortcutLabel})` : ''
  const appItems: Electron.MenuItemConstructorOptions[] =
    pinnedTrayApps.length > 0
      ? [
          { type: 'separator' },
          { label: zh ? '已固定微应用' : 'Pinned Apps', enabled: false },
          ...pinnedTrayApps.slice(0, 12).map((item) => ({
            label: item.title,
            click: () => {
              artifactAppWindows.open(item.id, { title: item.title, alwaysOnTop: item.alwaysOnTop })
            },
          })),
        ]
      : []
  tray.setContextMenu(
    Menu.buildFromTemplate([
      visible
        ? {
            label: zh ? '隐藏到系统托盘' : 'Hide to System Tray',
            click: () => hideMainWindowsToTray(),
          }
        : {
            label: zh ? '打开 Atrium' : 'Open Atrium',
            click: () => focusOrCreateWindow(),
          },
      {
        label: zh ? '新建对话' : 'New Chat',
        click: () => {
          focusOrCreateWindow((win) => {
            if (!win.isDestroyed()) win.webContents.send('app:event', { action: 'new_chat' })
          })
        },
      },
      {
        label: `${zh ? '全局快捷浮窗' : 'Quick Entry'}${shortcutSuffix}`,
        click: () => quickEntry.toggle(),
      },
      ...(skydive.isEnabled()
        ? [
            {
              label: `${zh ? 'Live 实时伴随' : 'Atrium Live'}${
                skydive.getShortcut() ? ` (${skydive.getShortcut().replace('CommandOrControl', 'Ctrl')})` : ''
              }`,
              click: () => skydive.toggle(),
            },
          ]
        : []),
      ...appItems,
      { type: 'separator' },
      {
        label: zh ? '设置…' : 'Settings…',
        click: () => {
          focusOrCreateWindow((win) => {
            if (!win.isDestroyed()) {
              win.webContents.send('app:event', { action: 'open_settings', section: 'system' })
            }
          })
        },
      },
      {
        label: zh ? '退出 Atrium' : 'Quit Atrium',
        click: () => {
          quitting = true
          app.quit()
        },
      },
    ]),
  )
}

function ensureUpdater(): AppUpdaterController {
  if (updater) return updater
  updater = new AppUpdaterController({
    updater: loadElectronAutoUpdater(),
    currentVersion: app.getVersion(),
    userDataDir: app.getPath('userData'),
    appUpdateYmlPath: process.resourcesPath ? join(process.resourcesPath, 'app-update.yml') : undefined,
    envUrl: process.env.ATRIUM_UPDATE_URL,
    beforeInstall: () => shutdownCore(),
    onStateChange: (state) => {
      for (const win of windows) {
        if (!win.isDestroyed()) win.webContents.send('app:updater', state)
      }
    },
  })
  return updater
}

async function shutdownCore(): Promise<void> {
  quitting = true
  if (coreRestartTimer) {
    clearTimeout(coreRestartTimer)
    coreRestartTimer = null
  }
  if (coreShutdownPromise) return coreShutdownPromise
  const child = core
  if (!child) {
    coreShutdownDone = true
    return
  }
  coreShutdownPromise = new Promise<void>((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      if (core === child) core = null
      coreShutdownDone = true
      resolve()
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      finish()
    }, 3000)
    child.once('exit', () => {
      clearTimeout(timer)
      finish()
    })
    try {
      child.postMessage({ kind: 'shutdown' })
    } catch {
      clearTimeout(timer)
      finish()
    }
  })
  return coreShutdownPromise
}

const secrets = new SecretStore(join(app.getPath('userData'), 'secrets.json'), safeStorage)

const hostMethods: { [M in keyof HostMethods]: (...args: Parameters<HostMethods[M]>) => Promise<ReturnType<HostMethods[M]>> } = {
  'secrets.get': (key) => secrets.get(key),
  'secrets.set': (key, value) => secrets.set(key, value),
  'net.resolveProxy': (url) => session.defaultSession.resolveProxy(url),
  'app.openExternal': async (url) => {
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error('Only web links can be opened.')
    await shell.openExternal(url)
  },
  'app.focusMain': async () => {
    focusOrCreateWindow((win) => {
      if (win.isDestroyed()) return
      win.setAlwaysOnTop(true)
      win.moveTop()
      win.focus()
      app.focus({ steal: true })
      setTimeout(() => {
        if (!win.isDestroyed()) win.setAlwaysOnTop(false)
      }, 150)
    })
  },
  'app.notify': async (opts) => {
    if (screenshotRun || !Notification.isSupported()) return
    const openWindows = [...windows].filter((w) => !w.isDestroyed())
    const anyFocused = openWindows.some((w) => !w.isMinimized() && w.isFocused())
    if (opts.onlyWhenUnfocused && anyFocused) return
    const notifIcon = loadAppWindowIcon()
    const n = new Notification({
      title: opts.title,
      body: opts.body,
      ...(notifIcon ? { icon: notifIcon } : {}),
    })
    n.on('click', () => {
      focusOrCreateWindow((win) => {
        if (opts.conversationId && !win.isDestroyed()) {
          win.webContents.send('app:event', { action: 'open_chat', conversationId: opts.conversationId })
        }
      })
    })
    n.show()
    if (!anyFocused && (opts.attention === 'approval' || opts.attention === 'error')) {
      const targetWin = openWindows[0]
      if (targetWin && !targetWin.isDestroyed()) {
        try {
          targetWin.flashFrame(true)
        } catch {
          /* ignore */
        }
      }
      if (mac) {
        try {
          app.dock?.bounce(opts.attention === 'approval' ? 'critical' : 'informational')
        } catch {
          /* ignore */
        }
      }
    }
  },
  'app.setBackgroundActive': async (active) => {
    backgroundActive = Boolean(active)
    updateTray()
  },
  'app.syncDesktopPrefs': async (prefs) => {
    closeToTrayPref = Boolean(prefs.runInBackground)
    showTrayIconPref = Boolean(prefs.showTrayIcon)
    openAtLoginPref = Boolean(prefs.openAtLogin)
    startMinimizedPref = Boolean(prefs.startMinimized)
    if (typeof prefs.quickEntryShortcut === 'string') {
      quickShortcutLabel = prefs.quickEntryShortcut.trim()
    }
    applyLoginItemSettings()
    updateTray()
  },
  'app.setTaskbarState': async (state) => {
    if (screenshotRun) return
    for (const win of windows) {
      if (win.isDestroyed()) continue
      try {
        if (state.mode === 'none') {
          win.setProgressBar(-1)
        } else if (state.mode === 'busy') {
          win.setProgressBar(2, { mode: 'indeterminate' })
        } else if (state.mode === 'approval') {
          win.setProgressBar(0.5, { mode: 'paused' })
        } else if (state.mode === 'error') {
          win.setProgressBar(1, { mode: 'error' })
        }
      } catch {
        /* ignore unsupported desktop environments */
      }
    }
    if (mac || process.platform === 'linux') {
      try {
        app.setBadgeCount?.(Math.max(0, state.badgeCount ?? 0))
      } catch {
        /* ignore */
      }
    }
  },
  'app.setKeepAwake': async (active) => {
    if (screenshotRun) return
    const want = Boolean(active)
    if (want) {
      if (powerSaveBlockerId === null || !powerSaveBlocker.isStarted(powerSaveBlockerId)) {
        powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension')
      }
    } else if (powerSaveBlockerId !== null) {
      try {
        if (powerSaveBlocker.isStarted(powerSaveBlockerId)) {
          powerSaveBlocker.stop(powerSaveBlockerId)
        }
      } catch {
        /* ignore stop race */
      }
      powerSaveBlockerId = null
    }
  },
  'app.updateQuickShortcut': async (shortcut) => quickEntry.updateShortcut(shortcut),
  'app.syncPinnedApps': async (apps) => {
    pinnedTrayApps = Array.isArray(apps) ? apps : []
    artifactAppWindows.syncCatalog(pinnedTrayApps)
    updateTray()
  },
  'browser.state': async (conversationId) => builtinBrowser.state(conversationId),
  'browser.open': async (url, conversationId) => builtinBrowser.open(url, conversationId),
  'browser.action': async (action, conversationId) =>
    action.kind === 'close'
      ? builtinBrowser.closeSession(action.conversationId ?? conversationId)
      : builtinBrowser.action(action, conversationId),
  'browser.capture': async (conversationId) => builtinBrowser.capture(conversationId),
  'browser.eval': async (script, conversationId) => builtinBrowser.evalScript(script, conversationId),
  'browser.setMode': async (mode, conversationId) => builtinBrowser.setMode(mode, { navigateIfHome: false, conversationId }),
  'computer.screenshot': (opts) => computer.capture(opts),
  'computer.mouse': (input) => computer.mouse(input),
  'computer.keyboard': (input) => computer.keyboard(input),
  'computer.window': (input) => computer.window(input),
  'computer.wait': (opts) => computer.wait(opts),
  'computer.annotate': (input) => computer.annotate(input),
  'computer.batch': (input) => computer.batch(input),
  'computer.resume': async () => computer.resumeExecution(),
  'computer.setAutoPauseOnMouse': async (enabled) => computer.setAutoPauseOnMouse(enabled),
  'computer.setHud': (state) => computer.setHud(state),
  'computer.prewarm': () => computer.prewarm(),
  'computer.abort': async () => computer.abortExecution(),
  'skydive.syncConfig': async (opts) => {
    computer.setAutoPauseOnMouse(opts.autoPauseOnMouse)
    return skydive.syncConfig({ enabled: opts.enabled, shortcut: opts.shortcut, mode: opts.mode })
  },
  'skydive.open': async () => skydive.show(),
  'skydive.hide': async () => skydive.hide(),
  'skydive.toggle': async () => skydive.toggle(),
  'skydive.setMode': async (mode) => skydive.setMode(mode),
  'skydive.state': async () => skydive.getState(),
  'skydive.setConversation': async (conversationId) => skydive.setConversation(conversationId),
  'skydive.captureScreen': () => skydive.captureActiveScreen(),
  'skydive.captureDesktopSnapshot': (opts) =>
    skydive.withWindowHidden((anchorPoint) => {
      const displayIndex = computer.getDisplayIndexForPoint(anchorPoint)
      return computer.capture({ displayIndex, captureImage: true, som: opts?.som })
    }),
}

function startCore(): void {
  coreShutdownPromise = null
  coreShutdownDone = false
  const child = utilityProcess.fork(join(__dirname, 'core.js'), [], {
    serviceName: 'Atrium core',
    stdio: 'pipe',
  })
  core = child
  const peer = new RpcPeer(child, hostMethods as unknown as Record<string, (...args: never[]) => unknown>)
  child.on('message', (data) => void peer.receive(data))
  child.stdout?.on('data', (chunk: Buffer) => process.stdout.write(`[core] ${chunk}`))
  child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(`[core] ${chunk}`))
  child.on('exit', (code) => {
    peer.dispose('The core process stopped.')
    if (core === child) core = null
    if (quitting) return
    // Restart with backoff, then hand every window a fresh port.
    const delay = Math.min(10_000, 500 * 2 ** restarts++)
    process.stderr.write(`[main] core exited with code ${code}; restarting in ${delay}ms\n`)
    if (coreRestartTimer) clearTimeout(coreRestartTimer)
    coreRestartTimer = setTimeout(() => {
      coreRestartTimer = null
      if (quitting) return
      startCore()
      for (const win of windows) if (!win.isDestroyed()) connectWindow(win.webContents)
      for (const wc of artifactAppWindows.allWebContents()) connectWindow(wc)
      const qwc = quickEntry.getWebContents()
      if (qwc && !qwc.isDestroyed()) connectWindow(qwc)
      const swc = skydive.getWebContents()
      if (swc && !swc.isDestroyed()) connectWindow(swc)
    }, delay)
  })
  child.on('spawn', () => {
    setTimeout(() => (restarts = 0), 30_000)
  })
  child.postMessage({
    kind: 'start',
    dir: app.getPath('userData'),
    systemLocale: app.getLocale(),
    appVersion: app.getVersion(),
  })
}

/** Gives a window its own private channel to the core. */
function connectWindow(contents: WebContents): void {
  if (!core) return
  const { port1, port2 } = new MessageChannelMain()
  core.postMessage({ kind: 'attach' }, [port1])
  contents.postMessage('core:port', null, [port2])
}

// The window draws its own title bar: the page owns the top strip and the OS only
// paints the minimise / maximise / close buttons over it, in the page's colours.
const TITLEBAR_HEIGHT = 48
const mac = process.platform === 'darwin'
const win32 = process.platform === 'win32'
const chrome = (dark: boolean) => (dark ? { color: '#00000000', symbolColor: '#edece6' } : { color: '#00000000', symbolColor: '#22211f' })

function installMacApplicationMenu(): void {
  if (!mac) return
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        {
          label: 'New Window',
          accelerator: 'CmdOrCtrl+Shift+N',
          click: () => createWindow(),
        },
        { role: 'close' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

interface WindowBounds {
  width: number
  height: number
  x?: number
  y?: number
  maximized?: boolean
}

function windowStatePath(): string {
  return join(app.getPath('userData'), 'window-state.json')
}

function loadWindowBounds(): WindowBounds {
  const fallback: WindowBounds = { width: 1240, height: 820 }
  if (screenshotRun) return fallback
  try {
    const parsed = JSON.parse(readFileSync(windowStatePath(), 'utf8')) as Partial<WindowBounds>
    const width = typeof parsed.width === 'number' && parsed.width >= 900 ? Math.round(parsed.width) : 1240
    const height = typeof parsed.height === 'number' && parsed.height >= 600 ? Math.round(parsed.height) : 820
    if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
      const visible = screen.getAllDisplays().some(({ workArea }) => {
        const cx = parsed.x! + Math.min(120, Math.round(width / 2))
        const cy = parsed.y! + Math.min(80, Math.round(height / 2))
        return cx >= workArea.x && cx <= workArea.x + workArea.width && cy >= workArea.y && cy <= workArea.y + workArea.height
      })
      if (visible) return { width, height, x: Math.round(parsed.x), y: Math.round(parsed.y), maximized: Boolean(parsed.maximized) }
    }
    return { width, height, maximized: Boolean(parsed.maximized) }
  } catch {
    return fallback
  }
}

function saveWindowBounds(win: BrowserWindow): void {
  if (screenshotRun || win.isDestroyed()) return
  const maximized = win.isMaximized()
  const bounds = win.getNormalBounds()
  const payload: WindowBounds = { width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y, maximized }
  try {
    const file = windowStatePath()
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(payload, null, 2))
  } catch {
    /* ignore disk write failure for non-critical window geometry */
  }
}

function createWindow(opts?: { startHidden?: boolean }): void {
  const dark = nativeTheme.shouldUseDarkColors
  const windowIcon = loadAppWindowIcon()
  const saved = loadWindowBounds()
  const offset = windows.size > 0 && saved.x !== undefined && saved.y !== undefined ? windows.size * 26 : 0
  const win = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    ...(saved.x !== undefined && saved.y !== undefined ? { x: saved.x + offset, y: saved.y + offset } : {}),
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'Atrium',
    ...(windowIcon ? { icon: windowIcon } : {}),
    autoHideMenuBar: true,
    backgroundColor: dark ? '#1e1e1b' : '#faf8f4',
    titleBarStyle: mac ? 'hiddenInset' : win32 ? 'hidden' : 'default',
    ...(mac
      ? { trafficLightPosition: { x: 18, y: 17 } }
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
  windows.add(win)
  builtinBrowser.setHostWindow(win)
  let saveTimer: ReturnType<typeof setTimeout> | null = null
  const queueSave = () => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => saveWindowBounds(win), 250)
  }
  win.on('resize', queueSave)
  win.on('move', queueSave)
  win.on('maximize', () => saveWindowBounds(win))
  win.on('unmaximize', () => saveWindowBounds(win))
  win.on('show', () => updateTray())
  win.on('hide', () => updateTray())
  win.on('focus', () => {
    try {
      win.flashFrame(false)
    } catch {
      /* ignore */
    }
    builtinBrowser.setHostWindow(win)
    if (!screenshotRun) updater?.checkOnFocus()
  })
  win.on('close', (event) => {
    if (saveTimer) clearTimeout(saveTimer)
    saveWindowBounds(win)
    const openMainWindows = [...windows].filter((w) => !w.isDestroyed())
    if (!quitting && shouldCloseToTray() && openMainWindows.length <= 1) {
      event.preventDefault()
      win.hide()
      updateTray()
      if (!trayHideHintShown && process.platform !== 'darwin' && Notification.isSupported()) {
        trayHideHintShown = true
        const zh = isMainLocaleZh()
        const notifIcon = loadAppWindowIcon()
        try {
          new Notification({
            title: zh ? 'Atrium 已最小化到系统托盘' : 'Atrium is still running in the system tray',
            body: zh
              ? '点击右下角隐藏图标中的 Atrium 即可随时恢复，右键可彻底退出。'
              : 'Click the Atrium tray icon anytime to restore, or right-click to quit.',
            ...(notifIcon ? { icon: notifIcon } : {}),
            silent: true,
          }).show()
        } catch {
          /* ignore notification failure */
        }
      }
    }
  })
  win.on('closed', () => {
    windows.delete(win)
    builtinBrowser.setHostWindow([...windows].find((w) => !w.isDestroyed()) ?? null)
    updateTray()
    if (windows.size === 0 && artifactAppWindows.openCount() === 0 && !shouldCloseToTray() && !quitting && process.platform !== 'darwin') {
      quitting = true
      app.quit()
    }
  })
  win.once('ready-to-show', () => {
    if (opts?.startHidden && !screenshotRun) {
      updateTray()
      return
    }
    if (saved.maximized && !screenshotRun) win.maximize()
    win.show()
    if (screenshotRun) void runScreenshots(win)
  })

  // Links open in the user's browser; the app window never navigates away.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (isDev && url.startsWith(process.env.ELECTRON_RENDERER_URL!)) return
    event.preventDefault()
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
  })

  if (isDev) void win.loadURL(process.env.ELECTRON_RENDERER_URL!)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

ipcMain.on('core:connect', (event) => connectWindow(event.sender))

ipcMain.handle('app.pickFolder', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  const options = { properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[] }
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
  return result.canceled ? null : (result.filePaths[0] ?? null)
})

const PICKED_IMAGE_MIMES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
}
const MAX_PICKED_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_PICKED_TEXT_BYTES = 120 * 1024

async function readFileBounded(filePath: string, maxBytes: number): Promise<Buffer> {
  if (maxBytes <= 0) return Buffer.alloc(0)
  const fh = await open(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(maxBytes)
    let offset = 0
    while (offset < maxBytes) {
      const { bytesRead } = await fh.read(buf, offset, maxBytes - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    return buf.subarray(0, offset)
  } finally {
    await fh.close()
  }
}

async function inspectLocalFiles(rawPaths: string[], workspace?: unknown): Promise<PickedFileResult[]> {
  const ws = typeof workspace === 'string' && workspace.trim() ? resolve(workspace.trim()) : ''
  const items: PickedFileResult[] = []
  for (const rawPath of rawPaths.slice(0, 12)) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue
    const filePath = resolve(rawPath)
    const name = basename(filePath)
    const ext = extname(filePath).toLowerCase()
    const mimeType = PICKED_IMAGE_MIMES[ext]
    let size = 0
    try {
      const st = await stat(filePath)
      if (!st.isFile()) continue
      size = st.size
    } catch {
      continue
    }

    if (mimeType) {
      if (size > MAX_PICKED_IMAGE_BYTES) {
        items.push({ kind: 'file', name, path: filePath, tooLarge: true })
        continue
      }
      let buf: Buffer
      try {
        buf = await readFileBounded(filePath, MAX_PICKED_IMAGE_BYTES + 1)
      } catch {
        continue
      }
      if (buf.byteLength > MAX_PICKED_IMAGE_BYTES) {
        items.push({ kind: 'file', name, path: filePath, tooLarge: true })
        continue
      }
      items.push({
        kind: 'image',
        name,
        mimeType,
        dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
        byteSize: buf.byteLength,
      })
      continue
    }

    const rel = (() => {
      if (!ws) return undefined
      const r = relative(ws, filePath)
      return r && !r.startsWith('..') && !isAbsolute(r) ? r.replace(/\\/g, '/') : undefined
    })()

    const docKind = classifyDocumentExt(filePath)
    if (docKind === 'legacy_office') {
      items.push({ kind: 'file', name, path: filePath, ...(rel ? { relativePath: rel } : {}), legacyOffice: true })
      continue
    }
    if (docKind) {
      if (size > MAX_DOCUMENT_BYTES) {
        items.push({ kind: 'file', name, path: filePath, ...(rel ? { relativePath: rel } : {}), tooLarge: true })
        continue
      }
      try {
        const docBuf = await readFileBounded(filePath, MAX_DOCUMENT_BYTES + 1)
        if (docBuf.byteLength > MAX_DOCUMENT_BYTES) {
          items.push({ kind: 'file', name, path: filePath, ...(rel ? { relativePath: rel } : {}), tooLarge: true })
          continue
        }
        const extracted = await extractDocument(filePath, docBuf)
        items.push({
          kind: 'document',
          name,
          path: filePath,
          ...(rel ? { relativePath: rel } : {}),
          docKind: extracted.docKind,
          content: extracted.content,
          truncated: extracted.truncated,
          byteSize: extracted.byteSize,
          pageCount: extracted.pageCount,
          sheetCount: extracted.sheetCount,
          slideCount: extracted.slideCount,
          sheetNames: extracted.sheetNames,
        })
      } catch (err) {
        items.push({
          kind: 'document',
          name,
          path: filePath,
          ...(rel ? { relativePath: rel } : {}),
          docKind,
          content: '',
          byteSize: size,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      continue
    }

    if (rel) {
      items.push({
        kind: 'file',
        name,
        path: filePath,
        relativePath: rel,
      })
      continue
    }

    const maxRead = Math.min(size, MAX_PICKED_TEXT_BYTES + 1)
    let buf: Buffer
    try {
      buf = await readFileBounded(filePath, maxRead)
    } catch {
      continue
    }
    if (buf.subarray(0, 8192).includes(0)) {
      items.push({ kind: 'file', name, path: filePath, binary: true })
      continue
    }
    const truncated = size > MAX_PICKED_TEXT_BYTES || buf.byteLength > MAX_PICKED_TEXT_BYTES
    const content = (buf.byteLength > MAX_PICKED_TEXT_BYTES ? buf.subarray(0, MAX_PICKED_TEXT_BYTES) : buf).toString('utf8')
    items.push({ kind: 'file', name, path: filePath, content, truncated })
  }
  return items
}

ipcMain.handle('app.pickFiles', async (event, workspace?: unknown): Promise<PickedFileResult[]> => {
  const win = BrowserWindow.fromWebContents(event.sender)
  const ws = typeof workspace === 'string' && workspace.trim() ? resolve(workspace.trim()) : ''
  const options = {
    ...(ws && existsSync(ws) ? { defaultPath: ws } : {}),
    properties: ['openFile', 'multiSelections'] as ('openFile' | 'multiSelections')[],
  }
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
  if (result.canceled || result.filePaths.length === 0) return []
  return inspectLocalFiles(result.filePaths, workspace)
})

ipcMain.handle('app.inspectFiles', async (_event, paths: unknown, workspace?: unknown): Promise<PickedFileResult[]> => {
  if (!Array.isArray(paths)) return []
  return inspectLocalFiles(
    paths.filter((p): p is string => typeof p === 'string'),
    workspace,
  )
})

// The renderer follows light/dark on its own; this keeps the window buttons in step.
ipcMain.on('app.titleBarTheme', (event, dark: unknown) => {
  if (!win32) return
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) return
  const height = artifactAppWindows.ownsWindow(win) ? ARTIFACT_APP_TITLEBAR_HEIGHT : TITLEBAR_HEIGHT
  try {
    win.setTitleBarOverlay({ ...chrome(dark === true), height })
  } catch {
    /* the platform has no overlay: nothing to update */
  }
})

ipcMain.handle('app.openExternal', async (_event, url: unknown) => {
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error('Only web links can be opened.')
  await shell.openExternal(url)
})

ipcMain.handle('app.readArchiveModel', (_event, name: unknown): Uint8Array | null => {
  if (name !== 'archive-cassette.glb' && name !== 'archive-assembly.glb') return null
  const candidates = [
    join(__dirname, '../renderer/assets', name),
    join(__dirname, '../../src/renderer/public/assets', name),
  ]
  for (const file of candidates) {
    if (existsSync(file)) {
      return new Uint8Array(readFileSync(file))
    }
  }
  return null
})

function resolveValidatedPath(targetPath: unknown, workspace?: unknown): string {
  if (typeof targetPath !== 'string' || !targetPath.trim()) throw new Error('Path is required.')
  const cleanTarget = targetPath.trim()
  let resolvedPath = ''
  if (typeof workspace === 'string' && workspace.trim()) {
    const base = resolve(workspace.trim())
    const candidate = resolve(base, cleanTarget)
    const rel = relative(base, candidate)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error('Target path escapes workspace.')
    }
    resolvedPath = candidate
  } else {
    if (!isAbsolute(cleanTarget)) throw new Error('Workspace path must be absolute.')
    resolvedPath = resolve(cleanTarget)
  }
  if (!existsSync(resolvedPath)) throw new Error(`Path does not exist: ${resolvedPath}`)
  return resolvedPath
}

function findEditorExecutable(): { name: string; command: string } | null {
  const local = process.env.LOCALAPPDATA || ''
  const pf = process.env.PROGRAMFILES || 'C:\\Program Files'
  const candidates: Array<{ name: string; paths: string[]; bin: string }> =
    process.platform === 'win32'
      ? [
          {
            name: 'Cursor',
            paths: [join(local, 'Programs', 'cursor', 'Cursor.exe')],
            bin: 'cursor.cmd',
          },
          {
            name: 'Antigravity',
            paths: [join(local, 'Programs', 'antigravity', 'Antigravity.exe')],
            bin: 'antigravity.cmd',
          },
          {
            name: 'VS Code',
            paths: [
              join(local, 'Programs', 'Microsoft VS Code', 'Code.exe'),
              join(pf, 'Microsoft VS Code', 'Code.exe'),
            ],
            bin: 'code.cmd',
          },
        ]
      : process.platform === 'darwin'
        ? [
            {
              name: 'Cursor',
              paths: ['/Applications/Cursor.app/Contents/Resources/app/bin/cursor'],
              bin: 'cursor',
            },
            {
              name: 'VS Code',
              paths: ['/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'],
              bin: 'code',
            },
          ]
        : [
            { name: 'Cursor', paths: ['/usr/bin/cursor', '/usr/local/bin/cursor'], bin: 'cursor' },
            { name: 'VS Code', paths: ['/usr/bin/code', '/usr/local/bin/code'], bin: 'code' },
          ]

  for (const item of candidates) {
    const hit = item.paths.find((p) => p && existsSync(p))
    if (hit) return { name: item.name, command: hit }
  }
  return null
}

function selectExecutableFromLookup(stdout: string, platform: NodeJS.Platform = process.platform): string | null {
  const candidates = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (candidates.length === 0) return null
  if (platform === 'win32') {
    const exeMatch = candidates.find((p) => /\.(exe|com)$/i.test(p))
    if (exeMatch) return exeMatch
    const cmdMatch = candidates.find((p) => /\.(cmd|bat)$/i.test(p))
    if (cmdMatch) return cmdMatch
  }
  return candidates[0] ?? null
}

function launchOnPath(bin: string, args: string[]): Promise<boolean> {
  return new Promise((res) => {
    const lookup = process.platform === 'win32' ? 'where' : 'which'
    execFile(lookup, [bin], { windowsHide: true, timeout: 1500 }, (err, stdout) => {
      if (err || !stdout.trim()) {
        res(false)
        return
      }
      const exe = selectExecutableFromLookup(stdout, process.platform)
      if (!exe) {
        res(false)
        return
      }
      try {
        const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)
        const child = isWinBatch
          ? spawn(
              process.env.ComSpec || 'cmd.exe',
              ['/d', '/s', '/c', `"${[exe, ...args].map((a) => `"${a.replace(/"/g, '""')}"`).join(' ')}"`],
              {
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
                windowsVerbatimArguments: true,
              },
            )
          : spawn(exe, args, {
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
            })
        child.unref()
        res(true)
      } catch {
        res(false)
      }
    })
  })
}

ipcMain.handle('app.revealPath', async (_event, targetPath: unknown, workspace?: unknown) => {
  const resolvedPath = resolveValidatedPath(targetPath, workspace)
  if (statSync(resolvedPath).isDirectory()) {
    const errMsg = await shell.openPath(resolvedPath)
    if (errMsg) throw new Error(errMsg)
  } else {
    shell.showItemInFolder(resolvedPath)
  }
})

ipcMain.handle('app.openInEditor', async (_event, targetPath: unknown, workspace?: unknown) => {
  const resolvedPath = resolveValidatedPath(targetPath, workspace)
  const wsPath =
    typeof workspace === 'string' && workspace.trim() && existsSync(resolve(workspace.trim()))
      ? resolve(workspace.trim())
      : undefined
  const args = wsPath && wsPath !== resolvedPath ? [wsPath, resolvedPath] : [resolvedPath]
  const found = findEditorExecutable()
  if (found) {
    const child = spawn(found.command, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
    return { editor: found.name }
  }
  for (const [name, bin] of [
    ['Cursor', 'cursor'],
    ['VS Code', 'code'],
  ] as const) {
    if (await launchOnPath(bin, args)) return { editor: name }
  }
  const errMsg = await shell.openPath(resolvedPath)
  if (errMsg) throw new Error(errMsg)
  return { editor: 'system' }
})

ipcMain.handle('app.stageArtifact', (_event, html: unknown) => {
  const id = `art-${++artifactSeq}`
  stagedArtifacts.set(id, typeof html === 'string' ? html : '')
  if (stagedArtifacts.size > 50) {
    const oldest = stagedArtifacts.keys().next().value
    if (oldest) stagedArtifacts.delete(oldest)
  }
  return `atrium-artifact://frame/${id}`
})

ipcMain.handle('app.openArtifactApp', (_event, appId: unknown, opts?: unknown) => {
  if (typeof appId !== 'string' || !appId.trim()) throw new Error('Artifact appId is required.')
  const o = opts && typeof opts === 'object' ? (opts as { title?: string; alwaysOnTop?: boolean }) : undefined
  artifactAppWindows.open(appId, o)
})

ipcMain.handle('app.closeArtifactApp', (_event, appId: unknown) => {
  if (typeof appId === 'string' && appId.trim()) artifactAppWindows.close(appId.trim())
})

ipcMain.handle('app.setArtifactAppAlwaysOnTop', (_event, appId: unknown, alwaysOnTop: unknown) => {
  if (typeof appId !== 'string' || !appId.trim()) return false
  return artifactAppWindows.setAlwaysOnTop(appId.trim(), Boolean(alwaysOnTop))
})

ipcMain.handle('app.info', () => ({
  version: app.getVersion(),
  platform: process.platform,
  userData: app.getPath('userData'),
  encryption: secrets.available(),
}))

ipcMain.handle('app.newWindow', () => {
  createWindow()
})

ipcMain.handle('app.updateState', () => ensureUpdater().getState())

ipcMain.handle('app.checkUpdates', (_event, feedUrl?: unknown) =>
  ensureUpdater().checkForUpdates({ feedUrl: typeof feedUrl === 'string' ? feedUrl : undefined }),
)

ipcMain.handle('app.downloadUpdate', () => ensureUpdater().downloadUpdate())

ipcMain.handle('app.installUpdate', () => ensureUpdater().installUpdate())

ipcMain.handle('app.captureScreen', () => quickEntry.captureActiveScreen())

ipcMain.handle('app.quickOpenChat', (_event, conversationId: unknown) => {
  quickEntry.hide()
  const cid = typeof conversationId === 'string' ? conversationId : ''
  focusOrCreateWindow((win) => {
    if (cid && !win.isDestroyed()) {
      win.webContents.send('app:event', { action: 'open_chat', conversationId: cid })
    }
  })
})

ipcMain.handle('app.quickHide', () => quickEntry.hide())

ipcMain.handle('app.quickResize', (_event, height: unknown) => {
  if (typeof height === 'number' && Number.isFinite(height)) quickEntry.resize(height)
})

ipcMain.handle('app.skydiveOpen', () => skydive.show())
ipcMain.handle('app.skydiveHide', () => skydive.hide())
ipcMain.handle('app.skydiveToggle', () => skydive.toggle())
ipcMain.on('app.skydiveResize', (_event, height: unknown) => {
  if (typeof height === 'number' && Number.isFinite(height)) skydive.resize(height)
})
ipcMain.handle('app.skydiveOpenChat', (_event, conversationId: unknown) => {
  const cid = typeof conversationId === 'string' ? conversationId : ''
  focusOrCreateWindow((win) => {
    if (cid && !win.isDestroyed()) {
      win.webContents.send('app:event', { action: 'open_chat', conversationId: cid })
    }
  })
})
ipcMain.handle('app.skydiveState', () => skydive.getState())
ipcMain.handle('app.skydiveAbort', () => {
  computer.triggerEmergencyStop()
})
ipcMain.handle('app.skydiveResume', () => {
  computer.resumeExecution()
  return skydive.getState()
})
ipcMain.handle('app.skydiveClearAnnotations', () => {
  computer.clearAnnotations()
})
ipcMain.handle('app.skydiveCaptureScreen', () => skydive.captureActiveScreen())

ipcMain.handle('app.openBrowserWindow', (_event, url?: unknown) =>
  builtinBrowser.openInteractiveWindow(typeof url === 'string' ? url : undefined),
)

ipcMain.handle('app.syncBrowserView', (_event, layout: unknown) =>
  builtinBrowser.syncLayout(
    layout && typeof layout === 'object'
      ? (layout as { conversationId?: string; visible: boolean; x: number; y: number; width: number; height: number })
      : null,
  ),
)

ipcMain.handle('app.dockBrowserView', () => builtinBrowser.dockBackFromPopout())

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (quitting) return
    focusOrCreateWindow()
  })

  app.whenReady().then(() => {
    if (win32) app.setAppUserModelId(ATRIUM_APP_USER_MODEL_ID)
    const devRendererOrigin = process.env.ELECTRON_RENDERER_URL
      ? (() => {
          try {
            return new URL(process.env.ELECTRON_RENDERER_URL).origin
          } catch {
            return ''
          }
        })()
      : ''
    const isTrustedAppOrigin = (rawUrl: string): boolean => {
      if (!rawUrl || rawUrl === 'null') return false
      if (rawUrl === 'file://' || rawUrl.startsWith('file:///')) return true
      if (devRendererOrigin) {
        try {
          if (new URL(rawUrl).origin === devRendererOrigin) return true
        } catch {
          return false
        }
      }
      return false
    }
    const isTrustedPermissionFrame = (opts: {
      requestingOrigin?: string
      requestingUrl?: string
      securityOrigin?: string
      embeddingOrigin?: string
      isMainFrame?: boolean
      webContentsUrl?: string
    }): boolean => {
      if (opts.embeddingOrigin) return false
      if (opts.isMainFrame === false) {
        const own = opts.requestingOrigin || opts.requestingUrl || opts.securityOrigin || ''
        if (!own) return false
        if (opts.requestingUrl && !isTrustedAppOrigin(opts.requestingUrl)) return false
        if (opts.requestingOrigin && !isTrustedAppOrigin(opts.requestingOrigin)) return false
        return isTrustedAppOrigin(own)
      }
      const own = opts.requestingOrigin || opts.requestingUrl || opts.securityOrigin || ''
      if (own) {
        if (own === 'null' && opts.isMainFrame === true && opts.requestingUrl) {
          return isTrustedAppOrigin(opts.requestingUrl)
        }
        return isTrustedAppOrigin(own)
      }
      if (opts.isMainFrame === true && opts.webContentsUrl) {
        return isTrustedAppOrigin(opts.webContentsUrl)
      }
      return false
    }
    session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
      const trusted = isTrustedPermissionFrame({
        requestingOrigin,
        requestingUrl: details?.requestingUrl,
        securityOrigin: details?.securityOrigin,
        embeddingOrigin: details?.embeddingOrigin,
        isMainFrame: details?.isMainFrame,
        webContentsUrl: webContents?.getURL(),
      })
      if (permission === 'media' || (permission as string) === 'audioCapture') {
        return trusted
      }
      return trusted
    })
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
      const securityOrigin = (details as { securityOrigin?: string } | undefined)?.securityOrigin
      const trusted = isTrustedPermissionFrame({
        requestingUrl: details?.requestingUrl,
        securityOrigin,
        isMainFrame: details?.isMainFrame,
        webContentsUrl: webContents?.getURL(),
      })
      if (permission === 'media' || (permission as string) === 'audioCapture') {
        if (!trusted) {
          callback(false)
          return
        }
        if (mac) {
          void systemPreferences
            .askForMediaAccess('microphone')
            .then((granted) => callback(granted))
            .catch(() => callback(false))
          return
        }
        callback(true)
        return
      }
      callback(trusted)
    })
    loadInitialDesktopPrefs()
    installMacApplicationMenu()
    if (mac && isDev) {
      const dockIcon = loadAppWindowIcon()
      if (dockIcon) app.dock?.setIcon(dockIcon)
    }
    void builtinBrowser.setMode(defaultBrowserModeForLocale(app.getLocale()), { navigateIfHome: false })
    protocol.handle('atrium-artifact', (request) => {
      const id = new URL(request.url).pathname.replace(/^\/+/, '')
      const html = stagedArtifacts.get(id) ?? '<!doctype html><html><body></body></html>'
      return new Response(html, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy':
            "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: https: blob:; font-src data:; connect-src 'none';",
        },
      })
    })
    startCore()
    if (!screenshotRun) ensureUpdater().startSchedule()
    const launchedMinimized =
      !screenshotRun && closeToTrayPref && process.argv.includes('--start-minimized')
    updateTray()
    createWindow({ startHidden: launchedMinimized })
    app.on('activate', () => {
      focusOrCreateWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !shouldCloseToTray() && artifactAppWindows.openCount() === 0) app.quit()
  })

  // Give the core a moment to stop MCP servers, so no child processes are orphaned.
  app.on('before-quit', (event) => {
    quitting = true
    if (coreRestartTimer) {
      clearTimeout(coreRestartTimer)
      coreRestartTimer = null
    }
    if (powerSaveBlockerId !== null) {
      try {
        if (powerSaveBlocker.isStarted(powerSaveBlockerId)) powerSaveBlocker.stop(powerSaveBlockerId)
      } catch {
        /* ignore */
      }
      powerSaveBlockerId = null
    }
    tray?.destroy()
    tray = null
    quickEntry.dispose()
    skydive.dispose()
    artifactAppWindows.dispose()
    computer.dispose()
    builtinBrowser.dispose()
    updater?.dispose()
    if (!core || coreShutdownDone) return
    event.preventDefault()
    void shutdownCore().finally(() => {
      app.quit()
      setTimeout(() => app.exit(0), 1500).unref()
    })
  })
}
