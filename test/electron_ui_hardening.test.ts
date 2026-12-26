import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { SecretStore, type SafeStorageLike } from '../src/main/secrets.ts'
import { en } from '../src/renderer/src/locales/en.ts'
import { zh } from '../src/renderer/src/locales/zh.ts'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

// ---- Minimal in-process Electron & @shared hook so main + renderer store modules can be unit-tested in Node ----
interface MockWebContents extends EventEmitter {
  closedCount: number
  lastCloseOpts: unknown
  destroyed: boolean
  isDestroyed: () => boolean
  close: (opts?: unknown) => void
  setUserAgent: (ua: string) => void
  setWindowOpenHandler: (fn: unknown) => void
  loadURL: (url: string) => Promise<void>
  isLoadingMainFrame: () => boolean
  isLoading: () => boolean
  getURL: () => string
  getTitle: () => string
  capturePage: () => Promise<{ isEmpty: () => boolean; getSize: () => { width: number; height: number } }>
  executeJavaScript: (code: string) => Promise<unknown>
  isFocused: () => boolean
  send: (channel: string, ...args: unknown[]) => void
  navigationHistory: { canGoBack: () => boolean; canGoForward: () => boolean }
}

const mockElectronState = {
  createdViews: [] as Array<{ webContents: MockWebContents }>,
  createdWindows: [] as Array<{ webContents: MockWebContents; visible: boolean; size: [number, number] }>,
  cursorPoint: { x: 2100, y: 200 },
  displays: [
    { id: 100, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { id: 200, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } },
  ],
  captureSources: [
    {
      display_id: '100',
      thumbnail: {
        isEmpty: () => false,
        toJPEG: () => Buffer.from('primary-jpeg-bytes'),
        toDataURL: () => 'data:image/png;base64,primary',
      },
    },
    {
      display_id: '200',
      thumbnail: {
        isEmpty: () => false,
        toJPEG: () => Buffer.from('secondary-jpeg-bytes'),
        toDataURL: () => 'data:image/png;base64,secondary',
      },
    },
  ] as Array<{
    display_id: string
    thumbnail: { isEmpty: () => boolean; toJPEG: (q: number) => Buffer; toDataURL: () => string }
  }>,
  captureDelayMs: 0,
}

function createMockWebContents(): MockWebContents {
  const ee = new EventEmitter() as MockWebContents
  let url = 'about:blank'
  ee.closedCount = 0
  ee.lastCloseOpts = undefined
  ee.destroyed = false
  ee.isDestroyed = () => ee.destroyed
  ee.close = (opts?: unknown) => {
    ee.closedCount += 1
    ee.lastCloseOpts = opts
    ee.destroyed = true
  }
  ee.setUserAgent = () => undefined
  ee.setWindowOpenHandler = () => undefined
  ee.loadURL = async (u: string) => {
    url = u
  }
  ee.isLoadingMainFrame = () => false
  ee.isLoading = () => false
  ee.getURL = () => url
  ee.getTitle = () => url
  ee.capturePage = async () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) })
  ee.executeJavaScript = async () => []
  ee.isFocused = () => false
  ee.send = () => undefined
  ee.navigationHistory = { canGoBack: () => false, canGoForward: () => false }
  return ee
}

