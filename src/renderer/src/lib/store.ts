// One small external store for the whole UI. Core events update it; views
// read it with useStore(selector).
import { useCallback, useSyncExternalStore } from 'react'
import type { CoreEvent } from '@shared/ipc.ts'
import { shouldCarryOverPlanToNextTurn } from '@shared/plan.ts'
import type {
  ActivePluginThemePayload,
  AgentErrorKind,
  AgentEvent,
  AppSettings,
  ApprovalRequest,
  AttachedExternalFile,
  AutomationRule,
  BrowserSnapshot,
  ComputerUseMode,
  Conversation,
  ConversationMeta,
  ConversationPlan,
  DiffReviewComment,
  IdeBridgeStatus,
  ImageAttachment,
  InstalledPlugin,
  KnowledgeStats,
  McpServerConfig,
  McpServerStatus,
  MemoryItem,
  OrchestratorPhase,
  PinnedArtifactApp,
  PluginCandidate,
  ProviderConfig,
  QueuedMessage,
  RelayPulseAccountState,
  SandboxCapabilities,
  SkillInfo,
  SkydiveState,
  TerminalSessionInfo,
  TokenUsage,
  ToolRunStatus,
  UpdateState,
} from '@shared/types.ts'
import type { PreviewServerInfo } from '@shared/studio_features.ts'
import type {
  PlatformAgentProfile,
  PlatformEvent,
  PlatformSession,
  PlatformSessionSummary,
} from '@shared/platform.ts'
import { call, getProvidersMutationSeq, getSettingsMutationSeq, shell } from './api.ts'
import { RELAYPULSE_DEFAULT_ORIGIN } from '@shared/relaypulse.ts'
import { DEFAULT_SKYDIVE_SHORTCUT } from '@shared/skydive.ts'

export type View = 'chat' | 'connections' | 'market' | 'automations' | 'knowledge' | 'platform' | 'apps' | 'settings'

export type SettingsSection =
  | 'general'
  | 'models'
  | 'code'
  | 'cowork'
  | 'usage'
  | 'import'
  | 'system'
  | 'developer'
  | 'plugins'
  | 'skills'
  | 'connectors'
  | 'marketplace'

export interface NavEntry {
  view: View
  chatId: string | null
  connectionsTab?: 'mcp' | 'skills' | 'plugins'
}

function sameNav(a: NavEntry, b: NavEntry): boolean {
  if (a.view !== b.view) return false
  if (a.view === 'chat' && a.chatId !== b.chatId) return false
  if (a.view === 'connections' && (a.connectionsTab ?? 'mcp') !== (b.connectionsTab ?? 'mcp')) return false
  return true
}

export interface LiveTurn {
  busy: boolean
  stopping?: boolean
  hasText: boolean
  hasReasoning: boolean
  tools: Record<string, { status: ToolRunStatus; output?: string; images?: ImageAttachment[] }>
  approvals: ApprovalRequest[]
  compacting?: { active: boolean; auto?: boolean }
  orchestrator?: {
    phase: OrchestratorPhase
    model: string
    providerName?: string
    plannerModel: string
    executorModel: string
    handoffCount: number
  }
  plan?: ConversationPlan | null
  retryWait?: {
    attempt: number
    maxAttempts: number
    delayMs: number
    startedAt: number
    status?: number
    reason: string
  }
  error?: string
  errorKind?: AgentErrorKind
  errorStatus?: number
  endReason?: 'done' | 'aborted' | 'error' | 'max_rounds' | 'truncated'
  truncation?: 'token_limit' | 'stream_interrupted'
}

export interface StreamTurn {
  text: string
  reasoning: string
}

export interface ChatDraft {
  text: string
  files: string[]
  externalFiles: AttachedExternalFile[]
  images: ImageAttachment[]
}

export const EMPTY_DRAFT: ChatDraft = { text: '', files: [], externalFiles: [], images: [] }

export interface State {
  ready: boolean
  view: View
  connectionsTab: 'mcp' | 'skills' | 'plugins'
  navHistory: NavEntry[]
  navIndex: number
  sidebarOpen: boolean
  paletteOpen: boolean
  shortcutsOpen: boolean
  fleetOpen: boolean
  policyOpen: boolean
  sessionImportOpen: boolean
  settingsOpen: boolean
  settingsSection: SettingsSection
  settings: AppSettings | null
  providers: ProviderConfig[]
  account: RelayPulseAccountState
  accountModalOpen: boolean
  servers: McpServerConfig[]
  statuses: Record<string, McpServerStatus>
  skills: SkillInfo[]
  plugins: InstalledPlugin[]
  activePluginTheme: ActivePluginThemePayload | null
  archiveModeOpen: boolean
  bootReplaySeq: number
  discoveredPlugins: PluginCandidate[]
  pluginDiscoveryOpen: boolean
  terminalSessions: TerminalSessionInfo[]
  activeTerminalId: string | null
  terminalRequestedOpen: number
  automations: AutomationRule[]
  sandboxInfo: SandboxCapabilities | null
  memories: MemoryItem[]
  knowledge: KnowledgeStats | null
  knowledgeTab: 'knowledge' | 'memory'
  browserSnapshot: BrowserSnapshot | null
  browserSnapshotsByChat: Record<string, BrowserSnapshot>
  browserRequestedOpen: number
  browserOcclusionCount?: number
  previewServers: PreviewServerInfo[]
  chats: ConversationMeta[]
  activeChatId: string | null
  newChatUseWorktree: boolean
  conversations: Record<string, Conversation>
  live: Record<string, LiveTurn>
  streams: Record<string, StreamTurn>
  unreadChats: Record<string, boolean>
  queued: Record<string, QueuedMessage[]>
  sideChats: Record<
    string,
    {
      queryId: string
      question: string
      answer: string
      running: boolean
      model?: string
      usage?: TokenUsage
      error?: string
    }
  >
  diffComments: Record<string, DiffReviewComment[]>
  drafts: Record<string, ChatDraft>
  sessionAllows: string[]
  changesRevision: number
  appVersion: string
  update: UpdateState | null
  updatePromptForced: boolean
  snoozedUpdateKey: string | null
  platformAgents: PlatformAgentProfile[]
  platformSessions: PlatformSessionSummary[]
  platformSessionsById: Record<string, PlatformSession>
  platformActiveSessionId: string | null
  pinnedApps: PinnedArtifactApp[]
  ideStatus: IdeBridgeStatus | null
  skydive: SkydiveState
  toast: { id: number; text: string; tone: 'ok' | 'error' } | null
}

const DRAFTS_STORAGE_KEY = 'atrium.drafts.v1'

function loadPersistedDrafts(): Record<string, ChatDraft> {
  try {
    const raw = localStorage.getItem(DRAFTS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, ChatDraft> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.length > 0 && v.length <= 16_000) {
        out[k] = { ...EMPTY_DRAFT, text: v }
      }
    }
    return out
  } catch {
    return {}
  }
}

