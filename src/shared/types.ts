// Types shared by the core process, the Electron main process, and the renderer.

export type Protocol = 'anthropic' | 'responses' | 'openai'
export type ReasoningEffort = 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Slider order, lowest to highest. `auto` leaves the choice to the model. */
export const REASONING_EFFORT_LEVELS: readonly ReasoningEffort[] = ['auto', 'low', 'medium', 'high', 'xhigh', 'max']

/** Returns a valid effort level, or `fallback` for unknown input (old settings files, CLI typos). */
export function normalizeReasoningEffort(raw: unknown, fallback: ReasoningEffort = 'auto'): ReasoningEffort {
  if (typeof raw !== 'string') return fallback
  const v = raw.trim().toLowerCase()
  if (v === 'x-high' || v === 'extra-high') return 'xhigh'
  if (v === 'maximum') return 'max'
  return (REASONING_EFFORT_LEVELS as readonly string[]).includes(v) ? (v as ReasoningEffort) : fallback
}

export interface ProviderConfig {
  id: string
  name: string
  protocol: Protocol
  baseUrl: string
  model: string
  /** Configured or discovered models available under this provider (always includes `model`). */
  models?: string[]
  presetId?: string
  managedBy?: 'relaypulse'
  hasKey: boolean
}

export interface ProviderDraft extends Omit<ProviderConfig, 'id' | 'hasKey'> {
  id?: string
  /** Only sent when the user typed a new key. Never sent back to the renderer. */
  apiKey?: string
}

export type SubscriptionCategory = 'gpt' | 'claude' | 'gemini' | 'deepseek' | 'zhipu' | 'kimi'

export type SubscriptionTierLevel = 'standard' | 'pro' | 'max'

export interface CategorySubscriptionInfo {
  category: SubscriptionCategory
  level: SubscriptionTierLevel
  planId: string
  name: string
  status: 'active' | 'expired'
  active: boolean
  priceCny: number
  remainingPercent: number
  usedPercent: number
  daysRemaining: number | null
  cycleResetAt: string
  startedAt: string
  expiresAt: string
  expiresAtFormatted: string
  preferredKeyGroup: string
  source: 'remote' | 'atrium'
}

export interface RelayPulseSubscriptionInfo {
  tier: string
  name: string
  status: string
  active: boolean
  remainingPercent: number
  usedPercent: number
  daysRemaining: number | null
  expiresAtFormatted: string | null
}

export interface RelayPulseAccountState {
  connected: boolean
  origin: string
  stagingAgreementAccepted?: boolean
  stagingAgreementAcceptedAt?: number
  email?: string
  displayName?: string
  oauthProvider?: string | null
  hasPassword?: boolean
  avatar?: string | null
  avatarCustom?: boolean
  balanceCny?: number
  specialBalanceUsd?: number
  usedCny?: number
  todayUsedCny?: number
  todayCalls?: number
  keyGroup?: string
  unlockedGroups?: string[]
  subscription?: RelayPulseSubscriptionInfo | null
  subscriptions?: Partial<Record<SubscriptionCategory, CategorySubscriptionInfo>>
  sessionExpiresAt?: number
  sessionValid?: boolean
  providerId?: string
  availableModels?: string[]
  lastSyncedAt?: number
}

export type RelayPulseOAuthResult =
  | { status: 'signed_in'; state: RelayPulseAccountState }
  | { status: 'needs_email'; pendingToken: string; provider: 'google' | 'github'; username?: string }

export type RechargePayChannel = 'wxpay' | 'alipay'

export interface RechargeCreateOrderRequest {
  payChannel: RechargePayChannel
  amountCny?: number
  orderType?: 'standard' | 'subscription'
  planId?: string
  category?: SubscriptionCategory
  level?: SubscriptionTierLevel
}

export interface RechargeOrderInfo {
  outTradeNo: string
  orderType?: 'standard' | 'subscription'
  planId?: string
  planName?: string
  amountCny: number
  payCny: number
  exchangeRate?: number
  qrImageDataUrl: string
  payMode: string
  payChannel: string
  payMethod: string
  manualConfirmation: boolean
  isDemo?: boolean
  message?: string
}

export interface RechargeOrderStatusResult {
  outTradeNo: string
  paid: boolean
  status: 'pending' | 'submitted' | 'paid' | 'expired' | 'amount_mismatch'
  amountCny?: number
  state?: RelayPulseAccountState
}

export type McpTransport = 'stdio' | 'http'

export interface McpOAuthConfig {
  clientId?: string
  scopes?: string
  /** True once encrypted OAuth tokens exist for this server. */
  authorized?: boolean
  expiresAt?: number
}

export interface McpServerConfig {
  id: string
  name: string
  enabled: boolean
  transport: McpTransport
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  /**
   * Keys whose values are kept in encrypted storage, as `env:NAME` or `header:NAME`.
   * Their values come back to the renderer as empty strings.
   */
  secretKeys?: string[]
  authMode?: 'none' | 'oauth'
  oauth?: McpOAuthConfig
  source?: { kind: 'manual' | 'registry' | 'github' | 'import' | 'plugin'; ref?: string }
  pluginId?: string
  /** Defer spawning stdio MCP process at startup when cached tool schemas exist. */
  lazy?: boolean
}

export type McpState = 'off' | 'connecting' | 'connected' | 'error'

export interface ToolInfo {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpResourceInfo {
  uri: string
  name: string
  description?: string
  mimeType?: string
}

export interface McpPromptArgument {
  name: string
  description?: string
  required?: boolean
}

export interface McpPromptInfo {
  name: string
  description?: string
  arguments?: McpPromptArgument[]
}

export interface McpResourceContent {
  serverId: string
  serverName: string
  uri: string
  mimeType?: string
  text?: string
  images?: ImageAttachment[]
}

export interface McpPromptResult {
  description?: string
  text: string
  images?: ImageAttachment[]
}

export interface McpServerStatus {
  id: string
  state: McpState
  error?: string
  needsAuth?: boolean
  /** True when serving warm cached tools/resources/prompts before spawning the stdio server on first call. */
  lazyStandby?: boolean
  tools: ToolInfo[]
  resources?: McpResourceInfo[]
  prompts?: McpPromptInfo[]
  stderrTail?: string
}

export interface McpTestResult {
  ok: boolean
  tools: ToolInfo[]
  error?: string
  stderrTail?: string
  serverName?: string
  serverVersion?: string
}

// ---- Conversation model (provider neutral) ----

export interface ToolCall {
  id: string
  /** OpenAI Responses API output item id (e.g. `fc_...`) for verbatim replay. */
  itemId?: string
  name: string
  input: Record<string, unknown>
}

/**
 * One thinking block from an Anthropic response, kept so it can be sent back
 * unchanged on later turns. `signature` is empty when the provider omitted it;
 * blocks without one are dropped on replay rather than sent.
 * `redacted_thinking` blocks preserve encrypted safety payloads via `data`.
 */
export interface ThinkingBlock {
  type?: 'thinking' | 'redacted_thinking'
  thinking: string
  signature: string
  data?: string
}

/** OpenAI Responses API reasoning item, preserved for stateless replay. */
export interface ResponsesReasoning {
  id: string
  summary?: string
  encryptedContent?: string
}

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

export interface ResponseTelemetry {
  /** Milliseconds from request start to first streamed text or reasoning token. */
  ttftMs?: number
  /** Total generation wall-clock duration in milliseconds for this model call. */
  durationMs: number
  /** Output generation throughput (outputTokens / generation window in seconds). */
  tokensPerSec?: number
}

export interface ImageAttachment {
  id: string
  name: string
  mimeType: string
  /** Data URL (`data:image/...;base64,...`) kept in conversation history. */
  dataUrl: string
}

export type DocumentKind = 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'text'

export interface DocumentAttachment {
  id: string
  name: string
  path?: string
  docKind: DocumentKind
  content: string
  truncated?: boolean
  byteSize?: number
  pageCount?: number
  sheetCount?: number
  slideCount?: number
  sheetNames?: string[]
}

/** A user-selected original file. The model receives its path and metadata, not parsed contents. */
export interface FileAttachment {
  id: string
  name: string
  path: string
  relativePath?: string
  byteSize?: number
  mimeType?: string
  docKind?: DocumentKind
  binary?: boolean
}

export interface QueuedMessage {
  id: string
  text: string
  images?: ImageAttachment[]
  documents?: DocumentAttachment[]
  files?: FileAttachment[]
  turnContext?: string
  createdAt: number
}

export type OrchestratorPhase = 'plan' | 'execute' | 'review'

export type Message =
  | {
      role: 'user'
      text: string
      images?: ImageAttachment[]
      documents?: DocumentAttachment[]
      files?: FileAttachment[]
      /** Ephemeral-to-UI turn context (e.g. live IDE snapshot) kept on this turn so earlier prefixes stay cache-stable. */
      turnContext?: string
      isSummary?: boolean
    }
  | {
      role: 'assistant'
      text: string
      toolCalls: ToolCall[]
      /** reasoning_content from OpenAI-compatible thinking models; sent back during tool rounds. */
      reasoning?: string
      /** Anthropic thinking blocks, replayed verbatim. Absent for other providers. */
      thinking?: ThinkingBlock[]
      /** OpenAI Responses reasoning items (encrypted_content / summary), replayed verbatim. */
      reasoningItems?: ResponsesReasoning[]
      usage?: TokenUsage
      telemetry?: ResponseTelemetry
      mode?: AgentMode
      workScene?: WorkScene
      /** Model id that produced this assistant message (helpful when switching models mid-turn). */
      model?: string
      /** Provider id that produced this assistant message. */
      providerId?: string
      /** Orchestrator phase active when this message was produced. */
      orchestratorPhase?: OrchestratorPhase
      /** Present when this reply ended prematurely before completing cleanly. */
      incomplete?: 'token_limit' | 'stream_interrupted' | 'aborted' | 'error'
    }
  | {
      role: 'tool'
      toolCallId: string
      name: string
      output: string
      isError: boolean
      images?: ImageAttachment[]
      /** Cumulative token usage spent inside a `run_subagent` tool call (never alters parent context window size). */
      subagentUsage?: TokenUsage
      /** Number of model calls executed inside a `run_subagent` tool call. */
      subagentCalls?: number
    }

export interface ConversationUsageTotals {
  userMessages: number
  assistantMessages: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  estimatedCostUsd?: number
  untaggedSceneMessages: number
  workScene: Omit<SceneUsageBreakdown, 'scene'>
  codeScene: Omit<SceneUsageBreakdown, 'scene'>
}

export interface ConversationMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  providerId?: string
  model?: string
  workspace?: string
  messageCount?: number
  titleSource?: 'heuristic' | 'ai' | 'user'
  /** Original repository path when this chat runs in an isolated Git worktree. */
  worktreeBaseWorkspace?: string
  worktreeBranch?: string
  worktreeBaseBranch?: string
  /** Source conversation provenance when created via Fork Branch. */
  forkedFromId?: string
  forkedFromTitle?: string
  /** Source conversation provenance when imported from another local coding agent. */
  importedFrom?: ImportedSessionOrigin
  /** Pinned conversations stay at the top of their workspace group. */
  pinned?: boolean
  /** Archived conversations move out of the main sidebar list until restored. */
  archived?: boolean
  /** Cached working-tree diff summary shown as +add/-del pills in Sidebar. */
  diffStats?: { additions: number; deletions: number }
  /** Aggregated token and message usage cached in chats index for instant UsageSummary queries. */
  usageTotals?: ConversationUsageTotals
}

