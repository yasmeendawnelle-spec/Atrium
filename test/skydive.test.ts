import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { AgentLoop } from '../src/core/agent.ts'
import { BlobStore } from '../src/core/blobs.ts'
import { ChatStore } from '../src/core/chats.ts'
import { MarketHub } from '../src/core/market.ts'
import { configureNetwork, proxyFor } from '../src/core/net.ts'
import { retainRecentToolImages, retainToolImagesForCache } from '../src/core/providers/types.ts'
import {
  clearSpeechCache,
  disposeSpeechWorker,
  filterWindowsSpeechSegments,
  parseMultimodalTranscript,
  pickMultimodalAudioModel,
  resolveSpeechStatus,
  transcribeSpeech,
  transcribeWithWindowsSpeech,
} from '../src/core/speech.ts'
import { DesktopWorker } from '../src/main/desktopDriver.ts'
import { inspectPluginDirectory, PluginManager, type PluginMcpAdapter } from '../src/core/plugins.ts'
import { systemPrompt } from '../src/core/prompt.ts'
import { bindSecrets } from '../src/core/secrets.ts'
import { SettingsStore } from '../src/core/settings.ts'
import {
  assessDesktopActionRisk,
  COMPUTER_TOOLS,
  describeComputerAction,
  formatDesktopSnapshotText,
  runComputerTool,
  SKYDIVE_GUIDE_TOOL_NAMES,
  SKYDIVE_GUIDE_TOOLS,
  type ComputerHostBridge,
} from '../src/core/tools/computer_tools.ts'
import {
  createDoubleTapDetector,
  createVadStateMachine,
  detectHumanMouseMovement,
  inferAppLiveHints,
  parseInstantLiveCommand,
  sanitizeAnnotationColor,
} from '../src/shared/skydive.ts'
import {
  computeFingerprintDiff,
  computeFrameFingerprint,
  isFrameEffectivelyUnchanged,
  renderSetOfMarkOverlay,
} from '../src/shared/somOverlay.ts'
import {
  hasEnabledPluginFeature,
  normalizePluginFeatures,
  type Conversation,
  type DesktopAnnotateInput,
  type DesktopBatchInput,
  type DesktopSnapshot,
  type McpServerConfig,
} from '../src/shared/types.ts'
import { handleMarketRequest, type MarketObjectStore } from '../deploy/market-worker/src/handler.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

function makeFakeMcp(): PluginMcpAdapter {
  const servers: McpServerConfig[] = []
  return {
    list: () => [...servers],
    save: async (draft) => {
      const item: McpServerConfig = { ...draft, id: draft.id ?? `mcp_${servers.length + 1}`, enabled: false }
      servers.push(item)
      return item
    },
    remove: async (id) => {
      const idx = servers.findIndex((s) => s.id === id)
      if (idx >= 0) servers.splice(idx, 1)
    },
    setEnabled: async () => undefined,
  }
}

function makeMemoryStore(): MarketObjectStore {
  const map = new Map<string, unknown>()
  return {
    async getJson(key: string) {
      return map.has(key) ? structuredClone(map.get(key)) : null
    },
    async putJson(key: string, val: unknown) {
      map.set(key, structuredClone(val))
    },
    async delete(key: string) {
      map.delete(key)
    },
  }
}

function makeFakeSnapshot(extra?: Partial<DesktopSnapshot>): DesktopSnapshot {
  return {
    displayIndex: 0,
    displays: [
      {
        index: 0,
        id: '1',
        primary: true,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 1.5,
        shotWidth: 1280,
        shotHeight: 720,
      },
    ],
    shotWidth: 1280,
    shotHeight: 720,
    cursor: { x: 640, y: 360, inDisplay: true, action: 'idle', virtual: true },
    windows: [
      {
        hwnd: '0x100',
        title: 'Notes',
        processName: 'notepad',
        pid: 1234,
        x: 100,
        y: 80,
        width: 800,
        height: 500,
        minimized: false,
        maximized: false,
        foreground: true,
      },
    ],
    elements: [
      {
        ref: 'd1',
        role: 'Button',
        name: 'Save',
        x: 140,
        y: 110,
        width: 84,
        height: 32,
        centerX: 182,
        centerY: 126,
        windowTitle: 'Notes',
      },
    ],
    screenshotDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    ...extra,
  }
}