const electronMockDataUrl = `data:text/javascript,${encodeURIComponent(`
const g = globalThis.__ATRIUM_TEST_ELECTRON__;
export const app = {
  getPath: () => '.',
  isPackaged: false,
  getVersion: () => '1.3.2',
  getLocale: () => 'en-US',
};
export const nativeTheme = { shouldUseDarkColors: false };
export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }), createEmpty: () => ({ isEmpty: () => true }) };
export const shell = { openExternal: async () => undefined };
export const globalShortcut = { register: () => true, unregister: () => undefined };
export const screen = {
  getCursorScreenPoint: () => g.state.cursorPoint,
  getDisplayNearestPoint: (pt) => g.state.displays.find((d) => pt.x >= d.workArea.x && pt.x < d.workArea.x + d.workArea.width) ?? g.state.displays[0],
  getAllDisplays: () => g.state.displays,
  getPrimaryDisplay: () => g.state.displays[0],
};
export const desktopCapturer = {
  getSources: async () => {
    if (g.state.captureDelayMs > 0) {
      await new Promise((r) => setTimeout(r, g.state.captureDelayMs));
    }
    return g.state.captureSources;
  },
};
export const session = {
  fromPartition: () => ({
    getUserAgent: () => 'Mozilla/5.0 Chrome/130.0.0.0',
    setUserAgent: () => undefined,
  }),
};
export class WebContentsView {
  constructor() {
    this.webContents = g.createMockWebContents();
    g.state.createdViews.push(this);
  }
  setBackgroundColor() {}
  setBounds() {}
  getBounds() { return { x: 0, y: 0, width: 960, height: 640 }; }
  setVisible() {}
}
export class BrowserWindow {
  constructor(opts = {}) {
    this.webContents = g.createMockWebContents();
    this.visible = false;
    this.size = [opts.width ?? 620, opts.height ?? 92];
    this.contentView = { children: [], addChildView: () => undefined, removeChildView: () => undefined };
    this._events = new Map();
    g.state.createdWindows.push(this);
  }
  on(ev, fn) { (this._events.get(ev) ?? this._events.set(ev, []).get(ev)).push(fn); return this; }
  once(ev, fn) { return this.on(ev, fn); }
  isDestroyed() { return false; }
  isVisible() { return this.visible; }
  isFocused() { return this.visible; }
  show() { this.visible = true; }
  hide() { this.visible = false; }
  focus() {}
  destroy() { this.visible = false; }
  setPosition() {}
  getSize() { return [...this.size]; }
  setSize(w, h) { this.size = [w, h]; }
  setTitle() {}
  setAlwaysOnTop() {}
  isAlwaysOnTop() { return false; }
  isMinimized() { return false; }
  restore() {}
  getNormalBounds() { return { x: 0, y: 0, width: this.size[0], height: this.size[1] }; }
  loadURL() { return Promise.resolve(); }
  loadFile() { return Promise.resolve(); }
  setOverlayIcon() {}
  setIcon() {}
}
`)}`

;(globalThis as Record<string, unknown>).__ATRIUM_TEST_ELECTRON__ = {
  state: mockElectronState,
  createMockWebContents,
}
if (typeof (globalThis as Record<string, unknown>).__dirname === 'undefined') {
  ;(globalThis as Record<string, unknown>).__dirname = join(repoRoot, 'src', 'main')
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: electronMockDataUrl, shortCircuit: true }
    }
    if (specifier.startsWith('@shared/')) {
      const target = join(repoRoot, 'src', 'shared', specifier.slice('@shared/'.length))
      return { url: pathToFileURL(target).href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

function makeFakeSafeStorage(available = true): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf) => {
      const s = buf.toString('utf8')
      if (!s.startsWith('enc:')) throw new Error('bad ciphertext')
      return s.slice(4)
    },
  }
}