export type ExternalAgentSource =
  | 'claude-code'
  | 'codex'
  | 'dsh'
  | 'antigravity'
  | 'cursor'
  | 'gemini-cli'
  | 'cline'
  | 'opencode'
  | 'aider'
  | 'custom'

export interface ImportedSessionOrigin {
  source: ExternalAgentSource
  sourceLabel?: string
  externalId: string
  sourcePath: string
  importedAt: number
}

export interface ExternalSessionCandidate {
  /** Stable deduplication key `${source}:${externalId}`. */
  key: string
  source: ExternalAgentSource
  sourceLabel: string
  externalId: string
  sourcePath: string
  title: string
  preview?: string
  workspace?: string
  workspaceExists?: boolean
  messageCount: number
  turnCount: number
  createdAt: number
  updatedAt: number
  fileSize?: number
  alreadyImported: boolean
  importedChatId?: string
}

export interface ExternalSessionScanResult {
  sessions: ExternalSessionCandidate[]
  sources: Array<{
    source: ExternalAgentSource
    label: string
    count: number
    roots: string[]
  }>
  warnings: string[]
}

export interface ExternalSessionImportTarget {
  key: string
  source: ExternalAgentSource
  externalId: string
  sourcePath: string
}

export interface SessionImportResult {
  imported: ConversationMeta[]
  skipped: Array<{ key: string; reason: string }>
  warnings: string[]
}

/** True when a persisted chat entry is an empty, unstarted non-worktree/non-fork draft. */
export function isEmptyChatStub(
  c: Pick<ConversationMeta, 'messageCount' | 'worktreeBranch' | 'forkedFromId'>,
  isBusy = false,
): boolean {
  return !isBusy && (c.messageCount ?? 1) === 0 && !c.worktreeBranch && !c.forkedFromId
}

export interface FileChangeEntry {
  path: string
  fromPath?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  additions: number
  deletions: number
  diff: string
  revertible: boolean
  staged?: boolean
  unstaged?: boolean
  updatedAt?: number
}

export interface WorkspaceChanges {
  workspace?: string
  isGit: boolean
  branch?: string
  head?: string
  isWorktree: boolean
  baseBranch?: string
  branches?: string[]
  ahead?: number
  behind?: number
  githubRepo?: string
  items: FileChangeEntry[]
}

export interface GitPushResult {
  branch: string
  remote: string
}

export interface GitPrUrlResult {
  url: string
  branch: string
  baseBranch?: string
  pushed?: boolean
}

export interface GitRepoStatus {
  isRepo: boolean
  branch?: string
  head?: string
  dirtyCount: number
  githubRepo?: string
}

export interface GitHubIssueSummary {
  number: number
  title: string
  url: string
  state: string
  author?: string
  labels: string[]
  body: string
  updatedAt: string
}

export interface GitHubPrCheck {
  name: string
  status: 'pass' | 'fail' | 'pending' | 'neutral'
  conclusion?: string
  url?: string
  summary?: string
}

export interface GitHubPrStatus {
  available: boolean
  authenticated: boolean
  repo?: string
  branch?: string
  pr?: {
    number: number
    title: string
    url: string
    state: string
    isDraft?: boolean
    baseBranch?: string
    headBranch?: string
    mergeable?: string
    reviewDecision?: string
    additions?: number
    deletions?: number
    changedFiles?: number
    checks: GitHubPrCheck[]
    failingChecks: number
    pendingChecks: number
    passingChecks: number
    reviewCommentsCount?: number
  }
  error?: string
}

export interface GitHubPrCreateResult {
  number?: number
  url: string
  title: string
  branch: string
  baseBranch: string
  createdVia: 'api' | 'gh' | 'browser'
  pushed: boolean
}

export interface GitHubPrPostReviewResult {
  posted: number
  reviewUrl?: string
  summary: string
}

export interface WorkspaceTrustStatus {
  workspace?: string
  trusted: boolean
  hasLocalHooks: boolean
  hookFiles: string[]
  hookCount: number
  hooksGloballyEnabled: boolean
}

export interface SideQueryResult {
  queryId: string
  question: string
  answer: string
  model?: string
  usage?: TokenUsage
}

export interface GitCommitResult {
  commitHash: string
  summary: string
  branch?: string
}

export interface WorktreeMergeResult {
  baseWorkspace: string
  baseBranch?: string
  branch: string
  mergedCommit?: string
  autoCommitted?: boolean
  cleanedUp: boolean
}

export interface DiffReviewComment {
  id: string
  path: string
  side: 'old' | 'new'
  line: number
  snippet: string
  body: string
}

export interface AttachedExternalFile {
  id: string
  name: string
  path: string
  relativePath?: string
  docKind?: DocumentKind
  content?: string
  truncated?: boolean
  byteSize?: number
  pageCount?: number
  sheetCount?: number
  slideCount?: number
  sheetNames?: string[]
  mimeType?: string
  binary?: boolean
}

export type PickedFileResult =
  | { kind: 'image'; name: string; path?: string; mimeType: string; dataUrl: string; byteSize: number }
  | {
      kind: 'document'
      name: string
      path: string
      relativePath?: string
      docKind: Exclude<DocumentKind, 'text'>
      content: string
      truncated?: boolean
      byteSize?: number
      pageCount?: number
      sheetCount?: number
      slideCount?: number
      sheetNames?: string[]
      error?: string
    }
  | {
      kind: 'file'
      name: string
      path: string
      relativePath?: string
      docKind?: DocumentKind
      byteSize?: number
      mimeType?: string
      content?: string
      truncated?: boolean
      binary?: boolean
      legacyOffice?: boolean
      tooLarge?: boolean
    }