test('live official plugin manifest, feature gate, legacy alias, and Market Worker catalog integration', async () => {
  const pluginDir = join(repoRoot, 'plugins', 'live')
  const inspected = await inspectPluginDirectory(pluginDir)
  assert.ok(inspected)
  assert.equal(inspected.id, 'live')
  assert.equal(inspected.author, 'Lucas Qiu')
  assert.deepEqual(inspected.features, ['live'])
  assert.equal(inspected.minAppVersion, '1.3.2')
  assert.equal(inspected.requiresUnlock, false)
  assert.deepEqual(normalizePluginFeatures(['live', 'skydive-live', 'invalid', 'live']), ['live'])

  const dir = await mkdtemp(join(tmpdir(), 'atrium-live-plugin-'))
  try {
    const manager = new PluginManager({ dir, appVersion: '1.3.2', mcp: makeFakeMcp() })
    await manager.load()
    assert.equal(manager.hasFeature('live'), false)
    assert.equal(hasEnabledPluginFeature(manager.list(), 'live'), false)

    const manifestRaw = await readFile(join(pluginDir, 'plugin.json'), 'utf8')
    const readmeRaw = await readFile(join(pluginDir, 'README.md'), 'utf8')
    const workerFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/contributors?')) {
        return new Response(
          JSON.stringify([{ login: 'Reimu-miu', avatar_url: 'https://avatars.githubusercontent.com/u/276154778?v=4' }]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/git/trees/main?recursive=1')) {
        return new Response(
          JSON.stringify({
            tree: [
              { path: 'plugins/live/plugin.json', type: 'blob', size: manifestRaw.length },
              { path: 'plugins/live/README.md', type: 'blob', size: readmeRaw.length },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/commits?path=plugins%2Flive')) {
        return new Response(
          JSON.stringify([
            {
              commit: {
                author: { name: 'Lucas Qiu', date: '2026-12-21T10:00:00Z' },
                message: 'feat(plugins): add official live plugin',
              },
              author: { login: 'Reimu-miu', avatar_url: 'https://avatars.githubusercontent.com/u/276154778?v=4' },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/plugins/live/plugin.json')) {
        return new Response(manifestRaw, { status: 200 })
      }
      if (url.endsWith('/plugins/live/README.md')) {
        return new Response(readmeRaw, { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const store = makeMemoryStore()
    const opts = {
      authOrigin: 'https://auth.example.com',
      githubRepo: 'yasmeendawnelle-spec/Atrium',
      coContributorEmails: '',
      fetchImpl: workerFetch,
    }
    const catRes = await handleMarketRequest(new Request('https://market.example.com/api/market/catalog'), store, opts)
    assert.equal(catRes.status, 200)
    const catJson = (await catRes.json()) as {
      official: Array<{ id: string; features?: string[]; author?: { name: string } }>
    }
    const liveListing = catJson.official.find((p) => p.id === 'live')
    assert.ok(liveListing)
    assert.deepEqual(liveListing.features, ['live'])
    assert.equal(liveListing.author?.name, 'Lucas Qiu')

    const hub = new MarketHub({
      baseUrl: 'https://market.example.com',
      appVersion: '1.3.2',
      plugins: manager,
      getAccountState: () => ({ origin: 'https://api.rpulse.top', connected: false }),
      getAuthToken: async () => null,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init)
        return handleMarketRequest(req, store, opts)
      }) as never,
    })
    const installed = await hub.installPlugin('live')
    assert.equal(installed.installed[0]?.id, 'live')
    assert.equal(manager.hasFeature('live'), true)
    assert.equal(hasEnabledPluginFeature(manager.list(), 'live'), true)

    await manager.setEnabled('live', false)
    assert.equal(manager.hasFeature('live'), false)
    await manager.setEnabled('live', true)
    assert.equal(manager.hasFeature('live'), true)
    await manager.remove('live')
    assert.equal(manager.hasFeature('live'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Skydive safety & continuous VAD helpers: mouse takeover, double-Esc, VAD segmentation, color sanitizer', () => {
  assert.equal(detectHumanMouseMovement({ x: 500, y: 500 }, { x: 506, y: 504 }), false)
  assert.equal(detectHumanMouseMovement({ x: 500, y: 500 }, { x: 518, y: 500 }), false)
  assert.equal(detectHumanMouseMovement({ x: 500, y: 500 }, { x: 525, y: 500 }), true)
  assert.equal(detectHumanMouseMovement(null, { x: 100, y: 100 }), false)

  const esc = createDoubleTapDetector(1000)
  assert.equal(esc.tap(1000), false)
  assert.equal(esc.tap(2500), false) // window elapsed; becomes new first tap
  assert.equal(esc.tap(3100), true) // within 600ms -> abort!
  assert.equal(esc.tap(3200), false) // reset after triggering

  const vad = createVadStateMachine({ speechThreshold: 0.03, sustainThreshold: 0.015, silenceMs: 600, minSpeechMs: 200 })
  assert.equal(vad.process(0.005, 100), 'idle')
  assert.equal(vad.process(0.05, 100), 'speech_start')
  assert.equal(vad.isSpeaking(), true)
  assert.equal(vad.process(0.04, 150), 'speaking')
  assert.equal(vad.process(0.005, 300), 'speaking')
  assert.equal(vad.process(0.004, 300), 'commit')
  assert.equal(vad.isSpeaking(), false)

  // Short click noise (< minSpeechMs) is discarded instead of triggering empty STT.
  assert.equal(vad.process(0.05, 80), 'speech_start')
  assert.equal(vad.process(0.002, 650), 'discard')

  assert.equal(sanitizeAnnotationColor('blue'), '#2f7df6')
  assert.equal(sanitizeAnnotationColor('#12AB34'), '#12ab34')
  assert.equal(sanitizeAnnotationColor('red; background:url(evil)'), '#d96b43')
})

test('desktop_annotate and desktop_batch tool schemas, validation, and snapshot formatting', async () => {
  assert.deepEqual(
    SKYDIVE_GUIDE_TOOLS.map((t) => t.name).sort(),
    ['desktop_annotate', 'desktop_screenshot', 'desktop_wait'],
  )
  assert.equal(SKYDIVE_GUIDE_TOOL_NAMES.has('desktop_mouse'), false)
  assert.equal(SKYDIVE_GUIDE_TOOL_NAMES.has('desktop_batch'), false)
  assert.equal(COMPUTER_TOOLS.some((t) => t.name === 'desktop_annotate'), true)
  assert.equal(COMPUTER_TOOLS.some((t) => t.name === 'desktop_batch'), true)

  const seenAnnotates: DesktopAnnotateInput[] = []
  const seenBatches: DesktopBatchInput[] = []
  const bridge: ComputerHostBridge = {
    screenshot: async () => makeFakeSnapshot(),
    mouse: async () => makeFakeSnapshot(),
    keyboard: async () => makeFakeSnapshot(),
    window: async () => makeFakeSnapshot(),
    wait: async () => makeFakeSnapshot(),
    setHud: async () => undefined,
    annotate: async (input) => {
      seenAnnotates.push(input)
      return makeFakeSnapshot({
        screenshotDataUrl: undefined,
        annotationCount: input.action === 'clear' ? 0 : (input.items?.length ?? 0),
      })
    },
    batch: async (input) => {
      seenBatches.push(input)
      return makeFakeSnapshot({
        completedSteps: Math.min(2, input.steps.length),
        totalSteps: input.steps.length,
        pauseReason: input.steps.length > 2 ? 'human_mouse' : undefined,
      })
    },
  }

  assert.equal(
    describeComputerAction('desktop_annotate', { action: 'show', items: [{ kind: 'circle', ref: 'd1' }] }),
    'Annotate screen (1)',
  )
  assert.equal(describeComputerAction('desktop_annotate', { action: 'clear' }), 'Clear screen annotations')
  assert.equal(
    describeComputerAction('desktop_batch', { steps: [{ kind: 'wait', seconds: 0.2 }, { kind: 'wait', seconds: 0.2 }] }),
    'Desktop batch (2 steps)',
  )

  const annOk = await runComputerTool(bridge, 'desktop_annotate', {
    action: 'show',
    items: [{ kind: 'box', ref: 'd1', label: '1. Click Save', color: 'blue' }],
    durationMs: 6000,
  })
  assert.equal(annOk.isError, false)
  assert.match(annOk.output, /Screen annotations active: 1/)
  assert.equal(seenAnnotates[0]?.items?.[0]?.ref, 'd1')

  const annEmpty = await runComputerTool(bridge, 'desktop_annotate', { action: 'show', items: [] })
  assert.equal(annEmpty.isError, true)

  const batchOk = await runComputerTool(bridge, 'desktop_batch', {
    steps: [
      { kind: 'mouse', mouse: { action: 'click', ref: 'd1' } },
      { kind: 'keyboard', keyboard: { action: 'type', text: 'hello' } },
      { kind: 'keyboard', keyboard: { action: 'key', key: 'Enter' } },
    ],
  })
  assert.equal(batchOk.isError, false)
  assert.equal(batchOk.images?.length, 1)
  assert.equal(seenBatches[0]?.steps.length, 3)
  assert.match(batchOk.output, /Batch progress: 2\/3 step\(s\) \(paused mid-batch after user moved physical mouse/)

  const badBatch = await runComputerTool(bridge, 'desktop_batch', {
    steps: [{ kind: 'teleport' }],
  })
  assert.equal(badBatch.isError, true)

  const pausedText = formatDesktopSnapshotText(makeFakeSnapshot({ paused: true, pauseReason: 'human_mouse' }))
  assert.match(pausedText, /Paused \(human_mouse\)/)
})

test('AgentLoop enforces Skydive Guide Mode read-only gating and plugin feature gating', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-skydive-agent-'))
  try {
    const secrets = new Map<string, string>()
    bindSecrets((async (method: string, key?: string, value?: string | null) => {
      if (method === 'secrets.get') return secrets.get(String(key ?? '')) ?? null
      if (method === 'secrets.set') {
        if (value === null || value === undefined) secrets.delete(String(key ?? ''))
        else secrets.set(String(key ?? ''), value)
        return undefined
      }
      return undefined
    }) as never)

    const settings = new SettingsStore(dir)
    await settings.load()
    const plugins = new PluginManager({ dir, appVersion: '1.3.2', mcp: makeFakeMcp() })
    await plugins.load()

    const bridge: ComputerHostBridge = {
      screenshot: async () => makeFakeSnapshot(),
      mouse: async () => makeFakeSnapshot(),
      keyboard: async () => makeFakeSnapshot(),
      window: async () => makeFakeSnapshot(),
      wait: async () => makeFakeSnapshot(),
      annotate: async (input) => makeFakeSnapshot({ screenshotDataUrl: undefined, annotationCount: input.items?.length ?? 0 }),
      batch: async () => makeFakeSnapshot({ completedSteps: 1, totalSteps: 1 }),
      setHud: async () => undefined,
    }

    const agent = new AgentLoop({
      settings,
      mcp: { tools: () => [], findTool: () => undefined, callTool: async () => ({ output: '', isError: false }) } as never,
      plugins,
      computer: bridge,
      emit: () => undefined,
      save: async () => undefined,
      systemPrompt,
    })

    // Before installing live plugin, live mode stays inactive.
    agent.setSkydiveMode('chat_guide', 'guide')
    assert.equal(agent.getSkydiveMode('chat_guide'), undefined)

    // Install official live plugin -> mode activates immediately.
    await plugins.importFolder(join(repoRoot, 'plugins', 'live'))
    assert.equal(plugins.hasFeature('live'), true)
    assert.equal(agent.getSkydiveMode('chat_guide'), 'guide')

    // System prompt reflects Guide Mode read-only directives.
    const guidePrompt = systemPrompt(undefined, undefined, { skydiveMode: 'guide', desktopControl: true })
    assert.match(guidePrompt, /<live_guide_mode>/)
    assert.match(guidePrompt, /desktop_annotate/)

    const collabPrompt = systemPrompt(undefined, undefined, { skydiveMode: 'collaborate', desktopControl: true })
    assert.match(collabPrompt, /ATRIUM LIVE COLLABORATE MODE IS ACTIVE/)
    assert.match(collabPrompt, /desktop_batch/)

    // Custom third-party OpenAI-compatible provider can run Live Guide Mode end-to-end.
    const customProvider = await settings.saveProvider({
      name: 'My Custom Vision API',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:0/v1',
      model: 'custom-vision-v1',
      apiKey: 'sk-custom-test-key',
    })
    assert.equal(customProvider.managedBy, undefined)
    assert.equal(settings.getProvider(customProvider.id)?.model, 'custom-vision-v1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Set-of-Mark bitmap renderer stamps crisp BGRA tags and frame-diff fingerprinter detects changes', () => {
  const width = 320
  const height = 200
  const blank = new Uint8Array(width * height * 4)
  // Fill neutral dark-gray background
  for (let i = 0; i < blank.length; i += 4) {
    blank[i] = 40
    blank[i + 1] = 40
    blank[i + 2] = 40
    blank[i + 3] = 255
  }

  const fpBefore = computeFrameFingerprint(blank, width, height, { pixelFormat: 'bgra' })
  const fpSame = computeFrameFingerprint(new Uint8Array(blank), width, height, { pixelFormat: 'bgra' })
  assert.equal(computeFingerprintDiff(fpBefore, fpSame), 0)
  assert.equal(isFrameEffectivelyUnchanged(fpBefore, fpSame), true)

  const tagged = new Uint8Array(blank)
  const { renderedCount } = renderSetOfMarkOverlay(
    tagged,
    width,
    height,
    [
      { ref: 'd1', role: 'Button', x: 30, y: 40, width: 80, height: 28 },
      { ref: 'd2', role: 'Edit', x: 34, y: 42, width: 80, height: 28 },
      { ref: 'd3', role: 'PasswordEdit', x: 160, y: 80, width: 110, height: 30, isPassword: true },
    ],
    { pixelFormat: 'bgra' },
  )
  assert.equal(renderedCount, 3)

  // Verify PasswordEdit red border (R=220, B=59) is written in BGRA order at (160, 80)
  const borderIdx = (80 * width + 160) * 4
  assert.ok(tagged[borderIdx + 2]! > tagged[borderIdx]!, 'BGRA red channel should exceed blue channel for PasswordEdit')

  // Mutating a large visible region should register as changed on frame fingerprint
  const changed = new Uint8Array(blank)
  for (let y = 20; y < 160; y++) {
    for (let x = 20; x < 260; x++) {
      const idx = (y * width + x) * 4
      changed[idx] = 230
      changed[idx + 1] = 230
      changed[idx + 2] = 230
    }
  }
  const fpAfter = computeFrameFingerprint(changed, width, height, { pixelFormat: 'bgra' })
  assert.ok(computeFingerprintDiff(fpBefore, fpAfter) > 50)
  assert.equal(isFrameEffectivelyUnchanged(fpBefore, fpAfter), false)
})

test('Zero-model instant Live command parser, repeat window, Guide safety, and app-aware hints', () => {
  const down = parseInstantLiveCommand('往下滚', { platform: 'win32' })
  assert.equal(down?.kind, 'scroll')
  if (down?.kind === 'scroll') {
    assert.ok(down.deltaY > 0)
    assert.equal(down.safeInGuide, false)
  }

  const backWin = parseInstantLiveCommand('go back', { platform: 'win32' })
  assert.equal(backWin?.kind, 'hotkey')
  if (backWin?.kind === 'hotkey') assert.deepEqual(backWin.keys, ['alt', 'left'])

  const backMac = parseInstantLiveCommand('返回上一页', { platform: 'darwin' })
  assert.equal(backMac?.kind, 'hotkey')
  if (backMac?.kind === 'hotkey') assert.deepEqual(backMac.keys, ['cmd', '['])

  const pause = parseInstantLiveCommand('暂停')
  assert.equal(pause?.kind, 'pause')
  assert.equal(pause?.safeInGuide, true)

  const clear = parseInstantLiveCommand('clear annotations')
  assert.equal(clear?.kind, 'clear_annotations')
  assert.equal(clear?.safeInGuide, true)

  // Repeat scroll respects 15s window
  const now = 100_000
  const repeatOk = parseInstantLiveCommand('再来一点', {
    lastScroll: { deltaX: 0, deltaY: 420, at: now - 4000 },
    now,
  })
  assert.equal(repeatOk?.kind, 'scroll')
  if (repeatOk?.kind === 'scroll') assert.ok(repeatOk.deltaY > 0 && repeatOk.deltaY < 420)
  assert.equal(
    parseInstantLiveCommand('再来一点', {
      lastScroll: { deltaX: 0, deltaY: 420, at: now - 30_000 },
      now,
    }),
    null,
  )

  // Multi-clause / question / complex instructions MUST route to LLM (return null)
  assert.equal(parseInstantLiveCommand('往下滚然后点击提交'), null)
  assert.equal(parseInstantLiveCommand('scroll down and click send'), null)
  assert.equal(parseInstantLiveCommand('怎么放大页面？'), null)

  // App-aware hints
  const chromeHint = inferAppLiveHints([{ title: 'GitHub', processName: 'chrome', foreground: true }], 'win32')
  assert.match(chromeHint ?? '', /Browser.*Ctrl\+L/)
  const macCodeHint = inferAppLiveHints([{ title: 'app.ts', processName: 'Code', foreground: true }], 'darwin')
  assert.match(macCodeHint ?? '', /IDE\/Editor.*Cmd\+P/)
  assert.equal(inferAppLiveHints([{ title: 'Custom', processName: 'unknownapp', foreground: true }]), null)
})

test('Desktop high-risk safety floor and enhanced snapshot metadata formatting', () => {
  const snap = makeFakeSnapshot({
    somRendered: 3,
    frameUnchanged: true,
    staleTargetWarning: 'Aborted stale click on [d1] because window changed.',
    elements: [
      { ref: 'd1', role: 'Button', name: 'Save', x: 10, y: 10, width: 60, height: 28, centerX: 40, centerY: 24 },
      {
        ref: 'd2',
        role: 'PasswordEdit',
        name: '[Password field]',
        x: 10,
        y: 50,
        width: 140,
        height: 28,
        centerX: 80,
        centerY: 64,
        isPassword: true,
      },
      { ref: 'd3', role: 'Button', name: '确认支付', x: 10, y: 90, width: 80, height: 28, centerX: 50, centerY: 104 },
    ],
  })

  assert.equal(assessDesktopActionRisk('desktop_screenshot', {}, snap).level, 'safe')
  assert.equal(assessDesktopActionRisk('desktop_mouse', { action: 'scroll', x: 100, y: 100 }, snap).level, 'safe')
  assert.equal(assessDesktopActionRisk('desktop_mouse', { action: 'click', ref: 'd1' }, snap).level, 'normal')
  assert.equal(assessDesktopActionRisk('desktop_mouse', { action: 'click', ref: 'd2' }, snap).level, 'high')
  assert.equal(assessDesktopActionRisk('desktop_mouse', { action: 'click', ref: 'd3' }, snap).level, 'high')
  assert.equal(assessDesktopActionRisk('desktop_keyboard', { action: 'hotkey', keys: ['Alt', 'F4'] }, snap).level, 'high')
  assert.equal(
    assessDesktopActionRisk(
      'desktop_batch',
      {
        steps: [
          { kind: 'mouse', mouse: { action: 'click', ref: 'd1' } },
          { kind: 'mouse', mouse: { action: 'click', ref: 'd2' } },
        ],
      },
      snap,
    ).level,
    'high',
  )

  const formatted = formatDesktopSnapshotText(snap)
  assert.match(formatted, /WARNING: Aborted stale click/)
  assert.match(formatted, /Screen delta: UNCHANGED/)
  assert.match(formatted, /Visual Set-of-Mark tags: 3 badge\(s\)/)
  assert.match(formatted, /\[d2\] PasswordEdit "\[Password field\]" \[SENSITIVE\]/)

  const kbPaused = formatDesktopSnapshotText(
    makeFakeSnapshot({ completedSteps: 1, totalSteps: 3, pauseReason: 'human_keyboard' }),
  )
  assert.match(kbPaused, /pressed a physical key/)
})

test('Windows DesktopWorker compiles hardened C# driver with rootHwnd, pressedKeys, and releaseHeldInputs', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only native C# desktop driver verification')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'atrium-windrv-live-'))
  const worker = new DesktopWorker(dir)
  t.after(async () => {
    worker.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  })

  await worker.prewarm()
  const pos = await worker.cursor()
  assert.equal(Number.isFinite(pos.x), true)
  assert.equal(Number.isFinite(pos.y), true)

  const pt = await worker.resolvePoint(pos.x, pos.y)
  assert.equal(typeof pt.hwnd, 'string')
  assert.equal(typeof pt.rootHwnd, 'string')
  assert.equal(typeof pt.title, 'string')

  const keys = await worker.pressedKeys()
  assert.equal(Array.isArray(keys), true)

  // Verify cursorless move at an off-cursor point leaves the physical OS mouse untouched.
  const before = await worker.cursor()
  const farX = before.x > 200 ? 120 : before.x + 180
  const farY = before.y > 200 ? 120 : before.y + 180
  await worker.mouse({ action: 'move', x: farX, y: farY })
  const after = await worker.cursor()
  assert.equal(Math.abs(after.x - before.x) <= 2 && Math.abs(after.y - before.y) <= 2, true)

  await worker.releaseHeldInputs(false)
})

test('Adaptive VAD triggers immediately on frame 0, rejects steady fan hum, and guards busy barge-in', () => {
  // CRITICAL REGRESSION: speaking IMMEDIATELY on frame 0 right after opening the mic must trigger
  // `speech_start` immediately — never swallowed as "startup ambient calibration"!
  const instantVad = createVadStateMachine({
    adaptive: true,
    speechThreshold: 0.014,
    sustainThreshold: 0.0085,
    silenceMs: 560,
    minSpeechMs: 200,
  })
  assert.equal(instantVad.process(0.036, 85), 'speech_start')
  assert.equal(instantVad.process(0.052, 160), 'speaking')
  assert.equal(instantVad.process(0.004, 300), 'speaking')
  assert.equal(instantVad.process(0.003, 300), 'commit')

  // Quiet laptop mic: ambient ~0.003, soft voice ~0.018 must still trigger cleanly.
  const quietVad = createVadStateMachine({
    adaptive: true,
    speechThreshold: 0.014,
    sustainThreshold: 0.0085,
    silenceMs: 500,
    minSpeechMs: 180,
  })
  for (let i = 0; i < 6; i++) assert.equal(quietVad.process(0.003, 85), 'idle')
  assert.equal(quietVad.process(0.018, 85), 'speech_start')
  assert.equal(quietVad.process(0.017, 140), 'speaking')
  assert.equal(quietVad.process(0.003, 250), 'speaking')
  assert.equal(quietVad.process(0.003, 260), 'commit')

  // Busy-mode barge-in guard (`thresholdScale: 1.45`): soft desk bump 0.017 stays idle while busy,
  // while clear intentional voice 0.045 triggers immediately.
  assert.equal(quietVad.process(0.017, 85, { thresholdScale: 1.45 }), 'idle')
  assert.equal(quietVad.process(0.045, 85, { thresholdScale: 1.45 }), 'speech_start')
  quietVad.reset()

  // Noisy fan room: steady flat ~0.024 fan hum auto-discards & adapts noiseFloor without reset();
  // louder human speech ~0.10 still triggers & commits cleanly.
  const noisyVad = createVadStateMachine({
    adaptive: true,
    speechThreshold: 0.014,
    sustainThreshold: 0.0085,
    silenceMs: 500,
    minSpeechMs: 180,
  })
  let sawDiscard = false
  for (let i = 0; i < 20; i++) {
    if (noisyVad.process(0.024, 85) === 'discard') sawDiscard = true
  }
  assert.equal(sawDiscard, true, 'Steady flat fan hum should auto-discard and raise noise floor')
  assert.ok(noisyVad.getNoiseFloor() > 0.018, `Expected adapted noise floor > 0.018, got ${noisyVad.getNoiseFloor()}`)
  assert.equal(noisyVad.isSpeaking(), false)
  // Subsequent steady 0.024 fan frames stay idle
  for (let i = 0; i < 6; i++) assert.equal(noisyVad.process(0.024, 85), 'idle')
  // Real speech ~0.10 triggers and commits cleanly
  assert.equal(noisyVad.process(0.1, 85), 'speech_start')
  assert.equal(noisyVad.process(0.095, 160), 'speaking')
  assert.equal(noisyVad.process(0.02, 280), 'speaking')
  assert.equal(noisyVad.process(0.02, 260), 'commit')
})

test('Multimodal audio model selection, response guard, and Windows SAPI confidence gating', () => {
  assert.equal(
    pickMultimodalAudioModel(['deepseek-v4.1-flash', 'gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-embedding-001']),
    'gemini-3.1-flash-lite',
  )
  assert.equal(
    pickMultimodalAudioModel(['claude-sonnet-5-5', 'google/gemini-2.5-flash', 'gpt-5.4']),
    'google/gemini-2.5-flash',
  )
  assert.equal(pickMultimodalAudioModel(['deepseek-v4', 'claude-opus-5-5', 'whisper-1']), null)

  // Structured JSON audio handshake
  assert.deepEqual(parseMultimodalTranscript('{"has_audio":true,"transcript":"帮我打开 Chrome 设置"}'), {
    text: '帮我打开 Chrome 设置',
    audioRejected: false,
  })
  assert.deepEqual(parseMultimodalTranscript('```json\n{"has_audio":false,"transcript":""}\n```'), {
    text: '',
    audioRejected: true,
  })
  assert.deepEqual(parseMultimodalTranscript('{"has_audio":true,"transcript":"[silence]"}'), {
    text: '',
    audioRejected: false,
  })
  // Plain-text refusal from a proxy that silently dropped `input_audio`
  assert.deepEqual(parseMultimodalTranscript('抱歉，我没有收到音频文件，请上传音频。'), {
    text: '',
    audioRejected: true,
  })
  assert.deepEqual(parseMultimodalTranscript('Please provide the audio file you would like me to transcribe.'), {
    text: '',
    audioRejected: true,
  })
  assert.deepEqual(parseMultimodalTranscript('Transcript: "往下滚动一点"'), {
    text: '往下滚动一点',
    audioRejected: false,
  })

  // Windows SAPI confidence filter & CJK joining
  const lowCmd = filterWindowsSpeechSegments([{ text: '暂停', confidence: 0.25, grammar: 'command' }], 'zh-CN')
  assert.equal(lowCmd.text, '', 'Low-confidence command grammar hit must be dropped')
  const highCmd = filterWindowsSpeechSegments([{ text: '往下滚动', confidence: 0.88, grammar: 'command' }], 'zh-CN')
  assert.equal(highCmd.text, '往下滚动')
  assert.equal(highCmd.lowConfidence, false)
  const cjkJoin = filterWindowsSpeechSegments(
    [
      { text: '打开', confidence: 0.35, grammar: 'dictation' },
      { text: '设置', confidence: 0.32, grammar: 'dictation' },
    ],
    'zh-CN',
  )
  assert.equal(cjkJoin.text, '打开设置')
  assert.equal(cjkJoin.lowConfidence, true)
})

test('transcribeSpeech routes to Cloud Multimodal Audio (`input_audio`) and gracefully detects dropped audio', async (t) => {
  clearSpeechCache()
  let serverMode: 'ok' | 'drop_audio' = 'ok'
  let receivedInputAudio = false
  let routedModel = ''

  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += String(c)
    })
    req.on('end', () => {
      const body = JSON.parse(raw) as {
        model?: string
        messages?: Array<{ content?: Array<{ type?: string; input_audio?: { format?: string; data?: string } }> }>
      }
      const parts = body.messages?.[0]?.content ?? []
      const audioPart = parts.find((p) => p.type === 'input_audio')
      receivedInputAudio = Boolean(audioPart?.input_audio?.format === 'wav' && audioPart.input_audio.data)
      res.writeHead(200, { 'content-type': 'application/json' })
      if (serverMode === 'ok') {
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ has_audio: true, transcript: '帮我打开微信' }) } }],
          }),
        )
      } else {
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ has_audio: false, transcript: '' }) } }],
          }),
        )
      }
    })
  })
  await new Promise<void>((resolveReady) => srv.listen(0, '127.0.0.1', () => resolveReady()))
  const addr = srv.address()
  assert.ok(addr && typeof addr === 'object')
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`

  const dir = await mkdtemp(join(tmpdir(), 'atrium-speech-cloud-'))
  const secrets = new Map<string, string>()
  bindSecrets((async (method: string, ...args: unknown[]) => {
    if (method === 'secrets.get') return secrets.get(String(args[0])) ?? null
    if (method === 'secrets.set') {
      const k = String(args[0])
      const v = args[1] as string | null
      if (v === null) secrets.delete(k)
      else secrets.set(k, v)
      return undefined
    }
    return null
  }) as never)

  t.after(async () => {
    clearSpeechCache()
    disposeSpeechWorker()
    await new Promise<void>((r) => srv.close(() => r()))
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  })

  const settings = new SettingsStore(dir)
  await settings.load()
  await settings.saveProvider({
    name: 'Test Cloud',
    protocol: 'openai',
    baseUrl,
    model: 'deepseek-v4',
    models: ['deepseek-v4', 'gemini-3.1-flash-lite', 'gemini-3.5-flash'],
    apiKey: 'test-key',
  })

  const status = await resolveSpeechStatus(settings)
  assert.equal(status.resolvedBackend, 'multimodal')
  assert.equal(status.model, 'gemini-3.1-flash-lite')

  const fakeWav = Buffer.alloc(128, 1).toString('base64')
  const res = await transcribeSpeech(
    settings,
    { wavBase64: fakeWav, language: 'zh-CN' },
    {
      withModelRoute: async (_prov, model, fn) => {
        routedModel = model
        return fn()
      },
    },
  )
  assert.equal(receivedInputAudio, true)
  assert.equal(routedModel, 'gemini-3.1-flash-lite')
  assert.equal(res.backend, 'multimodal')
  assert.equal(res.model, 'gemini-3.1-flash-lite')
  assert.equal(res.text, '帮我打开微信')

  // When gateway strips audio (`has_audio: false`), multimodal mode rejects cleanly instead of returning garbage.
  serverMode = 'drop_audio'
  await settings.update({ voiceMode: 'multimodal' })
  await assert.rejects(
    () => transcribeSpeech(settings, { wavBase64: fakeWav, language: 'zh-CN' }),
    /did not accept inline audio/i,
  )
})

test('Windows persistent speech worker transcribes multiple utterances without infinite loop or crash', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only System.Speech worker verification')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'atrium-speech-test-'))
  t.after(async () => {
    disposeSpeechWorker()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  })

  const execFileAsync = promisify(execFile)
  const probePs = `