let draftPersistTimer: ReturnType<typeof setTimeout> | null = null
function schedulePersistDrafts(drafts: Record<string, ChatDraft>): void {
  if (draftPersistTimer) clearTimeout(draftPersistTimer)
  draftPersistTimer = setTimeout(() => {
    draftPersistTimer = null
    try {
      const compact: Record<string, string> = {}
      const entries = Object.entries(drafts)
        .filter(([, d]) => Boolean(d?.text?.trim()))
        .slice(-40)
      for (const [k, d] of entries) {
        compact[k] = d.text.slice(0, 16_000)
      }
      localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(compact))
    } catch {
      /* ignore quota error */
    }
  }, 250)
}

let state: State = {
  ready: false,
  view: 'chat',
  connectionsTab: 'mcp',
  navHistory: [{ view: 'chat', chatId: null }],
  navIndex: 0,
  sidebarOpen: localStorage.getItem('atrium.sidebar') !== 'closed',
  paletteOpen: false,
  shortcutsOpen: false,
  fleetOpen: false,
  policyOpen: false,
  sessionImportOpen: false,
  settingsOpen: false,
  settingsSection: 'general',
  settings: null,
  providers: [],
  account: { origin: RELAYPULSE_DEFAULT_ORIGIN, connected: false },
  accountModalOpen: false,
  servers: [],
  statuses: {},
  skills: [],
  plugins: [],
  activePluginTheme: null,
  archiveModeOpen: false,
  bootReplaySeq: 0,
  discoveredPlugins: [],
  pluginDiscoveryOpen: false,
  terminalSessions: [],
  activeTerminalId: null,
  terminalRequestedOpen: 0,
  automations: [],
  sandboxInfo: null,
  memories: [],
  knowledge: null,
  knowledgeTab: 'knowledge',
  browserSnapshot: null,
  browserSnapshotsByChat: {},
  browserRequestedOpen: 0,
  browserOcclusionCount: 0,
  previewServers: [],
  chats: [],
  activeChatId: null,
  newChatUseWorktree: false,
  conversations: {},
  live: {},
  streams: {},
  unreadChats: {},
  queued: {},
  sideChats: {},
  diffComments: {},
  drafts: loadPersistedDrafts(),
  sessionAllows: [],
  changesRevision: 0,
  appVersion: '',
  update: null,
  updatePromptForced: false,
  snoozedUpdateKey: null,
  platformAgents: [],
  platformSessions: [],
  platformSessionsById: {},
  platformActiveSessionId: null,
  pinnedApps: [],
  ideStatus: null,
  skydive: {
    enabled: false,
    open: false,
    mode: 'collaborate',
    paused: false,
    shortcut: DEFAULT_SKYDIVE_SHORTCUT,
    conversationId: null,
    annotationCount: 0,
  },
  toast: null,
}

const listeners = new Set<() => void>()

export function getState(): State {
  return state
}

export function setState(patch: Partial<State> | ((s: State) => Partial<State>)): void {
  const next = typeof patch === 'function' ? patch(state) : patch
  let merged = { ...state, ...next }
  if (next.settings && next.settings.orchestratorEnabled !== true) {
    let clearedLive: Record<string, LiveTurn> | null = null
    for (const [cid, turn] of Object.entries(merged.live)) {
      if (turn?.orchestrator) {
        if (!clearedLive) clearedLive = { ...merged.live }
        clearedLive[cid] = { ...turn, orchestrator: undefined }
      }
    }
    if (clearedLive) merged = { ...merged, live: clearedLive }
  }
  state = merged
  for (const l of listeners) l()
}

const subscribeStore = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useStore<T>(selector: (s: State) => T): T {
  return useSyncExternalStore(subscribeStore, () => selector(state))
}

const browserOccluders = new Set<string>()
let browserOccluderSeq = 0

export function pushBrowserOcclusion(id?: string): () => void {
  const token = id ?? `occ_${++browserOccluderSeq}`
  if (!browserOccluders.has(token)) {
    browserOccluders.add(token)
    setState({ browserOcclusionCount: browserOccluders.size })
  }
  let released = false
  return () => {
    if (released) return
    released = true
    if (browserOccluders.delete(token)) {
      setState({ browserOcclusionCount: browserOccluders.size })
    }
  }
}

export function isUpdatePromptVisible(s: State): boolean {
  const update = s.update
  const status = update?.status
  const activeStage = status === 'available' || status === 'downloading' || status === 'downloaded'
  if (!update || !activeStage) return false
  const forced = s.updatePromptForced
  const stageKey = `${status}:${update.version ?? ''}`
  const skippedThis =
    !forced &&
    status === 'available' &&
    update.source !== 'manual' &&
    Boolean(update.version && s.settings?.skippedUpdateVersion === update.version)
  const hiddenOnSettings = !forced && s.settingsOpen
  const snoozedThis = !forced && s.snoozedUpdateKey === stageKey
  return !skippedThis && !hiddenOnSettings && !snoozedThis
}

export function isBrowserOccluded(s: State): boolean {
  return Boolean(
    s.settingsOpen ||
      s.paletteOpen ||
      s.shortcutsOpen ||
      s.fleetOpen ||
      s.policyOpen ||
      s.sessionImportOpen ||
      s.accountModalOpen ||
      s.pluginDiscoveryOpen ||
      s.archiveModeOpen ||
      (s.browserOcclusionCount ?? 0) > 0 ||
      isUpdatePromptVisible(s),
  )
}

const emptyTurn = (): LiveTurn => ({ busy: false, hasText: false, hasReasoning: false, tools: {}, approvals: [] })
const EMPTY_STREAM: StreamTurn = { text: '', reasoning: '' }
const activeStreams = new Map<string, StreamTurn>()
const noopUnsub = () => undefined

export function liveFor(s: State, id: string | null): LiveTurn {
  return (id && s.live[id]) || EMPTY
}
export function getChatStream(id: string | null): StreamTurn {
  if (!id) return EMPTY_STREAM
  return activeStreams.get(id) ?? state.streams[id] ?? EMPTY_STREAM
}
export function streamFor(s: State, id: string | null): StreamTurn {
  if (!id) return EMPTY_STREAM
  return activeStreams.get(id) ?? s.streams[id] ?? EMPTY_STREAM
}
export function useChatStream(id: string | null): StreamTurn {
  const subscribe = useCallback(
    (onStoreChange: () => void) => (id ? subscribeStream(id, onStoreChange) : noopUnsub),
    [id],
  )
  return useSyncExternalStore(subscribe, () => getChatStream(id))
}
const EMPTY = emptyTurn()
const autoOpenedBrowserChats = new Set<string>()

export function browserSnapshotFor(s: State, chatId: string | null | undefined): BrowserSnapshot | null {
  if (chatId) {
    return s.browserSnapshotsByChat[chatId] ?? (s.browserSnapshot?.conversationId === chatId ? s.browserSnapshot : null)
  }
  return s.browserSnapshotsByChat['__default__'] ?? (!s.browserSnapshot?.conversationId ? s.browserSnapshot : null)
}