export interface WorkspaceFilePreview {
  path: string
  content: string
  truncated: boolean
  size: number
}

export type PlanStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed'

export interface PlanStep {
  title: string
  status: PlanStepStatus
}

export interface ConversationPlan {
  id?: string
  focus?: string
  explanation?: string
  steps: PlanStep[]
  updatedAt: number
}

export interface Conversation extends ConversationMeta {
  messages: Message[]
  plan?: ConversationPlan
  /** Message count cutoff at which the previous task plan was retired, stopped, or cleared. */
  planClearedMessageCount?: number
  /** True when the previous plan was explicitly stopped or dismissed by the user (suppresses auto-resuming). */
  planStopped?: boolean
}

// ---- Tool runs and approvals ----

export type ToolRunStatus = 'awaiting_approval' | 'running' | 'done' | 'error' | 'denied'

export type ApprovalKind = 'write' | 'edit' | 'shell' | 'mcp' | 'computer'

export interface ApprovalRequest {
  approvalId: string
  conversationId: string
  toolCallId: string
  kind: ApprovalKind
  toolName: string
  /** Short human summary, e.g. the command line or the file path. */
  summary: string
  /** Full detail, e.g. new file content or JSON arguments. */
  detail?: string
  serverName?: string
  /** Human-readable description of the persistent rule if user chooses Allow Always. */
  alwaysRuleLabel?: string
}

export type ApprovalDecision = 'allow' | 'allow_session' | 'allow_always' | 'deny'

export type HookEventName =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop'
  | 'UserPromptSubmit'
  | 'SessionStart'
  | 'PreCompact'

// ---- Events streamed from the agent to the UI ----

export type AgentErrorKind =
  | 'auth'
  | 'rate_limit'
  | 'quota'
  | 'context_overflow'
  | 'network'
  | 'server'
  | 'not_found'
  | 'unknown'

export type AgentEvent =
  | { type: 'turn_start'; conversationId: string }
  | { type: 'text_delta'; conversationId: string; text: string }
  | { type: 'reasoning_delta'; conversationId: string; text: string }
  | { type: 'tool_call'; conversationId: string; call: ToolCall; serverName?: string }
  | {
      type: 'tool_status'
      conversationId: string
      toolCallId: string
      status: ToolRunStatus
      output?: string
      images?: ImageAttachment[]
    }
  | {
      type: 'hook_event'
      conversationId: string
      event: HookEventName
      pluginName: string
      toolName?: string
      decision: 'allow' | 'block' | 'warn'
      message?: string
    }
  | { type: 'approval'; request: ApprovalRequest }
  | { type: 'message_saved'; conversationId: string; message: Message }
  | { type: 'conversation_sync'; conversation: Conversation }
  | { type: 'queue_sync'; conversationId: string; items: QueuedMessage[] }
  | { type: 'queue_restored'; conversationId: string; items: QueuedMessage[] }
  | {
      type: 'retry_wait'
      conversationId: string
      attempt: number
      maxAttempts: number
      delayMs: number
      status?: number
      reason: string
    }
  | { type: 'compacting'; conversationId: string; active: boolean; auto?: boolean }
  | {
      type: 'orchestrator_phase'
      conversationId: string
      phase: OrchestratorPhase
      model: string
      providerName?: string
      plannerModel: string
      executorModel: string
      handoffCount: number
    }
  | { type: 'orchestrator_clear'; conversationId: string }
  | { type: 'plan_update'; conversationId: string; plan: ConversationPlan | null }
  | { type: 'side_delta'; conversationId: string; queryId: string; text: string }
  | {
      type: 'side_done'
      conversationId: string
      queryId: string
      answer: string
      model?: string
      usage?: TokenUsage
      error?: string
    }
  | { type: 'error'; conversationId: string; message: string; status?: number; errorKind?: AgentErrorKind }
  | {
      type: 'turn_end'
      conversationId: string
      reason: 'done' | 'aborted' | 'error' | 'max_rounds' | 'truncated'
      truncation?: 'token_limit' | 'stream_interrupted'
    }

// ---- Marketplace ----

export interface MarketItem {
  id: string
  name: string
  title: string
  description: string
  version?: string
  repositoryUrl?: string
  websiteUrl?: string
  /** Ready-to-review configs, one per install method. */
  installs: InstallOption[]
}

export interface InstallOption {
  label: string
  config: Omit<McpServerConfig, 'id' | 'enabled'>
  /** Environment variables or headers the user must fill in. */
  inputs: InstallInput[]
  note?: string
}

export interface InstallInput {
  key: string
  /**
   * Where the value goes. For `arg`, every argument equal to `{{key}}` is
   * replaced with the value before the config is saved.
   */
  target: 'env' | 'header' | 'arg'
  description?: string
  required: boolean
  secret: boolean
  defaultValue?: string
}

export interface MarketSearchResult {
  items: MarketItem[]
  nextCursor?: string
}

export interface GithubPluginProposal {
  name: string
  displayName?: string
  version?: string
  minAppVersion?: string
  maxAppVersion?: string
  description: string
  repoUrl: string
  skillNames: string[]
  commandNames: string[]
  ruleFiles: string[]
  mcpCount: number
}

export interface GithubImportResult {
  repo: string
  description?: string
  installs: InstallOption[]
  /** Files Atrium read to build the proposal. */
  sources: string[]
  plugin?: GithubPluginProposal
  warning?: string
}

export type MarketPluginSection = 'official' | 'community'
export type MarketPluginStatus = 'pending' | 'approved' | 'rejected'
export type MarketSubmissionKind = 'bundle' | 'github'
export type MarketExternalSource = 'github' | 'claude' | 'chatgpt' | 'dsh'
export type MarketSearchScope = 'all' | 'atrium' | MarketExternalSource

export interface MarketAuthorInfo {
  name: string
  email?: string
  avatar?: string | null
  role: 'co-contributor' | 'community'
}

export interface MarketBundleFile {
  path: string
  content: string
  encoding: 'utf8' | 'base64'
  size: number
}

export interface MarketPluginListing {
  id: string
  name: string
  displayName?: string
  version: string
  minAppVersion?: string
  maxAppVersion?: string
  description: string
  category?: string
  tags: string[]
  section: MarketPluginSection
  status: MarketPluginStatus
  submissionKind: MarketSubmissionKind
  repoUrl?: string
  homepage?: string
  author: MarketAuthorInfo
  skillNames: string[]
  commandNames: string[]
  ruleFiles: string[]
  mcpCount: number
  hasHooks: boolean
  hasScripts: boolean
  hasTheme?: boolean
  hasBootAnimation?: boolean
  features?: PluginFeatureId[]
  requiresUnlock?: boolean
  unlockModels?: string[]
  fileCount: number
  totalBytes: number
  installCount: number
  createdAt: number
  updatedAt: number
  reviewedBy?: string
  reviewedAt?: number
  reviewNote?: string
}

export interface MarketPluginDetail {
  plugin: MarketPluginListing
  files?: MarketBundleFile[]
}

export interface MarketIdentity {
  authenticated: boolean
  email?: string
  displayName?: string
  avatar?: string | null
  isCoContributor: boolean
  isReviewer: boolean
  pendingCount: number
  offline?: boolean
}

export interface MarketCatalogResult {
  official: MarketPluginListing[]
  community: MarketPluginListing[]
  offline?: boolean
  error?: string
}

export interface MarketReviewQueueResult {
  pending: MarketPluginListing[]
  approved: MarketPluginListing[]
  rejected: MarketPluginListing[]
}

export interface MarketLocalPackPreview {
  folderPath: string
  name: string
  displayName?: string
  version: string
  minAppVersion?: string
  maxAppVersion?: string
  description: string
  skillNames: string[]
  commandNames: string[]
  ruleFiles: string[]
  mcpCount: number
  hasHooks: boolean
  hasScripts: boolean
  hasTheme?: boolean
  hasBootAnimation?: boolean
  features?: PluginFeatureId[]
  requiresUnlock?: boolean
  unlockModels?: string[]
  fileCount: number
  totalBytes: number
  warnings: string[]
  files: MarketBundleFile[]
}

export interface MarketSubmitRequest {
  name: string
  displayName?: string
  version?: string
  minAppVersion?: string
  maxAppVersion?: string
  description: string
  category?: string
  tags?: string[]
  submissionKind: MarketSubmissionKind
  repoUrl?: string
  files?: MarketBundleFile[]
  targetSection?: MarketPluginSection
  skillNames?: string[]
  commandNames?: string[]
  ruleFiles?: string[]
  mcpCount?: number
  hasHooks?: boolean
  hasTheme?: boolean
  hasBootAnimation?: boolean
  features?: PluginFeatureId[]
  requiresUnlock?: boolean
  unlockModels?: string[]
}

