// The typed surface between renderer, main, and the core process.
// The preload exposes exactly these methods. Main forwards `CoreMethods` to the core process.
import type {
  ActivePluginThemePayload,
  AgentEvent,
  ApprovalDecision,
  AppSettings,
  ArtifactAppStorageDelta,
  ArtifactCompleteRequest,
  ArtifactCompleteResult,
  ArtifactStorageDeleteResult,
  ArtifactStorageGetResult,
  ArtifactStorageListResult,
  AutomationDraft,
  AutomationRule,
  BrowserActionInput,
  BrowserMode,
  BrowserSnapshot,
  BrowserViewLayout,
  CodeReviewResult,
  ComputerUseHudState,
  Conversation,
  ConversationMeta,
  CustomAgentDetail,
  CustomAgentInfo,
  IdeBridgeStatus,
  IdeExtensionInstallResult,
  IdeIncomingActionEvent,
  PinArtifactAppDraft,
  PinnedArtifactApp,
  RemoteWorkspaceConnectionResult,
  DesktopAnnotateInput,
  DesktopBatchInput,
  DesktopKeyboardInput,
  DesktopMouseInput,
  DesktopSnapshot,
  DesktopWindowInput,
  DocumentAttachment,
  FileAttachment,
  ExternalSessionImportTarget,
  ExternalSessionScanResult,
  GitCommitResult,
  GitHubIssueSummary,
  GitHubPrCreateResult,
  GitHubPrPostReviewResult,
  GitHubPrStatus,
  GitPrUrlResult,
  GitPushResult,
  GithubImportResult,
  GitRepoStatus,
  KnowledgeHit,
  KnowledgeStats,
  MemoryDraft,
  MemoryItem,
  PickedFileResult,
  QueuedMessage,
  ReviewScope,
  SideQueryResult,
  SkillDetail,
  SkillDraft,
  SkillInfo,
  SkydiveMode,
  SkydiveState,
  ImageAttachment,
  InstalledPlugin,
  InstallOption,
  MarketCatalogResult,
  MarketIdentity,
  MarketLocalPackPreview,
  MarketPluginDetail,
  MarketPluginListing,
  MarketReviewDecisionRequest,
  MarketReviewQueueResult,
  MarketSearchResult,
  MarketSearchScope,
  MarketSubmitRequest,
  MarketUnifiedSearchResult,
  McpPromptInfo,
  McpPromptResult,
  McpResourceContent,
  McpResourceInfo,
  McpServerConfig,
  McpServerStatus,
  McpTestResult,
  PluginCandidate,
  PluginDetail,
  PluginImportResult,
  ProviderConfig,
  ProviderDraft,
  RechargeCreateOrderRequest,
  RechargeOrderInfo,
  RechargeOrderStatusResult,
  RelayPulseAccountState,
  RelayPulseOAuthResult,
  RewindPreview,
  RewindResult,
  RuntimeInfo,
  SandboxCapabilities,
  SessionImportResult,
  SpeechEngineStatus,
  SpeechTranscribeRequest,
  SpeechTranscribeResult,
  SubscriptionCategory,
  SubscriptionTierLevel,
  TerminalEvent,
  TerminalSessionInfo,
  UpdateState,
  UsageSummary,
  WorktreeMergeResult,
  WorkspaceChanges,
  WorkspaceFilePreview,
  WorkspaceTrustStatus,
} from './types.ts'
import type {
  ContextBudgetReport,
  FleetDiffResult,
  FleetLaunchResult,
  FleetTaskDraft,
  FleetWorkerSnapshot,
  PolicyDecision,
  PolicyInspection,
  PreviewEvent,
  PreviewServerInfo,
  ProjectPolicyConfig,
} from './studio_features.ts'
import type {
  PlatformAgentProfile,
  PlatformAgentUpdatePatch,
  PlatformBoardNote,
  PlatformCustomAgentDraft,
  PlatformEvent,
  PlatformModelOption,
  PlatformSession,
  PlatformSessionSummary,
  PlatformStartSessionRequest,
  PlatformTask,
  PlatformTaskDiffResult,
} from './platform.ts'

export interface ProviderTestResult {
  ok: boolean
  error?: string
  models?: string[]
}

/** Methods implemented by the core process (src/core). */
export interface CoreMethods {
  'settings.get': () => AppSettings
  'settings.update': (patch: Partial<AppSettings>) => AppSettings

  'providers.list': () => ProviderConfig[]
  'providers.save': (draft: ProviderDraft) => ProviderConfig
  'providers.selectModel': (providerId: string, model: string) => { providers: ProviderConfig[]; settings: AppSettings }
  'providers.fetchModels': (target: ProviderDraft | string) => ProviderTestResult
  'providers.setModels': (providerId: string, models: string[], activeModel?: string) => ProviderConfig
  'providers.remove': (id: string) => void
  'providers.test': (draft: ProviderDraft) => ProviderTestResult