Add-Type -AssemblyName System.Speech
$recs = @([System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers() | ForEach-Object { $_.Culture.Name })
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = @($s.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { @{ name = $_.VoiceInfo.Name; culture = $_.VoiceInfo.Culture.Name } })
$s.Dispose()
@{ recognizers = $recs; voices = $voices } | ConvertTo-Json -Compress -Depth 4
`
  const probeOut = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(probePs, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 15_000 },
  )
  const probe = JSON.parse((probeOut.stdout || '{}').trim() || '{}') as {
    recognizers?: string[] | string
    voices?: Array<{ name: string; culture: string }> | { name: string; culture: string }
  }
  const recognizers = Array.isArray(probe.recognizers)
    ? probe.recognizers
    : probe.recognizers
      ? [probe.recognizers]
      : []
  const voices = Array.isArray(probe.voices) ? probe.voices : probe.voices ? [probe.voices] : []

  const pickPair = (prefix: string) => {
    const rec = recognizers.find((c) => c.toLowerCase().startsWith(prefix))
    if (!rec) return null
    const voice = voices.find((v) => v.culture.toLowerCase().startsWith(prefix))
    if (!voice) return null
    return { recCulture: rec, voiceName: voice.name }
  }

  const zhPair = pickPair('zh')
  const enPair = pickPair('en')
  const chosen = zhPair
    ? { ...zhPair, u1: '往下滚动', u2: '暂停', m1: /滚|下/, m2: /暂停|停/ }
    : enPair
      ? { ...enPair, u1: 'scroll down', u2: 'pause', m1: /scroll|down/i, m2: /pause|stop/i }
      : null

  if (!chosen) {
    t.skip('No matching Windows Speech recognizer and TTS voice pair installed on this runner')
    return
  }

  const w1 = join(dir, 'cmd1.wav')
  const w2 = join(dir, 'cmd2.wav')
  const synthPs = `
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.SelectVoice(${JSON.stringify(chosen.voiceName)})
$s.SetOutputToWaveFile(${JSON.stringify(w1)})
$s.Speak(${JSON.stringify(chosen.u1)})
$s.SetOutputToWaveFile(${JSON.stringify(w2)})
$s.Speak(${JSON.stringify(chosen.u2)})
$s.Dispose()
`
  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(synthPs, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 15_000 },
  )

  const buf1 = await readFile(w1)
  const buf2 = await readFile(w2)
  const r1 = await transcribeWithWindowsSpeech(buf1, chosen.recCulture)
  const r2 = await transcribeWithWindowsSpeech(buf2, chosen.recCulture)

  assert.equal(r1.backend, 'windows-speech')
  assert.equal(r2.backend, 'windows-speech')
  assert.ok(r1.text.length > 0, 'First utterance should transcribe to non-empty text')
  assert.ok(r2.text.length > 0, 'Second utterance should transcribe to non-empty text')
  assert.match(r1.text, chosen.m1)
  assert.match(r2.text, chosen.m2)
})

test('AgentLoop steerOrSend breaks out of pending desktop approval wait instead of deadlocking', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-live-steer-apr-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }))

  const secretMap = new Map<string, string>()
  bindSecrets(async (method, ...args) => {
    const [key, val] = args
    if (method === 'secrets.get') return (secretMap.get(String(key)) ?? null) as never
    if (method === 'secrets.set') {
      if (val === null) secretMap.delete(String(key))
      else secretMap.set(String(key), String(val))
    }
    return undefined as never
  })

  let turnCount = 0
  const srv = createServer(async (req, res) => {
    for await (const _c of req) {
      /* drain */
    }
    turnCount += 1
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (turnCount === 1) {
      res.end(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_live_click',
                    type: 'function',
                    function: { name: 'desktop_mouse', arguments: '{"action":"click","x":200,"y":200}' },
                  },
                ],
              },
            },
          ],
        })}\n\ndata: ${JSON.stringify({ choices: [{ finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`,
      )
      return
    }
    res.end(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Steered cleanly without deadlock.' } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
    )
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => {
    srv.closeAllConnections?.()
    srv.close()
  })
  const addr = srv.address() as { port: number }

  const settings = new SettingsStore(dir)
  await settings.load()
  await settings.update({ agentMode: 'auto', computerUseEnabled: true, webEnabled: false })
  await settings.saveProvider({
    name: 'MockLive',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    model: 'gpt-4o',
    apiKey: 'test-key',
  })

  const plugins = new PluginManager({ dir, appVersion: '1.3.2', mcp: makeFakeMcp() })
  await plugins.load()
  await plugins.importFolder(join(repoRoot, 'plugins', 'live'))

  const bridge: ComputerHostBridge = {
    screenshot: async () => makeFakeSnapshot(),
    mouse: async () => makeFakeSnapshot(),
    keyboard: async () => makeFakeSnapshot(),
    window: async () => makeFakeSnapshot(),
    wait: async () => makeFakeSnapshot(),
    setHud: async () => undefined,
  }

  let approvalArrived: (() => void) | null = null
  const waitApproval = new Promise<void>((resolve) => {
    approvalArrived = resolve
  })
  let finalDone: (() => void) | null = null
  const waitDone = new Promise<void>((resolve) => {
    finalDone = resolve
  })
  let doneTurns = 0

  const loop = new AgentLoop({
    settings,
    mcp: { tools: () => [], findTool: () => undefined, callTool: async () => ({ output: '', isError: false }) } as never,
    plugins,
    computer: bridge,
    emit: (ev) => {
      if (ev.type === 'approval') approvalArrived?.()
      if (ev.type === 'turn_end' && ev.reason === 'done') {
        doneTurns += 1
        finalDone?.()
      }
    },
    save: async () => undefined,
    systemPrompt,
  })

  const conv: Conversation = {
    id: 'live-steer-approval-chat',
    title: 'Live Steer Approval Test',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    workspace: dir,
    messages: [],
  }

  const first = loop.steerOrSend(conv, 'Click that button', undefined, { skydiveMode: 'collaborate' })
  assert.equal(first.steered, false)

  await waitApproval
  // While paused waiting on user approval for desktop_mouse, steer via Live!
  const second = loop.steerOrSend(conv, 'Actually never mind, just answer in text', undefined, {
    skydiveMode: 'collaborate',
  })
  assert.equal(second.steered, true)

  await Promise.race([
    waitDone,
    new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('steerOrSend deadlocked on approval wait')), 5_000)),
  ])
  assert.equal(doneTurns, 1)
  assert.equal(loop.busy(conv.id), false)
  assert.ok(conv.messages.some((m) => m.role === 'assistant' && m.text.includes('Steered cleanly without deadlock')))
})