export interface MarketReviewDecisionRequest {
  decision: 'approve' | 'reject'
  section?: MarketPluginSection
  note?: string
}

export interface MarketExternalHit {
  id: string
  source: MarketExternalSource
  originKind: 'local' | 'github' | 'registry'
  name: string
  title: string
  description: string
  version?: string
  authorName?: string
  authorAvatar?: string | null
  stars?: number
  repositoryUrl?: string
  localSourcePath?: string
  alreadyImported?: boolean
  skillNames?: string[]
  commandNames?: string[]
  ruleFiles?: string[]
  mcpCount?: number
  installs?: InstallOption[]
}

export interface MarketUnifiedSearchResult {
  query: string
  scope: MarketSearchScope
  official: MarketPluginListing[]
  community: MarketPluginListing[]
  external: MarketExternalHit[]
  warnings: string[]
}

// ---- Settings ----

export type ProxyMode = 'system' | 'custom' | 'none'

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error'

export interface UpdateState {
  status: UpdateStatus
  currentVersion: string
  version?: string
  percent?: number
  releaseNotes?: string
  releaseDate?: string
  downloadSize?: number
  source?: 'auto' | 'manual'
  error?: string
  feedUrl?: string
  configured: boolean
  checkedAt?: number
}

export type AgentMode = 'auto' | 'manual' | 'accept_edits' | 'plan' | 'bypass'
export type ExecMode = Exclude<AgentMode, 'plan'>
export type WorkScene = 'work' | 'code'

export const AGENT_MODES: readonly AgentMode[] = ['auto', 'manual', 'accept_edits', 'plan', 'bypass']

export function normalizeAgentMode(mode: string | undefined, fallback: AgentMode = 'auto'): AgentMode {
  if (mode === 'auto' || mode === 'manual' || mode === 'accept_edits' || mode === 'plan' || mode === 'bypass') return mode
  if (mode === 'agent') return 'auto'
  return fallback
}

export interface RewindPreview {
  messageIndex: number
  removedMessages: number
  removedUserTurns: number
  revertibleFiles: string[]
  hadShellCommands: boolean
  draftText: string
}

export interface RewindResult {
  conversation: Conversation
  draftText: string
  revertedFiles: string[]
}

export type SkillScope = 'workspace' | 'user' | 'plugin' | 'app'

export interface SkillInfo {
  name: string
  description: string
  scope: SkillScope
  source: string
  path: string
  dir: string
  enabled: boolean
  pluginId?: string
  pluginName?: string
  hasScripts?: boolean
  hasReferences?: boolean
}

export interface SkillDetail extends SkillInfo {
  content: string
  files: string[]
}

export interface SkillDraft {
  name: string
  description: string
  content: string
  scope?: 'workspace' | 'user'
}

export type PluginOrigin = 'claude-code' | 'codex' | 'antigravity' | 'dsh' | 'github' | 'local' | 'workspace' | 'atrium'

export interface PluginMcpProposal {
  serverKey: string
  option: InstallOption
  unsupportedRuntime?: string
}

export interface PluginThemeEffects {
  clickReticle?: boolean
  telemetryHud?: boolean
  rollingClock?: boolean
  tactileAudio?: boolean
  redactionReveal?: boolean
  archiveBackdrop?: boolean
  archiveMode?: boolean
}

export interface PluginThemeManifest {
  id: string
  name?: string
  cssFile?: string
  bootFile?: string
  defaultColorMode?: 'light' | 'dark'
  chrome?: 'rhine-lab' | 'none'
  effects?: PluginThemeEffects
}

export interface PluginBootPalette {
  bg?: string
  surface?: string
  ink?: string
  muted?: string
  olive?: string
  brass?: string
  accent?: string
  accent2?: string
  grid?: string
}

export interface PluginBootConfig {
  style: 'rhine-lab-access' | 'rhine-lab-orbital' | 'minimal-telemetry'
  durationMs: number
  brand: string
  subBrand?: string
  systemTag?: string
  division?: string
  coordinates?: string
  specCode?: string
  versionTag?: string
  motto?: string
  confirmEntry?: boolean
  entryReadyText?: string
  entryButtonText?: string
  entryHintText?: string
  accessPrompt?: string
  identityText?: string
  requestText?: string
  processingText?: string
  authorizedText?: string
  welcomePrefix?: string
  companyTag?: string
  databaseTag?: string
  poweredBy?: string
  mastheadSub?: string
  mastheadOs?: string
  telemetryLines: string[]
  palette?: PluginBootPalette
}

export interface ActivePluginThemePayload {
  pluginId: string
  pluginName: string
  themeId: string
  themeName: string
  css: string
  boot?: PluginBootConfig
  chrome?: 'rhine-lab' | 'none'
  effects?: PluginThemeEffects
}

export type PluginFeatureId = 'usage-telemetry' | 'deepseek-unfiltered' | 'live'

export const PLUGIN_FEATURE_USAGE_TELEMETRY: PluginFeatureId = 'usage-telemetry'
export const PLUGIN_FEATURE_DEEPSEEK_UNFILTERED: PluginFeatureId = 'deepseek-unfiltered'
export const PLUGIN_FEATURE_LIVE: PluginFeatureId = 'live'

export function normalizePluginFeatures(raw: unknown): PluginFeatureId[] {
  if (!Array.isArray(raw)) return []
  const out: PluginFeatureId[] = []
  for (const item of raw) {
    const normalized: PluginFeatureId | null =
      item === 'usage-telemetry' || item === 'deepseek-unfiltered' || item === 'live'
        ? item
        : item === 'skydive-live'
          ? 'live'
          : null
    if (normalized && !out.includes(normalized)) {
      out.push(normalized)
    }
  }
  return out
}

/** Features that unlock password-gated, billed Atrium Cloud models: honoured only for official installs. */
export const OFFICIAL_ONLY_PLUGIN_FEATURES: readonly PluginFeatureId[] = ['deepseek-unfiltered']

/** Drops official-only features from a plugin that was not installed from the official Marketplace. */
export function filterPluginFeaturesForTrust(features: readonly PluginFeatureId[], official: boolean): PluginFeatureId[] {
  return official ? [...features] : features.filter((f) => !OFFICIAL_ONLY_PLUGIN_FEATURES.includes(f))
}

export interface PluginAppVersionBounds {
  minAppVersion?: string
  maxAppVersion?: string
}

export interface PluginAppVersionCheckResult {
  compatible: boolean
  reason?: 'too_old' | 'too_new'
  currentVersion?: string
  minAppVersion?: string
  maxAppVersion?: string
}

const SEMVER_PART_RE = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/** Normalizes a version string (e.g. "v1.3.2", ">=1.3.2", "^1.3.2") to canonical semver ("1.3.2"). */
export function normalizeAppVersion(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().replace(/^(?:>=|<=|==|[>^~=])\s*/, '').trim()
  if (!trimmed || trimmed.length > 40) return undefined
  const m = SEMVER_PART_RE.exec(trimmed)
  if (!m) return undefined
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = m[3] !== undefined ? Number(m[3]) : 0
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined
  const pre = m[4] ? `-${m[4]}` : ''
  return `${major}.${minor}.${patch}${pre}`
}

/** Extracts `minAppVersion` / `maxAppVersion` from plugin manifests (`minAppVersion`, `minAtriumVersion`, `engines.atrium`). */
export function extractPluginAppVersionBounds(
  manifest: Record<string, unknown> | null | undefined,
): PluginAppVersionBounds {
  if (!manifest || typeof manifest !== 'object') return {}
  let minAppVersion = normalizeAppVersion(manifest.minAppVersion ?? manifest.minAtriumVersion)
  let maxAppVersion = normalizeAppVersion(manifest.maxAppVersion ?? manifest.maxAtriumVersion)

  const engines = manifest.engines
  if (engines && typeof engines === 'object' && !Array.isArray(engines)) {
    const atriumSpec = (engines as Record<string, unknown>).atrium
    if (typeof atriumSpec === 'string' && atriumSpec.trim()) {
      const tokens = atriumSpec.trim().split(/[\s,]+/).filter(Boolean)
      for (const tok of tokens) {
        if (tok.startsWith('<=') || tok.startsWith('<')) {
          if (!maxAppVersion) maxAppVersion = normalizeAppVersion(tok)
        } else if (!minAppVersion) {
          minAppVersion = normalizeAppVersion(tok)
        }
      }
    }
  }

  return {
    ...(minAppVersion ? { minAppVersion } : {}),
    ...(maxAppVersion ? { maxAppVersion } : {}),
  }
}