  'mcp.list': () => McpServerConfig[]
  'mcp.status': () => McpServerStatus[]
  'mcp.save': (config: Omit<McpServerConfig, 'id'> & { id?: string }) => McpServerConfig
  'mcp.remove': (id: string) => void
  'mcp.setEnabled': (id: string, enabled: boolean) => McpServerStatus
  'mcp.reconnect': (id: string) => McpServerStatus
  'mcp.test': (config: Omit<McpServerConfig, 'id' | 'enabled'> & { id?: string }) => McpTestResult
  'mcp.parseConfig': (text: string) => InstallOption[]
  'mcp.oauthStart': (id: string) => McpServerStatus
  'mcp.oauthRevoke': (id: string) => McpServerStatus
  'mcp.resources': () => Array<McpResourceInfo & { serverId: string; serverName: string }>
  'mcp.readResource': (serverId: string, uri: string) => McpResourceContent
  'mcp.prompts': () => Array<McpPromptInfo & { serverId: string; serverName: string }>
  'mcp.getPrompt': (serverId: string, name: string, args?: Record<string, string>) => McpPromptResult

  'terminal.list': () => TerminalSessionInfo[]
  'terminal.create': (opts?: { workspace?: string; title?: string; command?: string; cols?: number; rows?: number }) => TerminalSessionInfo
  'terminal.read': (id: string) => { session: TerminalSessionInfo; output: string }
  'terminal.write': (id: string, data: string) => void
  'terminal.resize': (id: string, cols: number, rows: number) => void
  'terminal.signal': (id: string, sig?: 'SIGINT' | 'SIGTERM') => void
  'terminal.clear': (id: string) => void
  'terminal.close': (id: string) => void

  'automations.list': () => AutomationRule[]
  'automations.save': (draft: AutomationDraft) => AutomationRule
  'automations.remove': (id: string) => void
  'automations.setEnabled': (id: string, enabled: boolean) => AutomationRule
  'automations.runNow': (id: string) => AutomationRule
  'automations.previewCron': (expr: string, count?: number) => { valid: boolean; nextRuns: number[]; error?: string }

  'market.search': (query: string, cursor?: string) => MarketSearchResult
  'market.importGithub': (url: string) => GithubImportResult
  'market.catalog': () => MarketCatalogResult
  'market.me': () => MarketIdentity
  'market.searchAll': (query: string, scope?: MarketSearchScope) => MarketUnifiedSearchResult
  'market.pluginDetail': (id: string) => MarketPluginDetail
  'market.inspectLocalFolder': (folderPath: string) => MarketLocalPackPreview
  'market.submit': (req: MarketSubmitRequest) => MarketPluginListing
  'market.mySubmissions': () => MarketPluginListing[]
  'market.reviewQueue': () => MarketReviewQueueResult
  'market.reviewDecision': (id: string, req: MarketReviewDecisionRequest) => MarketPluginListing
  'market.deleteSubmission': (id: string) => void
  'market.installPlugin': (id: string) => PluginImportResult

  'system.runtimes': () => RuntimeInfo[]
  'stats.usage': () => UsageSummary