export function setBrowserSnapshot(snap: BrowserSnapshot, fallbackChatId?: string | null): void {
  const key = snap.conversationId || fallbackChatId || '__default__'
  const normalized = !snap.conversationId && fallbackChatId ? { ...snap, conversationId: fallbackChatId } : snap
  setState((s) => ({
    browserSnapshotsByChat: { ...s.browserSnapshotsByChat, [key]: normalized },
    ...(!normalized.conversationId || normalized.conversationId === s.activeChatId ? { browserSnapshot: normalized } : {}),
  }))
}

const streamListeners = new Map<string, Set<(stream: StreamTurn) => void>>()
export function subscribeStream(id: string, cb: (stream: StreamTurn) => void): () => void {
  let set = streamListeners.get(id)
  if (!set) {
    set = new Set()
    streamListeners.set(id, set)
  }
  set.add(cb)
  return () => {
    const s = streamListeners.get(id)
    if (s) {
      s.delete(cb)
      if (s.size === 0) streamListeners.delete(id)
    }
  }
}

const pendingStreamDeltas = new Map<string, { text: string; reasoning: string }>()
let streamFlushHandle: number | ReturnType<typeof setTimeout> | null = null
let streamFlushUsesRaf = false

function notifyStreamListeners(id: string, nextStream: StreamTurn): void {
  const subs = streamListeners.get(id)
  if (!subs) return
  for (const fn of subs) fn(nextStream)
}

function scheduleStreamFlush(): void {
  if (streamFlushHandle !== null) return
  if (typeof requestAnimationFrame === 'function') {
    streamFlushUsesRaf = true
    streamFlushHandle = requestAnimationFrame(() => {
      streamFlushHandle = null
      flushStreamDeltas()
    })
  } else {
    streamFlushUsesRaf = false
    streamFlushHandle = setTimeout(() => {
      streamFlushHandle = null
      flushStreamDeltas()
    }, 16)
  }
}

export function flushStreamDeltas(): void {
  if (streamFlushHandle !== null) {
    if (streamFlushUsesRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(streamFlushHandle as number)
    } else {
      clearTimeout(streamFlushHandle as ReturnType<typeof setTimeout>)
    }
    streamFlushHandle = null
  }
  if (pendingStreamDeltas.size === 0) return
  const batch = new Map(pendingStreamDeltas)
  pendingStreamDeltas.clear()

  const updatedStreams: Array<[string, StreamTurn]> = []
  const liveUpdates: Array<{ id: string; needTextFlag: boolean; needReasoningFlag: boolean }> = []
  for (const [id, delta] of batch) {
    const curStream = activeStreams.get(id) ?? state.streams[id] ?? EMPTY_STREAM
    const merged: StreamTurn = {
      text: delta.text ? curStream.text + delta.text : curStream.text,
      reasoning: delta.reasoning ? curStream.reasoning + delta.reasoning : curStream.reasoning,
    }
    activeStreams.set(id, merged)
    updatedStreams.push([id, merged])

    const curTurn = state.live[id] ?? emptyTurn()
    const needTextFlag = Boolean(delta.text) && !curTurn.hasText
    const needReasoningFlag = Boolean(delta.reasoning) && !curTurn.hasReasoning
    if (needTextFlag || needReasoningFlag) {
      liveUpdates.push({ id, needTextFlag, needReasoningFlag })
    }
  }

  if (liveUpdates.length > 0) {
    setState((s) => {
      const nextLive = { ...s.live }
      for (const u of liveUpdates) {
        const curTurn = nextLive[u.id] ?? emptyTurn()
        nextLive[u.id] = {
          ...curTurn,
          ...(u.needTextFlag ? { hasText: true } : {}),
          ...(u.needReasoningFlag ? { hasReasoning: true } : {}),
        }
      }
      return { live: nextLive }
    })
  }

  for (const [id, merged] of updatedStreams) {
    notifyStreamListeners(id, merged)
  }
}

function queueStreamDelta(id: string, kind: 'text' | 'reasoning', chunk: string): void {
  if (!chunk) return
  let entry = pendingStreamDeltas.get(id)
  if (!entry) {
    entry = { text: '', reasoning: '' }
    pendingStreamDeltas.set(id, entry)
  }
  entry[kind] += chunk
  scheduleStreamFlush()
}

function resetStream(id: string): void {
  pendingStreamDeltas.delete(id)
  activeStreams.delete(id)
  if (id in state.streams) {
    setState((s) => {
      if (!(id in s.streams)) return {}
      const nextStreams = { ...s.streams }
      delete nextStreams[id]
      return { streams: nextStreams }
    })
  }
  notifyStreamListeners(id, EMPTY_STREAM)
}

export function draftKey(chatId: string | null): string {
  return chatId ?? '__new__'
}

export function updateDraft(chatId: string | null, fn: (cur: ChatDraft) => ChatDraft): void {
  const key = draftKey(chatId)
  setState((s) => {
    const cur = s.drafts[key] ?? EMPTY_DRAFT
    const next = fn(cur)
    const nextDrafts = { ...s.drafts, [key]: next }
    schedulePersistDrafts(nextDrafts)
    return { drafts: nextDrafts }
  })
}

export function diffReviewKey(chatId: string | null, workspace?: string): string {
  return workspace ? `${chatId ?? '__new__'}::${workspace}` : chatId ?? '__new__'
}