/** Compares two semver strings per SemVer 2.0 (`-1`, `0`, `1`). */
export function compareSemver(a: string, b: string): number {
  const normA = normalizeAppVersion(a)
  const normB = normalizeAppVersion(b)
  if (!normA || !normB) return a.localeCompare(b)
  const ma = SEMVER_PART_RE.exec(normA)!
  const mb = SEMVER_PART_RE.exec(normB)!
  for (const idx of [1, 2, 3] as const) {
    const da = Number(ma[idx] ?? 0)
    const db = Number(mb[idx] ?? 0)
    if (da !== db) return da < db ? -1 : 1
  }
  const preA = ma[4]
  const preB = mb[4]
  if (!preA && !preB) return 0
  if (!preA) return 1
  if (!preB) return -1
  const idsA = preA.split('.')
  const idsB = preB.split('.')
  const len = Math.max(idsA.length, idsB.length)
  for (let i = 0; i < len; i++) {
    const ia = idsA[i]
    const ib = idsB[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    const numA = /^\d+$/.test(ia)
    const numB = /^\d+$/.test(ib)
    if (numA && numB) {
      const na = Number(ia)
      const nb = Number(ib)
      if (na !== nb) return na < nb ? -1 : 1
    } else if (numA !== numB) {
      return numA ? -1 : 1
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1
    }
  }
  return 0
}

/** Evaluates whether `currentAppVersion` satisfies a plugin's `minAppVersion` / `maxAppVersion` bounds. */
export function checkPluginAppVersion(
  bounds: PluginAppVersionBounds | null | undefined,
  currentAppVersion?: string | null,
): PluginAppVersionCheckResult {
  const minAppVersion = normalizeAppVersion(bounds?.minAppVersion)
  const maxAppVersion = normalizeAppVersion(bounds?.maxAppVersion)
  const currentVersion = normalizeAppVersion(currentAppVersion)
  if (!currentVersion || (!minAppVersion && !maxAppVersion)) {
    return {
      compatible: true,
      ...(currentVersion ? { currentVersion } : {}),
      ...(minAppVersion ? { minAppVersion } : {}),
      ...(maxAppVersion ? { maxAppVersion } : {}),
    }
  }
  if (minAppVersion && compareSemver(currentVersion, minAppVersion) < 0) {
    return { compatible: false, reason: 'too_old', currentVersion, minAppVersion, ...(maxAppVersion ? { maxAppVersion } : {}) }
  }
  if (maxAppVersion && compareSemver(currentVersion, maxAppVersion) > 0) {
    return { compatible: false, reason: 'too_new', currentVersion, ...(minAppVersion ? { minAppVersion } : {}), maxAppVersion }
  }
  return {
    compatible: true,
    currentVersion,
    ...(minAppVersion ? { minAppVersion } : {}),
    ...(maxAppVersion ? { maxAppVersion } : {}),
  }
}

/** Human-readable short version constraint label (e.g. `≥ v1.3.1`, `v1.3.1 – v2.0.0`). */
export function formatPluginAppVersionRequirement(bounds: PluginAppVersionBounds | null | undefined): string {
  const min = normalizeAppVersion(bounds?.minAppVersion)
  const max = normalizeAppVersion(bounds?.maxAppVersion)
  if (min && max) return `v${min} – v${max}`
  if (min) return `≥ v${min}`
  if (max) return `≤ v${max}`
  return ''
}

export function hasEnabledPluginFeature(
  plugins:
    | ReadonlyArray<
        Pick<
          InstalledPlugin,
          'id' | 'enabled' | 'features' | 'requiresUnlock' | 'unlocked' | 'official' | 'appVersionIncompatible'
        >
      >
    | undefined,
  feature: PluginFeatureId,
): boolean {
  if (!plugins || plugins.length === 0) return false
  const officialOnly = OFFICIAL_ONLY_PLUGIN_FEATURES.includes(feature)
  return plugins.some(
    (p) =>
      p.enabled &&
      !p.appVersionIncompatible &&
      (!p.requiresUnlock || p.unlocked === true) &&
      (!officialOnly || p.official === true) &&
      (Boolean(p.features?.includes(feature)) ||
        (feature === 'usage-telemetry' && p.id.toLowerCase() === 'usage-telemetry') ||
        (feature === 'live' && (p.id.toLowerCase() === 'live' || p.id.toLowerCase() === 'skydive-live'))),
  )
}

export interface PluginCandidate {
  key: string
  id: string
  name: string
  displayName?: string
  version?: string
  minAppVersion?: string
  maxAppVersion?: string
  description: string
  author?: string
  homepage?: string
  repository?: string
  origin: PluginOrigin
  originLabel: string
  sourcePath: string
  skillNames: string[]
  commandNames: string[]
  ruleFiles: string[]
  mcpProposals: PluginMcpProposal[]
  hasHooks: boolean
  hasAppConnector: boolean
  hasTheme?: boolean
  hasBootAnimation?: boolean
  themeName?: string
  features?: PluginFeatureId[]
  requiresUnlock?: boolean
  unlockModels?: string[]
  warnings: string[]
  alreadyImported: boolean
  importedPluginId?: string
  recommended: boolean
}

export interface InstalledPlugin {
  id: string
  name: string
  displayName?: string
  version?: string
  minAppVersion?: string
  maxAppVersion?: string
  /** True when the currently running Atrium version does not satisfy `minAppVersion` / `maxAppVersion`. */
  appVersionIncompatible?: boolean
  description: string
  author?: string
  homepage?: string
  repository?: string
  origin: PluginOrigin
  originLabel: string
  sourcePath: string
  installDir: string
  enabled: boolean
  installedAt: number
  updatedAt: number
  skillNames: string[]
  commandNames: string[]
  ruleFiles: string[]
  mcpServerIds: string[]
  hasTheme?: boolean
  hasBootAnimation?: boolean
  themeName?: string
  features?: PluginFeatureId[]
  requiresUnlock?: boolean
  unlocked?: boolean
  unlockModels?: string[]
  /** Installed from the Official section of the Atrium Marketplace (or migrated from such an install). */
  official?: boolean
  warnings?: string[]
}

export interface PluginDetail extends InstalledPlugin {
  files: string[]
  readme?: string
}

export interface PluginImportResult {
  installed: InstalledPlugin[]
  skipped: string[]
  createdMcpServers: McpServerConfig[]
  warnings: string[]
}

export type TranscriptWidth = 'narrow' | 'default' | 'wide'
export type TranscriptViewMode = 'normal' | 'thinking' | 'verbose'
export type CodeThemeLight = 'atrium' | 'github' | 'paper'
export type CodeThemeDark = 'atrium' | 'monokai' | 'nord'

export interface SceneUsageBreakdown {
  scene: WorkScene
  messages: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
}

export interface UsageSummary {
  conversations: number
  userMessages: number
  assistantMessages: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  estimatedCostUsd?: number
  byProvider: Array<{
    providerId: string
    conversations: number
    inputTokens: number
    outputTokens: number
  }>
  byScene: {
    work: SceneUsageBreakdown
    code: SceneUsageBreakdown
  }
  untaggedSceneMessages: number
}

export type CliThemeId = 'warm-studio' | 'claude' | 'codex' | 'agy' | 'minimal'

export const CLI_THEME_IDS: readonly CliThemeId[] = ['warm-studio', 'claude', 'codex', 'agy', 'minimal']

export interface AppSettings {
  locale: 'system' | 'zh' | 'en'
  theme: 'system' | 'light' | 'dark'
  workspace?: string
  recentWorkspaces?: string[]
  activeProviderId?: string
  reasoningEffort?: ReasoningEffort
  /**
   * Ultracode: for each substantive task the agent plans a multi-subagent workflow
   * (parallel explorers, scoped workers, an independent verifier). Independent of effort.
   */
  ultracode?: boolean
  /**
   * Dual-Model Orchestrator: the active strong model acts as Planner & Reviewer
   * (read-only), delegating concrete execution and subagents to a fast executor model.
   */
  orchestratorEnabled?: boolean
  orchestratorExecutorProviderId?: string
  orchestratorExecutorModel?: string
  orchestratorMaxHandoffs?: number
  orchestratorSubagentsUseExecutor?: boolean
  onboarded: boolean
  proxyMode: ProxyMode
  proxyUrl?: string
  updateUrl?: string
  autoUpdate?: boolean
  skippedUpdateVersion?: string
  webEnabled?: boolean
  autoCompact?: boolean
  agentMode?: AgentMode
  lastExecMode?: ExecMode
  workScene?: WorkScene
  disabledSkills?: string[]
  disabledAgents?: string[]
  /** Defer spawning warm-cached stdio MCP servers until their first tool/resource/prompt call (default true). */
  mcpLazyLoad?: boolean
  /** Fold MCP tool schemas behind `mcp_search_tools` when total MCP tools exceed this count (default 16, 0 = off). */
  mcpToolSearchThreshold?: number
  /** Automatically attach live VS Code / Cursor selection & file diagnostics when sending messages in matching workspaces. */
  ideAutoIncludeContext?: boolean
  transcriptWidth?: TranscriptWidth
  defaultTranscriptView?: TranscriptViewMode
  codeFont?: string
  codeFontSize?: number
  codeThemeLight?: CodeThemeLight
  codeThemeDark?: CodeThemeDark
  allowBypassPermissions?: boolean
  pluginDiscoveryDismissed?: boolean
  seenExternalPluginKeys?: string[]
  /** Hide to system tray (Windows notification area / macOS menu bar) when closing the main window. */
  runInBackground?: boolean
  /** Keep the Atrium icon visible in the system tray even while the main window is open. */
  showTrayIcon?: boolean
  /** Launch Atrium automatically when signing in to the OS. */
  openAtLogin?: boolean
  /** When launched at login with tray enabled, start hidden in the system tray. */
  startMinimized?: boolean
  /** OS-level sandbox enforcement for agent shell commands ('off' | 'workspace_write' | 'read_only'). */
  shellSandbox?: SandboxMode
  /** Whether sandboxed commands may access the network on Unix sandboxes (macOS/Linux). */
  sandboxAllowNetwork?: boolean
  /** Inject pinned and workspace-relevant long-term memories into system prompts. */
  memoryEnabled?: boolean
  /** Global accelerator to summon/hide the floating Quick Entry window (empty to disable). */
  quickEntryShortcut?: string
  /** Global accelerator to summon/hide the Live companion bar (when `live` plugin is enabled). */
  skydiveShortcut?: string
  /** Default Live mode ('collaborate' = control + annotate; 'guide' = visual overlay annotations only). */
  skydiveMode?: SkydiveMode
  /** Optional dedicated provider ID for Live sessions (allows picking any custom third-party provider without changing main chat). */
  skydiveProviderId?: string
  /** Optional dedicated model name for Live sessions. */
  skydiveModel?: string
  /** Read concise Live replies aloud via Web Speech TTS when toggled on. */
  skydiveTtsEnabled?: boolean
  /** Automatically pause desktop actions when the user moves their physical OS mouse or presses a key (default true). */
  skydiveAutoPauseOnMouse?: boolean
  /** Stamp compact Set-of-Mark (`[d1]`, `[d2]`, ...) badges onto model screenshot copies (default true). */
  skydiveSomOverlay?: boolean
  /** Auto-send confident Live voice transcripts immediately (default true; false fills the input box for review). */
  skydiveVoiceAutoSend?: boolean
  /** Speech-to-text backend preference for voice dictation. */
  voiceMode?: VoiceMode
  /** Custom OpenAI-compatible Whisper base URL (e.g. https://api.openai.com/v1 or local whisper.cpp). */
  voiceEndpoint?: string
  /** Speech model name sent to `/audio/transcriptions` (e.g. whisper-1 / whisper-large-v3). */
  voiceModel?: string
  /** Preferred dictation language tag (e.g. zh-CN / en-US / auto). */
  voiceLanguage?: string
  /** Built-in browser dual mode ('edge' uses Bing/Edge UA for mainland China accessibility; 'google' uses Google/Chrome UA). */
  browserMode?: BrowserMode
  /** Enable Computer Use capabilities (prioritizes per-conversation built-in browser with Atrium's dedicated virtual cursor). */
  computerUseEnabled?: boolean
  /** Computer Use priority mode ('browser' = Built-in Browser first with Atrium virtual cursor; 'desktop' = allow direct OS desktop control). */
  computerUseMode?: ComputerUseMode
  /** Allow Atrium to directly control the physical OS desktop (`desktop_*` tools) in addition to built-in browser automation. */
  desktopControlEnabled?: boolean
  /** Persistent per-workspace tool/command allow rules saved via Allow Always. */
  allowedToolRules?: Record<string, string[]>
  /** Copy local root `.env*` config files automatically when creating a Git worktree. */
  copyEnvOnWorktree?: boolean
  /** Maximum tool-call rounds per assistant turn (1-10000, or 0 for unlimited; default 40). */
  maxAgentRounds?: number
  /** Optional soft cost budget cap per conversation in USD (0 or undefined = unlimited). */
  sessionBudgetUsd?: number
  /** Automatically extract durable preferences/facts into MemoryStore after substantive turns. */
  autoExtractMemory?: boolean
  /** Execute lifecycle hooks (PreToolUse / PostToolUse / Stop) declared by enabled plugins or workspace. */
  enablePluginHooks?: boolean
  /** Explicitly trusted workspace directories allowed to execute project-local hooks (`.atrium/hooks.json`, `.claude/settings.json`). */
  trustedWorkspaces?: string[]
  /** Prevent OS sleep while agent runs, fleet workers, or automations are active (default true). */
  keepAwakeWhileRunning?: boolean
  /** Emit OS desktop notifications when an interactive turn finishes or blocks on approval while unfocused. */
  notifyOnTurnComplete?: boolean
  /** Custom context window limit in tokens (0 or undefined = auto-detect from active model). */
  contextWindowTokens?: number
  /** Active CLI color theme identifier. */
  cliTheme?: CliThemeId
}

export const DEFAULT_MAX_AGENT_ROUNDS = 40
export const MIN_MAX_AGENT_ROUNDS = 1
export const MAX_CUSTOM_AGENT_ROUNDS = 10_000
/** Preset choices for max tool rounds per turn; `0` means unlimited. */
export const MAX_AGENT_ROUNDS_PRESETS = [25, 40, 60, 100, 200, 0] as const

/** Preset choices for optional per-conversation cost budget guardrail in USD (`0` = unlimited). */
export const SESSION_BUDGET_PRESETS = [0, 0.5, 1, 2, 5, 10, 25] as const

export function normalizeSessionBudgetUsd(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '' || raw === 0) return 0
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(1000, Math.round(n * 100) / 100)
}