test('P0 #7: SecretStore.load() caches a single in-flight promise so concurrent get/set never return null or wipe existing secrets', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-secrets-race-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'secrets.json')
  const storage = makeFakeSafeStorage(true)

  // Seed disk with an existing encrypted secret
  const existingEnc = storage.encryptString('sk-existing-secret-123').toString('base64')
  await writeFile(file, JSON.stringify({ existing_provider: existingEnc }, null, 2), 'utf8')

  let readCount = 0
  const slowReadFile = (async (...args: Parameters<typeof readFile>) => {
    readCount += 1
    await new Promise((r) => setTimeout(r, 35))
    return readFile(...args)
  }) as typeof readFile

  const store = new SecretStore(file, storage, { readFile: slowReadFile })

  // Fire concurrent startup get() and set() calls while the first read is still in flight
  const [g1, g2] = await Promise.all([
    store.get('existing_provider'),
    store.get('existing_provider'),
    store.set('new_provider', 'sk-new-secret-456'),
  ])

  assert.equal(readCount, 1, 'load() must deduplicate concurrent startup reads with a single in-flight promise')
  assert.equal(g1, 'sk-existing-secret-123')
  assert.equal(g2, 'sk-existing-secret-123')
  assert.equal(await store.get('new_provider'), 'sk-new-secret-456')

  // Disk file must contain BOTH the pre-existing secret and the newly written secret
  const persisted = JSON.parse(await readFile(file, 'utf8')) as Record<string, string>
  assert.ok(persisted.existing_provider, 'existing secret must not be wiped by concurrent startup set()')
  assert.ok(persisted.new_provider, 'new secret must be persisted')

  // Verify transient read error clears loadPromise and does not allow set() to overwrite secrets
  let failOnce = true
  const flakyReadFile = (async (...args: Parameters<typeof readFile>) => {
    if (failOnce) {
      failOnce = false
      const err = new Error('busy') as NodeJS.ErrnoException
      err.code = 'EBUSY'
      throw err
    }
    return readFile(...args)
  }) as typeof readFile

  const store2 = new SecretStore(file, storage, { readFile: flakyReadFile })
  await assert.rejects(() => store2.set('third', 'val'), /busy/)
  assert.equal(await store2.get('existing_provider'), 'sk-existing-secret-123', 'should retry after transient load error')
  assert.equal(await store2.get('new_provider'), 'sk-new-secret-456')
})