  'chats.list': () => ConversationMeta[]
  'chats.get': (id: string) => Conversation | null
  'chats.create': (workspace?: string) => Conversation
  'chats.createWorktree': (baseWorkspace: string, branchName?: string) => Conversation
  'chats.fork': (id: string, messageIndex?: number, titleSuffix?: string) => Conversation
  'chats.remove': (id: string) => void
  'chats.rename': (id: string, title: string) => ConversationMeta
  'chats.setWorkspace': (id: string, workspace?: string) => ConversationMeta
  'chats.setProvider': (id: string, providerId?: string) => ConversationMeta
  'chats.setModel': (id: string, providerId?: string, model?: string) => ConversationMeta
  'chats.setPinned': (id: string, pinned: boolean) => ConversationMeta
  'chats.setArchived': (id: string, archived: boolean) => ConversationMeta
  'chats.archiveGroup': (ids: string[], archived: boolean) => ConversationMeta[]
  'chats.clearPlan': (id: string) => Conversation
  'chats.previewRewind': (conversationId: string, messageIndex: number) => RewindPreview
  'chats.rewind': (conversationId: string, messageIndex: number, revertFiles?: boolean) => RewindResult
  'sessions.discover': (opts?: { workspace?: string; folderPath?: string }) => ExternalSessionScanResult
  'sessions.import': (
    items: ExternalSessionImportTarget[],
    opts?: { workspaceOverride?: string; overwriteExisting?: boolean },
  ) => SessionImportResult
  'agent.send': (
    conversationId: string,
    text: string,
    images?: ImageAttachment[],
    documents?: DocumentAttachment[],
    files?: FileAttachment[],
  ) => void
  'agent.enqueue': (
    conversationId: string,
    text: string,
    images?: ImageAttachment[],
    documents?: DocumentAttachment[],
    files?: FileAttachment[],
  ) => QueuedMessage[]
  'agent.cancelQueued': (conversationId: string, queuedId: string) => QueuedMessage[]
  'agent.steerQueued': (conversationId: string, queuedId: string) => void
  'agent.queueList': (conversationId: string) => QueuedMessage[]
  'agent.regenerate': (conversationId: string) => void
  'agent.compact': (conversationId: string) => Conversation
  'agent.stop': (conversationId: string) => void
  'agent.sideQuery': (conversationId: string, question: string, queryId?: string) => SideQueryResult
  'agent.stopSideQuery': (queryId: string) => void
  'agent.approve': (approvalId: string, decision: ApprovalDecision, feedback?: string) => void
  'agent.allows': (workspace?: string) => string[]
  'agent.revokeAllows': (workspace?: string) => void
  'agent.allowedRules': (workspace?: string) => string[]
  'agent.revokeAllowedRule': (rule: string, workspace?: string) => string[]
  'workspace.files': (workspace?: string) => string[]
  'workspace.readPreview': (path: string, workspace?: string) => WorkspaceFilePreview
  'workspace.changes': (conversationId?: string, workspace?: string) => WorkspaceChanges
  'workspace.revertChange': (conversationId: string, path: string, workspace?: string) => WorkspaceChanges
  'workspace.revertAllChanges': (conversationId: string, workspace?: string) => WorkspaceChanges
  'workspace.gitInfo': (workspace?: string) => GitRepoStatus
  'workspace.gitCommit': (workspace: string, message: string, paths?: string[]) => GitCommitResult
  'workspace.gitStage': (workspace: string, paths: string[], staged: boolean) => WorkspaceChanges
  'workspace.gitStageHunk': (workspace: string, hunkPatch: string, staged: boolean, conversationId?: string) => WorkspaceChanges
  'workspace.gitRevertHunk': (workspace: string, hunkPatch: string, conversationId?: string) => WorkspaceChanges
  'workspace.gitCheckout': (workspace: string, branch: string, createNew?: boolean) => GitRepoStatus
  'workspace.gitPush': (workspace: string) => GitPushResult
  'workspace.gitPrUrl': (workspace: string, title?: string) => GitPrUrlResult
  'workspace.githubPrStatus': (workspace?: string) => GitHubPrStatus
  'workspace.githubCreatePr': (
    workspace: string,
    opts?: { title?: string; body?: string; base?: string; draft?: boolean },
  ) => GitHubPrCreateResult
  'workspace.githubPostReview': (
    workspace: string,
    prNumber: number,
    review: CodeReviewResult,
  ) => GitHubPrPostReviewResult
  'workspace.trustStatus': (workspace?: string) => WorkspaceTrustStatus
  'workspace.setTrusted': (workspace: string, trusted: boolean) => WorkspaceTrustStatus
  'workspace.contextBudget': (workspace?: string) => ContextBudgetReport
  'workspace.suggestCommitMessage': (workspace?: string, conversationId?: string) => string
  'workspace.aiReview': (opts?: {
    workspace?: string
    conversationId?: string
    scope?: ReviewScope
    baseBranch?: string
  }) => CodeReviewResult
  'workspace.gitMergeWorktree': (conversationId: string, opts?: { commitMessage?: string; cleanupWorktree?: boolean }) => WorktreeMergeResult
  'workspace.githubIssues': (workspace?: string, query?: string) => GitHubIssueSummary[]
  'workspace.saveArtifact': (path: string, content: string, workspace?: string) => { path: string }
  'workspace.fetchUrl': (url: string) => { url: string; content: string }
  'remote.connect': (urlOrSsh: string, token?: string) => RemoteWorkspaceConnectionResult
  'artifactApps.list': () => PinnedArtifactApp[]
  'artifactApps.get': (id: string) => PinnedArtifactApp | null
  'artifactApps.pin': (draft: PinArtifactAppDraft) => PinnedArtifactApp
  'artifactApps.update': (
    id: string,
    patch: { title?: string; icon?: string; alwaysOnTop?: boolean; markOpened?: boolean },
  ) => PinnedArtifactApp
  'artifactApps.remove': (id: string, opts?: { deleteStorage?: boolean }) => boolean
  'artifactApps.storageGet': (scopeId: string, key: string, shared?: boolean) => ArtifactStorageGetResult | null
  'artifactApps.storageSet': (scopeId: string, key: string, value: string, shared?: boolean) => ArtifactStorageGetResult
  'artifactApps.storageDelete': (scopeId: string, key: string, shared?: boolean) => ArtifactStorageDeleteResult
  'artifactApps.storageList': (scopeId: string, prefix?: string, shared?: boolean) => ArtifactStorageListResult
  'artifactApps.storageClear': (scopeId: string) => { clearedKeys: number }
  'artifactApps.complete': (req: ArtifactCompleteRequest) => ArtifactCompleteResult
  'ide.status': () => IdeBridgeStatus
  'ide.setAutoInclude': (enabled: boolean) => IdeBridgeStatus
  'ide.installExtension': () => IdeExtensionInstallResult
  'skills.list': (workspace?: string) => SkillInfo[]
  'skills.get': (name: string, workspace?: string) => SkillDetail | null
  'skills.setEnabled': (name: string, enabled: boolean, workspace?: string) => SkillInfo[]
  'skills.create': (draft: SkillDraft, workspace?: string) => SkillInfo
  'skills.remove': (name: string, workspace?: string) => void
  'agents.list': (workspace?: string) => CustomAgentInfo[]
  'agents.get': (name: string, workspace?: string) => CustomAgentDetail | null
  'agents.setEnabled': (name: string, enabled: boolean, workspace?: string) => CustomAgentInfo[]
  'plugins.list': () => InstalledPlugin[]
  'plugins.get': (id: string) => PluginDetail | null
  'plugins.discover': (workspace?: string) => PluginCandidate[]
  'plugins.importLocal': (sourcePaths: string[]) => PluginImportResult
  'plugins.importFolder': (folderPath: string) => PluginImportResult
  'plugins.importGithub': (repoUrl: string) => PluginImportResult
  'plugins.setEnabled': (id: string, enabled: boolean) => InstalledPlugin[]
  'plugins.unlock': (
    id: string,
    password: string,
  ) => { plugin: InstalledPlugin; unlockedGroups: string[]; models: string[] }
  'plugins.remove': (id: string) => void
  'plugins.activeTheme': () => ActivePluginThemePayload | null
  'sandbox.info': () => SandboxCapabilities
  'memory.list': (workspace?: string) => MemoryItem[]
  'memory.save': (draft: MemoryDraft) => MemoryItem
  'memory.remove': (id: string) => void
  'memory.extractFromChat': (conversationId: string) => MemoryItem[]
  'knowledge.status': (workspace?: string) => KnowledgeStats
  'knowledge.addFiles': (paths: string[], workspace?: string) => KnowledgeStats
  'knowledge.addNote': (title: string, content: string, workspace?: string) => KnowledgeStats
  'knowledge.remove': (sourceId: string, workspace?: string) => KnowledgeStats
  'knowledge.reindex': (workspace?: string) => KnowledgeStats
  'knowledge.search': (query: string, workspace?: string, topK?: number) => KnowledgeHit[]
  'speech.transcribe': (req: SpeechTranscribeRequest) => SpeechTranscribeResult
  'speech.status': () => SpeechEngineStatus
  'speech.saveKey': (apiKey: string | null) => { hasKey: boolean }
  'speech.hasKey': () => { hasKey: boolean }
  'browser.state': (conversationId?: string) => BrowserSnapshot
  'browser.open': (url: string, conversationId?: string) => BrowserSnapshot
  'browser.action': (action: BrowserActionInput, conversationId?: string) => BrowserSnapshot
  'browser.capture': (conversationId?: string) => BrowserSnapshot
  'skydive.state': () => SkydiveState
  'skydive.setMode': (mode: SkydiveMode) => SkydiveState
  'skydive.send': (opts: {
    conversationId?: string | null
    text: string
    images?: ImageAttachment[]
    mode?: SkydiveMode
    autoCaptureScreen?: boolean
    som?: boolean
    providerId?: string
    model?: string
  }) => { conversationId: string; steered: boolean; instant?: { label: string; elapsedMs: number } }
  'skydive.resume': () => SkydiveState
  'skydive.clearAnnotations': () => void
  'policy.inspect': (workspace?: string) => PolicyInspection
  'policy.save': (workspace: string | undefined, scope: 'project' | 'local', config: ProjectPolicyConfig) => PolicyInspection
  'policy.checkPath': (workspace: string | undefined, path: string, op: 'read' | 'write') => PolicyDecision
  'preview.list': (conversationId?: string) => PreviewServerInfo[]
  'preview.start': (opts: {
    workspace?: string
    command: string
    conversationId?: string
    url?: string
    port?: number
  }) => { server: PreviewServerInfo; ready: boolean; logTail: string }
  'preview.logs': (serverId: string) => { server: PreviewServerInfo; logs: string } | null
  'preview.stop': (serverId: string) => boolean
  'fleet.list': (baseWorkspace?: string) => FleetWorkerSnapshot[]
  'fleet.launch': (opts: { baseWorkspace?: string; tasks: FleetTaskDraft[] }) => FleetLaunchResult
  'fleet.diff': (conversationId: string) => FleetDiffResult
  'fleet.merge': (conversationId: string, opts?: { commitMessage?: string; cleanupWorktree?: boolean }) => WorktreeMergeResult
  'fleet.discard': (conversationId: string) => void
  'fleet.stopAll': (baseWorkspace?: string) => number
  'account.state': () => RelayPulseAccountState
  'account.refresh': () => RelayPulseAccountState
  'account.setOrigin': (
    origin: string,
    options?: { acceptStagingRisk?: boolean },
  ) => RelayPulseAccountState
  'account.sendCode': (email: string) => { ok: boolean; message: string }
  'account.loginEmail': (req: {
    email: string
    code?: string
    password?: string
    newPassword?: string
  }) => RelayPulseAccountState
  'account.resetPassword': (req: {
    email: string
    code: string
    newPassword: string
  }) => { ok: boolean; message: string; state: RelayPulseAccountState }
  'account.updatePassword': (req: {
    oldPassword?: string
    newPassword: string
  }) => { ok: boolean; message: string; state: RelayPulseAccountState }
  'account.oauthStart': (provider: 'google' | 'github') => RelayPulseOAuthResult
  'account.oauthBindEmail': (req: { pendingToken: string; email: string; code: string }) => RelayPulseAccountState
  'account.redeem': (code: string) => { ok: boolean; message: string; state: RelayPulseAccountState }
  'account.createRechargeOrder': (req: RechargeCreateOrderRequest) => RechargeOrderInfo
  'account.checkRechargeOrder': (outTradeNo: string) => RechargeOrderStatusResult
  'account.reportRechargePaid': (outTradeNo: string) => { ok: boolean; message: string }
  'account.setKeyGroup': (group: string) => RelayPulseAccountState
  'account.subscribeCategory': (req: {
    category: SubscriptionCategory
    level: SubscriptionTierLevel
    switchKeyGroup?: boolean
  }) => {
    ok: boolean
    message: string
    source: 'remote' | 'atrium'
    state: RelayPulseAccountState
  }
  'account.cancelCategorySubscription': (category: SubscriptionCategory) => RelayPulseAccountState
  'account.setAvatar': (avatar: string | null) => RelayPulseAccountState
  'account.syncModels': () => RelayPulseAccountState
  'account.logout': () => RelayPulseAccountState
  'platform.scan': () => PlatformAgentProfile[]
  'platform.agents': () => PlatformAgentProfile[]
  'platform.agentModels': (agentId: string, refresh?: boolean) => PlatformModelOption[]
  'platform.updateAgent': (agentId: string, patch: PlatformAgentUpdatePatch) => PlatformAgentProfile[]
  'platform.saveCustomAgent': (draft: PlatformCustomAgentDraft) => PlatformAgentProfile[]
  'platform.removeCustomAgent': (agentId: string) => PlatformAgentProfile[]
  'platform.sessions': () => PlatformSessionSummary[]
  'platform.getSession': (sessionId: string) => PlatformSession | null
  'platform.startSession': (req: PlatformStartSessionRequest) => PlatformSession
  'platform.sendFollowup': (sessionId: string, taskId: string, prompt: string) => PlatformTask
  'platform.postBoardNote': (
    sessionId: string,
    note: { title: string; content: string; kind?: PlatformBoardNote['kind'] },
  ) => PlatformBoardNote
  'platform.stopTask': (sessionId: string, taskId: string) => boolean
  'platform.stopSession': (sessionId: string) => boolean
  'platform.stopAll': () => number
  'platform.deleteSession': (sessionId: string) => boolean
  'platform.diffTask': (sessionId: string, taskId: string) => PlatformTaskDiffResult
  'platform.mergeWorktree': (
    sessionId: string,
    taskId: string,
    opts?: { commitMessage?: string; cleanupWorktree?: boolean },
  ) => WorktreeMergeResult
  'platform.discardWorktree': (sessionId: string, taskId: string) => PlatformTask | null
}