/** Normalizes maxAgentRounds: `0` (or `'unlimited'` / `Infinity`) means unlimited; otherwise integer clamped to 1..10000. */
export function normalizeMaxAgentRounds(raw: unknown, fallback = DEFAULT_MAX_AGENT_ROUNDS): number {
  if (raw === 0 || raw === Number.POSITIVE_INFINITY) return 0
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase()
    if (!clean) return fallback
    if (clean === '0' || clean === 'unlimited' || clean === 'infinite' || clean === 'inf' || clean === '∞' || clean === '不限') {
      return 0
    }
    const parsed = Number(clean)
    if (!Number.isFinite(parsed) || parsed < 0) return fallback
    return parsed === 0
      ? 0
      : Math.max(MIN_MAX_AGENT_ROUNDS, Math.min(MAX_CUSTOM_AGENT_ROUNDS, Math.floor(parsed)))
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw < 0) return fallback
    return raw === 0
      ? 0
      : Math.max(MIN_MAX_AGENT_ROUNDS, Math.min(MAX_CUSTOM_AGENT_ROUNDS, Math.floor(raw)))
  }
  return fallback
}

export const CONTEXT_WINDOW_PRESETS = [0, 64_000, 128_000, 200_000, 256_000, 400_000, 1_000_000] as const

export function normalizeContextWindowTokens(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0
  return Math.max(32_000, Math.min(2_000_000, Math.round(raw)))
}

export function estimateModelContextLimit(model?: string): number {
  const m = (model ?? '').trim().toLowerCase()
  if (!m) return 200_000
  if (m.includes('gemini') || m.includes('1m') || m.includes('opus-5') || m.includes('sonnet-5')) {
    return 1_000_000
  }
  if (
    m.includes('deepseek-v4') ||
    m.includes('glm-5') ||
    m.includes('kimi-k2') ||
    m.includes('qwen3') ||
    m.includes('gpt-5') ||
    m.includes('claude')
  ) {
    return 200_000
  }
  if (m.includes('deepseek') || m.includes('glm') || m.includes('qwen') || m.includes('gpt-4')) {
    return 128_000
  }
  return 200_000
}

export function resolveEffectiveContextLimit(model?: string, customLimitTokens?: number): number {
  const custom = normalizeContextWindowTokens(customLimitTokens)
  return custom > 0 ? custom : estimateModelContextLimit(model)
}

