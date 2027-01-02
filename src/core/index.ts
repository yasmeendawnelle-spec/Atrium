// The core process, started by main with Electron's utilityProcess.fork().
// It has no window and no access to the OS key store. It talks to main over
// `process.parentPort` and to the renderer over a MessagePort that main hands
// it in the first message.
import { join } from 'node:path'
import { RpcPeer, errorText, type Handler } from '../shared/rpc.ts'
import type { CoreEvent, CoreMethods } from '../shared/ipc.ts'
import { derivePlanFromMessages } from '../shared/plan.ts'
import { resolveConversationTarget } from '../shared/orchestrator.ts'
import { DEFAULT_SKYDIVE_SHORTCUT, inferAppLiveHints, parseInstantLiveCommand } from '../shared/skydive.ts'
import type { DocumentAttachment, FileAttachment, ImageAttachment, ProviderConfig, ProviderDraft } from '../shared/types.ts'
import { bindSecrets, type HostCall } from './secrets.ts'
import { RelayPulseAccountManager } from './account.ts'
import { systemPrompt } from './prompt.ts'
import { bindMessageLocale, tr } from './locale.ts'
import { configureNetwork } from './net.ts'
import { providerNotFoundMessage, SettingsStore } from './settings.ts'
import { createCoreEventCoalescer } from './streamCoalescer.ts'
import { McpManager } from './mcp/manager.ts'
import { parseConfigText } from './mcp/parse.ts'
import { PluginManager } from './plugins.ts'
import { importGithub, MarketHub, searchRegistry } from './market.ts'
import { newId } from './store.ts'
import { ChatStore } from './chats.ts'
import { discoverExternalSessions, importExternalSessions } from './sessionImport.ts'
import { AgentLoop } from './agent.ts'
import { AutomationManager, previewCronRuns } from './automations.ts'
import { KnowledgeBaseManager } from './knowledge.ts'
import { MemoryStore } from './memory.ts'
import { detectRuntimes } from './runtimes.ts'
import { prewarmPtyHelper } from './pty.ts'
import { detectSandboxCapabilities } from './sandbox.ts'
import { analyzeContextBudget } from './diagnostics.ts'
import { inspectWorkspaceHooks } from './hooks.ts'
import {
  clearSpeechCache,
  disposeSpeechWorker,
  hasSpeechApiKey,
  resolveSpeechStatus,
  saveSpeechApiKey,
  transcribeSpeech,
} from './speech.ts'
import { TerminalManager } from './terminal.ts'
import {
  evaluateCommandPolicy,
  evaluateFileReadPolicy,
  evaluateFileWritePolicy,
  inspectWorkspacePolicy,
  saveWorkspacePolicy,
} from './policy.ts'
import { PreviewServerManager } from './preview.ts'
import { WorktreeFleetManager } from './fleet.ts'
import { PlatformManager } from './platform/manager.ts'
import type { BrowserHostBridge } from './tools/browser_tools.ts'
import {
  formatDesktopSnapshotText,
  toDesktopImageAttachment,
  type ComputerHostBridge,
} from './tools/computer_tools.ts'
import { bindPluginFeatureChecker, chat, endpointFor, fetchProviderModels, testConnection } from './providers/index.ts'
import { CheckpointStore } from './tools/changes.ts'
import { CustomAgentsManager } from './tools/customAgents.ts'
import { invalidateWorkspaceFilesCache, listWorkspaceFiles, readWorkspacePreview, saveArtifactFile } from './tools/files.ts'
import { runWebTool } from './tools/web.ts'
import { closeAllRemoteConnections, connectRemoteWorkspace } from './remoteClient.ts'
import { ArtifactAppManager } from './artifactApps.ts'
import { IdeBridgeManager, installIdeCompanionExtension } from './ideBridge.ts'
import { runAiCodeReview } from './review.ts'
import {
  buildGitHubPrUrl,
  checkoutGitBranch,
  commitGitChanges,
  createGitHubPr,
  createGitWorktree,
  fetchGitHubIssues,
  getGitAheadBehind,
  getGitChanges,
  getGitHubPrStatus,
  getGitRepoStatus,
  isLinkedWorktree,
  listGitBranches,
  postGitHubPrReview,
  pushGitBranch,
  removeGitWorktree,
  revertGitHunk,
  stageGitFiles,
  stageGitHunk,
} from './tools/git.ts'
import { SkillsManager } from './tools/skills.ts'

// Minimal shapes of Electron's ParentPort and MessagePortMain, so the core
// does not need to import Electron's types.
interface PortEvent {
  data: unknown
  ports: MainPort[]
}
interface MainPort {
  on(event: 'message', listener: (e: PortEvent) => void): void
  on(event: 'close', listener: () => void): void
  postMessage(message: unknown): void
  start(): void
}
interface ParentPort {
  on(event: 'message', listener: (e: PortEvent) => void): void
  postMessage(message: unknown): void
}

interface StartMessage {
  kind: 'start'
  dir: string
  /** Electron's app.getLocale(); messages for the 'system' locale follow it. */
  systemLocale?: string
  /** Electron's app.getVersion(); used for plugin app-version compatibility checks. */
  appVersion?: string
}

export { systemPrompt }