export type CoreMethod = keyof CoreMethods

export const CORE_METHODS: readonly CoreMethod[] = [
  'settings.get',
  'settings.update',
  'providers.list',
  'providers.save',
  'providers.selectModel',
  'providers.fetchModels',
  'providers.setModels',
  'providers.remove',
  'providers.test',
  'mcp.list',
  'mcp.status',
  'mcp.save',
  'mcp.remove',
  'mcp.setEnabled',
  'mcp.reconnect',
  'mcp.test',
  'mcp.parseConfig',
  'mcp.oauthStart',
  'mcp.oauthRevoke',
  'terminal.list',
  'terminal.create',
  'terminal.read',
  'terminal.write',
  'terminal.signal',
  'terminal.clear',
  'terminal.close',
  'automations.list',
  'automations.save',
  'automations.remove',
  'automations.setEnabled',
  'automations.runNow',
  'automations.previewCron',
  'market.search',
  'market.importGithub',
  'market.catalog',
  'market.me',
  'market.searchAll',
  'market.pluginDetail',
  'market.inspectLocalFolder',
  'market.submit',
  'market.mySubmissions',
  'market.reviewQueue',
  'market.reviewDecision',
  'market.deleteSubmission',
  'market.installPlugin',
  'system.runtimes',
  'stats.usage',
  'chats.list',
  'chats.get',
  'chats.create',
  'chats.createWorktree',
  'chats.fork',
  'chats.remove',
  'chats.rename',
  'chats.setWorkspace',
  'chats.setProvider',
  'chats.setModel',
  'chats.setPinned',
  'chats.setArchived',
  'chats.archiveGroup',
  'chats.clearPlan',
  'chats.previewRewind',
  'chats.rewind',
  'sessions.discover',
  'sessions.import',
  'agent.send',
  'agent.enqueue',
  'agent.cancelQueued',
  'agent.steerQueued',
  'agent.queueList',
  'agent.regenerate',
  'agent.compact',
  'agent.stop',
  'agent.sideQuery',
  'agent.stopSideQuery',
  'agent.approve',
  'agent.allows',
  'agent.revokeAllows',
  'agent.allowedRules',
  'agent.revokeAllowedRule',
  'workspace.files',
  'workspace.readPreview',
  'workspace.changes',
  'workspace.revertChange',
  'workspace.revertAllChanges',
  'workspace.gitInfo',
  'workspace.gitCommit',
  'workspace.gitStage',
  'workspace.gitStageHunk',
  'workspace.gitRevertHunk',
  'workspace.gitCheckout',
  'workspace.gitPush',
  'workspace.gitPrUrl',
  'workspace.githubPrStatus',
  'workspace.githubCreatePr',
  'workspace.githubPostReview',
  'workspace.trustStatus',
  'workspace.setTrusted',
  'workspace.contextBudget',
  'workspace.suggestCommitMessage',
  'workspace.aiReview',
  'workspace.gitMergeWorktree',
  'workspace.githubIssues',
  'workspace.saveArtifact',
  'workspace.fetchUrl',
  'remote.connect',
  'artifactApps.list',
  'artifactApps.get',
  'artifactApps.pin',
  'artifactApps.update',
  'artifactApps.remove',
  'artifactApps.storageGet',
  'artifactApps.storageSet',
  'artifactApps.storageDelete',
  'artifactApps.storageList',
  'artifactApps.storageClear',
  'artifactApps.complete',
  'ide.status',
  'ide.setAutoInclude',
  'ide.installExtension',
  'skills.list',
  'skills.get',
  'skills.setEnabled',
  'skills.create',
  'skills.remove',
  'agents.list',
  'agents.get',
  'agents.setEnabled',
  'plugins.list',
  'plugins.get',
  'plugins.discover',
  'plugins.importLocal',
  'plugins.importFolder',
  'plugins.importGithub',
  'plugins.setEnabled',
  'plugins.remove',
  'plugins.activeTheme',
  'sandbox.info',
  'memory.list',
  'memory.save',
  'memory.remove',
  'memory.extractFromChat',
  'knowledge.status',
  'knowledge.addFiles',
  'knowledge.addNote',
  'knowledge.remove',
  'knowledge.reindex',
  'knowledge.search',
  'speech.transcribe',
  'speech.status',
  'speech.saveKey',
  'speech.hasKey',
  'browser.state',
  'browser.open',
  'browser.action',
  'browser.capture',
  'skydive.state',
  'skydive.setMode',
  'skydive.send',
  'skydive.resume',
  'skydive.clearAnnotations',
  'policy.inspect',
  'policy.save',
  'policy.checkPath',
  'preview.list',
  'preview.start',
  'preview.logs',
  'preview.stop',
  'fleet.list',
  'fleet.launch',
  'fleet.diff',
  'fleet.merge',
  'fleet.discard',
  'fleet.stopAll',
  'account.state',
  'account.refresh',
  'account.setOrigin',
  'account.sendCode',
  'account.loginEmail',
  'account.resetPassword',
  'account.updatePassword',
  'account.oauthStart',
  'account.oauthBindEmail',
  'account.redeem',
  'account.createRechargeOrder',
  'account.checkRechargeOrder',
  'account.reportRechargePaid',
  'account.setKeyGroup',
  'account.subscribeCategory',
  'account.cancelCategorySubscription',
  'account.setAvatar',
  'account.syncModels',
  'account.logout',
  'platform.scan',
  'platform.agents',
  'platform.agentModels',
  'platform.updateAgent',
  'platform.saveCustomAgent',
  'platform.removeCustomAgent',
  'platform.sessions',
  'platform.getSession',
  'platform.startSession',
  'platform.sendFollowup',
  'platform.postBoardNote',
  'platform.stopTask',
  'platform.stopSession',
  'platform.stopAll',
  'platform.deleteSession',
  'platform.diffTask',
  'platform.mergeWorktree',
  'platform.discardWorktree',
]