// ---- Interactive Terminal & Background Processes ----

export type TerminalStatus = 'running' | 'exited'

export interface TerminalSessionInfo {
  id: string
  title: string
  cwd: string
  shell: string
  command?: string
  pid?: number
  status: TerminalStatus
  exitCode?: number | null
  createdAt: number
  startedBy: 'user' | 'agent'
  pty?: boolean
  cols?: number
  rows?: number
}

export type TerminalEvent =
  | { type: 'data'; id: string; chunk: string }
  | { type: 'state'; session: TerminalSessionInfo }
  | { type: 'closed'; id: string }

// ---- Local Scheduled Automations ----

export type AutomationSchedule =
  | { kind: 'interval'; minutes: number }
  | { kind: 'cron'; expr: string }

export interface AutomationRunRecord {
  runId: string
  startedAt: number
  finishedAt?: number
  status: 'running' | 'done' | 'error' | 'truncated' | 'aborted'
  conversationId?: string
  summary?: string
  error?: string
}

export interface AutomationRule {
  id: string
  name: string
  prompt: string
  workspace?: string
  useWorktree?: boolean
  agentMode?: 'auto' | 'plan' | 'manual'
  schedule: AutomationSchedule
  enabled: boolean
  notifyOnComplete?: boolean
  createdAt: number
  updatedAt: number
  lastRunAt?: number
  nextRunAt?: number
  lastStatus?: AutomationRunRecord['status']
  lastConversationId?: string
  lastSummary?: string
  lastError?: string
  history?: AutomationRunRecord[]
}

export interface AutomationDraft {
  id?: string
  name: string
  prompt: string
  workspace?: string
  useWorktree?: boolean
  agentMode?: 'auto' | 'plan' | 'manual'
  schedule: AutomationSchedule
  enabled?: boolean
  notifyOnComplete?: boolean
}

export interface RuntimeInfo {
  id: 'node' | 'npx' | 'uvx' | 'python' | 'docker'
  found: boolean
  version?: string
}

// ---- P2: OS Command Sandbox ----

export type SandboxMode = 'off' | 'workspace_write' | 'read_only'

export interface SandboxCapabilities {
  platform: string
  supported: boolean
  backend: string
  details: string
}

// ---- P2: Cross-Session Memory & Project Knowledge Base ----

export type MemoryCategory = 'preference' | 'fact' | 'workflow' | 'decision'
export type MemoryScope = 'global' | 'workspace'

export interface MemoryItem {
  id: string
  content: string
  category: MemoryCategory
  scope: MemoryScope
  workspace?: string
  pinned?: boolean
  sourceChatId?: string
  createdAt: number
  updatedAt: number
}

export interface MemoryDraft {
  id?: string
  content: string
  category: MemoryCategory
  scope: MemoryScope
  workspace?: string
  pinned?: boolean
  sourceChatId?: string
}

export interface KnowledgeSource {
  id: string
  title: string
  kind: 'file' | 'note'
  path?: string
  docKind?: DocumentKind
  chunkCount: number
  charCount: number
  updatedAt: number
}

export interface KnowledgeHit {
  sourceId: string
  title: string
  path?: string
  section?: string
  score: number
  snippet: string
}

export interface KnowledgeStats {
  workspace?: string
  sourceCount: number
  chunkCount: number
  sources: KnowledgeSource[]
}

// ---- P2: Voice Dictation ----

export type VoiceMode = 'auto' | 'whisper' | 'multimodal' | 'system'

export type SpeechBackend = 'whisper' | 'multimodal' | 'windows-speech'

export interface SpeechTranscribeRequest {
  /** Base64 encoded 16kHz 16-bit mono PCM WAV audio for local OS, multimodal, or Whisper engines. */
  wavBase64?: string
  /** Fallback encoded audio blob if recorded compressed. */
  audioBase64?: string
  mimeType?: string
  language?: string
}

export interface SpeechTranscribeResult {
  text: string
  backend: SpeechBackend
  model?: string
  providerName?: string
  /** Recognizer confidence in [0, 1] when reported by the backend (e.g. Windows SAPI). */
  confidence?: number
  /** True when output confidence is low and callers should let the user review before executing. */
  lowConfidence?: boolean
  /** Optional non-fatal note when a higher-priority engine fell back to an offline engine. */
  fallbackNote?: string
}

export interface SpeechEngineStatus {
  mode: VoiceMode
  resolvedBackend: SpeechBackend | 'none'
  providerName?: string
  model?: string
  fallbackBackend?: SpeechBackend
}

// ---- P2: Built-in Chromium Browser Preview & Control ----

export interface BrowserElementRef {
  ref: string
  tag: string
  role: string
  text: string
  type?: string
  href?: string
  placeholder?: string
  value?: string
}

export type BrowserMode = 'edge' | 'google'

export type BrowserEngine = 'chrome-cdp' | 'edge-cdp' | 'electron'

export interface BrowserTabInfo {
  id: string
  title: string
  url: string
  active: boolean
}

export type ComputerUseMode = 'browser' | 'desktop'

export type BrowserCursorAction =
  | 'move'
  | 'hover'
  | 'click'
  | 'double_click'
  | 'right_click'
  | 'drag'
  | 'scroll'
  | 'type'
  | 'key'

export interface BrowserCursorState {
  x: number
  y: number
  xRatio: number
  yRatio: number
  endX?: number
  endY?: number
  endXRatio?: number
  endYRatio?: number
  action: BrowserCursorAction
  targetLabel?: string
  updatedAt: number
}

export interface BrowserActionInput {
  kind:
    | 'launch'
    | 'click'
    | 'clickPoint'
    | 'movePoint'
    | 'doubleClickPoint'
    | 'rightClickPoint'
    | 'dragPoint'
    | 'key'
    | 'type'
    | 'scroll'
    | 'back'
    | 'forward'
    | 'reload'
    | 'newTab'
    | 'switchTab'
    | 'closeTab'
    | 'setMode'
    | 'close'
  conversationId?: string
  ref?: string
  selector?: string
  text?: string
  tabId?: string
  mode?: BrowserMode
  deltaX?: number
  deltaY?: number
  x?: number
  y?: number
  endX?: number
  endY?: number
  xRatio?: number
  yRatio?: number
  endXRatio?: number
  endYRatio?: number
  button?: 'left' | 'right' | 'middle'
  doubleClick?: boolean
  key?: string
  submit?: boolean
}

export interface BrowserConsoleEntry {
  level: 'log' | 'warn' | 'error'
  text: string
  at: number
}

export interface BrowserViewLayout {
  conversationId?: string
  visible: boolean
  x: number
  y: number
  width: number
  height: number
}

export interface BrowserSnapshot {
  conversationId?: string
  open: boolean
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  screenshotDataUrl?: string
  screenshotWidth?: number
  screenshotHeight?: number
  cursor?: BrowserCursorState
  elements: BrowserElementRef[]
  consoleLogs: BrowserConsoleEntry[]
  mode?: BrowserMode
  engine?: BrowserEngine
  browserLabel?: string
  tabs?: BrowserTabInfo[]
  popoutOpen?: boolean
  dockedLive?: boolean
  error?: string
}

// ---- OS Desktop Computer Use ----

export interface DesktopDisplayInfo {
  index: number
  id: string
  primary: boolean
  bounds: { x: number; y: number; width: number; height: number }
  scaleFactor: number
  shotWidth: number
  shotHeight: number
}

export interface DesktopWindowInfo {
  hwnd: string
  title: string
  processName: string
  pid: number
  x: number
  y: number
  width: number
  height: number
  minimized: boolean
  maximized: boolean
  foreground: boolean
}

export interface DesktopElementInfo {
  ref: string
  role: string
  name: string
  x: number
  y: number
  width: number
  height: number
  centerX: number
  centerY: number
  windowTitle?: string
  /** Top-level window handle where this element was observed, used for pre-click drift verification. */
  windowHwnd?: string
  /** True when UI Automation marks this control as a password/credential input (value always redacted). */
  isPassword?: boolean
}