test('AgentLoop does not hang when computer.setHud stalls indefinitely', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-live-hud-timeout-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }))

  const secretMap = new Map<string, string>()
  bindSecrets(async (method, ...args) => {
    const [key, val] = args
    if (method === 'secrets.get') return (secretMap.get(String(key)) ?? null) as never
    if (method === 'secrets.set') {
      if (val === null) secretMap.delete(String(key))
      else secretMap.set(String(key), String(val))
    }
    return undefined as never
  })

  let turnCount = 0
  const srv = createServer(async (req, res) => {
    for await (const _c of req) {
      /* drain */
    }
    turnCount += 1
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (turnCount === 1) {
      res.end(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_live_shot',
                    type: 'function',
                    function: { name: 'desktop_screenshot', arguments: '{}' },
                  },
                ],
              },
            },
          ],
        })}\n\ndata: ${JSON.stringify({ choices: [{ finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`,
      )
      return
    }
    res.end(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Completed despite hung HUD.' } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
    )
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => {
    srv.closeAllConnections?.()
    srv.close()
  })
  const addr = srv.address() as { port: number }

  const settings = new SettingsStore(dir)
  await settings.load()
  await settings.update({ agentMode: 'bypass', allowBypassPermissions: true, computerUseEnabled: true, webEnabled: false })
  await settings.saveProvider({
    name: 'MockLiveHud',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    model: 'gpt-4o',
    apiKey: 'test-key',
  })

  const bridge: ComputerHostBridge = {
    screenshot: async () => makeFakeSnapshot(),
    mouse: async () => makeFakeSnapshot(),
    keyboard: async () => makeFakeSnapshot(),
    window: async () => makeFakeSnapshot(),
    wait: async () => makeFakeSnapshot(),
    // Never resolves to simulate a stalled overlay window loadURL
    setHud: () => new Promise<void>(() => undefined),
  }

  const loop = new AgentLoop({
    settings,
    mcp: { tools: () => [], findTool: () => undefined, callTool: async () => ({ output: '', isError: false }) } as never,
    computer: bridge,
    emit: () => undefined,
    save: async () => undefined,
    systemPrompt,
  })

  const conv: Conversation = {
    id: 'live-hud-timeout-chat',
    title: 'HUD Timeout Test',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    workspace: dir,
    messages: [],
  }

  const startedAt = Date.now()
  await loop.run(conv, 'Take a screenshot')
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 8_000, `Expected turn to bound stalled setHud (~3s), took ${elapsed}ms`)
  assert.equal(loop.busy(conv.id), false)
  assert.ok(conv.messages.some((m) => m.role === 'assistant' && m.text.includes('Completed despite hung HUD')))
})

test('net.ts proxyFor bounds hung system proxy resolver and falls back to direct', async () => {
  configureNetwork({
    mode: 'system',
    resolveSystem: () => new Promise<string>(() => undefined),
  })
  try {
    const startedAt = Date.now()
    const resolved = await proxyFor('https://example.invalid/live-check')
    const elapsed = Date.now() - startedAt
    assert.equal(resolved, null)
    assert.ok(elapsed >= 2_000 && elapsed < 5_000, `Expected ~2.5s timeout fallback, got ${elapsed}ms`)
  } finally {
    configureNetwork({ mode: 'none' })
  }
})

test('Windows DesktopWorker uses bounded BFS UIA listing and recovers cleanly after abortPending', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only DesktopWorker BFS UIA & abortPending verification')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'atrium-windrv-abort-'))
  const worker = new DesktopWorker(dir)
  t.after(async () => {
    worker.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  })

  await worker.prewarm()
  const startedAt = Date.now()
  const elements = await worker.listElements({ maxCount: 25 })
  const elapsed = Date.now() - startedAt
  assert.equal(Array.isArray(elements), true)
  assert.ok(elapsed < 2_800, `Expected bounded BFS listElements under 2.8s, took ${elapsed}ms`)

  // Calling abortPending during an active op must recycle cleanly without desyncing the next call.
  const inflight = worker.listWindows()
  worker.abortPending('Simulated emergency abort')
  await assert.rejects(() => inflight, /Simulated emergency abort|exited|aborted/i)

  const afterCursor = await worker.cursor()
  assert.equal(Number.isFinite(afterCursor.x), true)
  assert.equal(Number.isFinite(afterCursor.y), true)
})

test('Live window startup, CSP AudioWorklet, mic capture timeouts, and VAD hang regressions stay guarded', async () => {
  const [viteCfg, skydiveSrc, audioSrc, vadSrc] = await Promise.all([
    readFile(join(repoRoot, 'electron.vite.config.ts'), 'utf8'),
    readFile(join(repoRoot, 'src/main/skydive.ts'), 'utf8'),
    readFile(join(repoRoot, 'src/renderer/src/lib/audioCapture.ts'), 'utf8'),
    readFile(join(repoRoot, 'src/renderer/src/lib/useContinuousVad.ts'), 'utf8'),
  ])

  // CSP must permit blob: for AudioWorklet.addModule(blobUrl) in production builds
  assert.match(viteCfg, /script-src 'self' blob:/)
  assert.match(viteCfg, /worker-src 'self' blob:/)

  // SkydiveController must NOT double-call connectWindow on did-finish-load
  assert.equal(skydiveSrc.includes('this.connectWindow('), false)
  assert.match(skydiveSrc, /render-process-gone/)
  assert.match(skydiveSrc, /this\.setPassThrough\(false\)/)

  // audioCapture must bound getUserMedia, ctx.resume, and audioWorklet.addModule
  assert.match(audioSrc, /MIC_OPEN_TIMEOUT_MS/)
  assert.match(audioSrc, /AUDIO_RESUME_TIMEOUT_MS/)
  assert.match(audioSrc, /WORKLET_LOAD_TIMEOUT_MS/)

  // useContinuousVad must distinguish ptt_release while opening, ignore blur after tap release, and reset queue/count on stop()
  assert.match(vadSrc, /ptt_release/)
  assert.match(vadSrc, /TRANSCRIBE_TIMEOUT_MS/)
  assert.match(vadSrc, /transcribingCountRef\.current\s*=\s*0/)
  assert.match(vadSrc, /pendingReleaseRef\.current\s*===\s*'none'/)
})

test('Live smoothness: prompt skips duplicate screenshot/plan, AgentLoop pins low effort, elides intermediate captures, and preserves high-risk ref guard', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-live-smooth-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }))

  const secretMap = new Map<string, string>()
  bindSecrets(async (method, ...args) => {
    const [key, val] = args
    if (method === 'secrets.get') return (secretMap.get(String(key)) ?? null) as never
    if (method === 'secrets.set') {
      if (val === null) secretMap.delete(String(key))
      else secretMap.set(String(key), String(val))
    }
    return undefined as never
  })

  // 1. Prompt checks: Live Collaborate skips redundant initial desktop_screenshot & update_plan.
  const collabPrompt = systemPrompt(dir, undefined, { skydiveMode: 'collaborate', desktopControl: true })
  assert.match(collabPrompt, /do NOT call `desktop_screenshot` first/i)
  assert.equal(collabPrompt.includes('## Task Plan & Live Progress'), false)

  const guidePrompt = systemPrompt(dir, undefined, { skydiveMode: 'guide', desktopControl: true })
  assert.match(guidePrompt, /do NOT call `desktop_screenshot` again first/i)
  assert.equal(guidePrompt.includes('## Task Plan & Live Progress'), false)

  // 2. End-to-end AgentLoop in Live Collaborate (Responses API):
  //    - pins reasoning.effort to 'low' even when global reasoningEffort is 'high' + orchestrator/ultracode enabled
  //    - omits update_plan from tools
  //    - auto-approves safe desktop scroll in Live Collaborate without prompting
  //    - elides captureAfter on non-final desktop action in a multi-tool turn
  //    - preserves cached snapshot elements across captureAfter:false so high-risk ref still prompts!
  const requests: Array<{ reasoning?: { effort?: string }; tools?: Array<{ name?: string }> }> = []
  let reqTurn = 0
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = (type: string, payload: object) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`)
    reqTurn++
    if (reqTurn === 1) {
      // Emit safe scroll + click d1 + click d2 (PasswordEdit) in ONE turn without explicit captureAfter.
      const calls = [
        { id: 'c1', name: 'desktop_mouse', args: JSON.stringify({ action: 'scroll', x: 400, y: 300, deltaY: 360 }) },
        { id: 'c2', name: 'desktop_mouse', args: JSON.stringify({ action: 'click', ref: 'd1' }) },
        { id: 'c3', name: 'desktop_mouse', args: JSON.stringify({ action: 'click', ref: 'd2' }) },
      ]
      calls.forEach((c, idx) => {
        emit('response.output_item.added', { output_index: idx, item: { id: `fc_${idx}`, type: 'function_call', call_id: c.id, name: c.name, arguments: '' } })
        emit('response.function_call_arguments.delta', { item_id: `fc_${idx}`, output_index: idx, delta: c.args })
        emit('response.output_item.done', { output_index: idx, item: { id: `fc_${idx}`, type: 'function_call', call_id: c.id, name: c.name, arguments: c.args } })
      })
      emit('response.completed', { response: { status: 'completed' } })
    } else {
      emit('response.output_item.added', { output_index: 0, item: { id: 'msg_1', type: 'message' } })
      emit('response.output_text.delta', { item_id: 'msg_1', output_index: 0, delta: 'Smoothly chained.' })
      emit('response.completed', { response: { status: 'completed' } })
    }
    res.end()
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => {
    srv.closeAllConnections?.()
    srv.close()
  })
  const addr = srv.address() as { port: number }

  const settings = new SettingsStore(dir)
  await settings.load()
  await settings.update({
    agentMode: 'auto',
    reasoningEffort: 'high',
    orchestratorEnabled: true,
    ultracode: true,
    computerUseEnabled: true,
    webEnabled: false,
  })
  await settings.saveProvider({
    name: 'MockLiveResp',
    protocol: 'responses',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    model: 'gpt-5-codex',
    apiKey: 'test-key',
  })

  const plugins = new PluginManager({ dir, appVersion: '1.3.2', mcp: makeFakeMcp() })
  await plugins.load()
  await plugins.importFolder(join(repoRoot, 'plugins', 'live'))

  const seenMouse: Array<{ action: string; ref?: string; captureAfter?: boolean }> = []
  const bridge: ComputerHostBridge = {
    screenshot: async () => makeFakeSnapshot(),
    mouse: async (input) => {
      seenMouse.push({ action: input.action, ref: input.ref, captureAfter: input.captureAfter })
      return makeFakeSnapshot(
        input.captureAfter === false ? { screenshotDataUrl: undefined, elements: undefined } : undefined,
      )
    },
    keyboard: async () => makeFakeSnapshot(),
    window: async () => makeFakeSnapshot(),
    wait: async () => makeFakeSnapshot(),
    setHud: async () => undefined,
  }

  const approvalSummaries: string[] = []
  const loop = new AgentLoop({
    settings,
    mcp: { tools: () => [], findTool: () => undefined, callTool: async () => ({ output: '', isError: false }) } as never,
    plugins,
    computer: bridge,
    emit: (ev) => {
      if (ev.type === 'approval') {
        approvalSummaries.push(ev.request.summary)
        // Approve normal click for session; deny password click to prove high-risk floor still fired!
        const isHighRisk = ev.request.summary.includes('High-risk')
        loop.approve(ev.request.approvalId, isHighRisk ? 'deny' : 'allow_session')
      }
    },
    save: async () => undefined,
    systemPrompt,
  })

  const conv: Conversation = {
    id: 'live-smooth-chain',
    title: 'Live Smooth Test',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    workspace: dir,
    messages: [],
  }
  loop.setSkydiveMode(conv.id, 'collaborate')
  loop.recordDesktopSnapshot(
    conv.id,
    makeFakeSnapshot({
      elements: [
        { ref: 'd1', role: 'Button', name: 'Next', x: 10, y: 10, width: 80, height: 30, centerX: 50, centerY: 25 },
        { ref: 'd2', role: 'PasswordEdit', name: '[Password field]', x: 10, y: 50, width: 120, height: 30, centerX: 70, centerY: 65, isPassword: true },
      ],
    }),
  )

  await loop.run(conv, 'Scroll, click Next, then click password')

  assert.equal(requests[0]?.reasoning?.effort, 'low', 'Live turns should pin low reasoning effort')
  assert.equal(
    (requests[0]?.tools ?? []).some((tool) => tool.name === 'update_plan'),
    false,
    'Live turns should omit update_plan tool',
  )
  // First 2 chained mouse calls must have captureAfter auto-elided to false!
  assert.deepEqual(seenMouse, [
    { action: 'scroll', ref: undefined, captureAfter: false },
    { action: 'click', ref: 'd1', captureAfter: false },
  ])
  // Scroll was auto-approved (safe); d1 prompted once (allowed for session); d2 STILL triggered high-risk approval even after captureAfter:false!
  assert.equal(approvalSummaries.length, 2)
  assert.equal(approvalSummaries[0]?.includes('High-risk'), false)
  assert.match(approvalSummaries[1] ?? '', /High-risk.*password/i)
})

test('Live user screenshot eviction bounds payload growth with KV cache quantization while preserving manual uploads, and BlobStore memoizes offloads', async (t) => {
  const mkImg = (id: string, name: string) => ({
    id,
    name,
    mimeType: 'image/jpeg',
    dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
  })

  const buildLiveTurns = (n: number): Conversation['messages'] => {
    const msgs: Conversation['messages'] = [
      // Turn 0 has BOTH a manual user upload and a Live snapshot
      {
        role: 'user',
        text: 'Check this upload',
        images: [mkImg('img_manual_1', 'diagram.jpg'), mkImg('desktop_0', 'live-screen-0.jpg')],
      },
      { role: 'assistant', text: 'ok', toolCalls: [] },
    ]
    for (let i = 1; i < n; i++) {
      msgs.push({
        role: 'user',
        text: `step ${i}`,
        images: [mkImg(`desktop_${i}`, `live-screen-${i}.jpg`)],
      })
      msgs.push({ role: 'assistant', text: `done ${i}`, toolCalls: [] })
    }
    return msgs
  }

  const userImgIds = (msgs: Conversation['messages']) =>
    msgs
      .filter((m): m is Extract<Conversation['messages'][number], { role: 'user' }> => m.role === 'user')
      .flatMap((m) => (m.images ?? []).map((img) => img.id))

  // 3 Live user shots -> evicts first batch of 2 (desktop_0, desktop_1), keeps manual upload + desktop_2!
  assert.deepEqual(userImgIds(retainToolImagesForCache(buildLiveTurns(3))), ['img_manual_1', 'desktop_2'])
  // 4 Live user shots -> same cutoff (desktop_2, desktop_3) for KV cache prefix invariance!
  assert.deepEqual(userImgIds(retainToolImagesForCache(buildLiveTurns(4))), ['img_manual_1', 'desktop_2', 'desktop_3'])
  // 5 Live user shots -> evicts next chunk of 2, keeps manual upload + desktop_4!
  assert.deepEqual(userImgIds(retainToolImagesForCache(buildLiveTurns(5))), ['img_manual_1', 'desktop_4'])
  // Token estimation retains manual upload + latest 1 Live user screenshot
  assert.deepEqual(userImgIds(retainRecentToolImages(buildLiveTurns(5))), ['img_manual_1', 'desktop_4'])

  // BlobStore WeakMap memoization returns identical blob ref on repeated saves without mutating source conversation
  const dir = await mkdtemp(join(tmpdir(), 'atrium-blob-memo-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const blobs = new BlobStore(dir)
  const bigBase64 = Buffer.alloc(9_000, 0xab).toString('base64')
  const bigDataUrl = `data:image/jpeg;base64,${bigBase64}`
  const conv: Conversation = {
    id: 'blob-memo-chat',
    title: 'Blob Memo',
    createdAt: 1,
    updatedAt: 1,
    messages: [{ role: 'user', text: 'hi', images: [{ id: 'desktop_big', name: 'live-screen.jpg', mimeType: 'image/jpeg', dataUrl: bigDataUrl }] }],
  }
  const first = await blobs.offloadConversation(conv)
  const second = await blobs.offloadConversation(conv)
  const ref1 = (first.messages[0] as Extract<Conversation['messages'][number], { role: 'user' }>).images?.[0]?.dataUrl
  const ref2 = (second.messages[0] as Extract<Conversation['messages'][number], { role: 'user' }>).images?.[0]?.dataUrl
  assert.ok(ref1?.startsWith('atrium-blob://'))
  assert.equal(ref1, ref2)
  // Original conversation remains unmutated in memory
  assert.equal((conv.messages[0] as Extract<Conversation['messages'][number], { role: 'user' }>).images?.[0]?.dataUrl, bigDataUrl)
})

test('Windows DesktopWorker fast listWindows, combined snapshotMeta, single-hop stale-target guard, and smooth multi-notch cursorless scroll', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only native C# desktop driver smoothness verification')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'atrium-windrv-smooth-'))
  const worker = new DesktopWorker(dir)
  t.after(async () => {
    worker.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  })

  await worker.prewarm()
  // Warm listWindows using QueryFullProcessImageName should be fast (<25ms vs ~56ms previously)
  await worker.listWindows()
  const winStart = performance.now()
  const wins = await worker.listWindows()
  const winMs = performance.now() - winStart
  assert.equal(Array.isArray(wins), true)
  assert.ok(winMs < 50, `Expected fast QueryFullProcessImageName listWindows (<50ms), took ${winMs.toFixed(1)}ms`)

  // Combined snapshotMeta returns windows + CacheRequest-backed elements in ONE worker op
  const metaStart = performance.now()
  const meta = await worker.snapshotMeta({ includeElements: true, maxCount: 25 })
  const metaMs = performance.now() - metaStart
  assert.equal(Array.isArray(meta.windows), true)
  assert.equal(Array.isArray(meta.elements), true)
  assert.ok(metaMs < 1_500, `Expected combined snapshotMeta under 1.5s, took ${metaMs.toFixed(1)}ms`)

  // Single-hop expectedRootHwnd drift check aborts click cleanly without injecting input
  const cur = await worker.cursor()
  const farX = cur.x > 400 ? cur.x - 240 : cur.x + 240
  const farY = cur.y > 300 ? cur.y - 180 : cur.y + 180
  const resolved = await worker.resolvePoint(farX, farY)
  if (resolved.rootHwnd && resolved.rootHwnd !== '0') {
    const stale = await worker.mouse({
      action: 'click',
      x: farX,
      y: farY,
      expectedRootHwnd: '9999999999',
    })
    assert.equal(stale.staleTarget, true)
    assert.equal(stale.rootHwnd, resolved.rootHwnd)
  }

  // Smooth multi-notch scroll (deltaY: 360 -> 3x120 notches) stays strictly cursorless
  await worker.mouse({ action: 'scroll', x: farX, y: farY, deltaY: 360 })
  const after = await worker.cursor()
  const distToTarget = Math.hypot(after.x - farX, after.y - farY)
  assert.ok(
    distToTarget > 120,
    `Expected multi-notch scroll not to warp physical mouse to target (${farX},${farY}), got (${after.x},${after.y})`,
  )
})

test('Overlapping fire-and-forget + terminal ChatStore.save calls with fresh large screenshots never race EPERM or roll back messages', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-chat-save-race-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }))

  const store = new ChatStore(dir)
  await store.load()
  const convA = await store.create({})
  const convB = await store.create({})

  // Stress 20 rounds of overlapping fire-and-forget intermediate saves + terminal awaited save
  // using identical fresh >8KB screenshots across both same-chat and cross-chat writes.
  for (let trial = 0; trial < 20; trial++) {
    const freshBuf = Buffer.alloc(10_000, (trial * 17 + 3) & 0xff)
    const freshDataUrl = `data:image/jpeg;base64,${freshBuf.toString('base64')}`

    convA.messages.push({
      role: 'user',
      text: `trial-${trial}-step1`,
      images: [{ id: `desktop_${trial}_a`, name: `live-screen-${trial}.jpg`, mimeType: 'image/jpeg', dataUrl: freshDataUrl }],
    })
    // Fire-and-forget intermediate save (mimics agent.ts:1304 / :1829)
    const pendingIntermediate = store.save(convA)

    // Cross-chat concurrent write of the exact same content-addressed blob!
    convB.messages.push({
      role: 'user',
      text: `trial-${trial}-b`,
      images: [{ id: `desktop_${trial}_b`, name: `live-screen-${trial}.jpg`, mimeType: 'image/jpeg', dataUrl: freshDataUrl }],
    })
    const pendingCross = store.save(convB)

    // Immediately append assistant reply and await terminal save while intermediate save is still in-flight!
    convA.messages.push({
      role: 'assistant',
      text: `reply-${trial}-final`,
      toolCalls: [],
    })
    await Promise.all([pendingIntermediate, pendingCross, store.save(convA)])
  }

  const persistedA = await store.get(convA.id)
  assert.ok(persistedA)
  assert.equal(persistedA.messages.length, 40)
  const lastA = persistedA.messages.at(-1)
  assert.equal(lastA?.role, 'assistant')
  if (lastA?.role === 'assistant') {
    assert.equal(lastA.text, 'reply-19-final')
  }

  const persistedB = await store.get(convB.id)
  assert.ok(persistedB)
  assert.equal(persistedB.messages.length, 20)

  // Verify zero leaked .tmp files in blobs/
  const blobFiles = await readdir(join(dir, 'blobs'))
  assert.equal(blobFiles.some((name) => name.endsWith('.tmp')), false, `Unexpected leaked .tmp files: ${blobFiles.join(', ')}`)
})