async function main(): Promise<void> {
  const host = (process as unknown as { parentPort?: ParentPort }).parentPort
  if (!host) throw new Error('The core process must be started with utilityProcess.fork().')

  const hostPeer = new RpcPeer(host)
  const callHost: HostCall = (method, ...args) => hostPeer.call(method, ...args)
  bindSecrets(callHost)

  // Main sends {kind:'start'} once, then {kind:'attach'} with a port for each
  // window (again after a reload), and {kind:'shutdown'} when the app quits.
  let resolveStart: (msg: StartMessage) => void = () => undefined
  const started = new Promise<StartMessage>((resolve) => (resolveStart = resolve))
  const waitingPorts: MainPort[] = []
  let attach: ((port: MainPort) => void) | null = null
  let shutdown: () => void = () => process.exit(0)
  let emergencyStop: () => void = () => undefined
  host.on('message', (e) => {
    const msg = e.data as { kind?: string }
    if (msg?.kind === 'start') resolveStart(msg as StartMessage)
    else if (msg?.kind === 'attach' && e.ports[0]) {
      if (attach) attach(e.ports[0])
      else waitingPorts.push(e.ports[0])
    } else if (msg?.kind === 'shutdown') shutdown()
    else if (msg?.kind === 'emergency_stop') emergencyStop()
    else void hostPeer.receive(e.data)
  })
  const start = await started

  const dir = start.dir
  const settings = new SettingsStore(dir)
  await settings.load()
  bindMessageLocale({ preference: () => settings.get().locale, systemLocale: start.systemLocale })
  const resolveConfiguredBrowserMode = (cfg: ReturnType<SettingsStore['get']>) => {
    if (cfg.browserMode === 'edge' || cfg.browserMode === 'google') return cfg.browserMode
    if (cfg.locale === 'zh') return 'edge'
    if (cfg.locale === 'en') return 'google'
    return undefined
  }
  const initialBrowserMode = resolveConfiguredBrowserMode(settings.get())
  if (initialBrowserMode) {
    void callHost('browser.setMode', initialBrowserMode).catch(() => undefined)
  }
  configureNetwork({
    mode: settings.get().proxyMode,
    url: settings.get().proxyUrl,
    resolveSystem: (url) => callHost('net.resolveProxy', url),
  })
  const dataDir = join(dir, 'data')
  const chats = new ChatStore(dataDir)
  await chats.load()
  const checkpoints = new CheckpointStore(dataDir)

  const windows = new Set<RpcPeer>()
  const sendToWindows = (event: CoreEvent) => {
    for (const peer of windows) peer.emit(event.channel, event.payload)
  }
  const coalescer = createCoreEventCoalescer(sendToWindows, 16)
  const emit = (event: CoreEvent) => {
    coalescer.emit(event)
  }

  const mcp = new McpManager(
    dir,
    (status) => emit({ channel: 'mcp', payload: status }),
    (url) => callHost('app.openExternal', url),
  )
  const account = new RelayPulseAccountManager({
    dir,
    settings,
    openExternal: (url) => callHost('app.openExternal', url),
    focusApp: () => callHost('app.focusMain'),
    onChange: (payload) => {
      emit({ channel: 'account', payload })
      emit({ channel: 'providers', payload: settings.listProviders() })
      emit({ channel: 'settings', payload: settings.get() })
    },
  })
  await account.load()
  const requireAccount = () => {
    if (!account.isConnected()) {
      throw new Error(
        tr(
          '请先登录 Atrium 账号后再使用（登录后也可在设置中配置自带 API Key / Ollama）',
          'Sign in to your Atrium account first. After that you can also add your own API key or Ollama in Settings.',
        ),
      )
    }
  }
  const terminal = new TerminalManager({
    emit: (payload) => emit({ channel: 'terminal', payload }),
    getDefaultWorkspace: () => settings.get().workspace,
    dataDir,
  })
  const previews = new PreviewServerManager({
    onChange: (payload) => emit({ channel: 'preview', payload }),
  })
  void prewarmPtyHelper(dataDir).catch(() => undefined)
  const memory = new MemoryStore(dir, (items) => emit({ channel: 'memory', payload: items }))
  const knowledge = new KnowledgeBaseManager(dataDir, (stats) => emit({ channel: 'knowledge', payload: stats }))
  const browserBridge: BrowserHostBridge = {
    open: async (url, conversationId) => {
      const snap = await callHost('browser.open', url, conversationId)
      emit({ channel: 'browser', payload: snap })
      return snap
    },
    action: async (action, conversationId) => {
      const resolvedCid = conversationId ?? action.conversationId
      const snap = await callHost('browser.action', action, resolvedCid)
      emit({ channel: 'browser', payload: snap })
      return snap
    },
    capture: async (conversationId) => {
      const snap = await callHost('browser.capture', conversationId)
      emit({ channel: 'browser', payload: snap })
      return snap
    },
    evalScript: (script, conversationId) => callHost('browser.eval', script, conversationId),
    state: (conversationId) => callHost('browser.state', conversationId),
  }
  const computerBridge: ComputerHostBridge = {
    screenshot: (opts) => callHost('computer.screenshot', opts),
    mouse: (input) => callHost('computer.mouse', input),
    keyboard: (input) => callHost('computer.keyboard', input),
    window: (input) => callHost('computer.window', input),
    wait: (opts) => callHost('computer.wait', opts),
    annotate: (input) => callHost('computer.annotate', input),
    batch: (input) => callHost('computer.batch', input),
    resume: () => callHost('computer.resume'),
    setAutoPauseOnMouse: (enabled) => callHost('computer.setAutoPauseOnMouse', enabled),
    setHud: (state) => callHost('computer.setHud', state),
    prewarm: () => callHost('computer.prewarm'),
    abort: () => callHost('computer.abort'),
  }
  const initSettings = settings.get()
  if (
    initSettings.computerUseEnabled !== false &&
    (initSettings.desktopControlEnabled === true || initSettings.computerUseMode === 'desktop')
  ) {
    void computerBridge.prewarm?.().catch(() => undefined)
  }
  const plugins = new PluginManager({
    dir,
    appVersion: start.appVersion,
    mcp,
    getDisabledSkills: () => settings.get().disabledSkills ?? [],
    setDisabledSkills: (disabledSkills) => {
      void settings.update({ disabledSkills })
    },
  })
  account.setFeatureChecker((feature) => plugins.hasFeature(feature))
  bindPluginFeatureChecker((feature) => plugins.hasFeature(feature))
  const marketHub = new MarketHub({
    appVersion: start.appVersion,
    getAuthToken: () => account.getSessionToken(),
    getAccountState: () => account.getState(),
    getWorkspace: () => settings.get().workspace,
    plugins,
  })
  const skills = new SkillsManager({
    appDir: dir,
    getDisabled: () => settings.get().disabledSkills ?? [],
    setDisabled: (disabledSkills) => {
      void settings.update({ disabledSkills })
    },
    getPluginSources: () => plugins.activeSkillSources(),
  })
  const customAgents = new CustomAgentsManager({
    appDir: dir,
    getDisabled: () => settings.get().disabledAgents ?? [],
    setDisabled: (disabledAgents) => {
      void settings.update({ disabledAgents })
    },
    getPluginSources: () => plugins.activeAgentSources(),
  })

  let dispatchIdeAction: (
    req: Parameters<NonNullable<ConstructorParameters<typeof IdeBridgeManager>[0]['onAction']>>[0],
    formattedPrompt: string,
  ) => Promise<{ ok: boolean; conversationId?: string; autoSent?: boolean }> = async () => ({ ok: true })

  const ideBridge = new IdeBridgeManager({
    getAutoInclude: () => settings.get().ideAutoIncludeContext === true,
    setAutoInclude: async (enabled) => {
      await settings.update({ ideAutoIncludeContext: enabled })
    },
    getDefaultWorkspace: () => settings.get().workspace,
    onChange: (status) => emit({ channel: 'ide', payload: status }),
    onAction: (req, formattedPrompt) => dispatchIdeAction(req, formattedPrompt),
  })

  const activeKeepAwakeRuns = new Set<string>()
  const pendingApprovalsByChat = new Map<string, Set<string>>()
  const turnStartAt = new Map<string, number>()
  let errorTaskbarTimer: ReturnType<typeof setTimeout> | null = null
  let lastInstantScroll: { deltaX: number; deltaY: number; at: number } | null = null

  const emitProviders = () => emit({ channel: 'providers', payload: settings.listProviders() })
  const emitSettings = () => emit({ channel: 'settings', payload: settings.get() })

  const syncDesktopPrefs = () => {
    const cfg = settings.get()
    void callHost('app.syncDesktopPrefs', {
      runInBackground: Boolean(cfg.runInBackground),
      showTrayIcon: Boolean(cfg.showTrayIcon),
      openAtLogin: Boolean(cfg.openAtLogin),
      startMinimized: Boolean(cfg.startMinimized),
      locale: cfg.locale,
      quickEntryShortcut: cfg.quickEntryShortcut ?? 'Alt+Space',
    }).catch(() => undefined)
  }

  const syncSkydiveConfig = async () => {
    const cfg = settings.get()
    const enabled = plugins.hasFeature('live')
    const st = await callHost('skydive.syncConfig', {
      enabled,
      shortcut: cfg.skydiveShortcut ?? DEFAULT_SKYDIVE_SHORTCUT,
      mode: cfg.skydiveMode === 'guide' ? 'guide' : 'collaborate',
      autoPauseOnMouse: cfg.skydiveAutoPauseOnMouse !== false,
    }).catch(() => null)
    if (st) {
      emit({ channel: 'skydive', payload: st })
      if (enabled) void computerBridge.prewarm?.().catch(() => undefined)
    }
    return st
  }

  const syncKeepAwake = () => {
    const active = activeKeepAwakeRuns.size > 0 && settings.get().keepAwakeWhileRunning !== false
    void callHost('app.setKeepAwake', active).catch(() => undefined)
  }

  const totalPendingApprovals = () => {
    let total = 0
    for (const set of pendingApprovalsByChat.values()) total += set.size
    return total
  }

  const syncTaskbarState = (errorPulse = false) => {
    if (errorTaskbarTimer) {
      clearTimeout(errorTaskbarTimer)
      errorTaskbarTimer = null
    }
    const pendingCount = totalPendingApprovals()
    if (pendingCount > 0) {
      void callHost('app.setTaskbarState', { mode: 'approval', badgeCount: pendingCount }).catch(() => undefined)
      return
    }
    if (errorPulse) {
      void callHost('app.setTaskbarState', { mode: 'error', badgeCount: 0 }).catch(() => undefined)
      errorTaskbarTimer = setTimeout(() => {
        errorTaskbarTimer = null
        syncTaskbarState(false)
      }, 6000)
      return
    }
    if (activeKeepAwakeRuns.size > 0) {
      void callHost('app.setTaskbarState', { mode: 'busy', badgeCount: 0 }).catch(() => undefined)
      return
    }
    void callHost('app.setTaskbarState', { mode: 'none', badgeCount: 0 }).catch(() => undefined)
  }

  const trackAgentLifecycle = (payload: Parameters<typeof emit>[0]['payload']) => {
    if (!payload || typeof payload !== 'object' || !('type' in payload)) return
    if (payload.type === 'approval') {
      const req = payload.request
      let set = pendingApprovalsByChat.get(req.conversationId)
      if (!set) {
        set = new Set()
        pendingApprovalsByChat.set(req.conversationId, set)
      }
      set.add(req.toolCallId)
      syncTaskbarState()
      if (settings.get().notifyOnTurnComplete !== false) {
        const meta = chats.list().find((c) => c.id === req.conversationId)
        const chatLabel = meta?.title?.trim() || 'Atrium'
        void callHost('app.notify', {
          title: `${chatLabel} · Approval needed`,
          body: req.summary.slice(0, 140),
          conversationId: req.conversationId,
          onlyWhenUnfocused: true,
          attention: 'approval',
        }).catch(() => undefined)
      }
      return
    }
    if (!('conversationId' in payload)) return
    const ev = payload as { type: string; conversationId: string; toolCallId?: string; status?: string; reason?: string }
    if (ev.type === 'tool_status' && ev.toolCallId && ev.status !== 'awaiting_approval') {
      const set = pendingApprovalsByChat.get(ev.conversationId)
      if (set?.delete(ev.toolCallId)) {
        if (set.size === 0) pendingApprovalsByChat.delete(ev.conversationId)
        syncTaskbarState()
      }
      return
    }
    if (ev.type === 'turn_start') {
      turnStartAt.set(ev.conversationId, Date.now())
      activeKeepAwakeRuns.add(ev.conversationId)
      syncKeepAwake()
      syncTaskbarState()
    } else if (ev.type === 'turn_end') {
      const started = turnStartAt.get(ev.conversationId)
      turnStartAt.delete(ev.conversationId)
      const elapsedMs = started ? Date.now() - started : 0
      pendingApprovalsByChat.delete(ev.conversationId)
      if (activeKeepAwakeRuns.delete(ev.conversationId)) syncKeepAwake()
      syncTaskbarState(ev.reason === 'error')
      if (settings.get().notifyOnTurnComplete !== false) {
        const meta = chats.list().find((c) => c.id === ev.conversationId)
        const chatLabel = meta?.title?.trim() || 'Atrium'
        if (ev.reason === 'error') {
          void callHost('app.notify', {
            title: `${chatLabel} · Turn failed`,
            body: 'The active response encountered an error. Click to inspect and retry.',
            conversationId: ev.conversationId,
            onlyWhenUnfocused: true,
            attention: 'error',
          }).catch(() => undefined)
        } else if (ev.reason === 'truncated' || ev.reason === 'max_rounds') {
          void callHost('app.notify', {
            title: `${chatLabel} · Needs attention`,
            body: ev.reason === 'max_rounds' ? 'Reached the maximum tool rounds limit.' : 'Response was truncated and can be continued.',
            conversationId: ev.conversationId,
            onlyWhenUnfocused: true,
            attention: 'info',
          }).catch(() => undefined)
        } else if (ev.reason === 'done' && elapsedMs >= 5_000) {
          void callHost('app.notify', {
            title: `${chatLabel} · Done`,
            body: `Finished in ${Math.max(1, Math.round(elapsedMs / 1000))}s.`,
            conversationId: ev.conversationId,
            onlyWhenUnfocused: true,
            attention: 'info',
          }).catch(() => undefined)
        }
      }
    }
  }

  const agent = new AgentLoop({
    settings,
    mcp,
    dataDir,
    checkpoints,
    skills,
    customAgents,
    plugins,
    terminal,
    memory,
    knowledge,
    browser: browserBridge,
    computer: computerBridge,
    preview: previews,
    ideBridge,
    emit: (payload) => {
      trackAgentLifecycle(payload)
      emit({ channel: 'agent', payload })
      if (payload.type === 'message_saved' && payload.message.role === 'assistant' && payload.message.usage) {
        const provider = payload.message.providerId
          ? settings.getProvider(payload.message.providerId)
          : settings.activeProvider()
        const billedModel = payload.message.model ?? provider?.model
        if (provider?.managedBy === 'relaypulse' && billedModel) {
          void account.recordSubscriptionUsage(billedModel, payload.message.usage).catch(() => undefined)
        }
      }
    },
    onBeforeModelCall: async (provider, model) => {
      if (provider.managedBy === 'relaypulse') {
        await account.ensureKeyGroupForModel(model).catch(() => undefined)
      }
    },
    save: async (conversation) => {
      await chats.save(conversation)
      emit({ channel: 'chats', payload: chats.list() })
    },
    enableAutoTitle: true,
    onAutoTitle: async (conversationId, title) => {
      const updated = await chats.setAutoTitle(conversationId, title)
      if (!updated) return
      emit({ channel: 'chats', payload: chats.list() })
      emit({ channel: 'agent', payload: { type: 'conversation_sync', conversation: updated } })
    },
    systemPrompt,
  })
  const platform = new PlatformManager({
    dir,
    dataDir,
    settings,
    onBeforeModelCall: async (provider, model) => {
      if (provider.managedBy === 'relaypulse') {
        await account.ensureKeyGroupForModel(model).catch(() => undefined)
      }
    },
    emit: (payload) => emit({ channel: 'platform', payload }),
  })
  emergencyStop = () => {
    agent.stopAll()
    platform.stopAll()
  }

  const fleet = new WorktreeFleetManager({
    chats,
    agent,
    settings,
    checkpoints,
    previews,
    dataDir,
    onChatsChanged: () => emit({ channel: 'chats', payload: chats.list() }),
    emitAgent: (payload) => emit({ channel: 'agent', payload }),
    closeBrowser: async (cid) => {
      await callHost('browser.action', { kind: 'close', conversationId: cid }, cid)
    },
    beforeSend: async () => {
      requireAccount()
      await syncRelayPulseRoute()
    },
  })

  const ensureProviderRoute = async (provider?: { managedBy?: 'relaypulse' }, model?: string) => {
    if (provider?.managedBy === 'relaypulse' && model?.trim()) {
      await account.ensureKeyGroupForModel(model.trim()).catch(() => undefined)
    }
  }

  const automations = new AutomationManager({
    dir,
    dataDir,
    settings,
    chats,
    mcp,
    checkpoints,
    skills,
    customAgents,
    plugins,
    terminal,
    memory,
    knowledge,
    onBeforeModelCall: ensureProviderRoute,
    emitAgent: (payload) => {
      trackAgentLifecycle(payload)
      emit({ channel: 'agent', payload })
    },
    onChange: (rules) => emit({ channel: 'automations', payload: rules }),
    onChatsChanged: () => emit({ channel: 'chats', payload: chats.list() }),
    notify: (opts) => callHost('app.notify', opts).catch(() => undefined),
    onBackgroundActiveChange: (active) => void callHost('app.setBackgroundActive', active).catch(() => undefined),
  })

  const syncRelayPulseRoute = async (model?: string) => {
    const active = settings.activeProvider()
    await ensureProviderRoute(active, model ?? active?.model)
  }

  const withTimeoutFallback = async <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race([
        promise,
        new Promise<T>((resolve) => {
          timer = setTimeout(() => resolve(fallback), ms)
          timer.unref?.()
        }),
      ])
    } catch {
      return fallback
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const syncRelayPulseForConversation = async (conversationId?: string) => {
    const conv = conversationId ? await chats.get(conversationId) : null
    const target = resolveConversationTarget(settings.listProviders(), settings.get().activeProviderId, conv)
    await ensureProviderRoute(target?.provider, target?.model)
  }

  const artifactApps = new ArtifactAppManager({
    dataDir,
    settings,
    chats,
    onBeforeModelCall: ensureProviderRoute,
    onChange: (items) => {
      emit({ channel: 'artifactApps', payload: items })
      void callHost(
        'app.syncPinnedApps',
        items.map((x) => ({ id: x.id, title: x.title, alwaysOnTop: x.alwaysOnTop })),
      ).catch(() => undefined)
    },
    onStorageChange: (delta) => {
      emit({ channel: 'artifactAppStorage', payload: delta })
    },
  })

  dispatchIdeAction = async (req, formattedPrompt) => {
    void callHost('app.focusMain').catch(() => undefined)
    const targetWorkspace = req.workspace || settings.get().workspace
    if (req.action === 'focus_atrium' && !formattedPrompt) {
      return { ok: true }
    }
    const existingList = chats.list()
    const normalizeWs = (w?: string) => (w ? w.replace(/[\\/]+$/, '').toLowerCase() : '')
    let convMeta =
      req.action !== 'new_chat' && targetWorkspace
        ? existingList.find((c) => !c.archived && normalizeWs(c.workspace) === normalizeWs(targetWorkspace))
        : undefined
    let convId = convMeta?.id
    if (!convId) {
      const created = await chats.create({ workspace: targetWorkspace })
      convId = created.id
      emit({ channel: 'chats', payload: chats.list() })
    }
    let autoSent = false
    if (req.autoSend && formattedPrompt && account.isConnected() && !agent.busy(convId)) {
      await syncRelayPulseForConversation(convId)
      await send(chats, agent, convId, formattedPrompt)
      autoSent = true
    }
    emit({
      channel: 'ideAction',
      payload: {
        action: req.action,
        conversationId: convId,
        workspace: targetWorkspace,
        prompt: formattedPrompt || undefined,
        file: req.file,
        autoSent,
      },
    })
    return { ok: true, conversationId: convId, autoSent }
  }

  const handlers: { [M in keyof CoreMethods]: (...args: Parameters<CoreMethods[M]>) => unknown } = {
    'settings.get': () => settings.get(),
    'settings.update': async (patch) => {
      const prevShortcut = settings.get().quickEntryShortcut ?? 'Alt+Space'
      const prevMode = resolveConfiguredBrowserMode(settings.get())
      const prevDesktopOn =
        settings.get().computerUseEnabled !== false &&
        (settings.get().desktopControlEnabled === true || settings.get().computerUseMode === 'desktop')
      const updated = await settings.update(patch)
      automations.syncBackgroundState()
      if (
        patch.runInBackground !== undefined ||
        patch.showTrayIcon !== undefined ||
        patch.openAtLogin !== undefined ||
        patch.startMinimized !== undefined ||
        patch.locale !== undefined ||
        patch.quickEntryShortcut !== undefined
      ) {
        syncDesktopPrefs()
      }
      if (patch.keepAwakeWhileRunning !== undefined) syncKeepAwake()
      const nextDesktopOn =
        updated.computerUseEnabled !== false &&
        (updated.desktopControlEnabled === true || updated.computerUseMode === 'desktop')
      if (nextDesktopOn && !prevDesktopOn) {
        void computerBridge.prewarm?.().catch(() => undefined)
      }
      if (patch.quickEntryShortcut !== undefined && (updated.quickEntryShortcut ?? '') !== prevShortcut) {
        await callHost('app.updateQuickShortcut', updated.quickEntryShortcut ?? '').catch(() => undefined)
      }
      if (
        patch.skydiveShortcut !== undefined ||
        patch.skydiveMode !== undefined ||
        patch.skydiveAutoPauseOnMouse !== undefined
      ) {
        await syncSkydiveConfig()
      }
      const nextMode = resolveConfiguredBrowserMode(updated)
      if (nextMode && (patch.browserMode !== undefined || (patch.locale !== undefined && nextMode !== prevMode))) {
        const snap = await callHost('browser.setMode', nextMode).catch(() => null)
        if (snap) emit({ channel: 'browser', payload: snap })
      }
      if (patch.voiceMode !== undefined || patch.voiceEndpoint !== undefined || patch.voiceModel !== undefined) {
        clearSpeechCache()
      }
      emitSettings()
      return updated
    },
    'providers.list': () => settings.listProviders(),
    'providers.save': async (draft) => {
      if (draft.managedBy !== 'relaypulse') requireAccount()
      const saved = await settings.saveProvider(draft)
      clearSpeechCache()
      emitProviders()
      emitSettings()
      return saved
    },
    'providers.selectModel': async (providerId, model) => {
      requireAccount()
      const res = await settings.selectProviderModel(providerId, model)
      const provider = settings.getProvider(providerId)
      if (provider?.managedBy === 'relaypulse') {
        await syncRelayPulseRoute(model)
      }
      emitProviders()
      emitSettings()
      return res
    },
    'providers.fetchModels': async (target) => {
      requireAccount()
      const draft = typeof target === 'string' ? settings.getProvider(target) : target
      if (!draft) return { ok: false, error: providerNotFoundMessage() }
      return fetchDraftModels(settings, draft)
    },
    'providers.setModels': async (providerId, models, activeModel) => {
      requireAccount()
      const updated = await settings.setProviderModels(providerId, models, activeModel)
      emitProviders()
      emitSettings()
      return updated
    },
    'providers.remove': async (id) => {
      await settings.removeProvider(id)
      if (settings.get().skydiveProviderId === id) {
        await settings.update({ skydiveProviderId: '', skydiveModel: '' }).catch(() => undefined)
      }
      emitProviders()
      emitSettings()
    },
    'providers.test': (draft) => {
      requireAccount()
      return testDraft(settings, draft)
    },
    'account.state': () => account.getState(),
    'account.refresh': () => account.refresh(),
    'account.setOrigin': (origin, options) => account.setOrigin(origin, options),
    'account.sendCode': (email) => account.sendCode(email),
    'account.loginEmail': (req) => account.loginEmail(req),
    'account.resetPassword': (req) => account.resetPassword(req),
    'account.updatePassword': (req) => account.updatePassword(req),
    'account.oauthStart': (provider) => account.oauthStart(provider),
    'account.oauthBindEmail': (req) => account.oauthBindEmail(req),
    'account.redeem': (code) => account.redeem(code),
    'account.createRechargeOrder': (req) => account.createRechargeOrder(req),
    'account.checkRechargeOrder': (outTradeNo) => account.checkRechargeOrder(outTradeNo),
    'account.reportRechargePaid': (outTradeNo) => account.reportRechargePaid(outTradeNo),
    'account.setKeyGroup': (group) => account.setKeyGroup(group),
    'account.subscribeCategory': (req) => account.subscribeCategory(req),
    'account.cancelCategorySubscription': (category) => account.cancelCategorySubscription(category),
    'account.setAvatar': (avatar) => account.setAvatar(avatar),
    'account.syncModels': () => account.syncModels(),
    'account.logout': () => account.logout(),
    'mcp.list': () => mcp.list(),
    'mcp.status': () => mcp.statuses(),
    'mcp.save': (config) => mcp.save(config),
    'mcp.remove': (id) => mcp.remove(id),
    'mcp.setEnabled': (id, enabled) => mcp.setEnabled(id, enabled),
    'mcp.reconnect': (id) => mcp.reconnect(id),
    'mcp.test': (config) => mcp.test(config),
    'mcp.parseConfig': (text) => parseConfigText(text),
    'mcp.oauthStart': async (id) => {
      const status = await mcp.oauthStart(id)
      emit({ channel: 'mcp', payload: status })
      return status
    },
    'mcp.oauthRevoke': async (id) => {
      const status = await mcp.oauthRevoke(id)
      emit({ channel: 'mcp', payload: status })
      return status
    },
    'mcp.resources': () => mcp.resources(),
    'mcp.readResource': (serverId, uri) => mcp.readResource(serverId, uri),
    'mcp.prompts': () => mcp.prompts(),
    'mcp.getPrompt': (serverId, name, args) => mcp.getPrompt(serverId, name, args),
    'terminal.list': () => terminal.list(),
    'terminal.create': async (opts) => {
      if (!opts?.command) await prewarmPtyHelper(dataDir).catch(() => undefined)
      return terminal.create(opts)
    },
    'terminal.read': (id) => terminal.read(id),
    'terminal.write': (id, data) => terminal.write(id, data),
    'terminal.resize': (id, cols, rows) => terminal.resize(id, cols, rows),
    'terminal.signal': (id, sig) => terminal.signal(id, sig),
    'terminal.clear': (id) => terminal.clear(id),
    'terminal.close': (id) => terminal.close(id),
    'automations.list': () => automations.list(),
    'automations.save': (draft) => automations.save(draft),
    'automations.remove': (id) => automations.remove(id),
    'automations.setEnabled': (id, enabled) => automations.setEnabled(id, enabled),
    'automations.runNow': (id) => automations.runNow(id),
    'automations.previewCron': (expr, count) => previewCronRuns(expr, count),
    'market.search': (query, cursor) => searchRegistry(query, cursor),
    'market.importGithub': (url) => importGithub(url),
    'market.catalog': () => marketHub.catalog(),
    'market.me': () => marketHub.me(),
    'market.searchAll': (query, scope) => marketHub.searchAll(query, scope),
    'market.pluginDetail': (id) => marketHub.pluginDetail(id),
    'market.inspectLocalFolder': (folderPath) => plugins.packLocalFolder(folderPath),
    'market.submit': (req) => marketHub.submit(req),
    'market.mySubmissions': () => marketHub.mySubmissions(),
    'market.reviewQueue': () => marketHub.reviewQueue(),
    'market.reviewDecision': (id, req) => marketHub.reviewDecision(id, req),
    'market.deleteSubmission': (id) => marketHub.deleteSubmission(id),
    'market.installPlugin': async (id) => {
      const res = await marketHub.installPlugin(id)
      await account.syncUnlockedPluginModels(plugins.hasFeature('deepseek-unfiltered')).catch(() => undefined)
      await syncSkydiveConfig()
      emitProviders()
      emitSettings()
      return res
    },
    'system.runtimes': () => detectRuntimes(),
    'chats.list': () => chats.list(),
    'chats.get': (id) => chats.get(id),
    'chats.create': async (workspace) => {
      requireAccount()
      const ws = workspace !== undefined ? workspace || undefined : settings.get().workspace
      const active = settings.activeProvider()
      const conversation = await chats.create({
        workspace: ws,
        providerId: active?.id,
        model: active?.model,
      })
      emit({ channel: 'chats', payload: chats.list() })
      return conversation
    },
    'chats.createWorktree': async (baseWorkspace, branchName) => {
      requireAccount()
      const id = newId('chat')
      const wt = await createGitWorktree(baseWorkspace, dataDir, id, branchName, {
        copyEnv: settings.get().copyEnvOnWorktree !== false,
      })
      const active = settings.activeProvider()
      const conversation = await chats.create({
        id,
        workspace: wt.worktreePath,
        providerId: active?.id,
        model: active?.model,
        worktreeBaseWorkspace: wt.baseWorkspace,
        worktreeBranch: wt.branch,
        worktreeBaseBranch: wt.baseBranch,
      })
      emit({ channel: 'chats', payload: chats.list() })
      return conversation
    },
    'chats.fork': async (id, messageIndex, titleSuffix) => {
      requireAccount()
      const forked = await chats.fork(id, messageIndex, titleSuffix)
      emit({ channel: 'chats', payload: chats.list() })
      return forked
    },
    'chats.remove': async (id) => {
      agent.clearQueue(id)
      agent.disposeConversation(id)
      pendingApprovalsByChat.delete(id)
      turnStartAt.delete(id)
      if (activeKeepAwakeRuns.delete(id)) syncKeepAwake()
      syncTaskbarState()
      await previews.stopForConversation(id).catch(() => undefined)
      const conv = await chats.get(id)
      await chats.remove(id)
      await checkpoints.deleteChat(id).catch(() => undefined)
      void callHost('browser.action', { kind: 'close', conversationId: id }, id).catch(() => undefined)
      if (conv?.worktreeBaseWorkspace && conv.workspace) {
        await removeGitWorktree(conv.worktreeBaseWorkspace, conv.workspace, conv.worktreeBranch).catch(() => undefined)
      }
      emit({ channel: 'chats', payload: chats.list() })
    },
    'chats.rename': async (id, title) => {
      const meta = await chats.rename(id, title)
      emit({ channel: 'chats', payload: chats.list() })
      return meta
    },
    'chats.setWorkspace': async (id, workspace) => {
      const meta = await chats.setWorkspace(id, workspace)
      emit({ channel: 'chats', payload: chats.list() })
      return meta
    },
    'chats.setProvider': async (id, providerId) => {
      const meta = await chats.setProvider(id, providerId)
      emit({ channel: 'chats', payload: chats.list() })
      return meta
    },
    'chats.setModel': async (id, providerId, model) => {
      const meta = await chats.setModel(id, providerId, model)
      const provider = providerId ? settings.getProvider(providerId) : undefined
      await ensureProviderRoute(provider, model)
      const updated = await chats.get(id)
      emit({ channel: 'chats', payload: chats.list() })
      if (updated) emit({ channel: 'agent', payload: { type: 'conversation_sync', conversation: updated } })
      return meta
    },
    'chats.setPinned': async (id, pinned) => {
      const meta = await chats.setPinned(id, pinned)
      emit({ channel: 'chats', payload: chats.list() })
      return meta
    },
    'chats.setArchived': async (id, archived) => {
      const meta = await chats.setArchived(id, archived)
      emit({ channel: 'chats', payload: chats.list() })
      return meta
    },
    'chats.archiveGroup': async (ids, archived) => {
      const updated = await chats.setArchivedBatch(ids, archived)
      emit({ channel: 'chats', payload: chats.list() })
      return updated
    },
    'chats.clearPlan': async (id) => {
      const conversation = await chats.clearPlan(id)
      emit({ channel: 'chats', payload: chats.list() })
      emit({ channel: 'agent', payload: { type: 'plan_update', conversationId: id, plan: null } })
      emit({ channel: 'agent', payload: { type: 'conversation_sync', conversation } })
      return conversation
    },
    'chats.previewRewind': async (conversationId, messageIndex) => {
      const conversation = await chats.get(conversationId)
      if (!conversation) throw new Error(`No chat with id "${conversationId}".`)
      if (messageIndex < 0 || messageIndex >= conversation.messages.length) {
        throw new Error('Selected rewind point is out of range.')
      }
      const target = conversation.messages[messageIndex]
      const draftText = target?.role === 'user' && !target.isSummary ? target.text : ''
      const slice = conversation.messages.slice(messageIndex)
      let removedUserTurns = 0
      let hadShellCommands = false
      for (const m of slice) {
        if (m.role === 'user' && !m.isSummary) removedUserTurns++
        if (m.role === 'assistant') {
          for (const tc of m.toolCalls) {
            if (tc.name === 'run_command' || tc.name === 'start_background') {
              hadShellCommands = true
            }
          }
        }
      }
      const revertibleFiles = await checkpoints.previewRewind(conversationId, messageIndex)
      return {
        messageIndex,
        removedMessages: slice.length,
        removedUserTurns,
        revertibleFiles,
        hadShellCommands,
        draftText,
      }
    },
    'chats.rewind': async (conversationId, messageIndex, revertFiles = true) => {
      if (agent.busy(conversationId)) throw new Error('Stop the active turn before rewinding.')
      const conversation = await chats.get(conversationId)
      if (!conversation) throw new Error(`No chat with id "${conversationId}".`)
      if (messageIndex < 0 || messageIndex >= conversation.messages.length) {
        throw new Error('Selected rewind point is out of range.')
      }
      const target = conversation.messages[messageIndex]
      const draftText = target?.role === 'user' && !target.isSummary ? target.text : ''
      const ws = conversation.workspace ?? settings.get().workspace
      const revertedFiles =
        revertFiles && ws ? await checkpoints.rewindToTurn(conversationId, ws, messageIndex) : []
      if (ws && revertedFiles.length > 0) invalidateWorkspaceFilesCache(ws)
      conversation.messages = conversation.messages.slice(0, messageIndex)
      if (
        conversation.planClearedMessageCount !== undefined &&
        conversation.messages.length < conversation.planClearedMessageCount
      ) {
        delete conversation.planClearedMessageCount
        delete conversation.planStopped
      }
      const rewoundPlan = derivePlanFromMessages(
        conversation.messages,
        conversation.planClearedMessageCount ?? 0,
      )
      if (rewoundPlan) conversation.plan = rewoundPlan
      else delete conversation.plan
      await chats.save(conversation)
      emit({ channel: 'chats', payload: chats.list() })
      emit({ channel: 'agent', payload: { type: 'conversation_sync', conversation } })
      return { conversation, draftText, revertedFiles }
    },
    'sessions.discover': (opts) =>
      discoverExternalSessions({
        chats,
        workspace: opts?.workspace ?? settings.get().workspace,
        recentWorkspaces: settings.get().recentWorkspaces,
        folderPath: opts?.folderPath,
      }),
    'sessions.import': async (items, opts) => {
      const res = await importExternalSessions({
        chats,
        settings,
        items,
        workspaceOverride: opts?.workspaceOverride,
        overwriteExisting: opts?.overwriteExisting,
      })
      if (res.imported.length > 0) {
        emit({ channel: 'chats', payload: chats.list() })
      }
      return res
    },
    'agent.send': async (conversationId, text, images, documents, files) => {
      requireAccount()
      await syncRelayPulseForConversation(conversationId)
      return send(chats, agent, conversationId, text, images, documents, files)
    },
    'agent.enqueue': async (conversationId, text, images, documents, files) => {
      requireAccount()
      await syncRelayPulseForConversation(conversationId)
      const conversation = await chats.get(conversationId)
      if (!conversation) throw new Error(`No chat with id "${conversationId}".`)
      return agent.enqueue(conversation, text, images, documents, undefined, files)
    },
    'agent.cancelQueued': (conversationId, queuedId) => agent.cancelQueued(conversationId, queuedId),
    'agent.steerQueued': async (conversationId, queuedId) => {
      requireAccount()
      await syncRelayPulseForConversation(conversationId)
      const conversation = await chats.get(conversationId)
      if (!conversation) throw new Error(`No chat with id "${conversationId}".`)
      agent.steerQueued(conversation, queuedId)
    },
    'agent.queueList': (conversationId) => agent.queuedFor(conversationId),
    'agent.regenerate': async (conversationId) => {
      requireAccount()
      await syncRelayPulseForConversation(conversationId)
      return regenerate(chats, agent, conversationId)
    },
    'agent.compact': async (conversationId) => {
      requireAccount()
      await syncRelayPulseForConversation(conversationId)
      const conversation = await chats.get(conversationId)
      if (!conversation) throw new Error(`No chat with id "${conversationId}".`)
      return agent.compact(conversation)
    },
    'agent.stop': (conversationId) => agent.stop(conversationId),
    'agent.sideQuery': async (conversationId, question, queryId) => {
      requireAccount()
      await syncRelayPulseForConversation(conversationId)
      const conversation = await chats.get(conversationId)
      if (!conversation) throw new Error(`No chat with id "${conversationId}".`)
      return agent.sideQuery(conversation, question, queryId ? { queryId } : undefined)
    },
    'agent.stopSideQuery': (queryId) => agent.stopSideQuery(queryId),
    'agent.approve': (approvalId, decision, feedback) => agent.approve(approvalId, decision, feedback),
    'agent.allows': (workspace) => agent.sessionAllowsFor(workspace ?? settings.get().workspace),
    'agent.revokeAllows': (workspace) => agent.clearSessionAllows(workspace ?? settings.get().workspace),
    'agent.allowedRules': (workspace) => settings.allowedRulesFor(workspace ?? settings.get().workspace),
    'agent.revokeAllowedRule': (rule, workspace) =>
      settings.removeAllowedRule(workspace ?? settings.get().workspace, rule),
    'workspace.files': (workspace) => listWorkspaceFiles(workspace ?? settings.get().workspace),
    'workspace.readPreview': (path, workspace) => readWorkspacePreview(workspace ?? settings.get().workspace, path),
    'workspace.changes': (conversationId, workspace) =>
      computeWorkspaceChanges(chats, checkpoints, workspace ?? settings.get().workspace, conversationId),
    'workspace.revertChange': async (conversationId, path, workspace) => {
      const conv = await chats.get(conversationId)
      const ws = workspace ?? conv?.workspace ?? settings.get().workspace
      if (!ws) throw new Error('No workspace folder is set.')
      await checkpoints.revertFile(conversationId, ws, path)
      invalidateWorkspaceFilesCache(ws)
      return computeWorkspaceChanges(chats, checkpoints, ws, conversationId)
    },
    'workspace.revertAllChanges': async (conversationId, workspace) => {
      const conv = await chats.get(conversationId)
      const ws = workspace ?? conv?.workspace ?? settings.get().workspace
      if (!ws) throw new Error('No workspace folder is set.')
      await checkpoints.revertAll(conversationId, ws)
      invalidateWorkspaceFilesCache(ws)
      return computeWorkspaceChanges(chats, checkpoints, ws, conversationId)
    },
    'workspace.gitInfo': (workspace) => getGitRepoStatus(workspace ?? settings.get().workspace),
    'workspace.gitCommit': async (workspace, message, paths) => {
      const ws = workspace || settings.get().workspace
      if (!ws) throw new Error('No workspace folder is set.')
      const result = await commitGitChanges(ws, message, paths)
      invalidateWorkspaceFilesCache(ws)
      const norm = (p?: string) => (process.platform === 'win32' ? p?.toLowerCase() : p)
      for (const entry of chats.list()) {
        if (entry.workspace && norm(entry.workspace) === norm(ws)) {
          await checkpoints.markCommitted(entry.id, paths).catch(() => undefined)
        }
      }
      return result
    },
    'workspace.gitStage': async (workspace, paths, staged) => {
      const ws = workspace || settings.get().workspace
      if (!ws) throw new Error('No workspace folder is set.')
      await stageGitFiles(ws, paths, staged)
      return computeWorkspaceChanges(chats, checkpoints, ws)
    },
    'workspace.gitStageHunk': async (workspace, hunkPatch, staged, conversationId) => {
      const ws = workspace || settings.get().workspace
      if (!ws) throw new Error('No workspace folder is set.')
      await stageGitHunk(ws, hunkPatch, staged)
      return computeWorkspaceChanges(chats, checkpoints, ws, conversationId)
    },
    'workspace.gitRevertHunk': async (workspace, hunkPatch, conversationId) => {
      const ws = workspace || settings.get().workspace
      if (!ws) throw new Error('No workspace folder is set.')
      await revertGitHunk(ws, hunkPatch)
      invalidateWorkspaceFilesCache(ws)
      return computeWorkspaceChanges(chats, checkpoints, ws, conversationId)
    },
    'workspace.gitCheckout': async (workspace, branch, createNew) => {
      const ws = workspace || settings.get().workspace
      if (!ws) throw new Error('No workspace folder is set.')
      const status = await checkoutGitBranch(ws, branch, createNew)
      invalidateWorkspaceFilesCache(ws)
      return status
    },
    'workspace.gitPush': async (workspace) => {
      const ws = workspace || settings.get().workspace
      if (!ws) throw new Error('No workspace folder is set.')
      return pushGitBranch(ws)
    },
    'workspace.gitPrUrl': async (workspace, title) => {
      const ws = workspace || settings.get().workspace
      if (!ws) throw new Error('No workspace folder is set.')
      return buildGitHubPrUrl(ws, title)
    },
    'workspace.githubPrStatus': (workspace) => getGitHubPrStatus(workspace ?? settings.get().workspace),
    'workspace.githubCreatePr': async (workspace, opts) => {
      const ws = workspace || settings.get().workspace
      if (!ws) throw new Error('No workspace folder is set.')
      return createGitHubPr(ws, opts)
    },
    'workspace.githubPostReview': async (workspace, prNumber, review) => {
      const ws = workspace || settings.get().workspace
      if (!ws) throw new Error('No workspace folder is set.')
      return postGitHubPrReview(ws, prNumber, review)
    },
    'workspace.trustStatus': async (workspace) => {
      const ws = workspace ?? settings.get().workspace
      const hooks = await inspectWorkspaceHooks(ws)
      return {
        ...(ws ? { workspace: ws } : {}),
        trusted: settings.isWorkspaceTrusted(ws),
        hasLocalHooks: hooks.hasLocalHooks,
        hookFiles: hooks.hookFiles,
        hookCount: hooks.hookCount,
        hooksGloballyEnabled: settings.get().enablePluginHooks === true,
      }
    },
    'workspace.setTrusted': async (workspace, trusted) => {
      await settings.setWorkspaceTrusted(workspace, trusted)
      const hooks = await inspectWorkspaceHooks(workspace)
      return {
        workspace,
        trusted: settings.isWorkspaceTrusted(workspace),
        hasLocalHooks: hooks.hasLocalHooks,
        hookFiles: hooks.hookFiles,
        hookCount: hooks.hookCount,
        hooksGloballyEnabled: settings.get().enablePluginHooks === true,
      }
    },
    'workspace.contextBudget': (workspace) =>
      analyzeContextBudget({
        workspace: workspace ?? settings.get().workspace,
        settings,
        mcp,
        skills,
        customAgents,
        plugins,
        memory,
        knowledge,
      }),
    'workspace.suggestCommitMessage': (workspace, conversationId) =>
      suggestCommitMessage(settings, chats, checkpoints, workspace, conversationId, ensureProviderRoute),
    'workspace.gitMergeWorktree': (conversationId, opts) => fleet.merge(conversationId, opts),
    'workspace.githubIssues': (workspace, query) => fetchGitHubIssues(workspace ?? settings.get().workspace, query),
    'workspace.aiReview': async (opts) => {
      requireAccount()
      return runAiCodeReview({
        settings,
        chats,
        checkpoints,
        workspace: opts?.workspace,
        conversationId: opts?.conversationId,
        scope: opts?.scope,
        baseBranch: opts?.baseBranch,
        onBeforeModelCall: async (provider, model) => {
          await ensureProviderRoute(provider, model)
        },
      })
    },
    'workspace.saveArtifact': async (path, content, workspace) => {
      const savedPath = await saveArtifactFile(workspace ?? settings.get().workspace, path, content)
      return { path: savedPath }
    },
    'workspace.fetchUrl': async (url) => {
      const clean = String(url ?? '').trim()
      if (!/^https?:\/\//i.test(clean)) throw new Error('URL must start with http:// or https://')
      const res = await runWebTool('web_fetch', { url: clean, max_chars: 24_000 })
      if (res.isError) throw new Error(res.output || 'Failed to fetch URL.')
      return { url: clean, content: res.output }
    },
    'remote.connect': async (urlOrSsh, token) => {
      const { canonicalUri, health } = await connectRemoteWorkspace(urlOrSsh, token)
      return {
        canonicalUri,
        workspace: health.workspace,
        platform: health.platform,
        hostname: health.hostname,
        version: health.version,
      }
    },
    'artifactApps.list': () => artifactApps.list(),
    'artifactApps.get': (id) => artifactApps.get(id),
    'artifactApps.pin': (draft) => artifactApps.pin(draft),
    'artifactApps.update': (id, patch) => artifactApps.updateMeta(id, patch),
    'artifactApps.remove': (id, opts) => artifactApps.remove(id, opts),
    'artifactApps.storageGet': (scopeId, key, shared) => artifactApps.storageGet(scopeId, key, shared),
    'artifactApps.storageSet': (scopeId, key, value, shared) => artifactApps.storageSet(scopeId, key, value, shared),
    'artifactApps.storageDelete': (scopeId, key, shared) => artifactApps.storageDelete(scopeId, key, shared),
    'artifactApps.storageList': (scopeId, prefix, shared) => artifactApps.storageList(scopeId, prefix, shared),
    'artifactApps.storageClear': (scopeId) => artifactApps.storageClear(scopeId),
    'artifactApps.complete': async (req) => {
      requireAccount()
      return artifactApps.complete(req)
    },
    'ide.status': () => ideBridge.getStatus(),
    'ide.setAutoInclude': (enabled) => ideBridge.setAutoInclude(enabled),
    'ide.installExtension': () => installIdeCompanionExtension(),
    'skills.list': (workspace) => skills.list(workspace ?? settings.get().workspace),
    'skills.get': (name, workspace) => skills.get(name, workspace ?? settings.get().workspace),
    'skills.setEnabled': (name, enabled, workspace) => skills.setEnabled(name, enabled, workspace ?? settings.get().workspace),
    'skills.create': (draft, workspace) => skills.create(draft, workspace ?? settings.get().workspace),
    'skills.remove': (name, workspace) => skills.remove(name, workspace ?? settings.get().workspace),
    'agents.list': (workspace) => customAgents.list(workspace ?? settings.get().workspace),
    'agents.get': (name, workspace) => customAgents.get(name, workspace ?? settings.get().workspace),
    'agents.setEnabled': (name, enabled, workspace) =>
      customAgents.setEnabled(name, enabled, workspace ?? settings.get().workspace),
    'plugins.list': () => plugins.list(),
    'plugins.get': (id) => plugins.get(id),
    'plugins.discover': (workspace) => plugins.discoverLocal(workspace ?? settings.get().workspace),
    'plugins.importLocal': async (sourcePaths) => {
      const res = await plugins.importLocal(sourcePaths)
      await syncSkydiveConfig()
      return res
    },
    'plugins.importFolder': async (folderPath) => {
      const res = await plugins.importFolder(folderPath)
      await syncSkydiveConfig()
      return res
    },
    'plugins.importGithub': async (repoUrl) => {
      const res = await plugins.importGithub(repoUrl)
      await syncSkydiveConfig()
      return res
    },
    'plugins.setEnabled': async (id, enabled) => {
      const list = await plugins.setEnabled(id, enabled)
      await account.syncUnlockedPluginModels(plugins.hasFeature('deepseek-unfiltered')).catch(() => undefined)
      await syncSkydiveConfig()
      emitProviders()
      emitSettings()
      return list
    },
    'plugins.unlock': async (id, password) => {
      const existing = plugins.list().find((p) => p.id === id)
      if (!existing) throw new Error(`Plugin "${id}" was not found.`)
      plugins.assertAppVersionCompatible(existing, existing.displayName || existing.name)
      // Only official password-gated plugins may send an unlock password to Atrium Cloud.
      if (!existing.requiresUnlock) {
        throw new Error(`Plugin "${existing.displayName || existing.name}" does not use an unlock password.`)
      }
      const res = await account.unlockPlugin(id, password)
      const updated = await plugins.markUnlocked(id, true)
      await account.syncUnlockedPluginModels(plugins.hasFeature('deepseek-unfiltered'), res.models).catch(() => undefined)
      emitProviders()
      emitSettings()
      return {
        plugin: updated,
        unlockedGroups: res.unlockedGroups,
        models: res.models,
      }
    },
    'plugins.remove': async (id) => {
      await plugins.remove(id)
      await account.syncUnlockedPluginModels(plugins.hasFeature('deepseek-unfiltered')).catch(() => undefined)
      await syncSkydiveConfig()
      emitProviders()
      emitSettings()
    },
    'plugins.activeTheme': () => plugins.getActiveTheme(),
    'sandbox.info': () => detectSandboxCapabilities(),
    'memory.list': (workspace) => memory.list(workspace),
    'memory.save': (draft) => memory.save(draft),
    'memory.remove': (id) => memory.remove(id),
    'memory.extractFromChat': async (conversationId) => {
      const conv = await chats.get(conversationId)
      if (!conv) throw new Error(`No chat with id "${conversationId}".`)
      return memory.extractFromConversation(settings, conv, ensureProviderRoute)
    },
    'knowledge.status': (workspace) => knowledge.status(workspace ?? settings.get().workspace),
    'knowledge.addFiles': (paths, workspace) => knowledge.addFiles(paths, workspace ?? settings.get().workspace),
    'knowledge.addNote': (title, content, workspace) =>
      knowledge.addNote(title, content, workspace ?? settings.get().workspace),
    'knowledge.remove': (sourceId, workspace) => knowledge.remove(sourceId, workspace ?? settings.get().workspace),
    'knowledge.reindex': (workspace) => knowledge.reindex(workspace ?? settings.get().workspace),
    'knowledge.search': (query, workspace, topK) =>
      knowledge.search(query, workspace ?? settings.get().workspace, topK),
    'speech.transcribe': (req) =>
      transcribeSpeech(settings, req, {
        withModelRoute: (provider, model, fn) => {
          if (provider.managedBy === 'relaypulse') {
            return account.runWithModelRoute(model, fn)
          }
          return fn()
        },
      }),
    'speech.status': () => resolveSpeechStatus(settings),
    'speech.saveKey': (apiKey) => {
      clearSpeechCache()
      return saveSpeechApiKey(apiKey)
    },
    'speech.hasKey': () => hasSpeechApiKey(),
    'browser.state': (conversationId) => callHost('browser.state', conversationId),
    'browser.open': async (url, conversationId) => browserBridge.open(url, conversationId),
    'browser.action': async (action, conversationId) => browserBridge.action(action, conversationId),
    'browser.capture': async (conversationId) => browserBridge.capture(conversationId),
    'skydive.state': () => callHost('skydive.state'),
    'skydive.setMode': async (mode) => {
      if (!plugins.hasFeature('live')) {
        throw new Error(tr('请先在插件中启用官方插件「Live · 实时控屏伴随」。', 'Enable the official "Live" plugin first.'))
      }
      const next = mode === 'guide' ? 'guide' : 'collaborate'
      await settings.update({ skydiveMode: next })
      const st = await callHost('skydive.setMode', next)
      if (st.conversationId) agent.setSkydiveMode(st.conversationId, next)
      emit({ channel: 'skydive', payload: st })
      return st
    },
    'skydive.send': async (opts) => {
      requireAccount()
      if (!plugins.hasFeature('live')) {
        throw new Error(tr('请先在插件中启用官方插件「Live · 实时控屏伴随」。', 'Enable the official "Live" plugin first.'))
      }
      const cfg = settings.get()
      const mode = opts.mode === 'guide' || opts.mode === 'collaborate'
        ? opts.mode
        : cfg.skydiveMode === 'guide'
          ? 'guide'
          : 'collaborate'

      // Zero-model instant bypass (~20ms) for unambiguous, safe, reversible navigation/scroll/stop commands.
      if (!opts.images || opts.images.length === 0) {
        const instantCmd = parseInstantLiveCommand(opts.text, {
          platform: process.platform,
          lastScroll: lastInstantScroll,
        })
        if (instantCmd && (mode === 'collaborate' || instantCmd.safeInGuide)) {
          const startedAt = Date.now()
          if (instantCmd.kind === 'pause') {
            if (opts.conversationId) agent.stop(opts.conversationId)
            await callHost('computer.abort').catch(() => undefined)
          } else if (instantCmd.kind === 'clear_annotations') {
            await callHost('computer.annotate', { action: 'clear' }).catch(() => undefined)
          } else if (instantCmd.kind === 'scroll') {
            await Promise.all([
              callHost('computer.resume').catch(() => undefined),
              callHost('computer.mouse', {
                action: 'scroll',
                x: 640,
                y: 360,
                deltaX: instantCmd.deltaX,
                deltaY: instantCmd.deltaY,
                captureAfter: false,
              }),
            ])
            lastInstantScroll = {
              deltaX: instantCmd.deltaX,
              deltaY: instantCmd.deltaY,
              at: Date.now(),
            }
          } else if (instantCmd.kind === 'hotkey') {
            // Overlap resume with window list; when triggered from the focused Atrium Live bar,
            // focus the topmost non-Atrium window first so hotkeys hit the user's app instead of Live.
            const [, winSnap] = await Promise.all([
              callHost('computer.resume').catch(() => undefined),
              withTimeoutFallback(
                callHost('computer.window', { action: 'list', captureAfter: false }).catch(() => null),
                1_500,
                null,
              ),
            ])
            if (winSnap?.windows?.length && !winSnap.windows.some((w) => w.foreground)) {
              const targetWin = winSnap.windows.find((w) => !w.minimized)
              if (targetWin?.hwnd) {
                await withTimeoutFallback(
                  callHost('computer.window', { action: 'focus', handle: targetWin.hwnd, captureAfter: false }).catch(() => null),
                  1_500,
                  null,
                )
              }
            }
            await callHost('computer.keyboard', {
              action: 'hotkey',
              keys: instantCmd.keys,
              captureAfter: false,
            })
          }
          return {
            conversationId: opts.conversationId ?? '',
            steered: false,
            instant: {
              label: tr(instantCmd.labelZh, instantCmd.labelEn),
              elapsedMs: Math.max(1, Date.now() - startedAt),
            },
          }
        }
      }

      const preferredProviderId = opts.providerId?.trim() || cfg.skydiveProviderId?.trim()
      const preferredProvider =
        (preferredProviderId ? settings.getProvider(preferredProviderId) : undefined) ?? settings.activeProvider()
      const providerModels = preferredProvider
        ? Array.from(new Set([preferredProvider.model, ...(preferredProvider.models ?? [])].filter(Boolean)))
        : []
      const requestedModel =
        opts.model?.trim() ||
        (preferredProviderId && preferredProvider?.id === preferredProviderId ? cfg.skydiveModel?.trim() : undefined)
      const preferredModel =
        requestedModel && (providerModels.length === 0 || providerModels.includes(requestedModel))
          ? requestedModel
          : preferredProvider?.model

      let conversation = opts.conversationId ? await chats.get(opts.conversationId) : null
      if (!conversation) {
        conversation = await chats.create({
          workspace: cfg.workspace,
          providerId: preferredProvider?.id,
          model: preferredModel,
        })
        emit({ channel: 'chats', payload: chats.list() })
        emit({ channel: 'agent', payload: { type: 'conversation_sync', conversation } })
      } else if (
        preferredProvider &&
        (conversation.providerId !== preferredProvider.id || (preferredModel && conversation.model !== preferredModel))
      ) {
        await chats.setModel(conversation.id, preferredProvider.id, preferredModel)
        conversation = (await chats.get(conversation.id)) ?? conversation
        emit({ channel: 'chats', payload: chats.list() })
        emit({ channel: 'agent', payload: { type: 'conversation_sync', conversation } })
      }
      // Run independent pre-turn I/O concurrently (resume, snapshot capture, RelayPulse route sync,
      // and Live active-conversation binding) without re-hydrating the conversation from disk.
      let imgs = opts.images ? [...opts.images] : []
      let liveTurnContext: string | undefined
      const routeTarget = resolveConversationTarget(settings.listProviders(), settings.get().activeProviderId, conversation)
      const capturePromise =
        opts.autoCaptureScreen && imgs.length === 0
          ? (async () => {
              const useSom = opts.som ?? (cfg.skydiveSomOverlay !== false)
              const snap = await withTimeoutFallback(
                callHost('skydive.captureDesktopSnapshot', { som: useSom }).catch(() => null),
                6_000,
                null,
              )
              if (snap) return { snap, fallbackImg: null as ImageAttachment | null }
              const fallbackImg = await withTimeoutFallback(callHost('skydive.captureScreen').catch(() => null), 4_000, null)
              return { snap: null, fallbackImg }
            })()
          : Promise.resolve({ snap: null, fallbackImg: null as ImageAttachment | null })

      const [, capturedResult] = await Promise.all([
        withTimeoutFallback(callHost('computer.resume').catch(() => undefined), 1_500, undefined),
        capturePromise,
        withTimeoutFallback(ensureProviderRoute(routeTarget?.provider, routeTarget?.model), 4_000, undefined),
        withTimeoutFallback(callHost('skydive.setConversation', conversation.id).catch(() => null), 1_500, null),
      ])

      if (capturedResult.snap) {
        agent.recordDesktopSnapshot(conversation.id, capturedResult.snap)
        const img = toDesktopImageAttachment(capturedResult.snap, 'live-screen')
        if (img) imgs = [img]
        const appHint = inferAppLiveHints(capturedResult.snap.windows, process.platform)
        liveTurnContext =
          `[Live Desktop Snapshot — coordinates in desktop_mouse / desktop_batch / desktop_annotate map directly to this attached screenshot and its [d1].. UI element refs]\n` +
          formatDesktopSnapshotText(capturedResult.snap) +
          (appHint ? `\n${appHint}` : '')
      } else if (capturedResult.fallbackImg) {
        imgs = [capturedResult.fallbackImg]
      }
      const { steered } = agent.steerOrSend(conversation, opts.text, imgs.length > 0 ? imgs : undefined, {
        skydiveMode: mode,
        turnContext: liveTurnContext,
      })
      return { conversationId: conversation.id, steered }
    },
    'skydive.resume': async () => {
      await callHost('computer.resume')
      const st = await callHost('skydive.state')
      emit({ channel: 'skydive', payload: st })
      return st
    },
    'skydive.clearAnnotations': async () => {
      await callHost('computer.annotate', { action: 'clear' }).catch(() => undefined)
    },
    'policy.inspect': (workspace) => inspectWorkspacePolicy(workspace ?? settings.get().workspace),
    'policy.save': (workspace, scope, config) => saveWorkspacePolicy(workspace ?? settings.get().workspace, scope, config),
    'policy.checkPath': (workspace, targetPath, op) => {
      const ws = workspace ?? settings.get().workspace
      return op === 'write' ? evaluateFileWritePolicy(ws, targetPath) : evaluateFileReadPolicy(ws, targetPath)
    },
    'preview.list': (conversationId) => previews.list(conversationId),
    'preview.start': async (opts) => {
      const ws = opts.workspace ?? settings.get().workspace
      if (!ws) throw new Error('No workspace folder is set.')
      const cmdDecision = await evaluateCommandPolicy(ws, opts.command)
      if (!cmdDecision.allowed) {
        throw new Error(cmdDecision.reason ?? 'Blocked by project command security policy.')
      }
      const res = await previews.start({
        workspace: ws,
        command: opts.command,
        conversationId: opts.conversationId,
        url: opts.url,
        port: opts.port,
      })
      if (res.ready && res.server.url) {
        void browserBridge.open(res.server.url, opts.conversationId).catch(() => undefined)
      }
      return res
    },
    'preview.logs': (serverId) => previews.logs({ serverId }),
    'preview.stop': (serverId) => previews.stop(serverId),
    'fleet.list': (baseWorkspace) => fleet.list(baseWorkspace),
    'fleet.launch': (opts) =>
      fleet.launch({
        baseWorkspace: opts.baseWorkspace ?? settings.get().workspace ?? '',
        tasks: opts.tasks,
      }),
    'fleet.diff': (conversationId) => fleet.inspectDiff(conversationId),
    'fleet.merge': (conversationId, opts) => fleet.merge(conversationId, opts),
    'fleet.discard': (conversationId) => fleet.discard(conversationId),
    'fleet.stopAll': (baseWorkspace) => fleet.stopAll(baseWorkspace),
    'platform.scan': () => platform.scanAgents(),
    'platform.agents': () => platform.getAgents(),
    'platform.agentModels': (agentId, refresh) => platform.getAgentModels(agentId, refresh),
    'platform.updateAgent': (agentId, patch) => platform.updateAgent(agentId, patch),
    'platform.saveCustomAgent': (draft) => platform.saveCustomAgent(draft),
    'platform.removeCustomAgent': (agentId) => platform.removeCustomAgent(agentId),
    'platform.sessions': () => platform.listSessions(),
    'platform.getSession': (sessionId) => platform.getSession(sessionId),
    'platform.startSession': (req) => platform.startSession(req),
    'platform.sendFollowup': (sessionId, taskId, prompt) => platform.sendFollowup(sessionId, taskId, prompt),
    'platform.postBoardNote': (sessionId, note) => platform.postBoardNote(sessionId, note),
    'platform.stopTask': (sessionId, taskId) => platform.stopTask(sessionId, taskId),
    'platform.stopSession': (sessionId) => platform.stopSession(sessionId),
    'platform.stopAll': () => platform.stopAll(),
    'platform.deleteSession': (sessionId) => platform.deleteSession(sessionId),
    'platform.diffTask': (sessionId, taskId) => platform.diffTask(sessionId, taskId),
    'platform.mergeWorktree': (sessionId, taskId, opts) => platform.mergeWorktree(sessionId, taskId, opts),
    'platform.discardWorktree': (sessionId, taskId) => platform.discardWorktree(sessionId, taskId),
    'stats.usage': () => chats.summarizeUsage(),
  }
  const table = handlers as unknown as Record<string, Handler>
  attach = (port) => {
    const peer = new RpcPeer(port, table)
    windows.add(peer)
    port.on('message', (e) => void peer.receive(e.data))
    port.on('close', () => {
      windows.delete(peer)
      peer.dispose('Window closed')
    })
    port.start()
  }
  // Load saved plugins, MCP servers, memory, and scheduled automations before windows attach.
  await plugins.load()
  if (account.isConnected()) {
    await account.syncUnlockedPluginModels(plugins.hasFeature('deepseek-unfiltered')).catch(() => undefined)
  }
  await mcp.load({ lazyStdio: settings.get().mcpLazyLoad !== false })
  await memory.load()
  await artifactApps.load()
  void artifactApps
    .list()
    .then((items) =>
      callHost(
        'app.syncPinnedApps',
        items.map((x) => ({ id: x.id, title: x.title, alwaysOnTop: x.alwaysOnTop })),
      ),
    )
    .catch(() => undefined)
  await ideBridge.start().catch(() => undefined)
  await automations.load()
  await platform.load()
  automations.startScheduler()
  syncDesktopPrefs()
  await syncSkydiveConfig()
  if (settings.get().quickEntryShortcut) {
    void callHost('app.updateQuickShortcut', settings.get().quickEntryShortcut!).catch(() => undefined)
  }

  for (const port of waitingPorts.splice(0)) attach(port)

  // Schedule idle startup & periodic mark-and-sweep GC for unreferenced blobs (keeping <1h blobs safe).
  let blobGcStartTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    blobGcStartTimer = null
    void chats.gcBlobs().catch(() => undefined)
  }, 60_000)
  blobGcStartTimer.unref?.()
  let blobGcInterval: ReturnType<typeof setInterval> | null = setInterval(() => {
    void chats.gcBlobs().catch(() => undefined)
  }, 6 * 60 * 60 * 1000)
  blobGcInterval.unref?.()

  let stopping = false
  shutdown = () => {
    if (stopping) return
    stopping = true
    if (errorTaskbarTimer) {
      clearTimeout(errorTaskbarTimer)
      errorTaskbarTimer = null
    }
    if (blobGcStartTimer) {
      clearTimeout(blobGcStartTimer)
      blobGcStartTimer = null
    }
    if (blobGcInterval) {
      clearInterval(blobGcInterval)
      blobGcInterval = null
    }
    coalescer.dispose()
    agent.stopAll()
    previews.shutdown()
    terminal.shutdown()
    disposeSpeechWorker()
    closeAllRemoteConnections()
    const drain = (async () => {
      await Promise.allSettled([
        platform.shutdown(),
        automations.shutdown(),
        ideBridge.shutdown(),
        mcp.shutdown(),
      ])
      await chats.flushAll().catch(() => undefined)
    })()
    let hardTimer: ReturnType<typeof setTimeout> | null = null
    const deadline = new Promise<void>((resolve) => {
      hardTimer = setTimeout(resolve, 6_000)
      hardTimer.unref?.()
    })
    void Promise.race([drain, deadline])
      .finally(() => {
        if (hardTimer) clearTimeout(hardTimer)
        process.exit(0)
      })
  }
  process.on('SIGTERM', shutdown)
}

