import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  FolderOpen,
  FolderSearch,
  GitBranch,
  Globe,
  MessageSquareDashed,
  PanelRight,
  Plug,
  Plus,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  Store,
  Undo2,
  X,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  hasEnabledPluginFeature,
  normalizeAgentMode,
  type AgentMode,
  type CodeReviewResult,
  type DiffReviewComment,
  type DocumentAttachment,
  type FileAttachment,
  type GitHubPrStatus,
  type GitRepoStatus,
  type ImageAttachment,
  type QueuedMessage,
  type ReviewScope,
  type RewindPreview,
  type WorkspaceChanges,
  type WorkspaceFilePreview,
  type WorkspaceTrustStatus,
  type WorkScene,
} from '@shared/types.ts'
import {
  formatModelCompactLabel,
  formatModelForProvider,
  groupModelsByVendor,
  isAtriumCloudProvider,
  matchesModelQuery,
  resolveModelDisplay,
  summarizeVendorChannels,
  type ModelVendorGroup,
} from '@shared/relaypulse.ts'
import { resolveConversationTarget, resolveOrchestratorExecutor, shortModelLabel } from '@shared/orchestrator.ts'
import { derivePlanFromMessages, getPlanStats, UPDATE_PLAN_TOOL_NAME } from '@shared/plan.ts'
import { call, errorMessage, shell } from '../lib/api.ts'
import { extractConversationArtifacts, extractLiveArtifactsTail, type ParsedArtifact } from '../lib/artifacts.ts'
import { computeContextBreakdown } from '../lib/contextUsage.ts'
import {
  cancelQueuedMessage,
  clearChatPlan,
  compactChat,
  forkChat,
  newChat,
  regenerateChat,
  rewindChatTurn,
  selectModelForChat,
  sendMessage,
  steerQueuedMessage,
  stopChat,
} from '../lib/chats.ts'
import { formatReviewPrompt } from '../lib/diff.ts'
import { highlightCode } from '../lib/highlight.ts'
import { useAnchoredPopover, useDismissPopover } from '../lib/popover.ts'
import {
  addDiffComment,
  browserSnapshotFor,
  clearDiffComments,
  clearSideChat,
  diffReviewKey,
  draftKey,
  EMPTY_DRAFT,
  getChatStream,
  getState,
  liveFor,
  navigate,
  openAccountModal,
  openSessionImportModal,
  openSettings,
  refreshSkills,
  removeDiffComment,
  runSideChat,
  setBrowserSnapshot,
  setState,
  stopSideChat,
  subscribeStream,
  toast,
  toggleDesktopControlEnabled,
  updateDraft,
  useStore,
} from '../lib/store.ts'
import { useFeatureText } from '../locales/features.ts'
import { ApprovalCard } from '../components/ApprovalCard.tsx'
import { Composer, type SlashAction } from '../components/Composer.tsx'
import { DesktopControlToggle } from '../components/DesktopControlToggle.tsx'
import { IdeCompanionPill } from '../components/IdeCompanionPill.tsx'
import { Dialog } from '../components/Dialog.tsx'
import { EffortMeter, EffortSlider } from '../components/EffortSlider.tsx'
import { OrchestratorChip, OrchestratorToggle } from '../components/Orchestrator.tsx'
import { UltracodeChip, UltracodeToggle } from '../components/Ultracode.tsx'
import { MessageList } from '../components/MessageList.tsx'
import { Markdown } from '../components/Markdown.tsx'
import { Oculus, type OculusState } from '../components/Oculus.tsx'
import { PlanProgressCard } from '../components/PlanProgressCard.tsx'
import { StudioDrawer, type StudioTab } from '../components/StudioDrawer.tsx'
import { Tile } from '../components/Tile.tsx'
import { splitToolName } from '../components/ToolRow.tsx'
import { TopBar } from '../components/TopBar.tsx'
import { folderName, pickWorkspace, WorkspacePicker } from '../components/WorkspacePicker.tsx'

export { pickWorkspace }

function greetingKey(): 'morning' | 'afternoon' | 'evening' | 'night' {
  const hour = new Date().getHours()
  return hour < 5 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'
}

function langFromPath(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    ts: 'ts', tsx: 'tsx', js: 'js', jsx: 'jsx', mjs: 'js', cjs: 'js',
    py: 'py', json: 'json', yml: 'yaml', yaml: 'yaml', css: 'css', scss: 'css',
    html: 'html', svg: 'svg', xml: 'xml', sh: 'bash', bash: 'bash', ps1: 'ps1',
    md: 'md', sql: 'sql', rs: 'rust', go: 'go', diff: 'diff',
  }
  return map[ext] ?? ''
}