export function addDiffComment(key: string, comment: Omit<DiffReviewComment, 'id'>): void {
  const id = `rc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
  setState((s) => ({
    diffComments: {
      ...s.diffComments,
      [key]: [...(s.diffComments[key] ?? []), { ...comment, id }],
    },
  }))
}

export function updateDiffComment(key: string, id: string, body: string): void {
  const clean = body.trim()
  if (!clean) {
    removeDiffComment(key, id)
    return
  }
  setState((s) => ({
    diffComments: {
      ...s.diffComments,
      [key]: (s.diffComments[key] ?? []).map((c) => (c.id === id ? { ...c, body: clean } : c)),
    },
  }))
}

export function removeDiffComment(key: string, id: string): void {
  setState((s) => ({
    diffComments: {
      ...s.diffComments,
      [key]: (s.diffComments[key] ?? []).filter((c) => c.id !== id),
    },
  }))
}

export function clearDiffComments(key: string): void {
  setState((s) => {
    const next = { ...s.diffComments }
    delete next[key]
    return { diffComments: next }
  })
}

const pendingSideDeltas = new Map<string, { queryId: string; text: string }>()
let sideFlushHandle: number | ReturnType<typeof setTimeout> | null = null
let sideFlushUsesRaf = false

function scheduleSideDeltaFlush(): void {
  if (sideFlushHandle !== null) return
  if (typeof requestAnimationFrame === 'function') {
    sideFlushUsesRaf = true
    sideFlushHandle = requestAnimationFrame(() => {
      sideFlushHandle = null
      flushSideDeltas()
    })
  } else {
    sideFlushUsesRaf = false
    sideFlushHandle = setTimeout(() => {
      sideFlushHandle = null
      flushSideDeltas()
    }, 16)
  }
}

export function flushSideDeltas(): void {
  if (sideFlushHandle !== null) {
    if (sideFlushUsesRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(sideFlushHandle as number)
    } else {
      clearTimeout(sideFlushHandle as ReturnType<typeof setTimeout>)
    }
    sideFlushHandle = null
  }
  if (pendingSideDeltas.size === 0) return
  const batch = new Map(pendingSideDeltas)
  pendingSideDeltas.clear()

  setState((s) => {
    let nextSideChats: State['sideChats'] | null = null
    for (const [id, delta] of batch) {
      const cur = (nextSideChats ?? s.sideChats)[id]
      if (!cur || cur.queryId !== delta.queryId) continue
      if (!nextSideChats) nextSideChats = { ...s.sideChats }
      nextSideChats[id] = { ...cur, answer: cur.answer + delta.text }
    }
    return nextSideChats ? { sideChats: nextSideChats } : {}
  })
}

function queueSideDelta(id: string, queryId: string, chunk: string): void {
  if (!chunk) return
  const existing = pendingSideDeltas.get(id)
  if (existing && existing.queryId === queryId) {
    existing.text += chunk
  } else {
    pendingSideDeltas.set(id, { queryId, text: chunk })
  }
  scheduleSideDeltaFlush()
}

function updateTurn(id: string, fn: (t: LiveTurn) => Partial<LiveTurn>): void {
  setState((s) => {
    const cur = s.live[id] ?? emptyTurn()
    return { live: { ...s.live, [id]: { ...cur, ...fn(cur) } } }
  })
}

function onAgent(e: AgentEvent): void {
  if (e.type === 'approval') {
    const id = e.request.conversationId
    updateTurn(id, (t) => ({ approvals: [...t.approvals, e.request] }))
    return
  }
  if (e.type === 'conversation_sync') {
    const conv = e.conversation
    setState((s) => {
      const curLive = s.live[conv.id]
      if (!curLive || curLive.plan === undefined) {
        return { conversations: { ...s.conversations, [conv.id]: conv } }
      }
      const { plan: _droppedPlan, ...restLive } = curLive
      return {
        conversations: { ...s.conversations, [conv.id]: conv },
        live: { ...s.live, [conv.id]: restLive },
      }
    })
    return
  }
  if (e.type === 'queue_sync') {
    setState((s) => ({ queued: { ...s.queued, [e.conversationId]: e.items } }))
    return
  }
  if (e.type === 'queue_restored') {
    const restoredText = e.items
      .map((item) => item.text.trim())
      .filter(Boolean)
      .join('\n\n')
    if (restoredText) {
      updateDraft(e.conversationId, (cur) => ({
        ...cur,
        text: cur.text.trim() ? `${restoredText}\n\n${cur.text}` : restoredText,
      }))
    }
    return
  }
  const id = e.conversationId
  switch (e.type) {
    case 'turn_start': {
      resetStream(id)
      return setState((s) => {
        const conv = s.conversations[id]
        const carryPlan = conv ? shouldCarryOverPlanToNextTurn(conv.plan, conv.messages) : false
        return {
          live: {
            ...s.live,
            [id]: {
              ...emptyTurn(),
              busy: true,
              ...(carryPlan ? {} : { plan: null }),
            },
          },
        }
      })
    }
    case 'text_delta':
      if (state.live[id]?.retryWait) updateTurn(id, () => ({ retryWait: undefined }))
      queueStreamDelta(id, 'text', e.text)
      return
    case 'reasoning_delta':
      if (state.live[id]?.retryWait) updateTurn(id, () => ({ retryWait: undefined }))
      queueStreamDelta(id, 'reasoning', e.text)
      return
    case 'retry_wait':
      return updateTurn(id, () => ({
        retryWait: {
          attempt: e.attempt,
          maxAttempts: e.maxAttempts,
          delayMs: e.delayMs,
          startedAt: Date.now(),
          status: e.status,
          reason: e.reason,
        },
      }))
    case 'tool_call':
      if ((e.call.name.startsWith('browser_') || e.call.name === 'preview_start') && !autoOpenedBrowserChats.has(id) && getState().activeChatId === id) {
        autoOpenedBrowserChats.add(id)
        requestOpenBrowserDrawer()
      }
      return updateTurn(id, (t) => ({ tools: { ...t.tools, [e.call.id]: { status: 'running' } } }))
    case 'tool_status':
      return updateTurn(id, (t) => ({
        tools: {
          ...t.tools,
          [e.toolCallId]: {
            status: e.status,
            output: e.output ?? t.tools[e.toolCallId]?.output,
            images: e.images ?? t.tools[e.toolCallId]?.images,
          },
        },
        approvals: e.status === 'awaiting_approval' ? t.approvals : t.approvals.filter((a) => a.toolCallId !== e.toolCallId),
      }))
    case 'message_saved':
      if (e.message.role === 'assistant') {
        pendingStreamDeltas.delete(id)
        activeStreams.delete(id)
        setState((s) => {
          const nextStreams = id in s.streams ? { ...s.streams } : null
          if (nextStreams) delete nextStreams[id]
          const conv = s.conversations[id]
          const curTurn = s.live[id] ?? emptyTurn()
          const nextLive =
            curTurn.hasText || curTurn.hasReasoning
              ? { ...s.live, [id]: { ...curTurn, hasText: false, hasReasoning: false } }
              : s.live
          return {
            ...(nextStreams ? { streams: nextStreams } : {}),
            ...(nextLive !== s.live ? { live: nextLive } : {}),
            ...(conv ? { conversations: { ...s.conversations, [id]: { ...conv, messages: [...conv.messages, e.message] } } } : {}),
          }
        })
        notifyStreamListeners(id, EMPTY_STREAM)
        return
      }
      setState((s) => {
        const conv = s.conversations[id]
        if (!conv) return {}
        return { conversations: { ...s.conversations, [id]: { ...conv, messages: [...conv.messages, e.message] } } }
      })
      return
    case 'compacting':
      return updateTurn(id, () => ({ compacting: e.active ? { active: true, auto: e.auto } : undefined }))
    case 'orchestrator_phase':
      return updateTurn(id, () => ({
        orchestrator: {
          phase: e.phase,
          model: e.model,
          providerName: e.providerName,
          plannerModel: e.plannerModel,
          executorModel: e.executorModel,
          handoffCount: e.handoffCount,
        },
      }))
    case 'orchestrator_clear':
      return updateTurn(id, () => ({ orchestrator: undefined }))
    case 'plan_update':
      setState((s) => {
        const conv = s.conversations[id]
        const curLive = s.live[id] ?? emptyTurn()
        return {
          ...(conv ? { conversations: { ...s.conversations, [id]: { ...conv, plan: e.plan ?? undefined } } } : {}),
          live: { ...s.live, [id]: { ...curLive, plan: e.plan } },
        }
      })
      return
    case 'hook_event':
      if (e.decision === 'block' || e.decision === 'warn') {
        const msg = e.message ? `: ${e.message}` : ''
        toast(`[${e.pluginName} · ${e.event}]${msg}`, e.decision === 'block' ? 'error' : 'ok')
      }
      return
    case 'side_delta':
      queueSideDelta(id, e.queryId, e.text)
      return
    case 'side_done':
      flushSideDeltas()
      setState((s) => {
        const cur = s.sideChats[id]
        if (!cur || cur.queryId !== e.queryId) return {}
        return {
          sideChats: {
            ...s.sideChats,
            [id]: {
              ...cur,
              running: false,
              answer: e.answer || cur.answer,
              ...(e.model ? { model: e.model } : {}),
              ...(e.usage ? { usage: e.usage } : {}),
              ...(e.error ? { error: e.error } : {}),
            },
          },
        }
      })
      return
    case 'error':
      flushStreamDeltas()
      return updateTurn(id, () => ({
        retryWait: undefined,
        error: e.message,
        errorKind: e.errorKind,
        errorStatus: e.status,
      }))
    case 'turn_end': {
      pendingStreamDeltas.delete(id)
      activeStreams.delete(id)
      setState((s) => {
        const isCurrentVisible = s.view === 'chat' && s.activeChatId === id
        const nextStreams = id in s.streams ? { ...s.streams } : null
        if (nextStreams) delete nextStreams[id]
        return {
          ...(nextStreams ? { streams: nextStreams } : {}),
          changesRevision: s.changesRevision + 1,
          ...(!isCurrentVisible ? { unreadChats: { ...s.unreadChats, [id]: true } } : {}),
        }
      })
      notifyStreamListeners(id, EMPTY_STREAM)
      void call('agent.allows').then((sessionAllows) => setState({ sessionAllows })).catch(() => undefined)
      return updateTurn(id, () => ({
        busy: false,
        stopping: false,
        hasText: false,
        hasReasoning: false,
        tools: {},
        approvals: [],
        compacting: undefined,
        retryWait: undefined,
        orchestrator: undefined,
        endReason: e.reason,
        truncation: e.truncation,
      }))
    }
  }
}

const terminalChunkListeners = new Map<string, Set<(chunk: string) => void>>()

export function subscribeTerminalOutput(id: string, cb: (chunk: string) => void): () => void {
  let set = terminalChunkListeners.get(id)
  if (!set) {
    set = new Set()
    terminalChunkListeners.set(id, set)
  }
  set.add(cb)
  return () => {
    const s = terminalChunkListeners.get(id)
    if (s) {
      s.delete(cb)
      if (s.size === 0) terminalChunkListeners.delete(id)
    }
  }
}

export function requestOpenTerminalDrawer(): void {
  setState((s) => ({
    view: 'chat',
    terminalRequestedOpen: s.terminalRequestedOpen + 1,
  }))
}

export function requestOpenBrowserDrawer(): void {
  setState((s) => ({
    view: 'chat',
    browserRequestedOpen: s.browserRequestedOpen + 1,
  }))
}

export async function refreshKnowledgeAndMemory(workspace?: string): Promise<void> {
  const ws = workspace ?? getState().settings?.workspace
  const [memories, knowledge] = await Promise.all([
    call('memory.list', ws).catch(() => [] as MemoryItem[]),
    call('knowledge.status', ws).catch(() => null),
  ])
  setState({ memories, knowledge })
}

const pendingPlatformDeltas = new Map<string, { sessionId: string; taskId: string; output: string; thinking: string }>()
let platformFlushHandle: number | ReturnType<typeof setTimeout> | null = null
let platformFlushUsesRaf = false

function schedulePlatformDeltaFlush(): void {
  if (platformFlushHandle !== null) return
  if (typeof requestAnimationFrame === 'function') {
    platformFlushUsesRaf = true
    platformFlushHandle = requestAnimationFrame(() => {
      platformFlushHandle = null
      flushPlatformDeltas()
    })
  } else {
    platformFlushUsesRaf = false
    platformFlushHandle = setTimeout(() => {
      platformFlushHandle = null
      flushPlatformDeltas()
    }, 16)
  }
}

export function flushPlatformDeltas(): void {
  if (platformFlushHandle !== null) {
    if (platformFlushUsesRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(platformFlushHandle as number)
    } else {
      clearTimeout(platformFlushHandle as ReturnType<typeof setTimeout>)
    }
    platformFlushHandle = null
  }
  if (pendingPlatformDeltas.size === 0) return
  const batch = new Map(pendingPlatformDeltas)
  pendingPlatformDeltas.clear()

  setState((s) => {
    let nextSessionsById: Record<string, PlatformSession> | null = null
    for (const delta of batch.values()) {
      const sourceSessions: Record<string, PlatformSession> = nextSessionsById ?? s.platformSessionsById
      const sess: PlatformSession | undefined = sourceSessions[delta.sessionId]
      if (!sess) continue
      const idx = sess.tasks.findIndex((t) => t.id === delta.taskId)
      if (idx < 0) continue
      const target = sess.tasks[idx]!
      const nextTasks = [...sess.tasks]
      nextTasks[idx] = {
        ...target,
        ...(delta.output ? { output: target.output + delta.output } : {}),
        ...(delta.thinking ? { thinking: (target.thinking ?? '') + delta.thinking } : {}),
      }
      if (!nextSessionsById) nextSessionsById = { ...s.platformSessionsById }
      nextSessionsById[delta.sessionId] = { ...sess, tasks: nextTasks }
    }
    return nextSessionsById ? { platformSessionsById: nextSessionsById } : {}
  })
}

function onPlatform(p: PlatformEvent): void {
  if (p.type === 'agents') {
    setState({ platformAgents: p.agents })
    return
  }
  if (p.type === 'sessions_list') {
    setState({ platformSessions: p.sessions })
    return
  }
  if (p.type === 'session_update') {
    flushPlatformDeltas()
    const sess = p.session
    const summary: PlatformSessionSummary = {
      id: sess.id,
      title: sess.title,
      workspace: sess.workspace,
      commanderId: sess.commanderId,
      workerIds: [...sess.workerIds],
      useWorktrees: sess.useWorktrees,
      status: sess.status,
      taskCount: sess.tasks.length,
      runningCount: sess.tasks.filter((t) => t.status === 'running').length,
      createdAt: sess.createdAt,
      updatedAt: sess.updatedAt,
    }
    setState((s) => {
      const rest = s.platformSessions.filter((x) => x.id !== sess.id)
      return {
        platformSessionsById: { ...s.platformSessionsById, [sess.id]: sess },
        platformSessions: [summary, ...rest].sort((a, b) => b.updatedAt - a.updatedAt),
        platformActiveSessionId: s.platformActiveSessionId ?? sess.id,
      }
    })
    return
  }
  if (p.type === 'task_log') {
    flushPlatformDeltas()
    setState((s) => {
      const sess = s.platformSessionsById[p.sessionId]
      if (!sess) return {}
      const idx = sess.tasks.findIndex((t) => t.id === p.taskId)
      if (idx < 0) return {}
      const target = sess.tasks[idx]!
      if (target.logs.some((l) => l.id === p.entry.id)) return {}
      const nextTasks = [...sess.tasks]
      nextTasks[idx] = { ...target, logs: [...target.logs, p.entry].slice(-400) }
      return {
        platformSessionsById: {
          ...s.platformSessionsById,
          [p.sessionId]: { ...sess, tasks: nextTasks },
        },
      }
    })
    return
  }
  if (p.type === 'task_delta') {
    if (!p.delta) return
    const key = `${p.sessionId}::${p.taskId}`
    let entry = pendingPlatformDeltas.get(key)
    if (!entry) {
      entry = { sessionId: p.sessionId, taskId: p.taskId, output: '', thinking: '' }
      pendingPlatformDeltas.set(key, entry)
    }
    entry[p.field] += p.delta
    schedulePlatformDeltaFlush()
  }
}

export function handleCoreEvent(event: CoreEvent): void {
  if (event.channel === 'agent') onAgent(event.payload)
  else if (event.channel === 'platform') onPlatform(event.payload)
  else if (event.channel === 'mcp') setState((s) => ({ statuses: { ...s.statuses, [event.payload.id]: event.payload } }))
  else if (event.channel === 'chats') setState({ chats: event.payload })
  else if (event.channel === 'terminal') {
    const t = event.payload
    if (t.type === 'data') {
      const listenersForId = terminalChunkListeners.get(t.id)
      if (listenersForId) for (const fn of listenersForId) fn(t.chunk)
    } else if (t.type === 'state') {
      setState((s) => {
        const idx = s.terminalSessions.findIndex((x) => x.id === t.session.id)
        const next = idx === -1 ? [...s.terminalSessions, t.session] : s.terminalSessions.map((x) => (x.id === t.session.id ? t.session : x))
        return {
          terminalSessions: next,
          activeTerminalId: s.activeTerminalId ?? t.session.id,
        }
      })
    } else if (t.type === 'closed') {
      setState((s) => {
        const next = s.terminalSessions.filter((x) => x.id !== t.id)
        return {
          terminalSessions: next,
          activeTerminalId: s.activeTerminalId === t.id ? (next[0]?.id ?? null) : s.activeTerminalId,
        }
      })
    }
  } else if (event.channel === 'automations') {
    setState({ automations: event.payload })
  } else if (event.channel === 'memory') {
    const ws = getState().settings?.workspace
    void call('memory.list', ws).then((memories) => setState({ memories })).catch(() => setState({ memories: event.payload }))
  } else if (event.channel === 'knowledge') {
    setState({ knowledge: event.payload })
  } else if (event.channel === 'browser') {
    setBrowserSnapshot(event.payload)
  } else if (event.channel === 'preview') {
    setState({ previewServers: event.payload.servers })
  } else if (event.channel === 'providers') {
    setState({ providers: event.payload })
  } else if (event.channel === 'settings') {
    setState({ settings: event.payload })
  } else if (event.channel === 'account') {
    setState({ account: event.payload })
    const sSeq = getSettingsMutationSeq()
    const pSeq = getProvidersMutationSeq()
    void Promise.all([call('providers.list'), call('settings.get')])
      .then(([providers, settings]) => {
        const patch: Partial<State> = {}
        if (getProvidersMutationSeq() === pSeq) patch.providers = providers
        if (getSettingsMutationSeq() === sSeq) patch.settings = settings
        if (Object.keys(patch).length > 0) setState(patch)
      })
      .catch(() => undefined)
  } else if (event.channel === 'app') {
    if (event.payload.action === 'open_chat' && event.payload.conversationId) {
      const targetId = event.payload.conversationId
      void import('./chats.ts').then((m) => m.openChat(targetId))
    } else if (event.payload.action === 'new_chat') {
      closeSettings()
      navigate({ view: 'chat', chatId: null })
    } else if (event.payload.action === 'open_settings') {
      openSettings(event.payload.section ?? 'system')
    }
  } else if (event.channel === 'artifactApps') {
    setState({ pinnedApps: event.payload })
  } else if (event.channel === 'artifactAppStorage') {
    const delta = event.payload
    setState((s) => {
      const idx = s.pinnedApps.findIndex((app) => app.id === delta.appId)
      if (idx < 0) return {}
      const cur = s.pinnedApps[idx]!
      if (cur.storageKeysCount === delta.storageKeysCount && cur.storageBytes === delta.storageBytes) {
        return {}
      }
      const next = [...s.pinnedApps]
      next[idx] = {
        ...cur,
        storageKeysCount: delta.storageKeysCount,
        storageBytes: delta.storageBytes,
      }
      return { pinnedApps: next }
    })
  } else if (event.channel === 'ide') {
    setState({ ideStatus: event.payload })
  } else if (event.channel === 'skydive') {
    setState({ skydive: event.payload })
  } else if (event.channel === 'ideAction') {
    const act = event.payload
    if (act.conversationId) {
      const targetId = act.conversationId
      void import('./chats.ts').then(async (m) => {
        await m.openChat(targetId)
        if (act.prompt && !act.autoSent) {
          updateDraft(targetId, (cur) => ({
            ...cur,
            text: cur.text.trim() ? `${cur.text.trim()}\n\n${act.prompt}` : act.prompt!,
          }))
        }
      })
    } else if (act.prompt && !act.autoSent) {
      const cid = getState().activeChatId
      updateDraft(cid, (cur) => ({
        ...cur,
        text: cur.text.trim() ? `${cur.text.trim()}\n\n${act.prompt}` : act.prompt!,
      }))
    }
  }
  else if (event.channel === 'updater') {
    const next = event.payload
    setState((s) => {
      const versionChanged = Boolean(next.version && next.version !== s.update?.version)
      return {
        update: next,
        ...(versionChanged ? { snoozedUpdateKey: null } : {}),
      }
    })
  }
  else if (event.channel === 'core') void loadAll().catch(() => undefined)
}

export async function refreshSkills(workspace?: string): Promise<SkillInfo[]> {
  const skills = await call('skills.list', workspace).catch(() => [] as SkillInfo[])
  setState({ skills })
  return skills
}

export async function loadAll(): Promise<void> {
  // Start secondary panel IPCs immediately in parallel, but unlock first-paint
  // as soon as critical workspace/session state finishes loading.
  const secondaryPromise = Promise.all([
    call('skills.list').catch(() => [] as SkillInfo[]),
    call('plugins.list').catch(() => [] as InstalledPlugin[]),
    call('terminal.list').catch(() => [] as TerminalSessionInfo[]),
    call('automations.list').catch(() => [] as AutomationRule[]),
    call('sandbox.info').catch(() => null),
    call('browser.state').catch(() => null),
    call('preview.list').catch(() => [] as PreviewServerInfo[]),
    call('platform.agents').catch(() => [] as PlatformAgentProfile[]),
    call('platform.sessions').catch(() => [] as PlatformSessionSummary[]),
    call('artifactApps.list').catch(() => [] as PinnedArtifactApp[]),
    call('ide.status').catch(() => null),
    shell.skydiveState().catch(() => null),
  ])

  const [settings, providers, servers, statuses, chats, sessionAllows, account, update, appInfo, activePluginTheme] = await Promise.all([
    call('settings.get'),
    call('providers.list'),
    call('mcp.list'),
    call('mcp.status'),
    call('chats.list'),
    call('agent.allows').catch(() => [] as string[]),
    call('account.state').catch(() => ({ origin: RELAYPULSE_DEFAULT_ORIGIN, connected: false })),
    shell.updateState().catch(() => null),
    shell.info().catch(() => null),
    call('plugins.activeTheme').catch(() => null),
  ])
  setState({
    ready: true,
    settings,
    providers,
    account,
    servers,
    chats,
    sessionAllows,
    appVersion: appInfo?.version || update?.currentVersion || '',
    update,
    activePluginTheme,
    statuses: Object.fromEntries(statuses.map((st) => [st.id, st])),
  })

  void secondaryPromise.then(([skills, plugins, terminalSessions, automations, sandboxInfo, browserSnapshot, previewServers, platformAgents, platformSessions, pinnedApps, ideStatus, skydive]) => {
    setState((s) => {
      const bKey = browserSnapshot?.conversationId || '__default__'
      return {
        skills,
        plugins,
        terminalSessions,
        activeTerminalId:
          s.activeTerminalId && terminalSessions.some((t) => t.id === s.activeTerminalId)
            ? s.activeTerminalId
            : (terminalSessions[0]?.id ?? null),
        automations,
        sandboxInfo,
        browserSnapshot,
        previewServers,
        platformAgents,
        platformSessions,
        platformActiveSessionId: s.platformActiveSessionId ?? platformSessions[0]?.id ?? null,
        pinnedApps,
        ideStatus,
        ...(skydive ? { skydive } : {}),
        ...(browserSnapshot ? { browserSnapshotsByChat: { ...s.browserSnapshotsByChat, [bKey]: browserSnapshot } } : {}),
      }
    })
  })
  void Promise.all([
    call('memory.list', settings.workspace).catch(() => [] as MemoryItem[]),
    call('knowledge.status', settings.workspace).catch(() => null),
  ]).then(([memories, knowledge]) => {
    setState({ memories, knowledge })
  })
  if (account.connected) {
    void call('account.refresh').catch(() => undefined)
  }
}

export function openAccountModal(): void {
  setState({ accountModalOpen: true })
}

export function closeAccountModal(): void {
  setState({ accountModalOpen: false })
}

export async function checkForUpdates(feedUrl?: string): Promise<UpdateState | null> {
  const next = await shell.checkUpdates(feedUrl)
  setState({ update: next })
  return next
}

export async function downloadAppUpdate(): Promise<UpdateState | null> {
  const next = await shell.downloadUpdate()
  setState({ update: next })
  return next
}

export async function installAppUpdate(): Promise<void> {
  await shell.installUpdate()
}

export function openUpdatePrompt(): void {
  setState({ updatePromptForced: true, snoozedUpdateKey: null })
}

export function closeUpdatePrompt(snooze = true): void {
  const u = getState().update
  const key = snooze && u?.status ? `${u.status}:${u.version ?? ''}` : getState().snoozedUpdateKey
  setState({ updatePromptForced: false, snoozedUpdateKey: key })
}

export async function skipUpdateVersion(version: string): Promise<void> {
  const trimmed = version.trim()
  if (!trimmed) return
  const settings = await call('settings.update', { skippedUpdateVersion: trimmed })
  setState({
    settings,
    updatePromptForced: false,
    snoozedUpdateKey: null,
  })
}

export async function clearSkippedUpdateVersion(): Promise<void> {
  const settings = await call('settings.update', { skippedUpdateVersion: '' })
  setState({ settings })
}

let toastId = 0

export function toggleSidebar(): void {
  const open = !getState().sidebarOpen
  localStorage.setItem('atrium.sidebar', open ? 'open' : 'closed')
  setState({ sidebarOpen: open })
}

export function canGoBack(s: State = state): boolean {
  return s.navIndex > 0
}

export function canGoForward(s: State = state): boolean {
  return s.navIndex < s.navHistory.length - 1
}

export function openSettings(section: SettingsSection = 'general'): void {
  setState({
    settingsOpen: true,
    settingsSection: section,
    paletteOpen: false,
    fleetOpen: false,
    policyOpen: false,
    sessionImportOpen: false,
  })
}

export function closeSettings(): void {
  setState({ settingsOpen: false })
}

export function openFleetModal(): void {
  setState({
    fleetOpen: true,
    policyOpen: false,
    sessionImportOpen: false,
    paletteOpen: false,
    settingsOpen: false,
  })
}

export function closeFleetModal(): void {
  setState({ fleetOpen: false })
}

export function openPolicyModal(): void {
  setState({
    policyOpen: true,
    fleetOpen: false,
    sessionImportOpen: false,
    paletteOpen: false,
    settingsOpen: false,
  })
}

export function closePolicyModal(): void {
  setState({ policyOpen: false })
}

export function openSessionImportModal(): void {
  setState({
    sessionImportOpen: true,
    fleetOpen: false,
    policyOpen: false,
    paletteOpen: false,
    settingsOpen: false,
  })
}

export function closeSessionImportModal(): void {
  setState({ sessionImportOpen: false })
}

export function navigate(target: NavEntry, opts?: { replace?: boolean }): void {
  if (target.view === 'settings') {
    openSettings()
    return
  }
  setState((s) => {
    const normalized: NavEntry = {
      view: target.view,
      chatId: target.view === 'chat' ? target.chatId : s.activeChatId,
      ...(target.view === 'connections' ? { connectionsTab: target.connectionsTab ?? s.connectionsTab } : {}),
    }
    const cur = s.navHistory[s.navIndex]
    let navHistory = s.navHistory
    let navIndex = s.navIndex
    if (!cur || !sameNav(cur, normalized)) {
      if (opts?.replace) {
        navHistory = [...s.navHistory.slice(0, s.navIndex), normalized, ...s.navHistory.slice(s.navIndex + 1)]
      } else {
        navHistory = [...s.navHistory.slice(0, s.navIndex + 1), normalized].slice(-40)
        navIndex = navHistory.length - 1
      }
    }
    const nextUnread =
      normalized.view === 'chat' && normalized.chatId && s.unreadChats[normalized.chatId]
        ? (() => {
            const copy = { ...s.unreadChats }
            delete copy[normalized.chatId!]
            return copy
          })()
        : s.unreadChats
    return {
      view: normalized.view,
      ...(normalized.view === 'chat' ? { activeChatId: normalized.chatId, unreadChats: nextUnread } : {}),
      ...(normalized.view === 'connections' ? { connectionsTab: normalized.connectionsTab ?? 'mcp' } : {}),
      paletteOpen: false,
      settingsOpen: false,
      navHistory,
      navIndex,
    }
  })
}

async function applyHistoryEntry(entry: NavEntry, idx: number): Promise<void> {
  setState((s) => {
    const nextUnread =
      entry.view === 'chat' && entry.chatId && s.unreadChats[entry.chatId]
        ? (() => {
            const copy = { ...s.unreadChats }
            delete copy[entry.chatId!]
            return copy
          })()
        : s.unreadChats
    return {
      navIndex: idx,
      view: entry.view,
      ...(entry.view === 'chat' ? { activeChatId: entry.chatId, unreadChats: nextUnread } : {}),
      ...(entry.view === 'connections' ? { connectionsTab: entry.connectionsTab ?? 'mcp' } : {}),
    }
  })
  if (entry.view === 'chat' && entry.chatId) {
    const id = entry.chatId
    const conv = state.conversations[id] ?? (await call('chats.get', id).catch(() => null))
    if (conv) {
      setState((s) => ({ conversations: { ...s.conversations, [id]: conv } }))
      const ws = conv.worktreeBaseWorkspace ?? conv.workspace
      if (ws && ws !== state.settings?.workspace) {
        const [settings, sessionAllows] = await Promise.all([
          call('settings.update', { workspace: ws }).catch(() => state.settings),
          call('agent.allows', ws).catch(() => [] as string[]),
        ])
        if (settings) setState({ settings, sessionAllows })
      }
    }
  }
}

export async function goBack(): Promise<void> {
  const s = getState()
  if (s.navIndex <= 0) return
  const nextIdx = s.navIndex - 1
  const target = s.navHistory[nextIdx]
  if (target) await applyHistoryEntry(target, nextIdx)
}

export async function goForward(): Promise<void> {
  const s = getState()
  if (s.navIndex >= s.navHistory.length - 1) return
  const nextIdx = s.navIndex + 1
  const target = s.navHistory[nextIdx]
  if (target) await applyHistoryEntry(target, nextIdx)
}
export async function toggleMcpServerEnabled(id: string, enabled: boolean): Promise<void> {
  await call('mcp.setEnabled', id, enabled)
  setState({ servers: await call('mcp.list') })
}

export async function toggleWebToolEnabled(enabled: boolean): Promise<void> {
  const settings = await call('settings.update', { webEnabled: enabled })
  setState({ settings })
}

export async function toggleComputerUseEnabled(enabled: boolean): Promise<void> {
  const settings = await call('settings.update', { computerUseEnabled: enabled })
  setState({ settings })
}

export async function toggleDesktopControlEnabled(enabled: boolean): Promise<void> {
  const settings = await call('settings.update', {
    ...(enabled ? { computerUseEnabled: true } : {}),
    desktopControlEnabled: enabled,
    computerUseMode: enabled ? 'desktop' : 'browser',
  })
  setState({ settings })
}

export async function setComputerUseMode(mode: ComputerUseMode): Promise<void> {
  const settings = await call('settings.update', {
    computerUseMode: mode,
    desktopControlEnabled: mode === 'desktop',
  })
  setState({ settings })
}

export async function toggleSkillEnabled(name: string, enabled: boolean, workspace?: string): Promise<void> {
  const skills = await call('skills.setEnabled', name, enabled, workspace)
  setState({ skills })
}

export function setArchiveModeOpen(open: boolean): void {
  setState({ archiveModeOpen: open, paletteOpen: false })
}

export function toggleArchiveMode(): void {
  setState((s) => ({ archiveModeOpen: !s.archiveModeOpen, paletteOpen: false }))
}

export function replayPluginBoot(): void {
  setState((s) => ({ bootReplaySeq: s.bootReplaySeq + 1 }))
}

export async function refreshPlugins(workspace?: string): Promise<InstalledPlugin[]> {
  const ws = workspace ?? getState().settings?.workspace
  const [plugins, skills, servers, statuses, activePluginTheme, providers, account] = await Promise.all([
    call('plugins.list').catch(() => [] as InstalledPlugin[]),
    call('skills.list', ws).catch(() => [] as SkillInfo[]),
    call('mcp.list').catch(() => [] as McpServerConfig[]),
    call('mcp.status').catch(() => [] as McpServerStatus[]),
    call('plugins.activeTheme').catch(() => null),
    call('providers.list').catch(() => null),
    call('account.state').catch(() => null),
  ])
  setState({
    plugins,
    skills,
    servers,
    activePluginTheme,
    ...(providers ? { providers } : {}),
    ...(account ? { account } : {}),
    statuses: Object.fromEntries(statuses.map((st) => [st.id, st])),
  })
  return plugins
}

export async function togglePluginEnabled(id: string, enabled: boolean, workspace?: string): Promise<void> {
  await call('plugins.setEnabled', id, enabled)
  await refreshPlugins(workspace)
}

export async function scanLocalPlugins(opts?: {
  autoPrompt?: boolean
  openModal?: boolean
  workspace?: string
}): Promise<PluginCandidate[]> {
  const ws = opts?.workspace ?? getState().settings?.workspace
  const discoveredPlugins = await call('plugins.discover', ws).catch(() => [] as PluginCandidate[])
  setState({ discoveredPlugins })
  if (opts?.openModal) {
    setState({ pluginDiscoveryOpen: true })
    return discoveredPlugins
  }
  if (opts?.autoPrompt) {
    const s = getState().settings
    if (s && !s.pluginDiscoveryDismissed) {
      const seen = new Set(s.seenExternalPluginKeys ?? [])
      const fresh = discoveredPlugins.filter((c) => !c.alreadyImported && c.recommended && !seen.has(c.key))
      if (fresh.length > 0) setState({ pluginDiscoveryOpen: true })
    }
  }
  return discoveredPlugins
}

export async function acknowledgeDiscoveredPlugins(dismissForever = false): Promise<void> {
  const { settings, discoveredPlugins } = getState()
  const existing = new Set(settings?.seenExternalPluginKeys ?? [])
  for (const c of discoveredPlugins) existing.add(c.key)
  const patch: Partial<AppSettings> = {
    seenExternalPluginKeys: [...existing],
    ...(dismissForever ? { pluginDiscoveryDismissed: true } : {}),
  }
  const updated = await call('settings.update', patch).catch(() => settings)
  setState({ settings: updated ?? settings, pluginDiscoveryOpen: false })
}

export async function runSideChat(conversationId: string, question: string): Promise<void> {
  const clean = question.trim()
  if (!clean) return
  pendingSideDeltas.delete(conversationId)
  const queryId = `btw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
  setState((s) => ({
    sideChats: {
      ...s.sideChats,
      [conversationId]: {
        queryId,
        question: clean,
        answer: '',
        running: true,
      },
    },
  }))
  try {
    await call('agent.sideQuery', conversationId, clean, queryId)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    setState((s) => {
      const cur = s.sideChats[conversationId]
      if (!cur || cur.queryId !== queryId) return {}
      return {
        sideChats: {
          ...s.sideChats,
          [conversationId]: { ...cur, running: false, error: msg },
        },
      }
    })
  }
}

export function stopSideChat(conversationId: string): void {
  const cur = getState().sideChats[conversationId]
  if (!cur?.running) return
  void call('agent.stopSideQuery', cur.queryId).catch(() => undefined)
}

export function clearSideChat(conversationId: string): void {
  pendingSideDeltas.delete(conversationId)
  const cur = getState().sideChats[conversationId]
  if (cur?.running) {
    void call('agent.stopSideQuery', cur.queryId).catch(() => undefined)
  }
  setState((s) => {
    if (!(conversationId in s.sideChats)) return {}
    const next = { ...s.sideChats }
    delete next[conversationId]
    return { sideChats: next }
  })
}

export function toast(text: string, tone: 'ok' | 'error' = 'ok'): void {
  const id = ++toastId
  setState({ toast: { id, text, tone } })
  setTimeout(() => {
    if (getState().toast?.id === id) setState({ toast: null })
  }, 3200)
}