/** Methods the core process calls on main (things only main can do). */
export interface HostMethods {
  'secrets.get': (key: string) => string | null
  'secrets.set': (key: string, value: string | null) => void
  /** Chromium's proxy decision for a URL, e.g. "PROXY 127.0.0.1:7897" or "DIRECT". */
  'net.resolveProxy': (url: string) => string
  'app.openExternal': (url: string) => void
  'app.focusMain': () => void
  'app.notify': (opts: {
    title: string
    body: string
    conversationId?: string
    onlyWhenUnfocused?: boolean
    attention?: 'info' | 'approval' | 'error'
  }) => void
  'app.setBackgroundActive': (active: boolean) => void
  'app.syncDesktopPrefs': (prefs: {
    runInBackground: boolean
    showTrayIcon: boolean
    openAtLogin: boolean
    startMinimized: boolean
    locale?: 'system' | 'zh' | 'en'
    quickEntryShortcut?: string
  }) => void
  'app.setKeepAwake': (active: boolean) => void
  'app.setTaskbarState': (state: { mode: 'none' | 'busy' | 'approval' | 'error'; badgeCount?: number }) => void
  'app.updateQuickShortcut': (shortcut: string) => { ok: boolean; error?: string }
  'app.syncPinnedApps': (apps: Array<{ id: string; title: string; alwaysOnTop?: boolean }>) => void
  'browser.state': (conversationId?: string) => BrowserSnapshot
  'browser.open': (url: string, conversationId?: string) => BrowserSnapshot
  'browser.action': (action: BrowserActionInput, conversationId?: string) => BrowserSnapshot
  'browser.capture': (conversationId?: string) => BrowserSnapshot
  'browser.eval': (script: string, conversationId?: string) => { value: string; isError?: boolean }
  'browser.setMode': (mode: BrowserMode, conversationId?: string) => BrowserSnapshot
  'computer.screenshot': (opts?: { displayIndex?: number; hideAtrium?: boolean; som?: boolean }) => DesktopSnapshot
  'computer.mouse': (input: DesktopMouseInput) => DesktopSnapshot
  'computer.keyboard': (input: DesktopKeyboardInput) => DesktopSnapshot
  'computer.window': (input: DesktopWindowInput) => DesktopSnapshot
  'computer.wait': (opts?: { seconds?: number; displayIndex?: number }) => DesktopSnapshot
  'computer.annotate': (input: DesktopAnnotateInput) => DesktopSnapshot
  'computer.batch': (input: DesktopBatchInput) => DesktopSnapshot
  'computer.resume': () => void
  'computer.setAutoPauseOnMouse': (enabled: boolean) => void
  'computer.setHud': (state: ComputerUseHudState) => void
  'computer.prewarm': () => void
  'computer.abort': () => void
  'skydive.syncConfig': (opts: {
    enabled: boolean
    shortcut: string
    mode: SkydiveMode
    autoPauseOnMouse: boolean
  }) => SkydiveState
  'skydive.open': () => SkydiveState
  'skydive.hide': () => SkydiveState
  'skydive.toggle': () => SkydiveState
  'skydive.setMode': (mode: SkydiveMode) => SkydiveState
  'skydive.state': () => SkydiveState
  'skydive.setConversation': (conversationId: string | null) => SkydiveState
  'skydive.captureScreen': () => ImageAttachment | null
  'skydive.captureDesktopSnapshot': (opts?: { som?: boolean }) => DesktopSnapshot | null
}