function ModelPicker({ direction = 'up' }: { direction?: 'up' | 'down' }) {
  const { t } = useTranslation()
  const ft = useFeatureText()
  const providers = useStore((s) => s.providers)
  const activeId = useStore((s) => s.settings?.activeProviderId ?? s.providers[0]?.id)
  const chatId = useStore((s) => s.activeChatId)
  const conversation = useStore((s) => (chatId ? s.conversations[chatId] : undefined))
  const chatMeta = useStore((s) => (chatId ? s.chats.find((c) => c.id === chatId) : undefined))
  const effort = useStore((s) => s.settings?.reasoningEffort ?? 'auto')
  const ultracode = useStore((s) => s.settings?.ultracode === true)
  const orchestratorOn = useStore((s) => s.settings?.orchestratorEnabled === true)
  const orchestratorExecutorProviderId = useStore((s) => s.settings?.orchestratorExecutorProviderId)
  const orchestratorExecutorModel = useStore((s) => s.settings?.orchestratorExecutorModel)
  const resolvedTarget = resolveConversationTarget(providers, activeId, chatId ? (conversation ?? chatMeta) : null)
  const active = resolvedTarget
    ? { ...resolvedTarget.provider, model: resolvedTarget.model }
    : (providers.find((p) => p.id === activeId) ?? providers[0])
  const [open, setOpen] = useState(false)
  const [modelQuery, setModelQuery] = useState('')
  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>({})
  const [expandedVendors, setExpandedVendors] = useState<Record<string, boolean>>({})
  const wrapRef = useRef<HTMLDivElement>(null)
  const popRef = useRef<HTMLDivElement>(null)

  useDismissPopover(wrapRef, open, () => {
    setOpen(false)
    setModelQuery('')
    setExpandedProviders({})
    setExpandedVendors({})
  })
  const popStyle = useAnchoredPopover(wrapRef, popRef, open, {
    width: 620,
    direction,
    align: 'right',
    minHeight: 280,
    maxHeight: 560,
  })

  if (!active) return null

  const totalModels = providers.reduce((acc, p) => acc + Math.max(1, p.models?.length ?? 0), 0)
  const q = modelQuery.trim().toLowerCase()
  const activeIsCloud = isAtriumCloudProvider(active)
  const activeDisplay = formatModelForProvider(active.model, activeIsCloud)
  const activeProviderLabel =
    active.managedBy === 'relaypulse' && active.name === 'RelayPulse' ? 'Atrium Cloud' : active.name
  const providerGroups: Array<{
    key: string
    provider: (typeof providers)[number]
    label: string
    isCloud: boolean
    vendorGroups: ModelVendorGroup[]
    totalCount: number
  }> = []

  for (const p of providers) {
    const providerLabel = p.managedBy === 'relaypulse' && p.name === 'RelayPulse' ? 'Atrium Cloud' : p.name
    const isCloud = isAtriumCloudProvider(p)
    const baseList = (p.models?.length ? p.models : [p.model]).filter(Boolean)
    const rawVendors = groupModelsByVendor(baseList)
    const filteredVendors: ModelVendorGroup[] = []

    for (const vg of rawVendors) {
      const models = vg.models.filter((m) =>
        matchesModelQuery(m, q, { isCloud, extra: [vg.label, providerLabel] }),
      )
      if (models.length > 0) {
        filteredVendors.push({ ...vg, models })
      }
    }

    const totalCount = filteredVendors.reduce((sum, vg) => sum + vg.models.length, 0)
    if (totalCount > 0) {
      providerGroups.push({
        key: p.id,
        provider: p,
        label: providerLabel,
        isCloud,
        vendorGroups: filteredVendors,
        totalCount,
      })
    }
  }

  let optionIdx = 0

  return (
    <div className={`model-picker${open ? ' open' : ''} dir-${direction}`} ref={wrapRef}>
      <button
        type="button"
        className={`model-pick${open ? ' open' : ''}`}
        onClick={() =>
          setOpen((v) => {
            if (v) {
              setExpandedProviders({})
              setExpandedVendors({})
            } else {
              const nextProviders: Record<string, boolean> = {}
              const nextVendors: Record<string, boolean> = {}
              if (active) {
                nextProviders[active.id] = true
                const activeList = (active.models?.length ? active.models : [active.model]).filter(Boolean)
                const activeGroup = groupModelsByVendor(activeList).find((vg) => vg.models.includes(active.model))
                if (activeGroup) nextVendors[`${active.id}::${activeGroup.id}`] = true
              }
              setExpandedProviders(nextProviders)
              setExpandedVendors(nextVendors)
            }
            return !v
          })
        }
        aria-expanded={open}
        aria-haspopup="listbox"
        title={`${activeProviderLabel} · ${active.model}`}
      >
        <span className="model-pick-dot" aria-hidden />
        <span className="model-pick-name">{activeDisplay.displayName}</span>
        {activeDisplay.channelTag && (
          <span className="model-channel-tag model-pick-tag">{activeDisplay.channelTag}</span>
        )}
        {effort !== 'auto' && (
          <span className="model-pick-effort" data-level={effort}>
            <EffortMeter level={effort} size="sm" />
            {t(`chat.effortLevels.${effort}`)}
          </span>
        )}
        <ChevronDown size={13} className="model-pick-chev" />
      </button>
      <div ref={popRef} style={popStyle} className="model-popover" role="listbox" aria-label={t('chat.model')}>
        <div className="model-popover-body">
          <div className="model-popover-models">
            <div className="model-popover-head">
              <span>{t('chat.switchModel')}</span>
              <span className="model-popover-total">{totalModels}</span>
            </div>
            {totalModels > 5 && (
              <div className="model-popover-search">
                <Search size={13} />
                <input
                  value={modelQuery}
                  onChange={(e) => setModelQuery(e.target.value)}
                  placeholder={t('chat.searchModels')}
                  aria-label={t('chat.searchModels')}
                  autoFocus
                />
              </div>
            )}
            <div className="model-popover-list">
          {providerGroups.map((pg) => {
            const { provider: p, isCloud, vendorGroups, totalCount } = pg
            const hasActiveProvider = p.id === active.id
            const providerOpen = Boolean(q) || Boolean(expandedProviders[pg.key])
            const autoOpenSoleVendor = vendorGroups.length === 1 && !isCloud
            return (
              <div key={pg.key} className="model-popover-group">
                <button
                  type="button"
                  className={`model-group-head model-group-toggle${providerOpen ? ' open' : ''}${hasActiveProvider ? ' has-active' : ''}`}
                  aria-expanded={providerOpen}
                  onClick={() =>
                    setExpandedProviders((prev) => ({
                      ...prev,
                      [pg.key]: !prev[pg.key],
                    }))
                  }
                >
                  <span className="model-group-label">
                    <ChevronRight size={13} className={`chev${providerOpen ? ' open' : ''}`} />
                    <Tile name={pg.label} />
                    <span>{pg.label}</span>
                  </span>
                  <span className="model-group-right">
                    {!providerOpen && hasActiveProvider && (
                      <span className="model-group-active" title={active.model}>
                        {activeDisplay.displayName}
                      </span>
                    )}
                    <span className="model-group-count">{totalCount}</span>
                  </span>
                </button>
                {providerOpen && (
                  <div className="model-subgroups">
                    {vendorGroups.map((vg) => {
                      const subKey = `${p.id}::${vg.id}`
                      const vendorOpen = Boolean(q) || (expandedVendors[subKey] ?? autoOpenSoleVendor)
                      const hasActiveVendor = hasActiveProvider && vg.models.includes(active.model)
                      const channelSummary = summarizeVendorChannels(vg.models, isCloud)
                      const renderOption = (modelId: string) => {
                        const isCurrent = p.id === active.id && modelId === active.model
                        const parsed = formatModelForProvider(modelId, isCloud)
                        const idx = optionIdx++
                        return (
                          <button
                            key={`${p.id}:${modelId}`}
                            type="button"
                            role="option"
                            aria-selected={isCurrent}
                            title={modelId}
                            style={{ transitionDelay: open ? `${Math.min(idx, 10) * 10}ms` : '0ms' }}
                            className={`model-option compact${isCurrent ? ' active' : ''}`}
                            onClick={async () => {
                              setOpen(false)
                              setModelQuery('')
                              setExpandedProviders({})
                              setExpandedVendors({})
                              await selectModelForChat(chatId, p.id, modelId)
                            }}
                          >
                            <span className="model-option-dot" aria-hidden />
                            <span className="model-option-main">
                              <span
                                className={`model-option-title${parsed.isCloudFormatted ? ' is-formatted' : ''}`}
                              >
                                {parsed.displayName}
                              </span>
                            </span>
                            <span className="model-option-check" aria-hidden>
                              {isCurrent && <Check size={14} />}
                            </span>
                          </button>
                        )
                      }
                      return (
                        <div key={subKey} className="model-subgroup">
                          <button
                            type="button"
                            className={`model-subgroup-toggle${vendorOpen ? ' open' : ''}${hasActiveVendor ? ' has-active' : ''}`}
                            aria-expanded={vendorOpen}
                            onClick={() =>
                              setExpandedVendors((prev) => ({
                                ...prev,
                                [subKey]: !(prev[subKey] ?? autoOpenSoleVendor),
                              }))
                            }
                          >
                            <span className="model-group-label">
                              <ChevronRight size={12} className={`chev${vendorOpen ? ' open' : ''}`} />
                              <Tile name={vg.tileName} />
                              <span>{vg.label}</span>
                              {channelSummary.tags.length > 0 && (
                                <span className="model-vendor-tags">
                                  {channelSummary.tags.slice(0, 2).map((tag) => (
                                    <span key={tag} className="model-channel-tag">
                                      {tag}
                                    </span>
                                  ))}
                                  {channelSummary.tags.length > 2 && (
                                    <span className="model-channel-tag is-more">
                                      +{channelSummary.tags.length - 2}
                                    </span>
                                  )}
                                </span>
                              )}
                            </span>
                            <span className="model-group-right">
                              {!vendorOpen && hasActiveVendor && (
                                <span className="model-group-active" title={active.model}>
                                  {activeDisplay.displayName}
                                </span>
                              )}
                              <span className="model-group-count">{vg.models.length}</span>
                            </span>
                          </button>
                          {vendorOpen && (
                            <div className="model-subgroup-items">
                              {channelSummary.hasMultipleChannels
                                ? channelSummary.subgroups.map((sg) => (
                                    <div key={sg.key} className="model-channel-group">
                                      <div className="model-channel-subhead">
                                        <span className={`model-channel-tag${sg.tag ? '' : ' is-default'}`}>
                                          {sg.tag ?? ft('modelChannel.standard')}
                                        </span>
                                        <span className="model-channel-subcount">{sg.models.length}</span>
                                      </div>
                                      {sg.models.map(renderOption)}
                                    </div>
                                  ))
                                : vg.models.map(renderOption)}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
          {providerGroups.length === 0 && <div className="model-popover-empty">{t('chat.noMatchingModels')}</div>}
            </div>
          </div>
          <div className="model-effort-section">
            <EffortSlider
              compact
              title={t('chat.effort')}
              value={effort}
              onChange={async (level) => {
                setState({ settings: await call('settings.update', { reasoningEffort: level }) })
              }}
            />
            <UltracodeToggle
              checked={ultracode}
              onChange={async (next) => {
                setState({ settings: await call('settings.update', { ultracode: next }) })
              }}
            />
            <OrchestratorToggle
              checked={orchestratorOn}
              providers={providers}
              activeProvider={active}
              executorProviderId={orchestratorExecutorProviderId}
              executorModel={orchestratorExecutorModel}
              onChange={async (next) => {
                setState({ settings: await call('settings.update', { orchestratorEnabled: next }) })
              }}
              onSelectExecutor={async (providerId, model) => {
                setState({
                  settings: await call('settings.update', {
                    orchestratorExecutorProviderId: providerId ?? '',
                    orchestratorExecutorModel: model ?? '',
                  }),
                })
              }}
            />
          </div>
        </div>
        <div className="model-popover-foot">
          <button
            type="button"
            className="model-popover-manage"
            onClick={() => {
              setOpen(false)
              openSettings('models')
            }}
          >
            <Plus size={13} />
            <span>{t('chat.manageModels')}</span>
          </button>
        </div>
      </div>
    </div>
  )
}

const EMPTY_QUEUE: QueuedMessage[] = []
const EMPTY_REVIEW: DiffReviewComment[] = []

const ThinkingBar = memo(function ThinkingBar({
  oculus,
  label,
  orchestrator,
}: {
  oculus: OculusState
  label: string
  orchestrator?: { phase: 'plan' | 'execute' | 'review'; model: string }
}) {
  const ft = useFeatureText()
  const providers = useStore((s) => s.providers)
  const orchDisplay = orchestrator ? resolveModelDisplay(orchestrator.model, providers) : null
  const orchLabel = orchestrator
    ? orchDisplay?.isCloudFormatted
      ? orchDisplay.displayName
      : shortModelLabel(orchestrator.model)
    : ''
  return (
    <div className="working">
      <div
        className={`thinking-bar thinking-${oculus}${orchestrator ? ` thinking-phase-${orchestrator.phase}` : ''}`}
        role="status"
        aria-live="polite"
      >
        <Oculus state={oculus} size={22} />
        {orchestrator && (
          <>
            <span className={`thinking-phase-pill orch-phase-${orchestrator.phase}`}>
              {ft(`orchestrator.phase.${orchestrator.phase}`)}
            </span>
            <span className="thinking-phase-model" title={orchestrator.model}>
              {orchLabel}
            </span>
            <span className="thinking-sep" aria-hidden>
              ·
            </span>
          </>
        )}
        <span className="thinking-label">{label}</span>
        <span className="thinking-wave" aria-hidden="true">
          <span />
          <span />
          <span />
          <span />
        </span>
      </div>
    </div>
  )
})

export function ChatView() {
  const { t } = useTranslation()
  const ft = useFeatureText()
  const chatId = useStore((s) => s.activeChatId)
  const conversation = useStore((s) => (chatId ? s.conversations[chatId] : undefined))
  const live = useStore((s) => liveFor(s, chatId))
  const sideChat = useStore((s) => (chatId ? s.sideChats[chatId] : undefined))
  const showUsageTelemetry = useStore((s) => hasEnabledPluginFeature(s.plugins, 'usage-telemetry'))
  const queued = useStore((s) => (chatId ? s.queued[chatId] ?? EMPTY_QUEUE : EMPTY_QUEUE))
  const draft = useStore((s) => s.drafts[draftKey(chatId)] ?? EMPTY_DRAFT)
  const providers = useStore((s) => s.providers)
  const activeProviderId = useStore((s) => s.settings?.activeProviderId ?? s.providers[0]?.id)
  const activeProvider = providers.find((p) => p.id === activeProviderId) ?? providers[0]
  const chatMeta = useStore((s) => (chatId ? s.chats.find((c) => c.id === chatId) : undefined))
  const effectiveTarget = useMemo(
    () => resolveConversationTarget(providers, activeProviderId, chatId ? (conversation ?? chatMeta) : null),
    [providers, activeProviderId, chatId, conversation, chatMeta],
  )
  const effectiveProvider = useMemo(
    () => (effectiveTarget ? { ...effectiveTarget.provider, model: effectiveTarget.model } : activeProvider),
    [effectiveTarget, activeProvider],
  )
  const hasProvider = providers.length > 0
  const globalWorkspace = useStore((s) => s.settings?.workspace)
  const workspace = conversation?.workspace ?? globalWorkspace
  const workspaceName = folderName(workspace)
  const reviewKey = diffReviewKey(chatId, workspace)
  const reviewComments = useStore((s) => s.diffComments[reviewKey] ?? EMPTY_REVIEW)
  const sessionAllows = useStore((s) => s.sessionAllows)
  const skills = useStore((s) => s.skills)
  const statuses = useStore((s) => s.statuses)
  const agentMode = useStore((s) => normalizeAgentMode(s.settings?.agentMode, 'auto'))
  const lastExecMode = useStore((s) => s.settings?.lastExecMode ?? 'auto')
  const workScene: WorkScene = useStore((s) => (s.settings?.workScene === 'work' ? 'work' : 'code'))
  const allowBypass = useStore((s) => s.settings?.allowBypassPermissions !== false)
  const autoCompact = useStore((s) => s.settings?.autoCompact !== false)
  const contextWindowTokens = useStore((s) => s.settings?.contextWindowTokens)
  const ultracodeOn = useStore((s) => s.settings?.ultracode === true)
  const orchestratorOn = useStore((s) => s.settings?.orchestratorEnabled === true)
  const orchestratorExecutorProviderId = useStore((s) => s.settings?.orchestratorExecutorProviderId)
  const orchestratorExecutorModel = useStore((s) => s.settings?.orchestratorExecutorModel)
  const resolvedExecutor = useMemo(
    () =>
      effectiveProvider
        ? resolveOrchestratorExecutor(providers, effectiveProvider, {
            orchestratorExecutorProviderId,
            orchestratorExecutorModel,
          })
        : null,
    [providers, effectiveProvider, orchestratorExecutorProviderId, orchestratorExecutorModel],
  )
  const changesRevision = useStore((s) => s.changesRevision)
  const terminalSessions = useStore((s) => s.terminalSessions)
  const terminalRequestedOpen = useStore((s) => s.terminalRequestedOpen)
  const browserRequestedOpen = useStore((s) => s.browserRequestedOpen)
  const browserOpen = useStore((s) => Boolean(browserSnapshotFor(s, chatId)?.open))
  const newChatUseWorktree = useStore((s) => s.newChatUseWorktree)
  const title = useStore((s) => s.chats.find((c) => c.id === chatId)?.title)

  const scroller = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const lastTermReqRef = useRef(terminalRequestedOpen)
  const lastBrowserReqRef = useRef(browserRequestedOpen)
  const [studioOpen, setStudioOpen] = useState(false)
  const [studioTab, setStudioTab] = useState<StudioTab>('files')
  const [selectedArtifactUid, setSelectedArtifactUid] = useState<string | null>(null)
  const [drawerFiles, setDrawerFiles] = useState<string[]>([])
  const [workspaceGit, setWorkspaceGit] = useState<GitRepoStatus | null>(null)
  const [trustStatus, setTrustStatus] = useState<WorkspaceTrustStatus | null>(null)
  const [trustDismissedWs, setTrustDismissedWs] = useState<string | null>(null)
  const [prStatus, setPrStatus] = useState<GitHubPrStatus | null>(null)
  const [prLoading, setPrLoading] = useState(false)
  const [changes, setChanges] = useState<WorkspaceChanges | null>(null)
  const [changesLoading, setChangesLoading] = useState(false)
  const [aiReview, setAiReview] = useState<CodeReviewResult | null>(null)
  const [aiReviewLoading, setAiReviewLoading] = useState(false)
  const [preview, setPreview] = useState<WorkspaceFilePreview | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [chatSearch, setChatSearch] = useState('')
  const [searchCursor, setSearchCursor] = useState(0)
  const [rewindTarget, setRewindTarget] = useState<number | null>(null)
  const [rewindRevertFiles, setRewindRevertFiles] = useState(true)
  const [rewindPreview, setRewindPreview] = useState<RewindPreview | null>(null)
  const [compacting, setCompacting] = useState(false)
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [streamingArtifacts, setStreamingArtifacts] = useState<ParsedArtifact[]>([])
  const seenArtCount = useRef<Record<string, number>>({})
  const userClosedStudio = useRef<Record<string, boolean>>({})

  const savedArtifacts = useMemo(
    () => extractConversationArtifacts(conversation?.messages ?? []),
    [conversation?.messages],
  )
  const savedMessagesLen = conversation?.messages.length ?? 0

  const activePlan = useMemo(() => {
    if (live.plan !== undefined) return live.plan ?? undefined
    if (conversation?.plan) return conversation.plan
    return conversation?.messages
      ? derivePlanFromMessages(conversation.messages, conversation.planClearedMessageCount ?? 0)
      : undefined
  }, [live.plan, conversation?.plan, conversation?.messages, conversation?.planClearedMessageCount])
  const activePlanStats = useMemo(() => (activePlan ? getPlanStats(activePlan) : null), [activePlan])

  useEffect(() => {
    setStreamingArtifacts([])
    if (!chatId) return
    let lastCheck = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    const evaluate = (text: string) => {
      const maybeArtifact =
        Boolean(text) &&
        (text.includes('<artifact') ||
          text.includes('<antArtifact') ||
          /```(?:mermaid|svg|html|htm|tsx|jsx)\b/i.test(text))
      if (!maybeArtifact) {
        setStreamingArtifacts((prev) => (prev.length ? [] : prev))
        return
      }
      setStreamingArtifacts(extractLiveArtifactsTail(savedArtifacts, savedMessagesLen, text))
    }
    const unsub = subscribeStream(chatId, (stream) => {
      if (!stream.text) {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        setStreamingArtifacts((prev) => (prev.length ? [] : prev))
        return
      }
      const now = Date.now()
      const wait = Math.max(0, 150 - (now - lastCheck))
      if (wait === 0) {
        lastCheck = now
        evaluate(stream.text)
      } else if (!timer) {
        timer = setTimeout(() => {
          timer = null
          lastCheck = Date.now()
          evaluate(getChatStream(chatId).text)
        }, wait)
      }
    })
    return () => {
      if (timer) clearTimeout(timer)
      unsub()
    }
  }, [chatId, savedArtifacts, savedMessagesLen])

  const artifacts = useMemo(
    () => (streamingArtifacts.length ? [...savedArtifacts, ...streamingArtifacts] : savedArtifacts),
    [savedArtifacts, streamingArtifacts],
  )

  useEffect(() => {
    setSelectedArtifactUid(null)
    if (!chatId) return
    // Record baseline count on first open so old history doesn't auto-pop unexpectedly unless clicked.
    if (seenArtCount.current[chatId] === undefined) {
      seenArtCount.current[chatId] = artifacts.length
    }
  }, [chatId])

  useEffect(() => {
    if (!chatId) return
    const prev = seenArtCount.current[chatId] ?? 0
    if (artifacts.length > prev) {
      seenArtCount.current[chatId] = artifacts.length
      const newest = artifacts[artifacts.length - 1]
      if (newest) {
        setSelectedArtifactUid(newest.uid)
        if (!userClosedStudio.current[chatId]) {
          setStudioTab('artifacts')
          setStudioOpen(true)
        }
      }
    }
  }, [chatId, artifacts])

  const loadFiles = () => {
    if (!workspace) {
      setDrawerFiles([])
      return
    }
    void call('workspace.files', workspace).then(setDrawerFiles).catch(() => undefined)
  }

  const loadChanges = () => {
    if (!workspace) {
      setChanges(null)
      return
    }
    setChangesLoading(true)
    void call('workspace.changes', chatId ?? undefined, workspace)
      .then((res) => setChanges(res))
      .catch(() => setChanges(null))
      .finally(() => setChangesLoading(false))
  }

  useEffect(() => {
    if (!studioOpen || !workspace) return
    loadFiles()
  }, [studioOpen, studioTab, workspace])

  useEffect(() => {
    loadChanges()
  }, [workspace, chatId, changesRevision, studioOpen])

  useEffect(() => {
    void refreshSkills(workspace)
  }, [workspace])

  useEffect(() => {
    if (!workspace) {
      setWorkspaceGit(null)
      return
    }
    let alive = true
    void call('workspace.gitInfo', workspace)
      .then((info) => {
        if (!alive) return
        setWorkspaceGit(info)
        if (!info.isRepo && getState().newChatUseWorktree) {
          setState({ newChatUseWorktree: false })
        }
      })
      .catch(() => {
        if (alive) setWorkspaceGit(null)
      })
    return () => {
      alive = false
    }
  }, [workspace, changesRevision])

  const loadPrStatus = useCallback(() => {
    if (!workspace || !workspaceGit?.githubRepo) {
      setPrStatus(null)
      return
    }
    setPrLoading(true)
    void call('workspace.githubPrStatus', workspace)
      .then((res) => setPrStatus(res))
      .catch(() => setPrStatus(null))
      .finally(() => setPrLoading(false))
  }, [workspace, workspaceGit?.githubRepo])

  useEffect(() => {
    if (!studioOpen || studioTab !== 'changes' || !workspaceGit?.githubRepo) return
    loadPrStatus()
  }, [studioOpen, studioTab, workspaceGit?.githubRepo, workspaceGit?.branch, changesRevision, loadPrStatus])

  useEffect(() => {
    if (!workspace) {
      setTrustStatus(null)
      return
    }
    let alive = true
    void call('workspace.trustStatus', workspace)
      .then((res) => {
        if (alive) setTrustStatus(res)
      })
      .catch(() => {
        if (alive) setTrustStatus(null)
      })
    return () => {
      alive = false
    }
  }, [workspace])

  useEffect(() => {
    if (browserRequestedOpen === lastBrowserReqRef.current) return
    lastBrowserReqRef.current = browserRequestedOpen
    setStudioTab('browser')
    setStudioOpen(true)
    if (chatId) userClosedStudio.current[chatId] = false
  }, [browserRequestedOpen, chatId])

  useEffect(() => {
    if (terminalRequestedOpen === lastTermReqRef.current) return
    lastTermReqRef.current = terminalRequestedOpen
    if (studioOpen && studioTab === 'terminal') {
      setStudioOpen(false)
      if (chatId) userClosedStudio.current[chatId] = true
    } else {
      setStudioTab('terminal')
      setStudioOpen(true)
      if (chatId) userClosedStudio.current[chatId] = false
    }
  }, [terminalRequestedOpen, studioOpen, studioTab, chatId])

  const toggleAttached = (file: string) =>
    updateDraft(chatId, (cur) => ({
      ...cur,
      files: cur.files.includes(file) ? cur.files.filter((f) => f !== file) : [...cur.files, file],
    }))

  const openPreview = async (file: string) => {
    try {
      const res = await call('workspace.readPreview', file, workspace)
      setPreview(res)
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const handleCompact = async () => {
    if (!chatId || compacting || live.busy) return
    setCompacting(true)
    toast(t('chat.compacting'))
    try {
      await compactChat(chatId)
      toast(t('chat.compactDone'))
    } finally {
      setCompacting(false)
    }
  }

  const setAgentMode = async (nextMode: AgentMode) => {
    const patch = nextMode !== 'plan' ? { agentMode: nextMode, lastExecMode: nextMode } : { agentMode: nextMode }
    const updated = await call('settings.update', patch)
    setState({ settings: updated })
  }
  const togglePlanMode = () => void setAgentMode(agentMode === 'plan' ? lastExecMode : 'plan')

  const handleApprovePlan = async () => {
    if (!chatId || live.busy) return
    await setAgentMode(lastExecMode)
    void sendMessage(t('mode.approvePrompt'))
  }

  const handleRunAiReview = async (scope: ReviewScope = 'uncommitted') => {
    if (!workspace || aiReviewLoading) return
    setStudioTab('changes')
    setStudioOpen(true)
    if (chatId) userClosedStudio.current[chatId] = false
    setAiReviewLoading(true)
    try {
      const res = await call('workspace.aiReview', {
        workspace,
        conversationId: chatId ?? undefined,
        scope,
      })
      setAiReview(res)
    } catch (err) {
      toast(errorMessage(err), 'error')
    } finally {
      setAiReviewLoading(false)
    }
  }

  const handleFixAiReviewFindings = (result: CodeReviewResult, findingIds?: string[]) => {
    const selected =
      findingIds && findingIds.length > 0
        ? result.findings.filter((f) => findingIds.includes(f.id))
        : result.findings
    if (selected.length === 0) return
    const lines: string[] = [
      `Please fix the following ${selected.length === 1 ? 'issue' : `${selected.length} issues`} identified by AI Code Review:`,
      '',
    ]
    selected.forEach((f, idx) => {
      const loc = f.line ? `${f.path}:L${f.line}${f.endLine && f.endLine > f.line ? `-L${f.endLine}` : ''}` : f.path
      lines.push(`${idx + 1}. [${f.severity.toUpperCase()}] \`${loc}\` — **${f.title}**`)
      lines.push(`   ${f.body}`)
      if (f.suggestion) lines.push(`   Suggested fix: ${f.suggestion}`)
      lines.push('')
    })
    lines.push('Inspect the relevant files, apply minimal and clean fixes, and verify with typecheck/tests if applicable.')
    void sendMessage(lines.join('\n'))
  }

  const handleSlash = async (action: SlashAction) => {
    if (action === 'plan') {
      togglePlanMode()
      return
    }
    if (action === 'auto' || action === 'manual' || action === 'bypass') {
      if (action === 'bypass' && !allowBypass) {
        toast(t('settings.bypassDisabledToast'), 'error')
        return
      }
      await setAgentMode(action)
      toast(t('mode.switched', { mode: t(`mode.modes.${action}.label`) }))
      return
    }
    if (action === 'compact') {
      await handleCompact()
    } else if (action === 'browser') {
      setStudioTab('browser')
      setStudioOpen(true)
      if (chatId) userClosedStudio.current[chatId] = false
    } else if (action === 'desktop') {
      const s = getState().settings
      const cur =
        s?.computerUseEnabled !== false && (s?.desktopControlEnabled === true || s?.computerUseMode === 'desktop')
      const next = !cur
      await toggleDesktopControlEnabled(next)
      toast(next ? t('chat.desktopEnabledToast') : t('chat.desktopDisabledToast'))
    } else if (action === 'remember') {
      setState({ knowledgeTab: 'memory' })
      navigate({ view: 'knowledge', chatId })
    } else if (action === 'new') {
      await newChat()
    } else if (action === 'revoke') {
      await call('agent.revokeAllows', workspace).catch(() => undefined)
      setState({ sessionAllows: [] })
      toast(t('chat.trustRevoked'))
    } else if (action === 'orchestrator') {
      const next = !orchestratorOn
      setState({ settings: await call('settings.update', { orchestratorEnabled: next }) })
      toast(
        next && effectiveProvider && resolvedExecutor
          ? ft('orchestrator.toggledOn', {
              planner: formatModelCompactLabel(effectiveProvider.model, effectiveProvider),
              executor: formatModelCompactLabel(resolvedExecutor.model, resolvedExecutor.provider),
            })
          : ft('orchestrator.toggledOff'),
      )
    } else if (action === 'ultracode') {
      const next = !ultracodeOn
      setState({ settings: await call('settings.update', { ultracode: next }) })
      toast(ft(next ? 'ultracode.toggledOn' : 'ultracode.toggledOff'))
    } else if (action === 'import') {
      openSessionImportModal()
    } else if (action === 'review') {
      await handleRunAiReview('uncommitted')
    } else if (action === 'btw') {
      toast(ft('btw.hint'))
    } else if (action === 'ship') {
      if (!workspace) return
      const pr = prStatus?.pr
      const branch = workspaceGit?.branch ?? changes?.branch ?? 'HEAD'
      const dirtyCount = workspaceGit?.dirtyCount ?? changes?.items.length ?? 0
      const shipLines = [
        'Execute the `/ship` delivery workflow end-to-end for the current branch:',
        '',
        `Current Git context: branch=\`${branch}\`, uncommitted=${dirtyCount}${pr ? `, open PR=#${pr.number} (${pr.url})` : ', no open PR yet'}.`,
        '',
        'Steps:',
        '1. Inspect `git status` and recent changes; run project verification (typecheck/tests/build) and fix any issues.',
        '2. If there are uncommitted changes, stage them carefully (excluding secrets/temp files) and create a clear Conventional Commit.',
        '3. Push the branch (`git push -u origin HEAD`).',
        pr
          ? `4. Check PR #${pr.number} CI status (\`gh pr checks ${pr.number}\`); if any check failed, inspect logs, fix, re-verify, and push.`
          : '4. Create a Pull Request (`gh pr create`) with a concise summary and verification checklist, then check its CI status.',
        '5. Report the final commit hash, PR URL, and CI readiness.',
      ]
      void sendMessage(shipLines.join('\n'))
    }
  }

  const confirmRewind = async () => {
    const idx = rewindTarget
    setRewindTarget(null)
    setRewindPreview(null)
    if (!chatId || idx === null) return
    const ok = await rewindChatTurn(chatId, idx, rewindRevertFiles)
    if (ok) {
      loadFiles()
      loadChanges()
      toast(t('chat.rewindDone'))
    }
  }

  const runningTool = Object.values(live.tools).some((x) => x.status === 'running')
  const oculus: OculusState = live.approvals.length
    ? 'approval'
    : live.busy || compacting
      ? runningTool && !live.hasText
        ? 'tool'
        : 'thinking'
      : live.error
        ? 'error'
        : 'idle'

  const activeToolCall = (() => {
    const msgs = conversation?.messages
    if (!msgs) return undefined
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!
      if (m.role !== 'assistant') continue
      for (const tc of m.toolCalls) {
        if (live.tools[tc.id]?.status === 'running') return tc
      }
    }
    return undefined
  })()
  const isAutoCompacting = Boolean(live.compacting?.active)
  const livePlanStats = live.plan ? getPlanStats(live.plan) : null
  const activePlanFocus =
    live.plan && livePlanStats && !livePlanStats.isAllDone
      ? live.plan.focus ?? livePlanStats.activeStep?.title
      : undefined
  const thinkingLabel = compacting
    ? t('chat.compacting')
    : isAutoCompacting
      ? t('chat.autoCompacting')
      : activeToolCall && activeToolCall.name !== UPDATE_PLAN_TOOL_NAME
        ? t('chat.thinkingTool', { tool: splitToolName(activeToolCall.name).tool })
        : activePlanFocus && livePlanStats
          ? `${activePlanFocus} (${livePlanStats.done}/${livePlanStats.total})`
          : live.hasReasoning && !live.hasText
            ? t('chat.thinkingDeep')
            : live.hasText
              ? t('chat.thinkingWrite')
              : t('chat.thinking')

  const stickToBottomRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const showScrollBottomRef = useRef(false)
  const programmaticTargetRef = useRef<number | null>(null)
  const userDraggingScrollRef = useRef(false)
  const scrollRafRef = useRef(0)
  const prevChatIdRef = useRef<string | null>(null)
  const prevMsgLenRef = useRef(0)

  const msgCount = conversation?.messages.length ?? 0
  if (prevChatIdRef.current !== chatId) {
    prevChatIdRef.current = chatId
    prevMsgLenRef.current = msgCount
    stickToBottomRef.current = true
  } else if (msgCount !== prevMsgLenRef.current) {
    prevMsgLenRef.current = msgCount
    if (msgCount > 0 && conversation?.messages[msgCount - 1]?.role === 'user') {
      stickToBottomRef.current = true
    }
  }

  useEffect(() => {
    showScrollBottomRef.current = false
    setShowScrollBottom(false)
  }, [chatId])

  useEffect(() => {
    let rafId = 0
    const scrollNow = () => {
      if (!stickToBottomRef.current || userDraggingScrollRef.current) return
      const el = scroller.current
      if (!el) return
      el.scrollTop = el.scrollHeight
      programmaticTargetRef.current = el.scrollTop
      lastScrollTopRef.current = el.scrollTop
      if (showScrollBottomRef.current) {
        showScrollBottomRef.current = false
        setShowScrollBottom(false)
      }
    }
    const scheduleScroll = () => {
      if (!stickToBottomRef.current || userDraggingScrollRef.current || rafId) return
      rafId = requestAnimationFrame(() => {
        rafId = 0
        scrollNow()
      })
    }
    scrollNow()
    const unsub = chatId ? subscribeStream(chatId, scheduleScroll) : undefined
    return () => {
      if (rafId) cancelAnimationFrame(rafId)
      unsub?.()
    }
  }, [chatId, conversation?.messages.length, live.approvals.length, live.error, live.retryWait?.attempt])

  useEffect(() => {
    const onPointerUp = () => {
      userDraggingScrollRef.current = false
    }
    window.addEventListener('pointerup', onPointerUp)
    return () => {
      window.removeEventListener('pointerup', onPointerUp)
      if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current)
    }
  }, [])

  const onScroll = () => {
    if (scrollRafRef.current) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = 0
      const el = scroller.current
      if (!el) return
      const top = el.scrollTop
      const dist = el.scrollHeight - top - el.clientHeight
      const isProgrammatic =
        programmaticTargetRef.current !== null && Math.abs(top - programmaticTargetRef.current) <= 4
      if (!isProgrammatic) {
        if (top < lastScrollTopRef.current - 2) {
          stickToBottomRef.current = false
        } else if (dist <= 48) {
          stickToBottomRef.current = true
        }
      }
      lastScrollTopRef.current = top
      programmaticTargetRef.current = null
      const nextShow = dist > 200
      if (nextShow !== showScrollBottomRef.current) {
        showScrollBottomRef.current = nextShow
        setShowScrollBottom(nextShow)
      }
    })
  }

  const scrollToBottom = () => {
    stickToBottomRef.current = true
    if (showScrollBottomRef.current) {
      showScrollBottomRef.current = false
      setShowScrollBottom(false)
    }
    const el = scroller.current
    if (!el) return
    programmaticTargetRef.current = Math.max(0, el.scrollHeight - el.clientHeight)
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }

  const empty = !conversation || conversation.messages.length === 0
  const hasConversationContent = Boolean(conversation && (conversation.messages.length > 0 || live.busy))
  const workspaceLocked = Boolean(
    chatId && (hasConversationContent || Boolean(conversation?.workspace) || Boolean(conversation?.worktreeBranch)),
  )
  const canUseWorktree = Boolean(!chatId && workspace && workspaceGit?.isRepo)
  const worktreeChecked = Boolean(canUseWorktree && newChatUseWorktree)
  const canCompact = Boolean(chatId && conversation && conversation.messages.length >= 4 && !live.busy && !compacting)
  const mcpToolCount = useMemo(
    () => Object.values(statuses).reduce((sum, st) => sum + (st?.tools?.length ?? 0), 0),
    [statuses],
  )
  const enabledSkillCount = useMemo(() => skills.filter((s) => s.enabled).length, [skills])
  const contextInfo = useMemo(
    () =>
      computeContextBreakdown({
        conversation,
        model: effectiveProvider?.model,
        hasWorkspace: Boolean(workspace),
        mcpToolCount,
        skillCount: enabledSkillCount,
        autoCompact,
        contextWindowTokens,
      }),
    [conversation, effectiveProvider?.model, workspace, mcpToolCount, enabledSkillCount, autoCompact, contextWindowTokens],
  )

  const searchMatches = useMemo(() => {
    const q = chatSearch.trim().toLowerCase()
    if (!q || !conversation) return []
    const toolByCallId = new Map<string, string>()
    for (const m of conversation.messages) {
      if (m.role === 'tool') toolByCallId.set(m.toolCallId, m.output)
    }
    const hits: number[] = []
    conversation.messages.forEach((m, i) => {
      if (m.role === 'user' && !m.isSummary) {
        if (m.text.toLowerCase().includes(q)) hits.push(i)
      } else if (m.role === 'assistant') {
        if (
          m.text.toLowerCase().includes(q) ||
          (m.reasoning ?? '').toLowerCase().includes(q) ||
          m.toolCalls.some((tc) => tc.name.toLowerCase().includes(q) || (toolByCallId.get(tc.id) ?? '').toLowerCase().includes(q))
        ) {
          hits.push(i)
        }
      }
    })
    return hits
  }, [chatSearch, conversation])

  const activeSearchMatchIdx = searchMatches.length > 0 ? searchMatches[searchCursor % searchMatches.length]! : null

  useEffect(() => {
    setSearchOpen(false)
    setChatSearch('')
    setSearchCursor(0)
    setAiReview(null)
    setAiReviewLoading(false)
  }, [chatId, workspace])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && conversation && conversation.messages.length > 0) {
        const s = getState()
        if (s.settingsOpen || s.paletteOpen || s.shortcutsOpen) return
        const target = e.target as HTMLElement | null
        if (target?.closest('[role="dialog"], .studio-drawer')) return
        e.preventDefault()
        setSearchOpen(true)
        requestAnimationFrame(() => searchInputRef.current?.focus())
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [conversation])

  useEffect(() => {
    if (!searchOpen || activeSearchMatchIdx === null) return
    const targetEl = scroller.current?.querySelector<HTMLElement>(`[data-msg-idx="${activeSearchMatchIdx}"]`)
    targetEl?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [searchOpen, activeSearchMatchIdx])

  const notice = !hasProvider && (
    <div className="banner">
      <span>{t('chat.noProvider')}</span>
      <button className="btn btn-small btn-primary" onClick={() => openSettings('models')}>
        {t('chat.setUpModel')}
      </button>
    </div>
  )

  const handleEditQueued = (item: QueuedMessage) => {
    if (!chatId) return
    void cancelQueuedMessage(chatId, item.id)
    updateDraft(chatId, (cur) => ({
      text: cur.text ? `${cur.text}\n${item.text}` : item.text,
      files: cur.files,
      images: [...cur.images, ...(item.images ?? [])].slice(0, 6),
      externalFiles: [
        ...cur.externalFiles,
        ...(item.files ?? []).map((file) => ({ ...file, content: undefined })),
        ...(item.documents ?? []).map((doc) => ({
          id: doc.id,
          name: doc.name,
          path: doc.path ?? doc.name,
          docKind: doc.docKind,
          content: doc.content,
          truncated: doc.truncated,
          byteSize: doc.byteSize,
          pageCount: doc.pageCount,
          sheetCount: doc.sheetCount,
          slideCount: doc.slideCount,
          sheetNames: doc.sheetNames,
        })),
      ].slice(0, 6),
    }))
  }

  const openAttachedFile = async (file: FileAttachment) => {
    try {
      const absolute = /^[A-Za-z]:[\\/]/.test(file.path) || file.path.startsWith('/')
      await shell.openPath(file.path, !absolute && file.relativePath ? workspace : undefined)
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const makeComposer = (direction: 'up' | 'down') => (
    <Composer
      busy={live.busy}
      stopping={Boolean(live.stopping)}
      disabled={!hasProvider || compacting}
      compact={hasConversationContent}
      workspace={workspace}
      direction={direction}
      value={draft.text}
      images={draft.images}
      attachedFiles={draft.files}
      externalFiles={draft.externalFiles}
      queued={queued}
      skills={skills}
      agentMode={agentMode}
      workScene={workScene}
      canCompact={canCompact}
      hasSessionAllows={sessionAllows.length > 0}
      contextInfo={contextInfo}
      onChangeText={(text) => updateDraft(chatId, (cur) => ({ ...cur, text }))}
      onAddImages={(added: ImageAttachment[]) => updateDraft(chatId, (cur) => ({ ...cur, images: [...cur.images, ...added].slice(0, 6) }))}
      onRemoveImage={(id) => updateDraft(chatId, (cur) => ({ ...cur, images: cur.images.filter((img) => img.id !== id) }))}
      onAddFiles={(added) =>
        updateDraft(chatId, (cur) => ({
          ...cur,
          files: Array.from(new Set([...cur.files, ...added])),
        }))
      }
      onRemoveFile={(file) => updateDraft(chatId, (cur) => ({ ...cur, files: cur.files.filter((f) => f !== file) }))}
      onAddExternalFiles={(added) =>
        updateDraft(chatId, (cur) => ({
          ...cur,
          externalFiles: [
            ...cur.externalFiles,
            ...added.filter((a) => !cur.externalFiles.some((b) => b.path === a.path)),
          ].slice(0, 6),
        }))
      }
      onRemoveExternalFile={(id) =>
        updateDraft(chatId, (cur) => ({
          ...cur,
          externalFiles: cur.externalFiles.filter((doc) => doc.id !== id),
        }))
      }
      onCancelQueued={chatId ? (qid) => void cancelQueuedMessage(chatId, qid) : undefined}
      onSteerQueued={chatId ? (qid) => void steerQueuedMessage(chatId, qid) : undefined}
      onEditQueued={chatId ? handleEditQueued : undefined}
      onAddFolder={!workspaceLocked ? () => void pickWorkspace() : undefined}
      onSelectMode={(next) => void setAgentMode(next)}
      onTogglePlan={togglePlanMode}
      onCompact={canCompact ? () => void handleCompact() : undefined}
      leading={
        !workspaceLocked ? (
          <>
            <WorkspacePicker
              variant="chip"
              direction={direction}
              onOpenFiles={() => {
                setStudioTab('files')
                setStudioOpen(true)
              }}
            />
            {!chatId && workspace && (
              <button
                type="button"
                role="checkbox"
                aria-checked={worktreeChecked}
                disabled={!canUseWorktree}
                className={`worktree-toggle${worktreeChecked ? ' checked' : ''}`}
                onClick={() => canUseWorktree && setState({ newChatUseWorktree: !newChatUseWorktree })}
                title={!canUseWorktree ? t('chat.worktreeRequiresGit') : t('chat.worktreeToggleHint')}
              >
                <span className="worktree-check" aria-hidden="true">
                  {worktreeChecked && <Check size={10} strokeWidth={3} />}
                </span>
                <GitBranch size={12} />
                <span>{t('chat.worktreeToggle')}</span>
              </button>
            )}
          </>
        ) : undefined
      }
      trailing={
        <>
          <DesktopControlToggle disabled={!hasProvider || compacting} />
          <IdeCompanionPill
            workspace={workspace}
            direction={direction}
            onInsertPrompt={(snippet) =>
              updateDraft(chatId, (cur) => ({
                ...cur,
                text: cur.text.trim() ? `${cur.text.trim()}\n\n${snippet}` : snippet,
              }))
            }
          />
          {orchestratorOn && effectiveProvider && resolvedExecutor && (
            <OrchestratorChip
              plannerModel={effectiveProvider.model}
              executorModel={resolvedExecutor.model}
              plannerProvider={effectiveProvider}
              executorProvider={resolvedExecutor.provider}
              onOpenSettings={() => openSettings('general')}
              onDisable={async () => {
                setState({ settings: await call('settings.update', { orchestratorEnabled: false }) })
              }}
            />
          )}
          {ultracodeOn && (
            <UltracodeChip
              onDisable={async () => {
                setState({ settings: await call('settings.update', { ultracode: false }) })
              }}
            />
          )}
          <ModelPicker direction={direction} />
        </>
      }
      onSend={(text, images, files: FileAttachment[], documents: DocumentAttachment[]) => {
        const btwMatch = /^\/btw(?:\s+([\s\S]+))?$/i.exec(text.trim())
        if (btwMatch && images.length === 0 && files.length === 0 && documents.length === 0) {
          const q = (btwMatch[1] ?? '').trim()
          if (!q) {
            toast(ft('btw.hint'))
            return
          }
          if (!chatId) {
            toast(ft('btw.hint'))
            return
          }
          updateDraft(chatId, () => EMPTY_DRAFT)
          void runSideChat(chatId, q)
          return
        }
        updateDraft(chatId, () => EMPTY_DRAFT)
        void sendMessage(text, images, documents, files)
      }}
      onSlashCommand={(action) => void handleSlash(action)}
      onStop={() => chatId && void stopChat(chatId)}
    />
  )

  const openArtifactCanvas = (uid: string) => {
    setSelectedArtifactUid(uid)
    setStudioTab('artifacts')
    setStudioOpen(true)
    if (chatId) userClosedStudio.current[chatId] = false
  }

  const closeStudio = () => {
    setStudioOpen(false)
    if (chatId) userClosedStudio.current[chatId] = true
  }

  const toggleStudio = (preferredTab?: StudioTab) => {
    if (studioOpen && (!preferredTab || preferredTab === studioTab)) {
      closeStudio()
      return
    }
    const nextTab = preferredTab ?? (artifacts.length > 0 ? 'artifacts' : workspace ? 'files' : 'artifacts')
    setStudioTab(nextTab)
    setStudioOpen(true)
    if (chatId) userClosedStudio.current[chatId] = false
  }

  const revertSingle = async (relPath: string) => {
    if (!chatId) return
    try {
      const updated = await call('workspace.revertChange', chatId, relPath, workspace)
      setChanges(updated)
      loadFiles()
      toast(t('studio.revertedFile', { path: relPath }))
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const revertAll = async () => {
    if (!chatId) return
    try {
      const updated = await call('workspace.revertAllChanges', chatId, workspace)
      setChanges(updated)
      loadFiles()
      toast(t('studio.revertedAll'))
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const handleGitCommit = async (message: string): Promise<boolean> => {
    if (!workspace) return false
    try {
      const res = await call('workspace.gitCommit', workspace, message)
      toast(t('studio.gitCommitted', { hash: res.commitHash, summary: res.summary }))
      loadFiles()
      loadChanges()
      return true
    } catch (err) {
      toast(errorMessage(err), 'error')
      return false
    }
  }

  const handleSuggestCommit = async (): Promise<string> => {
    try {
      return await call('workspace.suggestCommitMessage', workspace, chatId ?? undefined)
    } catch (err) {
      toast(errorMessage(err), 'error')
      return ''
    }
  }

  const handleStageGitFiles = async (paths: string[], staged: boolean): Promise<void> => {
    if (!workspace) return
    try {
      const next = await call('workspace.gitStage', workspace, paths, staged)
      setChanges(next)
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const handleStageGitHunk = async (hunkPatch: string, staged: boolean): Promise<void> => {
    if (!workspace) return
    try {
      const next = await call('workspace.gitStageHunk', workspace, hunkPatch, staged, chatId ?? undefined)
      setChanges(next)
      toast(staged ? ft('hunk.stagedToast') : ft('hunk.unstagedToast'))
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const handleRevertGitHunk = async (hunkPatch: string): Promise<void> => {
    if (!workspace) return
    try {
      const next = await call('workspace.gitRevertHunk', workspace, hunkPatch, chatId ?? undefined)
      setChanges(next)
      loadFiles()
      toast(ft('hunk.revertedToast'))
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const handleCheckoutBranch = async (branch: string, createNew = false): Promise<boolean> => {
    if (!workspace) return false
    try {
      const status = await call('workspace.gitCheckout', workspace, branch, createNew)
      toast(t('studio.gitSwitchedBranch', { branch: status.branch || branch }))
      setState((s) => ({ changesRevision: s.changesRevision + 1 }))
      loadFiles()
      loadChanges()
      return true
    } catch (err) {
      toast(errorMessage(err), 'error')
      return false
    }
  }

  const handlePushGit = async (): Promise<boolean> => {
    if (!workspace) return false
    try {
      const res = await call('workspace.gitPush', workspace)
      toast(t('studio.gitPushed', { branch: res.branch, remote: res.remote }))
      loadChanges()
      return true
    } catch (err) {
      toast(errorMessage(err), 'error')
      return false
    }
  }

  const handleCreatePr = async (): Promise<void> => {
    if (!workspace) return
    try {
      const res = await call('workspace.githubCreatePr', workspace, { title })
      if (res.createdVia === 'api' && res.number) {
        toast(ft('pr.createdToast', { number: res.number }))
        loadPrStatus()
      }
      if (res.url) {
        try {
          const snap = await call('browser.open', res.url, chatId ?? undefined)
          setBrowserSnapshot(snap, chatId)
          setStudioTab('browser')
          setStudioOpen(true)
        } catch {
          await shell.openExternal(res.url)
        }
      }
      loadChanges()
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const handleFixFailingCi = (pr: NonNullable<GitHubPrStatus['pr']>) => {
    const failed = pr.checks.filter((c) => c.status === 'fail')
    const lines = [
      `Pull Request #${pr.number} (${pr.url}) has ${failed.length} failing CI check(s). Please inspect the failure logs, fix the root cause, verify locally, and push:`,
      '',
      ...failed.map((c, idx) => `${idx + 1}. **${c.name}** (${c.conclusion ?? 'failed'})${c.summary ? ` — ${c.summary}` : ''}${c.url ? ` (${c.url})` : ''}`),
    ]
    void sendMessage(lines.join('\n'))
  }

  const handlePostReviewToPr = async (prNumber: number, review: CodeReviewResult): Promise<void> => {
    if (!workspace) return
    try {
      const res = await call('workspace.githubPostReview', workspace, prNumber, review)
      toast(res.summary)
      loadPrStatus()
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const handleEditUser = async (messageIndex: number, nextText: string): Promise<void> => {
    if (!chatId || live.busy || !conversation) return
    const target = conversation.messages[messageIndex]
    const imgs = target?.role === 'user' ? target.images : undefined
    const docs = target?.role === 'user' ? target.documents : undefined
    const files = target?.role === 'user' ? target.files : undefined
    const ok = await rewindChatTurn(chatId, messageIndex, false)
    if (!ok) return
    updateDraft(chatId, (cur) => ({ ...cur, text: '' }))
    await sendMessage(nextText, imgs, docs, files)
  }

  const handleMergeWorktree = async (opts: { commitMessage?: string; cleanupWorktree: boolean }): Promise<boolean> => {
    if (!chatId) return false
    try {
      const res = await call('workspace.gitMergeWorktree', chatId, opts)
      if (res.cleanedUp) {
        const settings = await call('settings.update', { workspace: res.baseWorkspace }).catch(() => null)
        if (settings) setState({ settings })
      }
      toast(t('studio.mergeWorktreeDone', { branch: res.branch, baseBranch: res.baseBranch ?? 'main' }))
      setState((s) => ({ changesRevision: s.changesRevision + 1 }))
      loadFiles()
      loadChanges()
      return true
    } catch (err) {
      toast(errorMessage(err), 'error')
      return false
    }
  }

  const handleSubmitReviewComments = () => {
    if (reviewComments.length === 0) return
    const prompt = formatReviewPrompt(t('studio.reviewPromptHeader'), reviewComments)
    const count = reviewComments.length
    clearDiffComments(reviewKey)
    void sendMessage(prompt)
    toast(t('studio.reviewSentToast', { count }))
  }

  const changeCount = changes?.items.length ?? 0
  const runningTerminals = terminalSessions.filter((s) => s.status === 'running').length
  const studioBadge = artifacts.length + changeCount + runningTerminals + (browserOpen ? 1 : 0)

  const studioBtn =
    workspace || artifacts.length > 0 || terminalSessions.length > 0 || browserOpen ? (
      <button
        type="button"
        className={`topbar-btn${studioOpen ? ' active' : ''}`}
        onClick={() => toggleStudio()}
        aria-expanded={studioOpen}
        title={t('studio.title')}
      >
        <PanelRight size={14} />
        <span>{t('studio.title')}</span>
        {studioBadge > 0 && <span className="topbar-badge">{studioBadge}</span>}
      </button>
    ) : null

  const previewModal = preview && (
    <Dialog title={preview.path} onClose={() => setPreview(null)} wide>
      <div className="preview-modal">
        {preview.truncated && <p className="preview-note">{t('chat.previewTruncated')}</p>}
        <pre className="preview-code">
          <code>{highlightCode(preview.content, langFromPath(preview.path))}</code>
        </pre>
        <div className="dialog-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              if (!draft.files.includes(preview.path)) toggleAttached(preview.path)
              setPreview(null)
            }}
          >
            <Plus size={14} />
            <span>{draft.files.includes(preview.path) ? t('common.done') : t('chat.attachFile')}</span>
          </button>
        </div>
      </div>
    </Dialog>
  )

  const studioDrawer = (
    <StudioDrawer
      key="studio-drawer"
      open={studioOpen}
      chatId={chatId}
      tab={studioTab}
      onTabChange={setStudioTab}
      onClose={closeStudio}
      workspace={workspace}
      artifacts={artifacts}
      selectedArtifactUid={selectedArtifactUid}
      onSelectArtifact={setSelectedArtifactUid}
      changes={changes}
      changesLoading={changesLoading}
      onRefreshChanges={loadChanges}
      onRevertChange={(path) => void revertSingle(path)}
      onRevertAllChanges={() => void revertAll()}
      reviewComments={reviewComments}
      onAddReviewComment={(comment) => addDiffComment(reviewKey, comment)}
      onRemoveReviewComment={(id) => removeDiffComment(reviewKey, id)}
      onClearReviewComments={() => clearDiffComments(reviewKey)}
      onSubmitReviewComments={handleSubmitReviewComments}
      onGitCommit={handleGitCommit}
      onStageGitFiles={handleStageGitFiles}
      onStageGitHunk={handleStageGitHunk}
      onRevertGitHunk={handleRevertGitHunk}
      onCheckoutBranch={handleCheckoutBranch}
      onPushGit={handlePushGit}
      onCreatePr={handleCreatePr}
      prStatus={prStatus}
      prLoading={prLoading}
      onRefreshPrStatus={loadPrStatus}
      onFixFailingCi={handleFixFailingCi}
      onPostReviewToPr={handlePostReviewToPr}
      onSuggestCommitMessage={handleSuggestCommit}
      onMergeWorktree={handleMergeWorktree}
      aiReview={aiReview}
      aiReviewLoading={aiReviewLoading}
      onRunAiReview={(scope) => void handleRunAiReview(scope)}
      onClearAiReview={() => setAiReview(null)}
      onFixAiReviewFindings={handleFixAiReviewFindings}
      files={drawerFiles}
      draftFiles={draft.files}
      onToggleDraftFile={toggleAttached}
      onPreviewFile={openPreview}
      onRefreshFiles={loadFiles}
      onArtifactSaved={() => {
        loadFiles()
        loadChanges()
      }}
      onSendTerminalOutput={(snippet) =>
        updateDraft(chatId, (cur) => ({
          ...cur,
          text: cur.text.trim() ? `${cur.text}\n\n${snippet}` : snippet,
        }))
      }
      onAttachBrowserScreenshot={(image) =>
        updateDraft(chatId, (cur) => ({
          ...cur,
          images: [...cur.images, image].slice(0, 6),
        }))
      }
    />
  )

  const rewindModal = rewindTarget !== null && (
    <Dialog
      title={t('chat.rewindTitle')}
      onClose={() => {
        setRewindTarget(null)
        setRewindPreview(null)
      }}
    >
      <p className="confirm-msg">{t('chat.rewindConfirm')}</p>
      {rewindPreview && (
        <div className="rewind-preview-box">
          <div className="rewind-preview-summary">
            {ft('rewind.previewTurns', {
              turns: Math.max(1, rewindPreview.removedUserTurns),
              messages: rewindPreview.removedMessages,
            })}
          </div>
          {rewindPreview.revertibleFiles.length > 0 ? (
            <div className="rewind-preview-files">
              <div className="rewind-preview-files-head">
                {ft('rewind.previewFiles', { count: rewindPreview.revertibleFiles.length })}
              </div>
              <ul>
                {rewindPreview.revertibleFiles.slice(0, 12).map((f) => (
                  <li key={f} className="mono">{f}</li>
                ))}
                {rewindPreview.revertibleFiles.length > 12 && (
                  <li className="muted">+{rewindPreview.revertibleFiles.length - 12} more…</li>
                )}
              </ul>
            </div>
          ) : (
            <div className="rewind-preview-empty">{ft('rewind.previewNoFiles')}</div>
          )}
          {rewindPreview.hadShellCommands && (
            <div className="rewind-preview-warn">{ft('rewind.shellWarn')}</div>
          )}
        </div>
      )}
      {workspace && (!rewindPreview || rewindPreview.revertibleFiles.length > 0) && (
        <label className="rewind-check">
          <input
            type="checkbox"
            checked={rewindRevertFiles}
            onChange={(e) => setRewindRevertFiles(e.target.checked)}
          />
          <span>{t('chat.rewindRevertFiles')}</span>
        </label>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="btn"
          onClick={() => {
            setRewindTarget(null)
            setRewindPreview(null)
          }}
        >
          {t('common.cancel')}
        </button>
        <button type="button" className="btn btn-primary" onClick={() => void confirmRewind()}>
          <Undo2 size={14} />
          <span>{t('chat.rewindAction')}</span>
        </button>
      </div>
    </Dialog>
  )

  const listActionsRef = useRef({
    chatId,
    conversation,
    liveEndReason: live.endReason,
    continuePrompt: '',
    forkSuffix: '',
    forkDoneText: '',
    onEditUser: handleEditUser,
    onApprovePlan: handleApprovePlan,
  })
  listActionsRef.current = {
    chatId,
    conversation,
    liveEndReason: live.endReason,
    continuePrompt: t('chat.continueTruncatedPrompt'),
    forkSuffix: t('chat.forkSuffix'),
    forkDoneText: t('chat.forkDone'),
    onEditUser: handleEditUser,
    onApprovePlan: handleApprovePlan,
  }

  const handleListRegenerate = useCallback(() => {
    const cid = listActionsRef.current.chatId
    if (cid) void regenerateChat(cid)
  }, [])
  const handleListEditUser = useCallback((idx: number, nextText: string) => {
    void listActionsRef.current.onEditUser(idx, nextText)
  }, [])
  const handleListContinue = useCallback(() => {
    const { conversation: conv, liveEndReason, continuePrompt } = listActionsRef.current
    const lastMsg = conv?.messages[conv.messages.length - 1]
    const resumingPartial =
      liveEndReason === 'truncated' ||
      liveEndReason === 'aborted' ||
      (liveEndReason === 'error' && lastMsg?.role === 'assistant') ||
      (!liveEndReason && lastMsg?.role === 'assistant' && Boolean(lastMsg.incomplete))
    void sendMessage(resumingPartial ? continuePrompt : 'Continue.')
  }, [])
  const handleListApprovePlan = useCallback(() => {
    void listActionsRef.current.onApprovePlan()
  }, [])
  const handleListFork = useCallback((idx: number) => {
    const { chatId: cid, forkSuffix, forkDoneText } = listActionsRef.current
    if (!cid) return
    void forkChat(cid, idx, forkSuffix).then((id) => {
      if (id) toast(forkDoneText)
    })
  }, [])
  const handleListRewind = useCallback((idx: number) => {
    setRewindRevertFiles(true)
    setRewindTarget(idx)
    setRewindPreview(null)
    const cid = listActionsRef.current.chatId
    if (cid) {
      void call('chats.previewRewind', cid, idx)
        .then((p) => setRewindPreview(p))
        .catch(() => undefined)
    }
  }, [])
  const handleCompactAndRetry = useCallback(() => {
    const cid = listActionsRef.current.chatId
    if (!cid) return
    void compactChat(cid)
      .then(() => regenerateChat(cid))
      .catch((err) => toast(errorMessage(err), 'error'))
  }, [])

  const trustBanner =
    trustStatus &&
    trustStatus.hasLocalHooks &&
    !trustStatus.trusted &&
    workspace &&
    trustDismissedWs !== workspace ? (
      <div className="trust-banner" role="alert">
        <div className="trust-banner-copy">
          <ShieldAlert size={15} />
          <div>
            <strong>{ft('trust.bannerTitle', { count: trustStatus.hookCount })}</strong>
            <span>{ft('trust.bannerDesc', { files: trustStatus.hookFiles.join(', ') })}</span>
          </div>
        </div>
        <div className="trust-banner-acts">
          <button
            type="button"
            className="btn btn-small"
            onClick={() => setTrustDismissedWs(workspace)}
          >
            {ft('trust.dismissBtn')}
          </button>
          <button
            type="button"
            className="btn btn-small btn-primary"
            onClick={() => {
              void call('workspace.setTrusted', workspace, true)
                .then((next) => {
                  setTrustStatus(next)
                  toast(ft('trust.trustedToast'))
                })
                .catch((err) => toast(errorMessage(err), 'error'))
            }}
          >
            {ft('trust.trustBtn')}
          </button>
        </div>
      </div>
    ) : null

  const sideChatCard =
    chatId && sideChat ? (
      <div className="side-chat-card" role="region" aria-label={ft('btw.title')}>
        <div className="side-chat-head">
          <div className="side-chat-title">
            <MessageSquareDashed size={13} />
            <span>{ft('btw.title')}</span>
            <span className="side-chat-q" title={sideChat.question}>
              {sideChat.question}
            </span>
          </div>
          <div className="side-chat-meta">
            {showUsageTelemetry && (sideChat.usage?.cacheReadTokens ?? 0) > 0 && (
              <span className="side-chat-cache-pill">
                {ft('btw.cacheHit', {
                  tokens: `${Math.max(1, Math.round((sideChat.usage?.cacheReadTokens ?? 0) / 1000))}k`,
                })}
              </span>
            )}
            {sideChat.running ? (
              <button
                type="button"
                className="btn btn-small"
                onClick={() => stopSideChat(chatId)}
                title={ft('btw.cancel')}
              >
                <Square size={10} />
                <span>{ft('btw.cancel')}</span>
              </button>
            ) : (
              sideChat.answer && (
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => {
                    void navigator.clipboard?.writeText(sideChat.answer)
                    toast(ft('btw.copied'))
                  }}
                  title={ft('btw.copy')}
                  aria-label={ft('btw.copy')}
                >
                  <Copy size={12} />
                </button>
              )
            )}
            <button
              type="button"
              className="icon-btn"
              onClick={() => clearSideChat(chatId)}
              title={ft('btw.close')}
              aria-label={ft('btw.close')}
            >
              <X size={13} />
            </button>
          </div>
        </div>
        <div className="side-chat-body">
          {sideChat.error ? (
            <div className="side-chat-err">{sideChat.error}</div>
          ) : sideChat.answer ? (
            <Markdown text={sideChat.answer} streaming={sideChat.running} />
          ) : (
            <span className="muted small">{ft('btw.running')}</span>
          )}
        </div>
      </div>
    ) : null

  if (empty) {
    const starters =
      workScene === 'work'
        ? [
            {
              key: 'research',
              icon: Globe,
              tone: 'tile-tone-0',
              title: t('chat.workStarters.researchTitle'),
              desc: t('chat.workStarters.researchDesc'),
              action: () => (hasProvider ? void sendMessage(t('chat.workStarters.researchPrompt')) : openSettings('models')),
            },
            {
              key: 'brief',
              icon: FileText,
              tone: 'tile-tone-1',
              title: t('chat.workStarters.briefTitle'),
              desc: t('chat.workStarters.briefDesc'),
              action: () => (hasProvider ? void sendMessage(t('chat.workStarters.briefPrompt')) : openSettings('models')),
            },
            {
              key: 'visual',
              icon: Sparkles,
              tone: 'tile-tone-2',
              title: t('chat.workStarters.visualTitle'),
              desc: t('chat.workStarters.visualDesc'),
              action: () => (hasProvider ? void sendMessage(t('chat.workStarters.visualPrompt')) : openSettings('models')),
            },
            {
              key: 'organize',
              icon: FolderSearch,
              tone: 'tile-tone-3',
              title: t('chat.workStarters.organizeTitle'),
              desc: t('chat.workStarters.organizeDesc'),
              action: () => (hasProvider && workspace ? void sendMessage(t('chat.workStarters.organizePrompt')) : void pickWorkspace()),
            },
          ]
        : [
            {
              key: 'explore',
              icon: FolderSearch,
              tone: 'tile-tone-0',
              title: t('chat.starters.exploreTitle'),
              desc: t('chat.starters.exploreDesc'),
              action: () => (hasProvider ? void sendMessage(t('chat.starters.explorePrompt')) : void pickWorkspace()),
            },
            {
              key: 'draft',
              icon: FileText,
              tone: 'tile-tone-1',
              title: t('chat.starters.draftTitle'),
              desc: t('chat.starters.draftDesc'),
              action: () => (hasProvider ? void sendMessage(t('chat.starters.draftPrompt')) : openSettings('models')),
            },
            {
              key: 'connect',
              icon: Plug,
              tone: 'tile-tone-2',
              title: t('chat.starters.connectTitle'),
              desc: t('chat.starters.connectDesc'),
              action: () => navigate({ view: 'connections', chatId: null }),
            },
            {
              key: 'market',
              icon: Store,
              tone: 'tile-tone-3',
              title: t('chat.starters.marketTitle'),
              desc: t('chat.starters.marketDesc'),
              action: () => navigate({ view: 'market', chatId: null }),
            },
          ]

    return (
      <section className="chat chat-start">
        <TopBar trailing={studioBtn} />
        <div className="chat-shell">
          <div className="start">
            <div className="start-hero">
              <div className="start-emblem-stage" aria-hidden="true">
                <span className="emblem-aura" />
                <span className="emblem-ring ring-1" />
                <span className="emblem-ring ring-2" />
                <div className="start-emblem">
                  <Oculus state={oculus} size={42} />
                </div>
              </div>
              <div className="studio-pill">
                <span className="studio-pill-dot" aria-hidden="true" />
                <span className="studio-pill-scene">{t(`scene.${workScene}`)}</span>
                <span className="pill-sep">·</span>
                <span>
                  {effectiveProvider
                    ? `${effectiveProvider.managedBy === 'relaypulse' && effectiveProvider.name === 'RelayPulse' ? 'Atrium Cloud' : effectiveProvider.name} · ${effectiveProvider.model}`
                    : 'Atrium Studio'}
                </span>
                {workspaceName && (
                  <>
                    <span className="pill-sep">·</span>
                    <span>{workspaceName}</span>
                  </>
                )}
              </div>
              <h2 className="greeting display">{t(`chat.greet.${greetingKey()}`)}</h2>
              <p className="start-subtitle">{workScene === 'work' ? t('chat.workSubtitle') : t('chat.subtitle')}</p>
            </div>
            <div className="start-composer">
              {trustBanner}
              {notice}
              {makeComposer('down')}
            </div>
            <div className="starter-grid">
              {starters.map(({ key, icon: Icon, tone, title: cardTitle, desc, action }) => (
                <button key={key} className="starter-card" onClick={action}>
                  <span className={`starter-icon ${tone}`} aria-hidden>
                    <Icon size={17} strokeWidth={1.85} />
                  </span>
                  <span className="starter-text">
                    <strong>{cardTitle}</strong>
                    <span>{desc}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
          {studioDrawer}
        </div>
        {previewModal}
        {rewindModal}
      </section>
    )
  }

  return (
    <section className="chat">
      <TopBar
        trailing={
          <>
            {(agentMode === 'plan' || agentMode === 'bypass') && (
              <button
                type="button"
                className={`topbar-pill ${agentMode === 'plan' ? 'plan-topbar-pill' : 'bypass-topbar-pill'}`}
                onClick={agentMode === 'plan' ? togglePlanMode : () => void setAgentMode('auto')}
                title={t('mode.switchHint')}
              >
                <span>{agentMode === 'plan' ? t('mode.planBadge') : t('mode.modes.bypass.short')}</span>
              </button>
            )}
            {conversation?.worktreeBranch ? (
              <span className="topbar-pill worktree-pill" title={`${t('studio.worktreeHint')}: ${conversation.workspace}`}>
                <GitBranch size={12} />
                <span>{conversation.worktreeBranch}</span>
              </span>
            ) : (
              workspaceName && (
                <button
                  type="button"
                  className="topbar-pill workspace-locked-pill"
                  onClick={() => toggleStudio('files')}
                  title={`${t('chat.workspaceLockedHint')}: ${workspace}`}
                >
                  <FolderOpen size={12} />
                  <span>{workspaceName}</span>
                </button>
              )
            )}
            <button
              type="button"
              className={`icon-btn topbar-search-btn${searchOpen ? ' active' : ''}`}
              onClick={() => {
                setSearchOpen((v) => {
                  const next = !v
                  if (next) requestAnimationFrame(() => searchInputRef.current?.focus())
                  return next
                })
              }}
              aria-label={t('chat.searchInChat')}
              title={`${t('chat.searchInChat')} (Ctrl+F)`}
            >
              <Search size={14} />
            </button>
            {studioBtn}
          </>
        }
      >
        <h1 className="topbar-title">{title || t('chat.untitled')}</h1>
      </TopBar>
      <div className="chat-shell">
        <div className="chat-pane">
          {searchOpen && (
            <div className="chat-search-bar" role="search">
              <Search size={13} />
              <input
                ref={searchInputRef}
                value={chatSearch}
                onChange={(e) => {
                  setChatSearch(e.target.value)
                  setSearchCursor(0)
                }}
                placeholder={t('chat.searchChatPlaceholder')}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    setSearchOpen(false)
                  } else if (e.key === 'Enter' && searchMatches.length > 0 && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    setSearchCursor((c) =>
                      e.shiftKey ? (c - 1 + searchMatches.length) % searchMatches.length : (c + 1) % searchMatches.length,
                    )
                  }
                }}
              />
              {chatSearch.trim() && (
                <span className="chat-search-count">
                  {searchMatches.length > 0
                    ? `${(searchCursor % searchMatches.length) + 1} / ${searchMatches.length}`
                    : t('chat.searchNoMatch')}
                </span>
              )}
              <button
                type="button"
                className="icon-btn"
                disabled={searchMatches.length === 0}
                onClick={() => setSearchCursor((c) => (c - 1 + searchMatches.length) % Math.max(1, searchMatches.length))}
                title={t('chat.searchPrev')}
                aria-label={t('chat.searchPrev')}
              >
                <ArrowUp size={13} />
              </button>
              <button
                type="button"
                className="icon-btn"
                disabled={searchMatches.length === 0}
                onClick={() => setSearchCursor((c) => (c + 1) % Math.max(1, searchMatches.length))}
                title={t('chat.searchNext')}
                aria-label={t('chat.searchNext')}
              >
                <ArrowDown size={13} />
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setSearchOpen(false)}
                title={t('common.close')}
                aria-label={t('common.close')}
              >
                <X size={13} />
              </button>
            </div>
          )}
          <div
            className="chat-scroll"
            ref={scroller}
            onScroll={onScroll}
            onPointerDown={(e) => {
              const el = scroller.current
              if (el && e.clientX >= el.getBoundingClientRect().right - 18) {
                userDraggingScrollRef.current = true
                stickToBottomRef.current = false
              }
            }}
            onWheel={(e) => {
              if (e.deltaY < 0) stickToBottomRef.current = false
            }}
            onKeyDown={(e) => {
              if (e.key === 'PageUp' || e.key === 'ArrowUp' || e.key === 'Home') {
                stickToBottomRef.current = false
              }
            }}
          >
            <MessageList
              chatId={chatId}
              messages={conversation.messages}
              live={live}
              modelName={effectiveProvider?.model}
              artifacts={artifacts}
              activeArtifactUid={studioOpen ? selectedArtifactUid : null}
              searchQuery={searchOpen ? chatSearch : undefined}
              activeSearchMatchIndex={searchOpen ? activeSearchMatchIdx : null}
              onOpenArtifact={openArtifactCanvas}
              onOpenFile={(file) => void openAttachedFile(file)}
              onRegenerate={chatId && !live.busy ? handleListRegenerate : undefined}
              onEditUser={chatId && !live.busy ? handleListEditUser : undefined}
              onContinue={!live.busy ? handleListContinue : undefined}
              onApprovePlan={!live.busy ? handleListApprovePlan : undefined}
              onFork={chatId ? handleListFork : undefined}
              onRewind={chatId && !live.busy ? handleListRewind : undefined}
              onOpenModelSettings={() => openSettings('models')}
              onOpenAccount={() => openAccountModal()}
              onCompactAndRetry={chatId && !live.busy ? handleCompactAndRetry : undefined}
            />
            {live.approvals.map((a, idx) => (
              <ApprovalCard key={a.approvalId} request={a} enableHotkeys={idx === 0} />
            ))}
            {(live.busy || compacting) && live.approvals.length === 0 && (
              <ThinkingBar
                oculus={oculus}
                label={thinkingLabel}
                orchestrator={
                  orchestratorOn && !compacting && !isAutoCompacting && live.orchestrator
                    ? { phase: live.orchestrator.phase, model: live.orchestrator.model }
                    : undefined
                }
              />
            )}
          </div>
          <footer className="chat-footer">
            {showScrollBottom && (
              <button type="button" className="scroll-bottom-btn" onClick={scrollToBottom} aria-label={t('chat.scrollToBottom')} title={t('chat.scrollToBottom')}>
                <ArrowDown size={13} />
                <span>{t('chat.scrollToBottom')}</span>
              </button>
            )}
            {activePlan && activePlan.steps.length > 0 && (
              <PlanProgressCard
                chatId={chatId}
                plan={activePlan}
                busy={live.busy}
                endReason={live.endReason}
                isPlanMode={agentMode === 'plan'}
                onDismiss={() => chatId && void clearChatPlan(chatId)}
              />
            )}
            {trustBanner}
            {sideChatCard}
            {notice}
            {makeComposer('up')}
            <p className="disclaimer">{t('chat.disclaimer')}</p>
          </footer>
        </div>
        {studioDrawer}
      </div>
      {previewModal}
      {rewindModal}
    </section>
  )
}