export interface DesktopSnapshot {
  displayIndex: number
  displays: DesktopDisplayInfo[]
  shotWidth: number
  shotHeight: number
  cursor: {
    x: number
    y: number
    inDisplay: boolean
    action?: DesktopMouseAction | 'type' | 'key' | 'hotkey' | 'capture' | 'window' | 'annotate' | 'idle'
    virtual?: boolean
  }
  windows: DesktopWindowInfo[]
  /** Interactive UI Automation controls detected in the active window (`d1`, `d2`, ...). */
  elements?: DesktopElementInfo[]
  screenshotDataUrl?: string
  /** Number of visual Set-of-Mark (`[d1]`..) badges stamped onto the attached screenshot copy. */
  somRendered?: number
  /** True when the captured screen is visually unchanged compared to the previous capture on this display. */
  frameUnchanged?: boolean
  /** Present when a ref-targeted click was aborted safely because the target window changed underneath. */
  staleTargetWarning?: string
  /** Set when desktop execution paused due to human physical mouse/keyboard takeover or manual pause. */
  paused?: boolean
  pauseReason?: SkydivePauseReason
  /** Present on `desktop_batch` results to report how many steps executed before completing or pausing. */
  completedSteps?: number
  totalSteps?: number
  /** Active screen annotation count rendered on the transparent overlay. */
  annotationCount?: number
  error?: string
}

export type DesktopAnnotationKind = 'circle' | 'box' | 'arrow' | 'callout'

export interface DesktopAnnotationItem {
  id?: string
  kind: DesktopAnnotationKind
  /** Optional interactive UI element ref from `desktop_screenshot` (e.g. `"d1"`). */
  ref?: string
  /** Screenshot X coordinate (`0..shotWidth-1`). */
  x?: number
  /** Screenshot Y coordinate (`0..shotHeight-1`). */
  y?: number
  /** Optional width in screenshot pixels (for `box` or `circle` diameter). */
  width?: number
  /** Optional height in screenshot pixels (for `box`). */
  height?: number
  /** Target end X coordinate for `arrow` in screenshot pixels. */
  toX?: number
  /** Target end Y coordinate for `arrow` in screenshot pixels. */
  toY?: number
  /** Concise label or step text rendered alongside the highlight. */
  label?: string
  /** Named accent color (`accent`, `blue`, `green`, `amber`, `red`, `purple`) or 6-digit `#hex`. */
  color?: string
}

export interface DesktopAnnotateInput {
  action: 'show' | 'clear'
  items?: DesktopAnnotationItem[]
  displayIndex?: number
  /** Auto-clear duration in milliseconds (default 8000; 0 keeps annotations until cleared). */
  durationMs?: number
}

export type DesktopBatchStep =
  | { kind: 'mouse'; mouse: Omit<DesktopMouseInput, 'captureAfter'> }
  | { kind: 'keyboard'; keyboard: Omit<DesktopKeyboardInput, 'captureAfter'> }
  | { kind: 'window'; window: Omit<DesktopWindowInput, 'captureAfter'> }
  | { kind: 'wait'; seconds?: number }
  | { kind: 'annotate'; annotate: DesktopAnnotateInput }

export interface DesktopBatchInput {
  steps: DesktopBatchStep[]
  displayIndex?: number
  /** Delay between consecutive steps in milliseconds (default 120, range 30..1000). */
  stepDelayMs?: number
  /** Capture one fresh screenshot + UI Automation tree after the batch finishes (default true). */
  captureAfter?: boolean
}

export type SkydiveMode = 'collaborate' | 'guide'
export type SkydivePauseReason = 'human_mouse' | 'human_keyboard' | 'manual'

export interface SkydiveState {
  enabled: boolean
  open: boolean
  mode: SkydiveMode
  paused: boolean
  pauseReason?: SkydivePauseReason
  activeLabel?: string
  shortcut: string
  conversationId?: string | null
  annotationCount?: number
}

export type DesktopMouseAction =
  | 'move'
  | 'click'
  | 'double_click'
  | 'right_click'
  | 'middle_click'
  | 'drag'
  | 'scroll'
  | 'down'
  | 'up'

export interface DesktopMouseInput {
  action: DesktopMouseAction
  x: number
  y: number
  /** Optional interactive element ref from `desktop_screenshot` (e.g. `d1`), resolved to exact screen coordinates. */
  ref?: string
  endX?: number
  endY?: number
  deltaX?: number
  deltaY?: number
  button?: 'left' | 'right' | 'middle'
  displayIndex?: number
  captureAfter?: boolean
}

export interface DesktopKeyboardInput {
  action: 'type' | 'key' | 'hotkey'
  text?: string
  key?: string
  keys?: string[]
  displayIndex?: number
  captureAfter?: boolean
}

export interface DesktopWindowInput {
  action: 'list' | 'focus' | 'minimize' | 'maximize' | 'restore'
  handle?: string
  title?: string
  processName?: string
  displayIndex?: number
  captureAfter?: boolean
}

export interface ComputerUseHudState {
  active: boolean
  label?: string
  shortcut?: string
}

// ---- Custom Subagents & Built-in AI Code Review ----

export type CustomAgentScope = 'workspace' | 'user' | 'plugin'

export interface CustomAgentInfo {
  name: string
  description: string
  scope: CustomAgentScope
  source: string
  pluginId?: string
  pluginName?: string
  tools?: string[]
  disallowedTools?: string[]
  model?: string
  maxRounds?: number
  isolation?: 'worktree'
  readOnly: boolean
  enabled: boolean
}

export interface CustomAgentDetail extends CustomAgentInfo {
  instructions: string
  raw: string
  path: string
}

export type ReviewSeverity = 'critical' | 'warning' | 'suggestion' | 'nit'
export type ReviewScope = 'uncommitted' | 'branch'

export interface CodeReviewFinding {
  id: string
  severity: ReviewSeverity
  path: string
  line?: number
  endLine?: number
  title: string
  body: string
  suggestion?: string
}

export interface CodeReviewResult {
  scope: ReviewScope
  baseRef?: string
  headRef?: string
  filesReviewed: number
  durationMs: number
  reviewedAt: number
  summary: string
  verdict: 'clean' | 'comment' | 'warning' | 'blocking'
  findings: CodeReviewFinding[]
  model: string
}

export interface RemoteWorkspaceConnectionResult {
  canonicalUri: string
  workspace: string
  platform: string
  hostname: string
  version: string
}

// ---- P2: Pinned Artifact Micro-Apps & Controlled Storage / AI Bridge ----

export type ArtifactAppKind = 'html' | 'svg' | 'mermaid' | 'react'

export interface PinnedArtifactApp {
  id: string
  identifier: string
  title: string
  kind: ArtifactAppKind
  language?: string
  content: string
  icon?: string
  conversationId?: string
  workspace?: string
  alwaysOnTop?: boolean
  storageKeysCount: number
  storageBytes: number
  createdAt: number
  updatedAt: number
  lastOpenedAt?: number
}

export interface PinArtifactAppDraft {
  id?: string
  identifier: string
  title: string
  kind: ArtifactAppKind
  language?: string
  content: string
  icon?: string
  conversationId?: string
  workspace?: string
  alwaysOnTop?: boolean
}

export interface ArtifactStorageGetResult {
  key: string
  value: string
  shared: boolean
}

export interface ArtifactStorageListResult {
  keys: string[]
  prefix?: string
  shared: boolean
}

export interface ArtifactStorageDeleteResult {
  key: string
  deleted: boolean
  shared: boolean
}

export interface ArtifactAppStorageDelta {
  appId: string
  storageKeysCount: number
  storageBytes: number
  updatedAt: number
}

export interface ArtifactCompleteRequest {
  scopeId: string
  conversationId?: string
  prompt: string
  system?: string
  maxTokens?: number
}

export interface ArtifactCompleteResult {
  text: string
  model: string
}

// ---- P2: VS Code / Cursor Companion IDE Bridge & LSP Diagnostics ----

export type IdeDiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint'

export interface IdeDiagnosticItem {
  file: string
  line: number
  column: number
  endLine?: number
  endColumn?: number
  severity: IdeDiagnosticSeverity
  message: string
  source?: string
  code?: string
}

export interface IdeSelectionInfo {
  file: string
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
  text: string
}

export interface IdeClientSession {
  clientId: string
  ideName: string
  ideVersion?: string
  workspaceFolders: string[]
  activeFile?: string
  languageId?: string
  cursor?: { line: number; column: number }
  selection?: IdeSelectionInfo
  openTabs: string[]
  diagnostics: IdeDiagnosticItem[]
  connectedAt: number
  updatedAt: number
}

export interface IdeBridgeStatus {
  running: boolean
  port?: number
  discoveryFile: string
  autoIncludeContext: boolean
  clients: IdeClientSession[]
}

export interface IdeIncomingActionEvent {
  action: 'send_selection' | 'explain_selection' | 'fix_diagnostics' | 'focus_atrium' | 'new_chat'
  conversationId?: string
  workspace?: string
  prompt?: string
  file?: string
  autoSent?: boolean
}

export interface IdeExtensionInstallResult {
  installedTargets: string[]
  extensionDir: string
  errors: string[]
}