async function computeWorkspaceChanges(
  chats: ChatStore,
  checkpoints: CheckpointStore,
  fallbackWorkspace: string | undefined,
  conversationId?: string,
) {
  const conv = conversationId ? await chats.get(conversationId) : null
  const ws = conv?.workspace ?? fallbackWorkspace
  if (!ws) {
    return { workspace: undefined, isGit: false, isWorktree: false, items: [] }
  }
  const [gitStatus, linked, cpItems] = await Promise.all([
    getGitRepoStatus(ws),
    isLinkedWorktree(ws),
    conversationId ? checkpoints.entries(conversationId, ws) : Promise.resolve([]),
  ])
  const [gitItems, branches, aheadBehind] = gitStatus.isRepo
    ? await Promise.all([
        getGitChanges(ws, conv?.worktreeBaseBranch),
        listGitBranches(ws),
        getGitAheadBehind(ws),
      ])
    : [[], [], { ahead: 0, behind: 0 }]
  const merged = new Map(gitItems.map((item) => [item.path, item]))
  for (const cp of cpItems) merged.set(cp.path, cp)
  const items = [...merged.values()]
  if (conversationId) {
    const additions = items.reduce((s, x) => s + x.additions, 0)
    const deletions = items.reduce((s, x) => s + x.deletions, 0)
    await chats.setDiffStats(conversationId, { additions, deletions }).catch(() => undefined)
  }
  return {
    workspace: ws,
    isGit: gitStatus.isRepo,
    branch: conv?.worktreeBranch ?? gitStatus.branch,
    head: gitStatus.head,
    isWorktree: Boolean(conv?.worktreeBaseWorkspace) || linked,
    baseBranch: conv?.worktreeBaseBranch,
    branches,
    ahead: aheadBehind.ahead,
    behind: aheadBehind.behind,
    githubRepo: gitStatus.githubRepo,
    items,
  }
}