/** Events pushed from the core (or main) to the renderer. */
export type CoreEvent =
  | { channel: 'agent'; payload: AgentEvent }
  | { channel: 'mcp'; payload: McpServerStatus }
  | { channel: 'chats'; payload: ConversationMeta[] }
  | { channel: 'terminal'; payload: TerminalEvent }
  | { channel: 'automations'; payload: AutomationRule[] }
  | { channel: 'memory'; payload: MemoryItem[] }
  | { channel: 'knowledge'; payload: KnowledgeStats }
  | { channel: 'browser'; payload: BrowserSnapshot }
  | { channel: 'preview'; payload: PreviewEvent }
  | { channel: 'account'; payload: RelayPulseAccountState }
  | { channel: 'providers'; payload: ProviderConfig[] }
  | { channel: 'settings'; payload: AppSettings }
  | {
      channel: 'app'
      payload:
        | { action: 'open_chat'; conversationId: string }
        | { action: 'focus_quick_input' }
        | { action: 'focus_skydive_input' }
        | { action: 'skydive_hidden' }
        | { action: 'new_chat' }
        | { action: 'open_settings'; section?: 'general' | 'system' }
    }
  | { channel: 'skydive'; payload: SkydiveState }
  /** Sent by main when application auto-update state changes. */
  | { channel: 'updater'; payload: UpdateState }
  | { channel: 'platform'; payload: PlatformEvent }
  | { channel: 'artifactApps'; payload: PinnedArtifactApp[] }
  | { channel: 'artifactAppStorage'; payload: ArtifactAppStorageDelta }
  | { channel: 'ide'; payload: IdeBridgeStatus }
  | { channel: 'ideAction'; payload: IdeIncomingActionEvent }
  /** Sent by the preload after the core restarted, so the UI reloads its data. */
  | { channel: 'core'; payload: { state: 'reconnected' } }