test('P0 #6, #8, #9c, P2 #4a: main/index.ts hardens permissions, bounded async file inspection, shutdown restart guard, and Windows editor lookup', async (t) => {
  const indexSrc = await readFile(join(repoRoot, 'src/main/index.ts'), 'utf8')

  // P0 #6: atrium-artifact:// removed from isTrustedAppOrigin & frame origin evaluated before webContents.getURL()
  const trustStart = indexSrc.indexOf('const isTrustedAppOrigin')
  assert.ok(trustStart > 0)
  const trustEnd = indexSrc.indexOf('loadInitialDesktopPrefs()', trustStart)
  assert.ok(trustEnd > trustStart)
  const trustBlock = indexSrc.slice(trustStart, trustEnd)
  assert.equal(trustBlock.includes('atrium-artifact://'), false, 'atrium-artifact:// must NOT be a trusted app origin')
  assert.match(trustBlock, /if \(opts\.embeddingOrigin\) return false/)
  assert.match(trustBlock, /if \(opts\.isMainFrame === false\)/)
  assert.match(trustBlock, /new URL\(rawUrl\)\.origin === devRendererOrigin/)
  assert.equal(
    trustBlock.includes('webContents?.getURL() || requestingOrigin'),
    false,
    'must not prefer top-level webContents.getURL() over requestingOrigin',
  )
  assert.equal(
    trustBlock.includes('webContents?.getURL() || details?.requestingUrl'),
    false,
    'must not prefer top-level webContents.getURL() over details.requestingUrl',
  )

  // P0 #8: inspectLocalFiles uses bounded async open() instead of whole-file readFileSync
  const inspectBlock = indexSrc.slice(indexSrc.indexOf('async function readFileBounded'), indexSrc.indexOf("ipcMain.handle('app.pickFiles'"))
  assert.equal(inspectBlock.includes('readFileSync'), false, 'inspectLocalFiles must not use unbounded readFileSync')
  assert.match(inspectBlock, /await open\(filePath, 'r'\)/)
  assert.match(inspectBlock, /Math\.min\(size, MAX_PICKED_TEXT_BYTES \+ 1\)/)

  // Verify bounded read semantics on an oversized file
  const dir = await mkdtemp(join(tmpdir(), 'atrium-bounded-read-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bigPath = join(dir, 'big.log')
  await writeFile(bigPath, 'A'.repeat(200_000), 'utf8')
  const maxBytes = 120 * 1024 + 1
  const fh = await open(bigPath, 'r')
  try {
    const buf = Buffer.allocUnsafe(maxBytes)
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0)
    assert.equal(bytesRead, maxBytes)
  } finally {
    await fh.close()
  }

  // P0 #9c: core restart timer checks `if (quitting) return` and is cleared on shutdown
  const restartIdx = indexSrc.indexOf('coreRestartTimer = setTimeout')
  assert.ok(restartIdx > 0)
  const restartBlock = indexSrc.slice(restartIdx, restartIdx + 260)
  assert.match(restartBlock, /if \(quitting\) return/)
  assert.match(indexSrc, /clearTimeout\(coreRestartTimer\)/)

  // P1 #8a: titleBarTheme preserves 40px height for micro-app windows vs 48px for main window
  const titleBarIdx = indexSrc.indexOf("ipcMain.on('app.titleBarTheme'")
  const titleBarBlock = indexSrc.slice(titleBarIdx, titleBarIdx + 420)
  assert.match(titleBarBlock, /artifactAppWindows\.ownsWindow\(win\) \? ARTIFACT_APP_TITLEBAR_HEIGHT : TITLEBAR_HEIGHT/)

  // P2 #4a: Windows where lookup prefers .exe/.com then .cmd/.bat over extensionless bash shims
  const lookupIdx = indexSrc.indexOf('function selectExecutableFromLookup')
  assert.ok(lookupIdx > 0)
  const lookupBlock = indexSrc.slice(lookupIdx, lookupIdx + 600)
  assert.match(lookupBlock, /\\\.\(exe\|com\)\$\/i/)
  assert.match(lookupBlock, /\\\.\(cmd\|bat\)\$\/i/)
})

test('P0 #10: BuiltinBrowserController enforces LRU cap of 4 live sessions and closes deleted chat sessions cleanly', async () => {
  mockElectronState.createdViews.length = 0
  const { BuiltinBrowserController, MAX_LIVE_BROWSER_SESSIONS, selectLruEvictionKeys } = await import(
    '../src/main/browser.ts'
  )
  assert.equal(MAX_LIVE_BROWSER_SESSIONS, 4)

  // Pure LRU helper check
  assert.deepEqual(
    selectLruEvictionKeys(
      [
        { key: 'c1', lastUsedSeq: 10 },
        { key: 'c2', lastUsedSeq: 2 },
        { key: 'c3', lastUsedSeq: 5 },
        { key: 'c4', lastUsedSeq: 7 },
        { key: 'c5', lastUsedSeq: 11 },
      ],
      4,
      new Set(['c5']),
    ),
    ['c2'],
  )

  const controller = new BuiltinBrowserController({ preferCdp: false })
  await controller.open('https://example.com/1', 'chat-1')
  await controller.open('https://example.com/2', 'chat-2')
  await controller.open('https://example.com/3', 'chat-3')
  await controller.open('https://example.com/4', 'chat-4')
  assert.equal(controller.liveSessionKeys().length, 4)

  // Touch chat-1 so chat-2 becomes the least-recently-used session
  await controller.capture('chat-1')

  // Opening chat-5 must evict chat-2 (not chat-1!) and keep total live sessions capped at 4
  await controller.open('https://example.com/5', 'chat-5')
  const liveAfterCap = controller.liveSessionKeys()
  assert.equal(liveAfterCap.length, 4)
  assert.equal(liveAfterCap.includes('chat-2'), false, 'LRU session chat-2 should have been evicted')
  assert.equal(liveAfterCap.includes('chat-1'), true, 'recently touched chat-1 must remain live')
  assert.equal(liveAfterCap.includes('chat-5'), true)

  // Verify evicted WebContents was explicitly closed with waitForBeforeUnload: false
  const closedViews = mockElectronState.createdViews.filter((v) => v.webContents.closedCount > 0)
  assert.equal(closedViews.length, 1)
  assert.deepEqual(closedViews[0]!.webContents.lastCloseOpts, { waitForBeforeUnload: false })

  // Explicit closeSession (used when chats.remove runs) destroys that chat's view cleanly
  controller.closeSession('chat-3')
  assert.equal(controller.liveSessionKeys().includes('chat-3'), false)
  assert.equal(controller.liveSessionKeys().length, 3)

  // Closing an unknown chat ID must be a no-op and not affect active sessions
  controller.closeSession('never-existed')
  assert.equal(controller.liveSessionKeys().length, 3)

  controller.dispose()
  assert.equal(controller.liveSessionKeys().length, 0)

  // Verify src/main/index.ts routes browser.action close to builtinBrowser.closeSession
  const mainIndexSrc = await readFile(join(repoRoot, 'src/main/index.ts'), 'utf8')
  assert.match(mainIndexSrc, /action\.kind === 'close'[\s\S]*?builtinBrowser\.closeSession/)
})

test('P0 #9d & P1 #8: QuickEntryController avoids duplicate connectWindow and captures cursor display as JPEG with timeout', async () => {
  mockElectronState.createdWindows.length = 0
  mockElectronState.cursorPoint = { x: 2400, y: 300 }
  mockElectronState.captureDelayMs = 0

  const { QuickEntryController } = await import('../src/main/quick.ts')
  let connectCalls = 0
  const quick = new QuickEntryController({
    isDev: false,
    connectWindow: () => {
      connectCalls += 1
    },
    skipShortcut: true,
  })

  quick.show()
  const wc = quick.getWebContents()
  assert.ok(wc)
  // Simulate did-finish-load: must NOT invoke duplicate connectWindow
  ;(wc as unknown as EventEmitter).emit('did-finish-load')
  assert.equal(connectCalls, 0, 'QuickEntryController must not call connectWindow again on did-finish-load')

  // Screenshot must come from secondary display (id 200) where cursor resides and be JPEG encoded
  const shot = await quick.captureActiveScreen()
  assert.ok(shot)
  assert.equal(shot.mimeType, 'image/jpeg')
  assert.match(shot.name, /\.jpg$/)
  assert.equal(shot.dataUrl, `data:image/jpeg;base64,${Buffer.from('secondary-jpeg-bytes').toString('base64')}`)

  quick.dispose()

  const quickWinSrc = await readFile(join(repoRoot, 'src/renderer/src/components/QuickEntryWindow.tsx'), 'utf8')
  assert.match(quickWinSrc, /new ResizeObserver\(scheduleSync\)/)
  assert.match(quickWinSrc, /requestAnimationFrame\(applyResize\)/)
  assert.match(quickWinSrc, /cancelAnimationFrame\(rafId\)/)
  assert.equal(
    quickWinSrc.includes("|| 'Please inspect this screenshot.'"),
    false,
    'QuickEntryWindow must use i18n key instead of hardcoded English prompt',
  )
})

test('P1 #8: ArtifactAppWindowController clamps off-screen multi-monitor bounds and ArtifactAppWindow syncs theme & locale', async () => {
  const { ARTIFACT_APP_TITLEBAR_HEIGHT, clampBoundsToWorkAreas } = await import('../src/main/artifactAppWindows.ts')
  assert.equal(ARTIFACT_APP_TITLEBAR_HEIGHT, 40)

  const primary = { x: 0, y: 0, width: 1920, height: 1040 }
  const secondary = { x: 1920, y: 0, width: 1920, height: 1040 }

  // Saved on a now-disconnected monitor at x=4200 -> re-centered onto primary display
  const rescued = clampBoundsToWorkAreas({ width: 900, height: 680, x: 4200, y: 120 }, [primary])
  assert.ok(rescued.x !== undefined && rescued.x >= primary.x && rescued.x + rescued.width <= primary.x + primary.width)
  assert.ok(rescued.y !== undefined && rescued.y >= primary.y && rescued.y + rescued.height <= primary.y + primary.height)

  // Saved visibly on active secondary monitor -> kept on secondary display and clamped within its workArea
  const onSecond = clampBoundsToWorkAreas({ width: 900, height: 680, x: 3500, y: 800 }, [primary, secondary])
  assert.ok(onSecond.x !== undefined && onSecond.x >= secondary.x && onSecond.x + onSecond.width <= secondary.x + secondary.width)
  assert.ok(onSecond.y !== undefined && onSecond.y >= secondary.y && onSecond.y + onSecond.height <= secondary.y + secondary.height)

  // Oversized window clamps down to display dimensions
  const oversized = clampBoundsToWorkAreas({ width: 2500, height: 1600, x: 50, y: 50 }, [primary])
  assert.equal(oversized.width, primary.width)
  assert.equal(oversized.height, primary.height)

  const microAppSrc = await readFile(join(repoRoot, 'src/renderer/src/components/ArtifactAppWindow.tsx'), 'utf8')
  assert.match(microAppSrc, /applyLocale\(/)
  assert.match(microAppSrc, /ev\.channel === 'settings'/)
  assert.match(microAppSrc, /media\.addEventListener\('change', applyTheme\)/)
})

test('P1 #6 & #7: Store hoists subscribeStore, batches /btw side_delta, removes dead terminalLocalBuffers, and tracks browser occlusion', async () => {
  // Provide minimal browser globals so store.ts can initialize in Node
  if (typeof (globalThis as Record<string, unknown>).localStorage === 'undefined') {
    ;(globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    }
  }

  interface RendererStoreModule {
    getState: () => {
      browserOcclusionCount?: number
      pinnedApps: Array<{
        id: string
        title: string
        storageKeysCount: number
        storageBytes: number
        updatedAt: number
      }>
      sideChats: Record<string, { queryId: string; question: string; answer: string; running: boolean }>
    }
    setState: (patch: Record<string, unknown>) => void
    pushBrowserOcclusion: (id?: string) => () => void
    isUpdatePromptVisible: (s: unknown) => boolean
    isBrowserOccluded: (s: unknown) => boolean
    closeUpdatePrompt: (snooze?: boolean) => void
    handleCoreEvent: (event: unknown) => void
    flushSideDeltas: () => void
  }

  const storeUrl = pathToFileURL(join(repoRoot, 'src', 'renderer', 'src', 'lib', 'store.ts')).href
  const store = (await import(storeUrl)) as RendererStoreModule

  // Verify occlusion counter + UpdatePrompt visibility drive isBrowserOccluded()
  store.setState({
    settingsOpen: false,
    paletteOpen: false,
    shortcutsOpen: false,
    fleetOpen: false,
    policyOpen: false,
    sessionImportOpen: false,
    accountModalOpen: false,
    pluginDiscoveryOpen: false,
    archiveModeOpen: false,
    update: null,
    updatePromptForced: false,
    snoozedUpdateKey: null,
  })
  assert.equal(store.isBrowserOccluded(store.getState()), false)

  // Visible UpdatePrompt immediately marks browser as occluded
  store.setState({
    update: {
      status: 'available',
      currentVersion: '1.3.1',
      version: '1.3.2',
      configured: true,
    },
  })
  assert.equal(store.isUpdatePromptVisible(store.getState()), true)
  assert.equal(store.isBrowserOccluded(store.getState()), true)

  // Dismissing / snoozing UpdatePrompt clears occlusion
  store.closeUpdatePrompt(true)
  assert.equal(store.isUpdatePromptVisible(store.getState()), false)
  assert.equal(store.isBrowserOccluded(store.getState()), false)

  // Manual pushBrowserOcclusion registration & idempotent release
  const release = store.pushBrowserOcclusion('test-modal')
  assert.equal(store.getState().browserOcclusionCount, 1)
  assert.equal(store.isBrowserOccluded(store.getState()), true)
  release()
  release()
  assert.equal(store.getState().browserOcclusionCount, 0)
  assert.equal(store.isBrowserOccluded(store.getState()), false)

  // Verify /btw side_delta batching via rAF / flushSideDeltas
  store.setState({
    sideChats: {
      c_side: { queryId: 'q1', question: 'quick question', answer: '', running: true },
    },
  })
  store.handleCoreEvent({
    channel: 'agent',
    payload: { type: 'side_delta', conversationId: 'c_side', queryId: 'q1', text: 'Hello ' },
  })
  store.handleCoreEvent({
    channel: 'agent',
    payload: { type: 'side_delta', conversationId: 'c_side', queryId: 'q1', text: 'batched ' },
  })
  store.handleCoreEvent({
    channel: 'agent',
    payload: { type: 'side_delta', conversationId: 'c_side', queryId: 'q1', text: 'world!' },
  })
  assert.equal(store.getState().sideChats.c_side?.answer, '', 'side_delta chunks must be buffered until flush')
  store.flushSideDeltas()
  assert.equal(store.getState().sideChats.c_side?.answer, 'Hello batched world!')

  // side_done flushes any remaining buffered delta before completing
  store.handleCoreEvent({
    channel: 'agent',
    payload: { type: 'side_delta', conversationId: 'c_side', queryId: 'q1', text: ' Tail.' },
  })
  store.handleCoreEvent({
    channel: 'agent',
    payload: { type: 'side_done', conversationId: 'c_side', queryId: 'q1', answer: '' },
  })
  assert.equal(store.getState().sideChats.c_side?.running, false)
  assert.equal(store.getState().sideChats.c_side?.answer, 'Hello batched world! Tail.')

  // Verify artifactAppStorage metadata delta patches storage counts without overwriting updatedAt
  store.setState({
    pinnedApps: [
      { id: 'app-1', title: 'Calc', storageKeysCount: 1, storageBytes: 42, updatedAt: 1000 },
      { id: 'app-2', title: 'Notes', storageKeysCount: 0, storageBytes: 0, updatedAt: 2000 },
    ],
  })
  store.handleCoreEvent({
    channel: 'artifactAppStorage',
    payload: { appId: 'app-1', storageKeysCount: 4, storageBytes: 512, updatedAt: 9999 },
  })
  const app1 = store.getState().pinnedApps.find((a) => a.id === 'app-1')
  const app2 = store.getState().pinnedApps.find((a) => a.id === 'app-2')
  assert.equal(app1?.storageKeysCount, 4)
  assert.equal(app1?.storageBytes, 512)
  assert.equal(app1?.updatedAt, 1000, 'artifactAppStorage delta must preserve updatedAt so micro-app iframes do not reload')
  assert.equal(app2?.storageKeysCount, 0)
  assert.equal(app2?.updatedAt, 2000)

  const microAppDeltaSrc = await readFile(join(repoRoot, 'src/renderer/src/components/ArtifactAppWindow.tsx'), 'utf8')
  const storageBranchIdx = microAppDeltaSrc.indexOf("ev.channel === 'artifactAppStorage'")
  assert.ok(storageBranchIdx > 0, 'ArtifactAppWindow must subscribe to artifactAppStorage deltas')
  const storageBranch = microAppDeltaSrc.slice(storageBranchIdx, storageBranchIdx + 360)
  assert.match(storageBranch, /storageKeysCount/)
  assert.match(storageBranch, /storageBytes/)
  assert.equal(storageBranch.includes('updatedAt'), false, 'ArtifactAppWindow must not overwrite app.updatedAt on storage deltas')

  // Static checks on store.ts, BrowserPreviewPanel.tsx, UpdatePrompt.tsx, TerminalPanel.tsx
  const [storeSrc, browserPanelSrc, updatePromptSrc, terminalPanelSrc] = await Promise.all([
    readFile(join(repoRoot, 'src/renderer/src/lib/store.ts'), 'utf8'),
    readFile(join(repoRoot, 'src/renderer/src/components/BrowserPreviewPanel.tsx'), 'utf8'),
    readFile(join(repoRoot, 'src/renderer/src/components/UpdatePrompt.tsx'), 'utf8'),
    readFile(join(repoRoot, 'src/renderer/src/components/TerminalPanel.tsx'), 'utf8'),
  ])

  assert.match(storeSrc, /const subscribeStore =/)
  assert.match(storeSrc, /useSyncExternalStore\(subscribeStore,/)
  assert.equal(storeSrc.includes('terminalLocalBuffers'), false, 'dead write-only terminalLocalBuffers must be removed')
  assert.equal(browserPanelSrc.includes('MutationObserver'), false, 'document.body MutationObserver must be removed from BrowserPreviewPanel')
  assert.match(browserPanelSrc, /useStore\(isBrowserOccluded\)/)
  assert.match(updatePromptSrc, /pushBrowserOcclusion\('update-prompt'\)/)
  assert.match(terminalPanelSrc, /activeIdRef\.current = activeSession\?\.id \?\? null/)
  assert.equal(terminalPanelSrc.includes('clearTerminalLocalBuffer'), false)
})

test('P1 #6: Unified --z-* token scale in tokens.css reconciles z-index inversions in layout.css and chat.css', async () => {
  const [tokensCss, layoutCss, chatCss] = await Promise.all([
    readFile(join(repoRoot, 'src/renderer/src/styles/tokens.css'), 'utf8'),
    readFile(join(repoRoot, 'src/renderer/src/styles/layout.css'), 'utf8'),
    readFile(join(repoRoot, 'src/renderer/src/styles/chat.css'), 'utf8'),
  ])

  const readToken = (name: string): number => {
    const m = new RegExp(`${name}:\\s*(\\d+)`).exec(tokensCss)
    assert.ok(m?.[1], `tokens.css must define ${name}`)
    return Number(m[1])
  }

  const zBase = readToken('--z-base')
  const zSticky = readToken('--z-sticky')
  const zDropdown = readToken('--z-dropdown')
  const zPopover = readToken('--z-popover')
  const zModal = readToken('--z-modal')
  const zUpdatePrompt = readToken('--z-update-prompt')
  const zToast = readToken('--z-toast')

  assert.ok(zBase < zSticky)
  assert.ok(zSticky < zDropdown)
  assert.ok(zDropdown < zPopover)
  assert.ok(zPopover < zModal, 'composer popovers must stay below modal overlays')
  assert.ok(zModal < zUpdatePrompt, 'update prompt must stay above base modals when shown')
  assert.ok(zUpdatePrompt < zToast, 'toasts must remain above update prompt')

  assert.match(layoutCss, /\.update-prompt\s*\{[^}]*z-index:\s*var\(--z-update-prompt\)/)
  assert.match(layoutCss, /\.overlay\.settings-overlay\s*\{\s*z-index:\s*calc\(var\(--z-modal\) - 1\)/)
  assert.match(chatCss, /\.context-popover\s*\{[^}]*z-index:\s*var\(--z-popover\)/)
  assert.equal(chatCss.includes('z-index: 124'), false)
  assert.equal(chatCss.includes('z-index: 122'), false)
  assert.equal(chatCss.includes('z-index: 120'), false)
})

test('P1 #9: i18n defines common.clear, translates stray English strings in zh.ts, and removes hardcoded Quick/Live strings', async () => {
  assert.equal(en.common.clear, 'Clear')
  assert.equal(zh.common.clear, '清空')
  assert.ok(en.quick.inspectScreenshot.length > 0)
  assert.match(zh.quick.inspectScreenshot, /[\u4e00-\u9fff]/)
  assert.ok(en.skydive.commandTimedOut.length > 0)
  assert.match(zh.skydive.commandTimedOut, /[\u4e00-\u9fff]/)

  // Previously untranslated strings in zh.ts must now be localized in Chinese
  assert.match(zh.scene.work, /[\u4e00-\u9fff]/)
  assert.match(zh.scene.code, /[\u4e00-\u9fff]/)
  assert.match(zh.updates.restartToUpgrade, /[\u4e00-\u9fff]/)
  assert.match(zh.updates.restartToUpgradeVersion, /[\u4e00-\u9fff]/)
  assert.match(zh.mode.agent, /[\u4e00-\u9fff]/)
  assert.match(zh.mode.plan, /[\u4e00-\u9fff]/)
  assert.equal(zh.mode.menuTitle.includes('Permissions'), false)
  for (const modeKey of ['auto', 'manual', 'accept_edits', 'plan', 'bypass'] as const) {
    assert.match(zh.mode.modes[modeKey].label, /[\u4e00-\u9fff]/, `zh.mode.modes.${modeKey}.label must be translated`)
    assert.match(zh.mode.modes[modeKey].short, /[\u4e00-\u9fff]/, `zh.mode.modes.${modeKey}.short must be translated`)
  }

  const skydiveSrc = await readFile(join(repoRoot, 'src/renderer/src/components/SkydiveWindow.tsx'), 'utf8')
  assert.equal(
    skydiveSrc.includes('Live command timed out. Please try again.'),
    false,
    'SkydiveWindow must use t() instead of hardcoded timeout string',
  )
  assert.match(skydiveSrc, /t\('skydive\.commandTimedOut'\)/)
})