async function resolveDraftKey(settings: SettingsStore, draft: ProviderDraft): Promise<{ ok: true; key: string } | { ok: false; error: string }> {
  const key = draft.apiKey?.trim() || (draft.id ? await settings.providerKey(draft.id) : '')
  const local = /^https?:\/\/(localhost|127\.)/.test(draft.baseUrl)
  if (!key && !local) return { ok: false, error: tr('请先填写 API Key。', 'Enter an API key first.') }
  return { ok: true, key }
}

async function testDraft(settings: SettingsStore, draft: ProviderDraft) {
  const resolved = await resolveDraftKey(settings, draft)
  if (!resolved.ok) return resolved
  const stored = draft.id ? settings.getProvider(draft.id) : undefined
  return testConnection(stored?.managedBy ? { ...draft, managedBy: stored.managedBy } : draft, resolved.key)
}

async function fetchDraftModels(settings: SettingsStore, draft: ProviderDraft) {
  const resolved = await resolveDraftKey(settings, draft)
  if (!resolved.ok) return resolved
  return fetchProviderModels(draft, resolved.key)
}

async function suggestCommitMessage(
  settings: SettingsStore,
  chats: ChatStore,
  checkpoints: CheckpointStore,
  workspace: string | undefined,
  conversationId?: string,
  onBeforeModelCall?: (provider: ProviderConfig, model: string) => Promise<void>,
): Promise<string> {
  const changes = await computeWorkspaceChanges(chats, checkpoints, workspace ?? settings.get().workspace, conversationId)
  if (changes.items.length === 0) return ''
  const names = changes.items.slice(0, 3).map((i) => i.path.split('/').pop() ?? i.path)
  const fallback =
    changes.items.length <= 3
      ? `chore: update ${names.join(', ')}`
      : `chore: update ${names.slice(0, 2).join(', ')} and ${changes.items.length - 2} more files`

  const conv = conversationId ? await chats.get(conversationId) : null
  const resolved = resolveConversationTarget(settings.listProviders(), settings.get().activeProviderId, conv)
  const provider = resolved?.provider ?? settings.activeProvider()
  const model = resolved?.model ?? provider?.model ?? ''
  if (!provider || !provider.hasKey || !model) return fallback
  try {
    await onBeforeModelCall?.(provider, model)
    const apiKey = await settings.providerKey(provider.id)
    const endpoint = endpointFor(provider, apiKey, { model })
    const diffSnippet = changes.items
      .slice(0, 8)
      .map((i) => `[${i.status}] ${i.path} (+${i.additions}/-${i.deletions})\n${i.diff.slice(0, 1200)}`)
      .join('\n\n')
    const res = await chat(
      provider.protocol,
      endpoint,
      {
        model,
        system:
          'Generate ONE concise single-line Conventional Commit subject line (<= 72 chars, no quotes, no markdown fences, lowercase prefix like feat:, fix:, refactor:, chore:, docs:).',
        messages: [{ role: 'user', text: diffSnippet }],
        tools: [],
        signal: AbortSignal.timeout(10_000),
        maxTokens: 80,
      },
      { onText: () => undefined },
    )
    const firstLine = res.text.trim().replace(/^[`"']+|[`"']+$/g, '').split('\n')[0]?.trim()
    return firstLine && firstLine.length <= 100 ? firstLine : fallback
  } catch {
    return fallback
  }
}

async function send(
  chats: ChatStore,
  agent: AgentLoop,
  conversationId: string,
  text: string,
  images?: ImageAttachment[],
  documents?: DocumentAttachment[],
  files?: FileAttachment[],
): Promise<void> {
  const conversation = await chats.get(conversationId)
  if (!conversation) throw new Error(`No chat with id "${conversationId}".`)
  if (agent.busy(conversationId)) throw new Error('This chat is already working on something.')
  // Runs in the background; progress arrives as events. This resolves once
  // the turn has been accepted, not when it finishes.
  void agent.run(conversation, text, images, documents, undefined, files).catch((err) => {
    process.stderr.write(`agent run failed: ${errorText(err)}\n`)
  })
}

async function regenerate(chats: ChatStore, agent: AgentLoop, conversationId: string): Promise<void> {
  const conversation = await chats.get(conversationId)
  if (!conversation) throw new Error(`No chat with id "${conversationId}".`)
  if (agent.busy(conversationId)) throw new Error('This chat is already working on something.')
  void agent.regenerate(conversation).catch((err) => {
    process.stderr.write(`agent regenerate failed: ${errorText(err)}\n`)
  })
}

void main().catch((err) => {
  process.stderr.write(`core failed to start: ${errorText(err)}\n`)
  process.exit(1)
})