/** Methods implemented in main itself (not forwarded to core). */
export interface ShellMethods {
  'app.pickFolder': () => string | null
  'app.pickFiles': (workspace?: string) => PickedFileResult[]
  'app.inspectFiles': (paths: string[], workspace?: string) => PickedFileResult[]
  'app.openExternal': (url: string) => void
  'app.openPath': (targetPath: string, workspace?: string) => void
  'app.revealPath': (targetPath: string, workspace?: string) => void
  'app.openInEditor': (targetPath: string, workspace?: string) => { editor: string }
  'app.stageArtifact': (html: string) => string
  'app.openArtifactApp': (appId: string, opts?: { title?: string; alwaysOnTop?: boolean }) => void
  'app.closeArtifactApp': (appId: string) => void
  'app.setArtifactAppAlwaysOnTop': (appId: string, alwaysOnTop: boolean) => boolean
  'app.info': () => { version: string; platform: string; userData: string; encryption: boolean }
  'app.newWindow': () => void
  'app.updateState': () => UpdateState
  'app.checkUpdates': (feedUrl?: string) => UpdateState
  'app.downloadUpdate': () => UpdateState
  'app.installUpdate': () => void
  'app.captureScreen': () => ImageAttachment | null
  'app.quickOpenChat': (conversationId: string) => void
  'app.quickHide': () => void
  'app.quickResize': (height: number) => void
  'app.skydiveOpen': () => SkydiveState
  'app.skydiveHide': () => SkydiveState
  'app.skydiveToggle': () => SkydiveState
  'app.skydiveResize': (height: number) => void
  'app.skydiveOpenChat': (conversationId: string) => void
  'app.skydiveState': () => SkydiveState
  'app.skydiveAbort': () => void
  'app.skydiveResume': () => SkydiveState
  'app.skydiveClearAnnotations': () => void
  'app.skydiveCaptureScreen': () => ImageAttachment | null
  'app.openBrowserWindow': (url?: string) => void
  'app.syncBrowserView': (layout: BrowserViewLayout | null) => void
  'app.dockBrowserView': () => void
  'app.readArchiveModel': (name: 'archive-cassette.glb' | 'archive-assembly.glb') => Uint8Array | null
}

type Promisify<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never
}

export interface AtriumApi {
  call<M extends CoreMethod>(method: M, ...args: Parameters<CoreMethods[M]>): Promise<ReturnType<CoreMethods[M]>>
  shell: Promisify<{
    pickFolder: ShellMethods['app.pickFolder']
    pickFiles: ShellMethods['app.pickFiles']
    inspectFiles: ShellMethods['app.inspectFiles']
    openExternal: ShellMethods['app.openExternal']
    openPath: ShellMethods['app.openPath']
    revealPath: ShellMethods['app.revealPath']
    openInEditor: ShellMethods['app.openInEditor']
    stageArtifact: ShellMethods['app.stageArtifact']
    openArtifactApp: ShellMethods['app.openArtifactApp']
    closeArtifactApp: ShellMethods['app.closeArtifactApp']
    setArtifactAppAlwaysOnTop: ShellMethods['app.setArtifactAppAlwaysOnTop']
    info: ShellMethods['app.info']
    newWindow: ShellMethods['app.newWindow']
    updateState: ShellMethods['app.updateState']
    checkUpdates: ShellMethods['app.checkUpdates']
    downloadUpdate: ShellMethods['app.downloadUpdate']
    installUpdate: ShellMethods['app.installUpdate']
    captureScreen: ShellMethods['app.captureScreen']
    quickOpenChat: ShellMethods['app.quickOpenChat']
    quickHide: ShellMethods['app.quickHide']
    quickResize: ShellMethods['app.quickResize']
    skydiveOpen: ShellMethods['app.skydiveOpen']
    skydiveHide: ShellMethods['app.skydiveHide']
    skydiveToggle: ShellMethods['app.skydiveToggle']
    skydiveResize: ShellMethods['app.skydiveResize']
    skydiveOpenChat: ShellMethods['app.skydiveOpenChat']
    skydiveState: ShellMethods['app.skydiveState']
    skydiveAbort: ShellMethods['app.skydiveAbort']
    skydiveResume: ShellMethods['app.skydiveResume']
    skydiveClearAnnotations: ShellMethods['app.skydiveClearAnnotations']
    skydiveCaptureScreen: ShellMethods['app.skydiveCaptureScreen']
    openBrowserWindow: ShellMethods['app.openBrowserWindow']
    syncBrowserView: ShellMethods['app.syncBrowserView']
    dockBrowserView: ShellMethods['app.dockBrowserView']
    readArchiveModel: ShellMethods['app.readArchiveModel']
  }> & {
    /** Tells main to recolour the window buttons (Windows and Linux) after a theme change. */
    setTitleBarTheme(dark: boolean): void
    /** Resolves a dropped File object's native path under contextIsolation. */
    pathForFile(file: unknown): string
  }
  onEvent(listener: (event: CoreEvent) => void): () => void
}
