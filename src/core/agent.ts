// The agent loop. One turn: send the conversation, stream the reply, run the
// tools the model asked for (asking the user first when needed), and repeat
// until the model stops calling tools or the round limit is hit.
import {
  DEFAULT_MAX_AGENT_ROUNDS,
  normalizeAgentMode,
  normalizeMaxAgentRounds,
  normalizeSessionBudgetUsd,
  resolveEffectiveContextLimit,
  type AgentErrorKind,
  type AgentEvent,
  type AgentMode,
  type AppSettings,
  type ApprovalDecision,
  type ApprovalKind,
  type ApprovalRequest,
  type Conversation,
  type CustomAgentInfo,
  type DesktopSnapshot,
  type DocumentAttachment,
  type FileAttachment,
  type ExecMode,
  type ImageAttachment,
  type Message,
  type OrchestratorPhase,
  type ProviderConfig,
  type QueuedMessage,
  type ReasoningEffort,
  type SideQueryResult,
  type SkydiveMode,
  type TokenUsage,
  type ToolCall,
  type WorkScene,
} from '../shared/types.ts'
import { aggregateUsageRange, estimateConversationCostUsd, formatCostUsd } from '../shared/usage.ts'
import {
  displayProviderName,
  executorEffortFor,
  isLocalProviderUrl,
  normalizeOrchestratorMaxHandoffs,
  resolveConversationTarget,
  resolveOrchestratorExecutor,
} from '../shared/orchestrator.ts'
import {
  EXIT_PLAN_MODE_TOOL,
  ORCHESTRATOR_TOOL_NAMES,
  prepareMessagesForModel,
  REQUEST_PLAN_REVIEW_TOOL,
} from './orchestrator.ts'
import { CLEARED_PLAN_SYSTEM_NOTE } from './prompt.ts'
import {
  derivePlanFromMessages,
  formatPlanToolOutput,
  getPlanStats,
  parsePlanInput,
  shouldCarryOverPlanToNextTurn,
  UPDATE_PLAN_TOOL,
  UPDATE_PLAN_TOOL_NAME,
} from './tools/plan.ts'
import { chat } from './providers/index.ts'
import { endpointFor, type ConnectionTest } from './providers/index.ts'
import {
  formatUserMessagePrompt,
  ProviderError,
  retainRecentToolImages,
  type ChatResult,
  type ProviderEndpoint,
  type ToolDef,
} from './providers/types.ts'
import { CheckpointStore, snapshotExistingFile } from './tools/changes.ts'
import { DoomLoopGuard } from './tools/doomLoop.ts'
import { FILE_TOOLS, loadProjectInstructions, prepareEdit, prepareWriteDiff, runReadTool, writeApproved } from './tools/files.ts'
import { applyPreparedPatch, preparePatch } from './tools/patch.ts'
import { executePtcScript, RUN_TOOL_SCRIPT_TOOL } from './tools/ptc.ts'
import { SHELL_TOOL, runCommand } from './tools/shell.ts'
import { DEFAULT_OUTPUT_LIMIT, toolSpillDir, truncateOrSpillOutput } from './tools/spill.ts'
import { LOAD_SKILL_TOOL, type SkillsManager } from './tools/skills.ts'
import {
  CustomAgentsManager,
  isToolAllowedForCustomAgent,
} from './tools/customAgents.ts'
import { createGitWorktree, getGitChanges, getGitQuickStatus, removeGitWorktree } from './tools/git.ts'
import {
  buildForkSubagentTaskPrompt,
  buildSubagentProgressText,
  buildSubagentPrompt,
  formatSubagentReport,
  formatSubagentStep,
  parseSubagentInput,
  RUN_SUBAGENT_TOOL,
  type SubagentRole,
} from './tools/subagent.ts'
import { WEB_TOOLS, runWebTool } from './tools/web.ts'
import { BG_TOOLS, runReadBackground, runStartBackground, runStopBackground } from './tools/terminal_tools.ts'
import { MEMORY_TOOLS, runMemoryTool } from './tools/memory_tools.ts'
import { KNOWLEDGE_TOOLS, runKnowledgeTool } from './tools/knowledge_tools.ts'
import { BROWSER_TOOLS, runBrowserTool, type BrowserHostBridge } from './tools/browser_tools.ts'
import {
  assessDesktopActionRisk,
  COMPUTER_TOOLS,
  describeComputerAction,
  detectPhysicalMouseShellHijack,
  runComputerTool,
  SKYDIVE_GUIDE_TOOL_NAMES,
  SKYDIVE_GUIDE_TOOLS,
  type ComputerHostBridge,
} from './tools/computer_tools.ts'
import type { KnowledgeBaseManager } from './knowledge.ts'
import type { McpManager } from './mcp/manager.ts'
import type { MemoryStore } from './memory.ts'
import type { PluginManager } from './plugins.ts'
import { newId } from './store.ts'
import type { SettingsStore } from './settings.ts'
import type { TerminalManager } from './terminal.ts'
import { HookEngine, loadWorkspaceHookSource, type HookRunEventNotice, type PluginHookSource } from './hooks.ts'
import {
  evaluateCommandPolicy,
  formatPolicyPromptNote,
  inspectWorkspacePolicy,
  resolveEffectiveSandbox,
} from './policy.ts'
import type { PreviewServerManager } from './preview.ts'
import { PREVIEW_TOOLS, runPreviewTool } from './tools/preview_tools.ts'
import type { IdeBridgeManager } from './ideBridge.ts'
import { GET_IDE_DIAGNOSTICS_TOOL, runIdeDiagnosticsTool } from './tools/ide_tools.ts'

const MAX_ROUNDS = 40
const ULTRACODE_MIN_ROUNDS = 60
const ORCHESTRATOR_MIN_ROUNDS = 50
const OUTPUT_LIMIT = 30_000
const READ_ONLY_FILE_TOOLS = new Set(['list_dir', 'read_file', 'search'])
const READ_ONLY_WEB_TOOLS = new Set(['web_search', 'web_fetch'])

function attachedFilePaths(conversation: Conversation): string[] {
  return conversation.messages.flatMap((message) =>
    message.role === 'user' ? (message.files ?? []).map((file: FileAttachment) => file.path) : [],
  )
}

const MCP_LIST_RESOURCES_TOOL: ToolDef = {
  name: 'mcp_list_resources',
  description: 'List readable resources exposed by connected MCP servers (documents, schemas, logs, etc.).',
  inputSchema: {
    type: 'object',
    properties: {
      server: { type: 'string', description: 'Optional server name filter.' },
    },
  },
}

const MCP_READ_RESOURCE_TOOL: ToolDef = {
  name: 'mcp_read_resource',
  description: 'Read the contents of an MCP resource by server_id and uri (returned by mcp_list_resources).',
  inputSchema: {
    type: 'object',
    properties: {
      server_id: { type: 'string', description: 'MCP server id returned by mcp_list_resources.' },
      uri: { type: 'string', description: 'Resource URI to read.' },
    },
    required: ['server_id', 'uri'],
  },
}

const DEFAULT_MCP_TOOL_SEARCH_THRESHOLD = 16

function buildMcpSearchToolsDef(serverSummary: string): ToolDef {
  return {
    name: 'mcp_search_tools',
    description:
      `Search and activate tools from connected MCP servers (${serverSummary}). ` +
      'Call this first with keywords (or omit query to browse) to load matching MCP tool schemas for subsequent calls.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Space-separated keywords matching tool names, server names, or descriptions.',
        },
        server: {
          type: 'string',
          description: 'Optional MCP server name or id filter.',
        },
        limit: {
          type: 'number',
          description: 'Maximum tools to activate and return (1-25, default 10).',
        },
      },
    },
  }
}

const SHELL_CHAIN_RE = /[;&|<>`\n\r]|\$\(/

export function buildAlwaysAllowRule(
  call: ToolCall,
  kind: ApprovalKind,
  serverId?: string,
): { rule: string; label: string } {
  if (call.name === 'run_command' || call.name === 'start_background' || call.name === 'preview_start') {
    const raw = String(call.input.command ?? '').replace(/\s+/g, ' ').trim()
    if (raw && !SHELL_CHAIN_RE.test(raw)) {
      const tokens = raw.split(' ')
      const multiTokenRoot = new Set(['npm', 'pnpm', 'yarn', 'bun', 'git', 'npx', 'uv', 'cargo', 'docker'])
      const prefix = multiTokenRoot.has(tokens[0] ?? '') && tokens[1] ? `${tokens[0]} ${tokens[1]}` : (tokens[0] ?? '')
      if (prefix && prefix.length <= 48) {
        return { rule: `cmd-prefix:${prefix}`, label: `${prefix} *` }
      }
    }
    return { rule: `cmd-exact:${raw}`, label: raw.slice(0, 48) || call.name }
  }
  const key =
    call.name === 'run_tool_script'
      ? 'ptc'
      : call.name.startsWith('browser_')
        ? 'browser'
        : call.name.startsWith('desktop_')
          ? 'computer'
          : kind === 'mcp' && serverId
            ? `mcp:${serverId}`
            : kind
  const label = key === 'computer' ? 'Computer Use' : key === 'ptc' ? 'Tool Script (PTC)' : key
  return { rule: `tool:${key}`, label }
}

export function matchesAllowedRules(
  call: ToolCall,
  kind: ApprovalKind,
  serverId: string | undefined,
  rules: string[],
): boolean {
  if (rules.length === 0) return false
  if (call.name === 'run_command' || call.name === 'start_background' || call.name === 'preview_start') {
    const raw = String(call.input.command ?? '').replace(/\s+/g, ' ').trim()
    if (!raw) return false
    for (const rule of rules) {
      if (rule === `cmd-exact:${raw}`) return true
      if (rule.startsWith('cmd-prefix:') && !SHELL_CHAIN_RE.test(raw)) {
        const prefix = rule.slice('cmd-prefix:'.length)
        if (raw === prefix || raw.startsWith(`${prefix} `)) return true
      }
    }
    return false
  }
  const key =
    call.name === 'run_tool_script'
      ? 'ptc'
      : call.name.startsWith('browser_')
        ? 'browser'
        : call.name.startsWith('desktop_')
          ? 'computer'
          : kind === 'mcp' && serverId
            ? `mcp:${serverId}`
            : kind
  return rules.includes(`tool:${key}`)
}

function truncationReason(result: ChatResult): 'token_limit' | 'stream_interrupted' | null {
  if (result.incompleteStream || result.stopReason === 'incomplete_stream') return 'stream_interrupted'
  if (result.stopReason === 'length' || result.stopReason === 'max_tokens' || result.stopReason === 'incomplete') {
    return 'token_limit'
  }
  return null
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort)
        resolve(val)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

const DANGEROUS_SHELL_RE =
  /(?:^|[;&|(\s])(?:rm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)|del\s+\/[sfq]|rmdir\s+\/s|rd\s+\/s|remove-item\b[^\n]*-recurse|format\s+[a-z]:|mkfs(?:\.[a-z0-9]+)?|dd\s+if=|diskpart|shutdown|reboot|halt|sudo\s+|chmod\s+(?:-r\s+)?777|chown\s+-r|git\s+(?:reset\s+--hard|clean\s+-[a-z]*f|push\b[^\n]*(?:\s(?:-f\b|--force(?:-with-lease)?\b))|branch\s+-D\b)|(?:curl|wget)\b[^\n]*\|\s*(?:sh|bash|pwsh|powershell)|(?:powershell|pwsh)\b[^\n]*-encodedcommand|\biex\b|invoke-expression)/i

export function isDangerousShellCommand(command: string): boolean {
  return DANGEROUS_SHELL_RE.test(command.trim())
}

export function estimateMessagesTokens(system: string, tools: ToolDef[], messages: Message[]): number {
  let chars = system.length + JSON.stringify(tools).length
  let images = 0
  for (const m of retainRecentToolImages(messages)) {
    if (m.role === 'user') {
      chars += formatUserMessagePrompt(m).length + 16
      images += m.images?.length ?? 0
    } else if (m.role === 'assistant') {
      chars += m.text.length + (m.reasoning?.length ?? 0) + JSON.stringify(m.toolCalls).length + 24
    } else {
      chars += m.output.length + m.name.length + 16
      images += m.images?.length ?? 0
    }
  }
  return Math.ceil(chars / 3.5) + images * 1600
}

export function isContextOverflowError(err: unknown): boolean {
  const status = err instanceof ProviderError ? err.status : undefined
  const msg = err instanceof Error ? err.message : String(err)
  if (status && status !== 400 && status !== 413 && status !== 422) return false
  return /context[_ ]?length|maximum context|too many tokens|prompt is too long|exceeds.*(?:context|limit)|input length.*exceeds|reduce the length/i.test(
    msg,
  )
}

export function classifyAgentError(err: unknown): { status?: number; errorKind: AgentErrorKind } {
  const status = err instanceof ProviderError ? err.status : undefined
  const msg = err instanceof Error ? err.message : String(err)
  if (isContextOverflowError(err)) return { ...(status !== undefined ? { status } : {}), errorKind: 'context_overflow' }
  if (status === 401 || status === 403 || /\b(?:401|403|invalid[_ ]api[_ ]key|unauthorized|authentication)\b/i.test(msg)) {
    return { ...(status !== undefined ? { status } : {}), errorKind: 'auth' }
  }
  if (status === 402 || /insufficient[_ ]?(?:quota|balance|credit)|quota.*exceeded|billing|余额不足/i.test(msg)) {
    return { ...(status !== undefined ? { status } : {}), errorKind: 'quota' }
  }
  if (status === 429 || /rate[_ ]?limit|too many requests/i.test(msg)) {
    return { ...(status !== undefined ? { status } : {}), errorKind: 'rate_limit' }
  }
  if (status === 404) return { status, errorKind: 'not_found' }
  if (status !== undefined && status >= 500) return { status, errorKind: 'server' }
  if (/ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket|network|fetch failed|timed out|premature close/i.test(msg)) {
    return { ...(status !== undefined ? { status } : {}), errorKind: 'network' }
  }
  return { ...(status !== undefined ? { status } : {}), errorKind: 'unknown' }
}

export interface ApprovalAnswer {
  decision: ApprovalDecision
  feedback?: string
}

function formatDeniedOutput(feedback?: string, fallback = 'The user denied this action.'): string {
  const clean = feedback?.trim()
  return clean ? `${fallback} User feedback: ${clean}` : fallback
}

interface PendingApproval {
  request: ApprovalRequest
  resolve: (answer: ApprovalAnswer) => void
}

export interface LoopDeps {
  settings: SettingsStore
  mcp: McpManager
  dataDir?: string
  checkpoints?: CheckpointStore
  skills?: SkillsManager
  customAgents?: CustomAgentsManager
  plugins?: PluginManager
  terminal?: TerminalManager
  memory?: MemoryStore
  knowledge?: KnowledgeBaseManager
  browser?: BrowserHostBridge
  computer?: ComputerHostBridge
  preview?: PreviewServerManager
  ideBridge?: IdeBridgeManager
  /** When true (e.g. background scheduled tasks), any action requiring interactive approval is safely declined instead of hanging. */
  unattended?: boolean
  /** Explicitly trust all workspace-local hooks for this runtime (e.g. CLI `--trust` flag). */
  trustAllWorkspaces?: boolean
  compactThresholdTokens?: number
  emit: (event: AgentEvent) => void
  save: (conversation: Conversation) => Promise<void>
  systemPrompt: (
    workspace: string | undefined,
    projectNotes?: string,
    opts?: {
      mode?: AgentMode
      workScene?: WorkScene
      sessionDate?: string
      skillsSummary?: string
      agentsSummary?: string
      pluginRules?: string
      memoryPrompt?: string
      knowledgePrompt?: string
      computerUse?: boolean
      browserComputerUse?: boolean
      desktopControl?: boolean
      ultracode?: boolean
      clearedPlanNote?: boolean
      orchestrator?: {
        phase: OrchestratorPhase
        plannerModel: string
        executorModel: string
        handoffCount: number
        maxHandoffs: number
        execMode: ExecMode
      }
    },
  ) => string
  allowSubagents?: boolean
  toolFilter?: (toolName: string) => boolean
  forcedMode?: AgentMode
  forcedProviderId?: string
  forcedModel?: string
  forcedEffort?: ReasoningEffort
  onBeforeModelCall?: (provider: ProviderConfig, model: string) => Promise<void>
  checkpointConversationId?: string
  checkpointTurnIndex?: number
  maxRounds?: number
  enableAutoTitle?: boolean
  onAutoTitle?: (conversationId: string, title: string) => Promise<void>
  sharedApprovals?: Map<string, PendingApproval>
  sharedSessionAllows?: Map<string, Set<string>>
  /** Pre-seeded prompt snapshot (used by forked subagents to preserve byte-identical system prefix cache). */
  inheritedPromptSnapshot?: SessionPromptSnapshot
  /** Override prompt cache key (used by forked subagents to share parent KV cache). */
  inheritedCacheKey?: string
}

/** Trims an in-flight trailing assistant tool-call block whose tool results have not all completed yet. */
export function trimMessagesToCompleteBoundary(messages: readonly Message[]): Message[] {
  let end = messages.length
  while (end > 0) {
    let lastAssistantIdx = -1
    for (let i = end - 1; i >= 0; i--) {
      if (messages[i]?.role === 'assistant') {
        lastAssistantIdx = i
        break
      }
      if (messages[i]?.role === 'user') break
    }
    if (lastAssistantIdx < 0) break
    const assistant = messages[lastAssistantIdx]
    if (!assistant || assistant.role !== 'assistant' || !assistant.toolCalls?.length) break
    const answeredIds = new Set<string>()
    for (let j = lastAssistantIdx + 1; j < end; j++) {
      const m = messages[j]
      if (m?.role === 'tool') answeredIds.add(m.toolCallId)
    }
    const allAnswered = assistant.toolCalls.every((tc) => answeredIds.has(tc.id))
    if (allAnswered) break
    // Incomplete tool turn at tail — trim before this assistant message for API validity & KV cache reuse.
    end = lastAssistantIdx
  }
  return structuredClone(messages.slice(0, end))
}

interface SessionPromptSnapshot {
  workspace: string | undefined
  sessionDate: string
  rawProjectNotes: string
  policyNote: string
  skillsSummary: string
  agentsSummary: string
  customAgents: CustomAgentInfo[]
  pluginRules: string
  memoryPrompt?: string
  knowledgePrompt?: string
  lastIdeContext: string
}

export class AgentLoop {
  private running = new Map<string, AbortController>()
  private sideQueries = new Map<string, AbortController>()
  private queues = new Map<string, QueuedMessage[]>()
  private midTurnSteers = new Map<string, QueuedMessage[]>()
  private inToolExecution = new Set<string>()
  private steerPending = new Set<string>()
  private approvals: Map<string, PendingApproval>
  /** Session-scoped approvals, isolated per workspace folder. */
  private sessionAllows: Map<string, Set<string>>
  private memoryExtractAtCount = new Map<string, number>()
  private skydiveModes = new Map<string, SkydiveMode>()
  private lastDesktopSnapshots = new Map<string, DesktopSnapshot>()
  private memoryExtracting = new Set<string>()
  private activatedMcpTools = new Map<string, Set<string>>()
  private startedSessions = new Set<string>()
  private untrustedHookWarned = new Set<string>()
  private sessionHookContexts = new Map<string, string>()
  /** Per-conversation pinned prompt snapshot so background updates & UTC midnight never bust prompt cache mid-chat. */
  private sessionPromptSnapshots = new Map<string, SessionPromptSnapshot>()
  private readonly hookEngine = new HookEngine()
  private readonly deps: LoopDeps

  constructor(deps: LoopDeps) {
    this.deps = deps
    this.approvals = deps.sharedApprovals ?? new Map()
    this.sessionAllows = deps.sharedSessionAllows ?? new Map()
  }

  private scopeKey(workspace: string | undefined): string {
    if (!workspace) return '__global__'
    return process.platform === 'win32' ? workspace.toLowerCase() : workspace
  }

  sessionAllowsFor(workspace: string | undefined): string[] {
    return [...(this.sessionAllows.get(this.scopeKey(workspace)) ?? [])]
  }

  clearSessionAllows(workspace: string | undefined): void {
    this.sessionAllows.delete(this.scopeKey(workspace))
  }

  busy(conversationId: string): boolean {
    return this.running.has(conversationId)
  }

  runningConversationIds(): string[] {
    return [...this.running.keys()]
  }

  pendingApprovalsFor(conversationId: string): number {
    let count = 0
    for (const entry of this.approvals.values()) {
      if (entry.request.conversationId === conversationId) count++
    }
    return count
  }

  stopSideQuery(queryId: string): void {
    this.sideQueries.get(queryId)?.abort()
  }

  /**
   * Ephemeral, read-only Side Chat (`/btw`) that reuses the conversation's pinned prompt snapshot
   * and completed message prefix for high KV prompt cache hit rate without mutating history.
   * Safe to invoke even while the main agent turn is actively running.
   */
  async sideQuery(
    conversation: Conversation,
    rawQuestion: string,
    opts?: { queryId?: string; signal?: AbortSignal },
  ): Promise<SideQueryResult> {
    const question = rawQuestion.trim()
    if (!question) throw new Error('Side question cannot be empty.')
    const target = this.resolveTargetForConversation(conversation)
    if (!target) throw new Error('Add a model provider first, under Connections.')
    const { provider, model } = target
    if (!provider.hasKey) throw new Error(`"${provider.name}" has no API key yet.`)

    const queryId = opts?.queryId?.trim() || newId('btw')
    const controller = new AbortController()
    this.sideQueries.set(queryId, controller)
    const onExternalAbort = () => controller.abort()
    opts?.signal?.addEventListener('abort', onExternalAbort, { once: true })

    try {
      const appSettings = this.deps.settings.get()
      const workspace = conversation.workspace ?? appSettings.workspace
      const snapshot = await this.getOrCreatePromptSnapshot(conversation.id, workspace)
      const sessionHookNote = this.sessionHookContexts.get(conversation.id) ?? ''
      const staticProjectNotes = [snapshot.rawProjectNotes, snapshot.policyNote, sessionHookNote]
        .filter(Boolean)
        .join('\n\n')
      const baseMode: AgentMode = normalizeAgentMode(this.deps.forcedMode ?? appSettings.agentMode, 'manual')
      const workScene: WorkScene = appSettings.workScene === 'work' ? 'work' : 'code'
      const skydiveMode = this.getSkydiveMode(conversation.id)
      const cuEnabled = (appSettings.computerUseEnabled !== false || Boolean(skydiveMode)) && baseMode !== 'plan'
      const browserComputerUse = Boolean(this.deps.browser && cuEnabled)
      const desktopControl = Boolean(this.deps.computer && cuEnabled && this.isDesktopControlAllowed(conversation.id))
      const computerUse = browserComputerUse || desktopControl

      const system = this.deps.systemPrompt(workspace, staticProjectNotes || undefined, {
        mode: baseMode,
        workScene,
        sessionDate: snapshot.sessionDate,
        ultracode: this.isUltracodeActive(),
        skillsSummary: snapshot.skillsSummary || undefined,
        agentsSummary: snapshot.agentsSummary || undefined,
        pluginRules: snapshot.pluginRules || undefined,
        memoryPrompt: appSettings.memoryEnabled !== false ? snapshot.memoryPrompt : undefined,
        knowledgePrompt: snapshot.knowledgePrompt,
        computerUse,
        browserComputerUse,
        desktopControl,
        ...(skydiveMode ? { skydiveMode } : {}),
      })

      const prefixMessages = trimMessagesToCompleteBoundary(conversation.messages)
      const sideUserMsg: Message = {
        role: 'user',
        text: `[Side question (/btw) — answer concisely and directly using the existing conversation context. Do NOT call any tools or modify files.]\n\n${question}`,
      }
      const wireMessages = prepareMessagesForModel([...prefixMessages, sideUserMsg], provider.id, model)
      // Keep tool schema list identical when there is existing context so Anthropic/OpenAI KV cache prefixes match.
      const wireTools =
        prefixMessages.length >= 2 ? this.toolDefs(workspace, baseMode, undefined, conversation.id) : []

      if (this.deps.onBeforeModelCall) {
        await raceWithSignal(this.deps.onBeforeModelCall(provider, model), controller.signal)
      }
      const apiKey = await this.deps.settings.providerKey(provider.id)
      const endpoint = this.endpointForTarget(provider, apiKey, model)

      let streamed = ''
      let response = await chat(
        provider.protocol,
        endpoint,
        {
          model,
          system,
          messages: wireMessages,
          tools: wireTools,
          maxTokens: 2048,
          signal: controller.signal,
          effort: 'low',
          cacheKey: conversation.id,
        },
        {
          onText: (delta) => {
            streamed += delta
            this.deps.emit({ type: 'side_delta', conversationId: conversation.id, queryId, text: delta })
          },
        },
      )

      // If the model emitted only tool calls and zero text despite instructions, retry cleanly without tools.
      if (!response.text.trim() && !streamed.trim() && wireTools.length > 0 && !controller.signal.aborted) {
        response = await chat(
          provider.protocol,
          endpoint,
          {
            model,
            system,
            messages: wireMessages,
            tools: [],
            maxTokens: 2048,
            signal: controller.signal,
            effort: 'low',
            cacheKey: conversation.id,
          },
          {
            onText: (delta) => {
              streamed += delta
              this.deps.emit({ type: 'side_delta', conversationId: conversation.id, queryId, text: delta })
            },
          },
        )
      }

      const answer = (response.text || streamed).trim()
      const result: SideQueryResult = {
        queryId,
        question,
        answer,
        model,
        ...(response.usage ? { usage: response.usage } : {}),
      }
      this.deps.emit({
        type: 'side_done',
        conversationId: conversation.id,
        queryId,
        answer,
        model,
        ...(response.usage ? { usage: response.usage } : {}),
      })
      return result
    } catch (err) {
      const msg = controller.signal.aborted ? 'Cancelled.' : err instanceof Error ? err.message : String(err)
      this.deps.emit({
        type: 'side_done',
        conversationId: conversation.id,
        queryId,
        answer: '',
        error: msg,
      })
      throw err
    } finally {
      this.sideQueries.delete(queryId)
      opts?.signal?.removeEventListener('abort', onExternalAbort)
    }
  }

  private async getOrCreatePromptSnapshot(
    conversationId: string,
    workspace: string | undefined,
  ): Promise<SessionPromptSnapshot> {
    let snapshot = this.sessionPromptSnapshots.get(conversationId)
    if (snapshot && snapshot.workspace === workspace) return snapshot
    if (this.deps.inheritedPromptSnapshot && this.deps.inheritedPromptSnapshot.workspace === workspace) {
      snapshot = { ...this.deps.inheritedPromptSnapshot, customAgents: [...this.deps.inheritedPromptSnapshot.customAgents] }
      this.sessionPromptSnapshots.set(conversationId, snapshot)
      return snapshot
    }
    const [rawProjectNotes, policyInspection, skillsSummary, pluginRules, knowledgePrompt] = await Promise.all([
      loadProjectInstructions(workspace),
      inspectWorkspacePolicy(workspace),
      this.deps.skills ? this.deps.skills.formatAvailableSkillsPrompt(workspace) : Promise.resolve(''),
      this.deps.plugins ? this.deps.plugins.formatActiveRulesPrompt() : Promise.resolve(''),
      this.deps.knowledge ? this.deps.knowledge.formatPromptHint(workspace) : Promise.resolve(undefined),
    ])
    let agentsSummary = ''
    let customAgents: CustomAgentInfo[] = []
    if (this.deps.customAgents && this.deps.allowSubagents !== false) {
      const [discoveredAgents, formattedAgents] = await Promise.all([
        this.deps.customAgents.list(workspace),
        this.deps.customAgents.formatAvailableAgentsPrompt(workspace),
      ])
      agentsSummary = formattedAgents
      customAgents = discoveredAgents
    }
    const memoryPrompt = this.deps.memory ? this.deps.memory.formatPromptBlock(workspace) : undefined
    snapshot = {
      workspace,
      sessionDate: new Date().toISOString().slice(0, 10),
      rawProjectNotes,
      policyNote: formatPolicyPromptNote(policyInspection),
      skillsSummary,
      agentsSummary,
      customAgents,
      pluginRules,
      memoryPrompt,
      knowledgePrompt,
      lastIdeContext: '',
    }
    if (this.sessionPromptSnapshots.size >= 100) {
      const oldestKey = this.sessionPromptSnapshots.keys().next().value
      if (oldestKey !== undefined) this.sessionPromptSnapshots.delete(oldestKey)
    }
    this.sessionPromptSnapshots.set(conversationId, snapshot)
    return snapshot
  }

  stop(conversationId: string): void {
    this.running.get(conversationId)?.abort()
    // Clear queued follow-ups on explicit Stop and return them so the UI can restore draft text.
    if (!this.steerPending.has(conversationId)) {
      const q = this.queues.get(conversationId) ?? []
      const s = this.midTurnSteers.get(conversationId) ?? []
      const restored = [...s, ...q]
      const hadAny = this.queues.delete(conversationId) || this.midTurnSteers.delete(conversationId)
      if (hadAny) {
        if (restored.length > 0) {
          this.deps.emit({ type: 'queue_restored', conversationId, items: restored })
        }
        this.deps.emit({ type: 'queue_sync', conversationId, items: [] })
      }
    }
    if (this.running.size <= 1) {
      void this.deps.computer?.abort?.().catch(() => undefined)
    }
  }

  stopAll(): void {
    for (const [conversationId, controller] of this.running.entries()) {
      controller.abort()
      if (!this.steerPending.has(conversationId)) {
        const q = this.queues.get(conversationId) ?? []
        const s = this.midTurnSteers.get(conversationId) ?? []
        const restored = [...s, ...q]
        const hadAny = this.queues.delete(conversationId) || this.midTurnSteers.delete(conversationId)
        if (hadAny) {
          if (restored.length > 0) {
            this.deps.emit({ type: 'queue_restored', conversationId, items: restored })
          }
          this.deps.emit({ type: 'queue_sync', conversationId, items: [] })
        }
      }
    }
    for (const controller of this.sideQueries.values()) {
      controller.abort()
    }
    this.sideQueries.clear()
    for (const [approvalId, pending] of [...this.approvals.entries()]) {
      if (this.approvals.delete(approvalId)) {
        pending.resolve({ decision: 'deny' })
      }
    }
    void this.deps.computer?.abort?.().catch(() => undefined)
    void this.deps.computer?.setHud({ active: false }).catch(() => undefined)
  }

  /** Aborts any active turn and releases all per-conversation in-memory caches/state. */
  disposeConversation(conversationId: string): void {
    this.stop(conversationId)
    for (const [approvalId, pending] of [...this.approvals.entries()]) {
      if (pending.request.conversationId === conversationId && this.approvals.delete(approvalId)) {
        pending.resolve({ decision: 'deny' })
      }
    }
    this.queues.delete(conversationId)
    this.midTurnSteers.delete(conversationId)
    this.inToolExecution.delete(conversationId)
    this.steerPending.delete(conversationId)
    this.memoryExtractAtCount.delete(conversationId)
    this.skydiveModes.delete(conversationId)
    this.lastDesktopSnapshots.delete(conversationId)
    this.memoryExtracting.delete(conversationId)
    this.activatedMcpTools.delete(conversationId)
    this.startedSessions.delete(conversationId)
    this.untrustedHookWarned.delete(conversationId)
    this.sessionHookContexts.delete(conversationId)
    this.sessionPromptSnapshots.delete(conversationId)
  }

  queuedFor(conversationId: string): QueuedMessage[] {
    return [...(this.queues.get(conversationId) ?? [])]
  }

  clearQueue(conversationId: string): void {
    this.steerPending.delete(conversationId)
    this.midTurnSteers.delete(conversationId)
    if (this.queues.delete(conversationId)) {
      this.deps.emit({ type: 'queue_sync', conversationId, items: [] })
    }
  }

  setSkydiveMode(conversationId: string, mode: SkydiveMode | null): void {
    if (!mode) this.skydiveModes.delete(conversationId)
    else this.skydiveModes.set(conversationId, mode)
  }

  /** Seeds the latest desktop snapshot for a conversation so high-risk ref checks work on the first tool call. */
  recordDesktopSnapshot(conversationId: string, snapshot: DesktopSnapshot): void {
    this.lastDesktopSnapshots.set(conversationId, stripSnapshotScreenshot(snapshot))
  }

  getSkydiveMode(conversationId?: string): SkydiveMode | undefined {
    if (!conversationId) return undefined
    const mode = this.skydiveModes.get(conversationId)
    if (!mode) return undefined
    if (this.deps.plugins && !this.deps.plugins.hasFeature('live')) return undefined
    return mode
  }

  /**
   * Sends a message immediately when the conversation is idle, or enqueues and
   * immediately steers the running turn at the next tool boundary when busy.
   */
  steerOrSend(
    conversation: Conversation,
    text: string,
    images?: ImageAttachment[],
    opts?: { skydiveMode?: SkydiveMode; turnContext?: string; files?: FileAttachment[] },
  ): { steered: boolean } {
    if (opts?.skydiveMode) {
      this.setSkydiveMode(conversation.id, opts.skydiveMode)
    }
    const cleanText = text.trim()
    if (!cleanText && !images?.length && !opts?.files?.length) return { steered: false }
    if (!this.running.has(conversation.id)) {
      void this.run(conversation, cleanText, images, undefined, opts?.turnContext, opts?.files)
      return { steered: false }
    }
    const items = this.enqueue(conversation, cleanText, images, undefined, opts?.turnContext, opts?.files)
    const added = items[items.length - 1]
    if (added) {
      this.steerQueued(conversation, added.id)
    }
    return { steered: true }
  }

  enqueue(
    conversation: Conversation,
    text: string,
    images?: ImageAttachment[],
    documents?: DocumentAttachment[],
    turnContext?: string,
    files?: FileAttachment[],
  ): QueuedMessage[] {
    const cleanText = text.trim()
    if (!cleanText && !images?.length && !documents?.length && !files?.length) {
      return this.queuedFor(conversation.id)
    }
    if (!this.running.has(conversation.id)) {
      void this.run(conversation, cleanText, images, documents, turnContext, files)
      return this.queuedFor(conversation.id)
    }
    const item: QueuedMessage = {
      id: `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      text: cleanText,
      ...(images?.length ? { images } : {}),
      ...(documents?.length ? { documents } : {}),
      ...(files?.length ? { files } : {}),
      ...(turnContext?.trim() ? { turnContext: turnContext.trim() } : {}),
      createdAt: Date.now(),
    }
    const list = [...(this.queues.get(conversation.id) ?? []), item]
    this.queues.set(conversation.id, list)
    this.deps.emit({ type: 'queue_sync', conversationId: conversation.id, items: [...list] })
    return [...list]
  }

  cancelQueued(conversationId: string, queuedId: string): QueuedMessage[] {
    const cur = this.queues.get(conversationId) ?? []
    const next = cur.filter((q) => q.id !== queuedId)
    if (next.length === 0) this.queues.delete(conversationId)
    else this.queues.set(conversationId, next)
    this.deps.emit({ type: 'queue_sync', conversationId, items: [...next] })
    return [...next]
  }

  private hasPendingApprovals(conversationId: string): boolean {
    for (const entry of this.approvals.values()) {
      if (entry.request.conversationId === conversationId) return true
    }
    return false
  }

  steerQueued(conversation: Conversation, queuedId: string): void {
    const cur = [...(this.queues.get(conversation.id) ?? [])]
    const idx = cur.findIndex((q) => q.id === queuedId)
    if (idx < 0) return
    const [picked] = cur.splice(idx, 1)
    if (!picked) return
    // When tools are actively executing (NOT blocked waiting for user approval), inject
    // non-destructively between tool steps so in-flight tools & plan stay intact.
    // If paused awaiting approval, abort the approval wait so the steer never deadlocks.
    if (this.inToolExecution.has(conversation.id) && !this.hasPendingApprovals(conversation.id)) {
      if (cur.length === 0) this.queues.delete(conversation.id)
      else this.queues.set(conversation.id, cur)
      this.deps.emit({ type: 'queue_sync', conversationId: conversation.id, items: [...cur] })
      const pendingSteers = [...(this.midTurnSteers.get(conversation.id) ?? []), picked]
      this.midTurnSteers.set(conversation.id, pendingSteers)
      return
    }
    cur.unshift(picked)
    this.queues.set(conversation.id, cur)
    this.deps.emit({ type: 'queue_sync', conversationId: conversation.id, items: [...cur] })
    this.steerPending.add(conversation.id)
    if (this.running.has(conversation.id)) {
      this.stop(conversation.id)
    } else {
      this.drainNextQueued(conversation)
    }
  }

  private async flushMidTurnSteers(conversation: Conversation): Promise<boolean> {
    const pending = this.midTurnSteers.get(conversation.id)
    if (!pending || pending.length === 0) return false
    this.midTurnSteers.delete(conversation.id)
    for (const item of pending) {
      const msg: Message = {
        role: 'user',
        text: item.text,
        ...(item.images?.length ? { images: item.images } : {}),
        ...(item.documents?.length ? { documents: item.documents } : {}),
        ...(item.files?.length ? { files: item.files } : {}),
        ...(item.turnContext ? { turnContext: item.turnContext } : {}),
      }
      conversation.messages.push(msg)
      this.deps.emit({ type: 'message_saved', conversationId: conversation.id, message: msg })
    }
    await this.deps.save(conversation)
    return true
  }

  private drainNextQueued(conversation: Conversation): void {
    queueMicrotask(() => {
      if (this.running.has(conversation.id)) return
      const cur = this.queues.get(conversation.id)
      if (!cur || cur.length === 0) return
      const next = cur.shift()!
      if (cur.length === 0) this.queues.delete(conversation.id)
      this.deps.emit({ type: 'queue_sync', conversationId: conversation.id, items: [...(this.queues.get(conversation.id) ?? [])] })
      void this.run(conversation, next.text, next.images, next.documents, next.turnContext, next.files)
    })
  }

  approve(approvalId: string, decision: ApprovalDecision, feedback?: string): void {
    const pending = this.approvals.get(approvalId)
    if (!pending) return
    this.approvals.delete(approvalId)
    const cleanFeedback = feedback?.trim()
    pending.resolve({ decision, ...(cleanFeedback ? { feedback: cleanFeedback } : {}) })
  }

  private async finalizeAbortedTurn(conversation: Conversation, preservePlan = false): Promise<void> {
    if (!preservePlan) {
      const hadPlan = conversation.plan !== undefined
      const hasPriorPlan =
        hadPlan ||
        conversation.planClearedMessageCount !== undefined ||
        derivePlanFromMessages(conversation.messages) !== undefined
      if (hadPlan) delete conversation.plan
      if (hasPriorPlan) {
        conversation.planClearedMessageCount = conversation.messages.length
        conversation.planStopped = true
      }
      await this.deps.save(conversation).catch(() => undefined)
      if (hadPlan) {
        this.deps.emit({ type: 'plan_update', conversationId: conversation.id, plan: null })
      }
    } else {
      await this.deps.save(conversation).catch(() => undefined)
    }
    this.deps.emit({ type: 'turn_end', conversationId: conversation.id, reason: 'aborted' })
  }

  private async executeTurnLoop(
    conversation: Conversation,
    action:
      | { kind: 'send'; text: string; images?: ImageAttachment[]; documents?: DocumentAttachment[]; files?: FileAttachment[]; turnContext?: string }
      | { kind: 'regenerate' },
  ): Promise<void> {
    const controller = new AbortController()
    this.running.set(conversation.id, controller)
    const { signal } = controller
    this.deps.emit({ type: 'turn_start', conversationId: conversation.id })
    let reason: 'done' | 'aborted' | 'error' | 'max_rounds' | 'truncated' = 'error'
    try {
      reason = await this.turn(conversation, action, signal)
      if (reason === 'aborted' || signal.aborted) {
        reason = 'aborted'
        await this.finalizeAbortedTurn(conversation, this.steerPending.has(conversation.id))
        return
      }
    } catch (err) {
      if (signal.aborted) {
        reason = 'aborted'
        await this.finalizeAbortedTurn(conversation, this.steerPending.has(conversation.id))
        return
      }
      reason = 'error'
      await this.deps.save(conversation).catch(() => undefined)
      const message = err instanceof Error ? err.message : String(err)
      const classified = classifyAgentError(err)
      this.deps.emit({
        type: 'error',
        conversationId: conversation.id,
        message,
        ...(classified.status !== undefined ? { status: classified.status } : {}),
        errorKind: classified.errorKind,
      })
      this.deps.emit({ type: 'turn_end', conversationId: conversation.id, reason: 'error' })
    } finally {
      this.running.delete(conversation.id)
      this.inToolExecution.delete(conversation.id)
      if (this.running.size === 0) {
        void this.deps.computer?.setHud({ active: false }).catch(() => undefined)
      }
      const steered = this.steerPending.delete(conversation.id)
      const leftoverSteers = this.midTurnSteers.get(conversation.id)
      this.midTurnSteers.delete(conversation.id)
      if (leftoverSteers && leftoverSteers.length > 0 && (reason === 'done' || steered)) {
        const curQueue = this.queues.get(conversation.id) ?? []
        const merged = [...leftoverSteers, ...curQueue]
        this.queues.set(conversation.id, merged)
        this.deps.emit({ type: 'queue_sync', conversationId: conversation.id, items: [...merged] })
      }
      if (reason === 'done' || steered) {
        this.drainNextQueued(conversation)
      }
    }
  }

  async run(
    conversation: Conversation,
    text: string,
    images?: ImageAttachment[],
    documents?: DocumentAttachment[],
    turnContext?: string,
    files?: FileAttachment[],
  ): Promise<void> {
    if (this.running.has(conversation.id)) throw new Error('This chat is already working on something.')
    await this.executeTurnLoop(conversation, { kind: 'send', text, images, documents, files, turnContext })
  }

  async regenerate(conversation: Conversation): Promise<void> {
    if (this.running.has(conversation.id)) throw new Error('This chat is already working on something.')
    let lastUserIdx = -1
    for (let i = conversation.messages.length - 1; i >= 0; i--) {
      const m = conversation.messages[i]!
      if (m.role === 'user' && !m.isSummary) {
        lastUserIdx = i
        break
      }
    }
    if (lastUserIdx < 0) throw new Error('Nothing to regenerate yet.')
    conversation.messages = conversation.messages.slice(0, lastUserIdx + 1)
    if (
      conversation.planClearedMessageCount !== undefined &&
      conversation.messages.length < conversation.planClearedMessageCount
    ) {
      delete conversation.planClearedMessageCount
      delete conversation.planStopped
    }
    const derivedPlan = derivePlanFromMessages(
      conversation.messages,
      conversation.planClearedMessageCount ?? 0,
    )
    if (derivedPlan) conversation.plan = derivedPlan
    else delete conversation.plan
    await this.deps.save(conversation)
    this.deps.emit({ type: 'conversation_sync', conversation })
    await this.executeTurnLoop(conversation, { kind: 'regenerate' })
  }

  private safeGetProvider(id: string): ProviderConfig | undefined {
    return typeof this.deps.settings.getProvider === 'function' ? this.deps.settings.getProvider(id) : undefined
  }

  private safeListProviders(): ProviderConfig[] {
    if (typeof this.deps.settings.listProviders === 'function') {
      return this.deps.settings.listProviders()
    }
    const active = this.deps.settings.activeProvider()
    return active ? [active] : []
  }

  private resolveTargetForConversation(conversation: Conversation): { provider: ProviderConfig; model: string } | null {
    if (this.deps.forcedProviderId) {
      const p = this.safeGetProvider(this.deps.forcedProviderId) ?? this.deps.settings.activeProvider()
      if (!p) return null
      return { provider: p, model: this.deps.forcedModel?.trim() || p.model }
    }
    const providers = this.safeListProviders()
    const resolved = resolveConversationTarget(providers, this.deps.settings.get().activeProviderId, conversation)
    const provider = resolved?.provider ?? this.deps.settings.activeProvider()
    if (!provider) return null
    const model = this.deps.forcedModel?.trim() || resolved?.model || provider.model
    return { provider, model }
  }

  private endpointForTarget(provider: ProviderConfig, apiKey: string, model?: string): ProviderEndpoint {
    return endpointFor(provider, apiKey, {
      model: model ?? provider.model,
      unfilteredDeepseekEnabled: Boolean(this.deps.plugins?.hasFeature('deepseek-unfiltered')),
    })
  }

  async compact(conversation: Conversation): Promise<Conversation> {
    if (this.running.has(conversation.id)) throw new Error('Stop the current response before compacting.')
    if (conversation.messages.length < 4) return conversation
    const target = this.resolveTargetForConversation(conversation)
    if (!target) throw new Error('Add a model provider first, under Connections.')
    const { provider, model } = target
    if (!provider.hasKey) throw new Error(`"${provider.name}" has no API key yet.`)
    const apiKey = await this.deps.settings.providerKey(provider.id)
    const endpoint = this.endpointForTarget(provider, apiKey, model)
    return this.performCompact(
      conversation,
      provider,
      model,
      endpoint,
      new AbortController().signal,
      false,
      this.deps.onBeforeModelCall,
    )
  }

  private compactThreshold(model?: string): number {
    if (this.deps.compactThresholdTokens !== undefined) {
      return this.deps.compactThresholdTokens
    }
    const appSettings = this.deps.settings.get()
    const activeModel = model ?? this.deps.settings.activeProvider()?.model
    const limit = resolveEffectiveContextLimit(activeModel, appSettings.contextWindowTokens)
    return Math.max(24_000, Math.round(limit * 0.8))
  }

  private shouldAutoCompact(
    conversation: Conversation,
    system: string,
    tools: ToolDef[],
    model?: string,
  ): boolean {
    if (this.deps.settings.get().autoCompact === false) return false
    if (conversation.messages.length < 6) return false
    const threshold = this.compactThreshold(model)
    for (let i = conversation.messages.length - 1; i >= 0; i--) {
      const m = conversation.messages[i]!
      if (m.role === 'assistant' && m.usage) {
        if (m.usage.inputTokens >= threshold) return true
        break
      }
    }
    return estimateMessagesTokens(system, tools, conversation.messages) >= Math.round(threshold * 1.1)
  }

  private async performCompact(
    conversation: Conversation,
    provider: ProviderConfig,
    model: string,
    endpoint: ProviderEndpoint,
    signal: AbortSignal,
    auto: boolean,
    onBeforeModelCall?: (provider: ProviderConfig, model: string) => Promise<void>,
  ): Promise<Conversation> {
    if (conversation.messages.length < 4) return conversation
    const userTurns: number[] = []
    for (let i = 0; i < conversation.messages.length; i++) {
      const m = conversation.messages[i]!
      if (m.role === 'user' && !m.isSummary) userTurns.push(i)
    }
    let splitAt =
      userTurns.length >= 3
        ? userTurns[userTurns.length - 2]!
        : userTurns.length >= 2
          ? userTurns[userTurns.length - 1]!
          : Math.max(1, conversation.messages.length - 2)
    // Ensure tail starts on a user turn (never inside an assistant/tool pair).
    while (splitAt > 0 && conversation.messages[splitAt]?.role === 'tool') splitAt--
    if (splitAt <= 1) splitAt = Math.min(conversation.messages.length, Math.max(2, conversation.messages.length - 1))
    if (splitAt <= 0 || splitAt >= conversation.messages.length) return conversation

    const toSummarize = conversation.messages.slice(0, splitAt)
    const kept = conversation.messages.slice(splitAt)
    const rawTranscript = formatForSummary(toSummarize)
    const MAX_COMPACT_CHARS = 120_000
    const transcript =
      rawTranscript.length > MAX_COMPACT_CHARS
        ? `${rawTranscript.slice(0, 40_000)}\n\n...[earlier middle omitted for compaction budget]...\n\n${rawTranscript.slice(-76_000)}`
        : rawTranscript

    const wsForHook = conversation.workspace ?? this.deps.settings.get().workspace
    const compactHookSources = await this.activeHookSources(wsForHook, conversation)
    let compactExtraContext = ''
    if (compactHookSources.length > 0) {
      const preCompact = await this.hookEngine.run({
        event: 'PreCompact',
        conversationId: conversation.id,
        workspace: wsForHook,
        compactTrigger: auto ? 'auto' : 'manual',
        messageCount: conversation.messages.length,
        signal,
        sources: compactHookSources,
      })
      this.emitHookNotices(conversation.id, preCompact.notices)
      if (preCompact.decision === 'block') {
        if (!auto) {
          throw new Error(`Compaction blocked by PreCompact hook: ${preCompact.reason || 'Hook denied compaction.'}`)
        }
        return conversation
      }
      if (preCompact.additionalContext) {
        compactExtraContext = `\n\nAdditional PreCompact hook instructions:\n${preCompact.additionalContext}`
      }
    }

    this.deps.emit({ type: 'compacting', conversationId: conversation.id, active: true, auto })
    try {
      await onBeforeModelCall?.(provider, model)
      const result = await chat(
        provider.protocol,
        endpoint,
        {
          model,
          system:
            `Summarize the earlier conversation cleanly as a structured handoff note in the same language the user used. Include: 1) User goal & constraints, 2) Key files inspected or modified, 3) Decisions & tool findings, 4) Any pending next steps. Keep it concise and factual.${compactExtraContext}`,
          messages: [{ role: 'user', text: transcript }],
          tools: [],
          signal,
          maxTokens: 2048,
        },
        { onText: () => undefined },
      )
      const summaryText = result.text.trim()
      if (!summaryText) return conversation

      const summaryMsg: Message = {
        role: 'user',
        text: `[Compacted ${toSummarize.length} earlier messages]\n\n${summaryText}`,
        isSummary: true,
      }
      conversation.messages = [summaryMsg, ...kept]
      // Refresh pinned prompt snapshot after compaction since the prefix resets cleanly.
      this.sessionPromptSnapshots.delete(conversation.id)
      if (conversation.planClearedMessageCount !== undefined) {
        if (conversation.planClearedMessageCount <= toSummarize.length) {
          delete conversation.planClearedMessageCount
        } else {
          conversation.planClearedMessageCount = conversation.planClearedMessageCount - toSummarize.length + 1
        }
      }
      await this.deps.save(conversation)
      this.deps.emit({ type: 'conversation_sync', conversation })
      return conversation
    } finally {
      this.deps.emit({ type: 'compacting', conversationId: conversation.id, active: false, auto })
    }
  }

  private async turn(
    conversation: Conversation,
    action:
      | { kind: 'send'; text: string; images?: ImageAttachment[]; documents?: DocumentAttachment[]; files?: FileAttachment[]; turnContext?: string }
      | { kind: 'regenerate' },
    signal: AbortSignal,
  ): Promise<'done' | 'aborted' | 'max_rounds' | 'truncated'> {
    const initialTarget = this.resolveTargetForConversation(conversation)
    if (!initialTarget) throw new Error('Add a model provider first, under Connections.')
    const { provider, model: plannerModel } = initialTarget
    if (!provider.hasKey) throw new Error(`"${provider.name}" has no API key yet.`)
    const apiKey = await this.deps.settings.providerKey(provider.id)
    const endpoint = this.endpointForTarget(provider, apiKey, plannerModel)
    const appSettings = this.deps.settings.get()
    const workspace = conversation.workspace ?? appSettings.workspace
    if (!conversation.workspace && workspace) conversation.workspace = workspace
    if (!this.deps.forcedProviderId && !this.deps.forcedModel) {
      conversation.providerId = provider.id
      conversation.model = plannerModel
    }
    const isTopLevelSession = this.deps.allowSubagents !== false
    const turnHookSources = isTopLevelSession ? await this.activeHookSources(workspace, conversation) : []

    const snapshot = await this.getOrCreatePromptSnapshot(conversation.id, workspace)

    if (isTopLevelSession && !this.startedSessions.has(conversation.id)) {
      this.startedSessions.add(conversation.id)
      if (turnHookSources.length > 0) {
        const sessionSource = conversation.messages.length === 0 ? 'startup' : 'resume'
        const startHook = await this.hookEngine.run({
          event: 'SessionStart',
          conversationId: conversation.id,
          workspace,
          sessionSource,
          signal,
          sources: turnHookSources,
        })
        this.emitHookNotices(conversation.id, startHook.notices)
        if (startHook.additionalContext) {
          this.sessionHookContexts.set(
            conversation.id,
            `<session_start_hook>\n${startHook.additionalContext}\n</session_start_hook>`,
          )
        }
      }
    }

    let promptSubmitContext = ''
    if (action.kind === 'send') {
      const retirePriorPlan =
        Boolean(conversation.plan) && !shouldCarryOverPlanToNextTurn(conversation.plan, conversation.messages)
      const liveIdeNote =
        appSettings.ideAutoIncludeContext === true && this.deps.ideBridge
          ? this.deps.ideBridge.formatLiveContextPrompt(workspace)
          : ''
      // Attach live IDE context onto the new user message (deduplicated) instead of mutating
      // the system prompt so cursor/diagnostic changes never invalidate the conversation prefix cache.
      const attachIdeContext = Boolean(liveIdeNote && liveIdeNote !== snapshot.lastIdeContext)
      if (attachIdeContext) snapshot.lastIdeContext = liveIdeNote
      const mergedTurnContext = [attachIdeContext ? liveIdeNote : '', action.turnContext?.trim() ?? '']
        .filter(Boolean)
        .join('\n\n')
      const userMessage: Message = {
        role: 'user',
        text: action.text,
        ...(action.images?.length ? { images: action.images } : {}),
        ...(action.documents?.length ? { documents: action.documents } : {}),
        ...(action.files?.length ? { files: action.files } : {}),
        ...(mergedTurnContext ? { turnContext: mergedTurnContext } : {}),
      }
      conversation.messages.push(userMessage)
      if (retirePriorPlan) {
        delete conversation.plan
        delete conversation.planStopped
        conversation.planClearedMessageCount = conversation.messages.length
        this.deps.emit({ type: 'plan_update', conversationId: conversation.id, plan: null })
      }
      this.deps.emit({ type: 'message_saved', conversationId: conversation.id, message: userMessage })
      void this.deps.save(conversation).catch(() => undefined)

      if (turnHookSources.length > 0) {
        const submitHook = await this.hookEngine.run({
          event: 'UserPromptSubmit',
          conversationId: conversation.id,
          workspace,
          userPrompt: action.text,
          signal,
          sources: turnHookSources,
        })
        this.emitHookNotices(conversation.id, submitHook.notices)
        if (submitHook.decision === 'block') {
          this.deps.emit({
            type: 'error',
            conversationId: conversation.id,
            message: `Blocked by UserPromptSubmit hook: ${submitHook.reason || 'Prompt submission was blocked by a hook.'}`,
          })
          this.deps.emit({ type: 'turn_end', conversationId: conversation.id, reason: 'done' })
          return 'done'
        }
        if (submitHook.additionalContext) {
          promptSubmitContext = `<user_prompt_hook_context>\n${submitHook.additionalContext}\n</user_prompt_hook_context>`
        }
      }
    }

    const sessionHookNote = this.sessionHookContexts.get(conversation.id) ?? ''
    const staticProjectNotes = [snapshot.rawProjectNotes, snapshot.policyNote, sessionHookNote]
      .filter(Boolean)
      .join('\n\n')
    // Freeze clearedPlanNote per turn and place volatile turn directives in `systemDynamic`
    // (after the cached static system prefix) so round 0 -> round 1 never invalidates system cache.
    const turnClearedPlanNote = !conversation.plan && conversation.planStopped === true
    const turnDynamicSystem = [
      promptSubmitContext,
      turnClearedPlanNote ? `- ${CLEARED_PLAN_SYSTEM_NOTE}` : '',
    ]
      .filter(Boolean)
      .join('\n\n')
    const initMode: AgentMode = normalizeAgentMode(this.deps.forcedMode ?? appSettings.agentMode, 'manual')
    const skillsSummary = snapshot.skillsSummary
    const agentsSummary = snapshot.agentsSummary
    const turnCustomAgents = new Map<string, CustomAgentInfo>()
    for (const a of snapshot.customAgents) {
      if (a.enabled) turnCustomAgents.set(a.name.toLowerCase(), a)
    }
    const pluginRules = snapshot.pluginRules
    const memoryPrompt = appSettings.memoryEnabled !== false ? snapshot.memoryPrompt : undefined
    const knowledgePrompt = snapshot.knowledgePrompt
    // Subagents run with allowSubagents=false, so Ultracode & Orchestrator only drive the top-level agent.
    const ultracode = this.isUltracodeActive()
    const orchestratorEligible = this.deps.allowSubagents !== false && !this.deps.forcedModel
    const initOrchestratorActive = orchestratorEligible && appSettings.orchestratorEnabled === true && initMode !== 'plan'

    const plannerTarget = { provider, model: plannerModel, endpoint }
    let executorTarget = plannerTarget
    const execEndpointCache = new Map<string, ProviderEndpoint>([[provider.id, endpoint]])

    let phase: OrchestratorPhase = 'plan'
    let handoffCount = 0

    const buildSystem = (
      targetMode: AgentMode,
      targetScene: WorkScene,
      isUltracode: boolean,
      maxHandoffs: number,
      execMode: ExecMode,
      orchPhase?: OrchestratorPhase,
    ): string => {
      const s = this.deps.settings.get()
      const skydiveMode = this.getSkydiveMode(conversation.id)
      const cuEnabled = (s.computerUseEnabled !== false || Boolean(skydiveMode)) && (targetMode !== 'plan' || Boolean(orchPhase))
      const browserComputerUse = Boolean(this.deps.browser && cuEnabled)
      const desktopControl = Boolean(this.deps.computer && cuEnabled && this.isDesktopControlAllowed(conversation.id))
      const computerUse = browserComputerUse || desktopControl
      return this.deps.systemPrompt(workspace, staticProjectNotes || undefined, {
        mode: targetMode,
        workScene: targetScene,
        sessionDate: snapshot.sessionDate,
        ultracode: isUltracode,
        skillsSummary: skillsSummary || undefined,
        agentsSummary: agentsSummary || undefined,
        pluginRules: pluginRules || undefined,
        memoryPrompt,
        knowledgePrompt,
        computerUse,
        browserComputerUse,
        desktopControl,
        ...(skydiveMode ? { skydiveMode } : {}),
        ...(orchPhase
          ? {
              orchestrator: {
                phase: orchPhase,
                plannerModel: plannerTarget.model,
                executorModel: executorTarget.model,
                handoffCount,
                maxHandoffs,
                execMode,
              },
            }
          : {}),
      })
    }

    let turnIndex = this.deps.checkpointTurnIndex ?? 0
    if (this.deps.checkpointTurnIndex === undefined) {
      for (let i = conversation.messages.length - 1; i >= 0; i--) {
        const m = conversation.messages[i]!
        if (m.role === 'user' && !m.isSummary) {
          turnIndex = i
          break
        }
      }
    }

    const resolveTurnMaxRounds = (s: AppSettings, isUltracode: boolean, isOrchestrator: boolean): number => {
      if (this.deps.maxRounds !== undefined) {
        return this.deps.maxRounds <= 0 ? Number.POSITIVE_INFINITY : Math.max(1, Math.floor(this.deps.maxRounds))
      }
      const configured = normalizeMaxAgentRounds(s.maxAgentRounds, MAX_ROUNDS)
      if (configured === 0) return Number.POSITIVE_INFINITY
      // Keep higher round floor when using the default limit in Ultracode or Orchestrator turns.
      if (configured === DEFAULT_MAX_AGENT_ROUNDS) {
        const floor = isUltracode ? ULTRACODE_MIN_ROUNDS : isOrchestrator ? ORCHESTRATOR_MIN_ROUNDS : 0
        return Math.max(configured, floor)
      }
      return configured
    }
    let stopHookContinuations = 0
    let lastPreparedModelKey = ''
    let wasOrchestratorActive = false
    let executorConfigKey = ''
    let titleLaunchPendingCrossModel = false
    const doomLoop = new DoomLoopGuard()
    const turnStartSpentUsd = estimateConversationCostUsd(conversation.messages, plannerTarget.model)
    const plannerKey = `${plannerTarget.provider.id}::${plannerTarget.model}`

    const prepareModel = async (targetProv: ProviderConfig, targetModel: string) => {
      if (!this.deps.onBeforeModelCall) return
      const key = `${targetProv.id}::${targetModel}`
      if (key !== lastPreparedModelKey) {
        await raceWithSignal(this.deps.onBeforeModelCall(targetProv, targetModel), signal)
        lastPreparedModelKey = key
      }
    }

    try {
      for (let round = 0; ; round++) {
        if (signal.aborted) {
          return 'aborted'
        }

        const roundSettings = this.deps.settings.get()
        const roundBaseMode: AgentMode = normalizeAgentMode(this.deps.forcedMode ?? roundSettings.agentMode, 'manual')
        const roundWorkScene: WorkScene = roundSettings.workScene === 'work' ? 'work' : 'code'
        const isLiveTurn = Boolean(this.getSkydiveMode(conversation.id))
        const roundUltracode = !isLiveTurn && this.isUltracodeActive()
        const roundOrchestratorActive =
          !isLiveTurn && orchestratorEligible && roundSettings.orchestratorEnabled === true && roundBaseMode !== 'plan'
        if (round >= resolveTurnMaxRounds(roundSettings, roundUltracode, roundOrchestratorActive)) {
          break
        }
        const configuredBudgetUsd = normalizeSessionBudgetUsd(roundSettings.sessionBudgetUsd)
        if (round > 0 && configuredBudgetUsd > 0 && this.deps.allowSubagents !== false) {
          const effectiveCapUsd =
            turnStartSpentUsd >= configuredBudgetUsd ? turnStartSpentUsd + configuredBudgetUsd : configuredBudgetUsd
          const spentNowUsd = estimateConversationCostUsd(conversation.messages, plannerTarget.model)
          if (spentNowUsd >= effectiveCapUsd) {
            const spentLabel = formatCostUsd(spentNowUsd) ?? `~$${spentNowUsd.toFixed(2)}`
            const budgetMsg: Message = {
              role: 'assistant',
              text:
                `Paused at session cost guardrail (${spentLabel} reached the $${effectiveCapUsd.toFixed(2)} budget limit). ` +
                'Raise or disable Session Cost Budget in Settings -> Agent, or send "continue" to authorize another budget window.',
              toolCalls: [],
              workScene: roundWorkScene,
              model: plannerTarget.model,
              providerId: plannerTarget.provider.id,
            }
            conversation.messages.push(budgetMsg)
            this.deps.emit({ type: 'message_saved', conversationId: conversation.id, message: budgetMsg })
            await this.deps.save(conversation)
            this.deps.emit({ type: 'turn_end', conversationId: conversation.id, reason: 'done' })
            return 'done'
          }
        }
        const roundMaxHandoffs = normalizeOrchestratorMaxHandoffs(roundSettings.orchestratorMaxHandoffs)
        const roundExecMode: ExecMode = roundBaseMode === 'plan' ? 'auto' : roundBaseMode

        if (roundOrchestratorActive) {
          const nextExecKey = `${roundSettings.orchestratorExecutorProviderId ?? ''}::${roundSettings.orchestratorExecutorModel ?? ''}`
          if (!wasOrchestratorActive || nextExecKey !== executorConfigKey) {
            const execChoice = resolveOrchestratorExecutor(
              this.safeListProviders(),
              { ...provider, model: plannerModel },
              roundSettings,
            )
            const execEpKey = `${execChoice.provider.id}::${execChoice.model}`
            let execEp = execEndpointCache.get(execEpKey)
            if (!execEp) {
              execEp = this.endpointForTarget(
                execChoice.provider,
                await this.deps.settings.providerKey(execChoice.provider.id),
                execChoice.model,
              )
              execEndpointCache.set(execEpKey, execEp)
            }
            executorTarget = {
              provider: execChoice.provider,
              model: execChoice.model,
              endpoint: execEp,
            }
            executorConfigKey = nextExecKey
          }
          if (!wasOrchestratorActive) {
            phase = 'plan'
            wasOrchestratorActive = true
            this.deps.emit({
              type: 'orchestrator_phase',
              conversationId: conversation.id,
              phase: 'plan',
              model: plannerTarget.model,
              providerName: displayProviderName(plannerTarget.provider),
              plannerModel: plannerTarget.model,
              executorModel: executorTarget.model,
              handoffCount,
            })
          }
        } else if (wasOrchestratorActive) {
          wasOrchestratorActive = false
          phase = 'plan'
          executorTarget = plannerTarget
          executorConfigKey = ''
          this.deps.emit({ type: 'orchestrator_clear', conversationId: conversation.id })
        }

        const isPlanningPhase = roundOrchestratorActive && (phase === 'plan' || phase === 'review')
        const roundTarget = roundOrchestratorActive ? (isPlanningPhase ? plannerTarget : executorTarget) : plannerTarget
        const roundMode: AgentMode = roundOrchestratorActive ? (isPlanningPhase ? 'plan' : roundExecMode) : roundBaseMode
        const roundEffort: ReasoningEffort =
          this.deps.forcedEffort ??
          (isLiveTurn
            ? 'low'
            : roundOrchestratorActive && phase === 'execute'
              ? executorEffortFor(roundSettings.reasoningEffort)
              : (roundSettings.reasoningEffort ?? 'auto'))
        const roundOrchPhase = roundOrchestratorActive ? phase : undefined
        const roundSystem = buildSystem(roundMode, roundWorkScene, roundUltracode, roundMaxHandoffs, roundExecMode, roundOrchPhase)
        const roundTools = this.toolDefs(workspace, roundMode, roundOrchPhase, conversation.id)

        await prepareModel(roundTarget.provider, roundTarget.model)
        if (signal.aborted) return 'aborted'

        let autoCompacted = false
        if (this.shouldAutoCompact(conversation, roundSystem, roundTools, roundTarget.model)) {
          try {
            await this.performCompact(
              conversation,
              roundTarget.provider,
              roundTarget.model,
              roundTarget.endpoint,
              signal,
              true,
              prepareModel,
            )
            autoCompacted = true
          } catch {
            if (signal.aborted) return 'aborted'
          }
        }
        if (signal.aborted) return 'aborted'

        let partialText = ''
        let partialReasoning = ''
        const callModel = () => {
          partialText = ''
          partialReasoning = ''
          const wireMessages = prepareMessagesForModel(conversation.messages, roundTarget.provider.id, roundTarget.model)
          return chat(
            roundTarget.provider.protocol,
            roundTarget.endpoint,
            {
              model: roundTarget.model,
              system: roundSystem,
              ...(turnDynamicSystem ? { systemDynamic: turnDynamicSystem } : {}),
              messages: wireMessages,
              tools: roundTools,
              signal,
              effort: roundEffort,
              cacheKey:
                this.deps.inheritedCacheKey ??
                (roundOrchestratorActive ? `${conversation.id}:${roundTarget.provider.id}:${roundTarget.model}` : conversation.id),
            },
            {
              onText: (delta) => {
                partialText += delta
                this.deps.emit({ type: 'text_delta', conversationId: conversation.id, text: delta })
              },
              onReasoning: (delta) => {
                partialReasoning += delta
                this.deps.emit({ type: 'reasoning_delta', conversationId: conversation.id, text: delta })
              },
              onRetryWait: (info) => {
                this.deps.emit({
                  type: 'retry_wait',
                  conversationId: conversation.id,
                  attempt: info.attempt,
                  maxAttempts: info.maxAttempts,
                  delayMs: info.delayMs,
                  ...(info.status !== undefined ? { status: info.status } : {}),
                  reason: info.reason,
                })
              },
            },
          )
        }

        let result: ChatResult
        try {
          result = await callModel()
        } catch (err) {
          if (!autoCompacted && this.deps.settings.get().autoCompact !== false && isContextOverflowError(err) && conversation.messages.length >= 2) {
            await this.performCompact(
              conversation,
              roundTarget.provider,
              roundTarget.model,
              roundTarget.endpoint,
              signal,
              true,
              prepareModel,
            )
            result = await callModel()
          } else {
            if (partialText.trim() || partialReasoning.trim()) {
              const partialMsg: Message = {
                role: 'assistant',
                text: partialText,
                toolCalls: [],
                ...(partialReasoning ? { reasoning: partialReasoning } : {}),
                workScene: roundWorkScene,
                model: roundTarget.model,
                providerId: roundTarget.provider.id,
                ...(roundOrchPhase ? { orchestratorPhase: roundOrchPhase } : {}),
                ...(!roundOrchestratorActive && roundMode === 'plan' ? { mode: 'plan' as const } : {}),
                incomplete: signal.aborted ? 'aborted' : 'error',
              }
              conversation.messages.push(partialMsg)
              this.deps.emit({ type: 'message_saved', conversationId: conversation.id, message: partialMsg })
            }
            throw err
          }
        }
        const msgMeta = {
          model: roundTarget.model,
          providerId: roundTarget.provider.id,
          ...(roundOrchPhase ? { orchestratorPhase: roundOrchPhase } : {}),
        }
        const msgMode: AgentMode = roundOrchestratorActive ? roundExecMode : roundMode
        if (signal.aborted) {
          if (result.text.trim() || result.reasoning?.trim()) {
            const partial = this.toAssistantMessage({ ...result, toolCalls: [] }, msgMode, roundWorkScene, 'aborted', msgMeta)
            conversation.messages.push(partial)
            this.deps.emit({ type: 'message_saved', conversationId: conversation.id, message: partial })
          }
          return 'aborted'
        }
        const trunc = truncationReason(result)
        if (trunc === 'stream_interrupted') {
          if (!result.text.trim() && !result.reasoning?.trim()) {
            throw new Error('The model response stream closed unexpectedly before sending a reply.')
          }
          const partial = this.toAssistantMessage({ ...result, toolCalls: [] }, msgMode, roundWorkScene, 'stream_interrupted', msgMeta)
          conversation.messages.push(partial)
          this.deps.emit({ type: 'message_saved', conversationId: conversation.id, message: partial })
          await this.deps.save(conversation)
          this.deps.emit({
            type: 'turn_end',
            conversationId: conversation.id,
            reason: 'truncated',
            truncation: 'stream_interrupted',
          })
          return 'truncated'
        }

        const terminalNoTools = !result.refusal && result.toolCalls.length === 0 && Object.keys(result.badArguments).length === 0
        const assistant = this.toAssistantMessage(result, msgMode, roundWorkScene, terminalNoTools && trunc ? trunc : undefined, msgMeta)
        conversation.messages.push(assistant)
        this.deps.emit({ type: 'message_saved', conversationId: conversation.id, message: assistant })

        if (result.refusal) {
          await this.deps.save(conversation)
          this.deps.emit({ type: 'error', conversationId: conversation.id, message: result.refusal })
          this.deps.emit({ type: 'turn_end', conversationId: conversation.id, reason: 'done' })
          return 'done'
        }
        if (terminalNoTools) {
          if (stopHookContinuations < 2 && !signal.aborted) {
            const hookSources = await this.activeHookSources(workspace, conversation)
            if (hookSources.length > 0) {
              const stopRes = await this.hookEngine.run({
                event: 'Stop',
                conversationId: conversation.id,
                workspace,
                signal,
                sources: hookSources,
              })
              this.emitHookNotices(conversation.id, stopRes.notices)
              if (stopRes.decision === 'block') {
                stopHookContinuations++
                const feedbackMsg: Message = {
                  role: 'user',
                  text: `[Hook Stop check failed — resolve before finishing]: ${stopRes.reason || 'Blocked by plugin hook.'}`,
                }
                conversation.messages.push(feedbackMsg)
                this.deps.emit({ type: 'message_saved', conversationId: conversation.id, message: feedbackMsg })
                await this.deps.save(conversation)
                continue
              }
            }
          }
          if (signal.aborted) return 'aborted'
          if (trunc !== 'token_limit' && (await this.flushMidTurnSteers(conversation))) {
            continue
          }
          if (conversation.plan && trunc !== 'token_limit' && roundMode !== 'plan') {
            const stats = getPlanStats(conversation.plan)
            if (stats.inProgress > 0 && stats.pending === 0 && !stats.hasFailure) {
              const completedPlan = {
                ...conversation.plan,
                steps: conversation.plan.steps.map((s) =>
                  s.status === 'in_progress' ? { ...s, status: 'done' as const } : s,
                ),
                updatedAt: Date.now(),
              }
              conversation.plan = completedPlan
              this.deps.emit({ type: 'plan_update', conversationId: conversation.id, plan: completedPlan })
            }
          }
          await this.deps.save(conversation)
          if (signal.aborted) return 'aborted'
          if (trunc === 'token_limit') {
            this.deps.emit({
              type: 'turn_end',
              conversationId: conversation.id,
              reason: 'truncated',
              truncation: 'token_limit',
            })
            return 'truncated'
          }
          this.deps.emit({ type: 'turn_end', conversationId: conversation.id, reason: 'done' })
          const latestAfterTurn = this.deps.settings.get()
          const latestMode = normalizeAgentMode(this.deps.forcedMode ?? latestAfterTurn.agentMode, 'manual')
          const useOrchForTitle =
            orchestratorEligible && wasOrchestratorActive && latestAfterTurn.orchestratorEnabled === true && latestMode !== 'plan'
          const titleTarget = useOrchForTitle ? executorTarget : plannerTarget
          const titleLaunched = this.maybeRefineTitle(
            conversation,
            titleTarget.provider,
            titleTarget.endpoint,
            result.text,
            titleTarget.model,
            plannerTarget.provider.managedBy === 'relaypulse' ? { provider: plannerTarget.provider, model: plannerTarget.model } : undefined,
          )
          titleLaunchPendingCrossModel =
            titleLaunched && (titleTarget.provider.id !== plannerTarget.provider.id || titleTarget.model !== plannerTarget.model)
          this.maybeAutoExtractMemory(conversation)
          return 'done'
        }

        const orchCtx = roundOrchestratorActive
          ? {
              phase,
              plannerModel: plannerTarget.model,
              executorModel: executorTarget.model,
              handoffCount,
              maxHandoffs: roundMaxHandoffs,
            }
          : undefined
        this.inToolExecution.add(conversation.id)
        let nextPhase: OrchestratorPhase | undefined
        let doomBreakNotice: string | undefined
        try {
          const toolRes = await this.runTools(
            conversation,
            result,
            workspace,
            signal,
            roundMode,
            turnIndex,
            turnCustomAgents,
            orchCtx,
            doomLoop,
          )
          nextPhase = toolRes.nextPhase
          doomBreakNotice = toolRes.doomBreakNotice
        } finally {
          this.inToolExecution.delete(conversation.id)
        }
        if (signal.aborted) return 'aborted'
        if (doomBreakNotice) {
          const pauseMsg: Message = {
            role: 'assistant',
            text: doomBreakNotice,
            toolCalls: [],
            workScene: roundWorkScene,
            model: roundTarget.model,
            providerId: roundTarget.provider.id,
          }
          conversation.messages.push(pauseMsg)
          this.deps.emit({ type: 'message_saved', conversationId: conversation.id, message: pauseMsg })
          await this.deps.save(conversation)
          this.deps.emit({ type: 'turn_end', conversationId: conversation.id, reason: 'done' })
          return 'done'
        }
        await this.flushMidTurnSteers(conversation)
        const postToolsSettings = this.deps.settings.get()
        const postToolsMode = normalizeAgentMode(this.deps.forcedMode ?? postToolsSettings.agentMode, 'manual')
        const stillOrchestrating =
          roundOrchestratorActive && postToolsSettings.orchestratorEnabled === true && postToolsMode !== 'plan'
        if (nextPhase && stillOrchestrating) {
          if (nextPhase === 'review') handoffCount += 1
          phase = nextPhase
          const activeTarget = phase === 'execute' ? executorTarget : plannerTarget
          this.deps.emit({
            type: 'orchestrator_phase',
            conversationId: conversation.id,
            phase,
            model: activeTarget.model,
            providerName: displayProviderName(activeTarget.provider),
            plannerModel: plannerTarget.model,
            executorModel: executorTarget.model,
            handoffCount,
          })
        }
        void this.deps.save(conversation).catch(() => undefined)
      }
      if (signal.aborted) return 'aborted'
      await this.deps.save(conversation)
      this.deps.emit({ type: 'turn_end', conversationId: conversation.id, reason: 'max_rounds' })
      return 'max_rounds'
    } finally {
      if (
        !titleLaunchPendingCrossModel &&
        this.deps.onBeforeModelCall &&
        plannerTarget.provider.managedBy === 'relaypulse' &&
        lastPreparedModelKey &&
        lastPreparedModelKey !== plannerKey
      ) {
        await this.deps.onBeforeModelCall(plannerTarget.provider, plannerTarget.model).catch(() => undefined)
      }
    }
  }

  private maybeAutoExtractMemory(conversation: Conversation): void {
    if (this.deps.unattended || this.deps.allowSubagents === false || !this.deps.memory) return
    const appSettings = this.deps.settings.get()
    if (appSettings.memoryEnabled === false || appSettings.autoExtractMemory === false) return
    if (this.memoryExtracting.has(conversation.id)) return
    const substantiveCount = conversation.messages.filter(
      (m) => (m.role === 'user' && !m.isSummary) || (m.role === 'assistant' && Boolean(m.text.trim())),
    ).length
    if (substantiveCount < 4) return
    const lastExtracted = this.memoryExtractAtCount.get(conversation.id) ?? 0
    if (substantiveCount - lastExtracted < 4) return

    this.memoryExtracting.add(conversation.id)
    this.memoryExtractAtCount.set(conversation.id, substantiveCount)
    const snapshot: Conversation = {
      ...conversation,
      messages: [...conversation.messages],
    }
    void this.deps.memory
      .extractFromConversation(this.deps.settings, snapshot, this.deps.onBeforeModelCall)
      .catch(() => undefined)
      .finally(() => {
        this.memoryExtracting.delete(conversation.id)
      })
  }

  private maybeRefineTitle(
    conversation: Conversation,
    provider: ProviderConfig,
    endpoint: ProviderEndpoint,
    assistantText: string,
    modelOverride?: string,
    restoreTarget?: { provider: ProviderConfig; model: string },
  ): boolean {
    if (!this.deps.enableAutoTitle || !this.deps.onAutoTitle || this.deps.unattended) return false
    if (conversation.titleSource === 'user' || conversation.titleSource === 'ai') return false
    const userTurns = conversation.messages.filter((m) => m.role === 'user' && !m.isSummary)
    if (userTurns.length !== 1) return false
    const firstUser = userTurns[0]
    if (!firstUser || firstUser.role !== 'user') return false
    const userPrompt = firstUser.text.trim()
    const replySnippet = assistantText.trim()
    if (!userPrompt && !replySnippet) return false

    const onAutoTitle = this.deps.onAutoTitle
    const convId = conversation.id
    const targetModel = modelOverride ?? provider.model
    void (async () => {
      try {
        await this.deps.onBeforeModelCall?.(provider, targetModel).catch(() => undefined)
        const summaryInput = [
          `User: ${userPrompt.slice(0, 600)}`,
          replySnippet ? `Assistant: ${replySnippet.slice(0, 400)}` : '',
        ]
          .filter(Boolean)
          .join('\n\n')
        const res = await chat(
          provider.protocol,
          endpoint,
          {
            model: targetModel,
            system:
              'Generate ONE concise sidebar title summarizing this conversation in the exact same language the user wrote (4-14 Chinese characters or 2-6 English words). Output ONLY plain text with no quotes, no markdown, no prefixes, and no trailing punctuation.',
            messages: [{ role: 'user', text: summaryInput }],
            tools: [],
            signal: AbortSignal.timeout(8_000),
            maxTokens: 48,
          },
          { onText: () => undefined },
        )
        const rawLine = res.text
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find(Boolean)
        if (!rawLine) return
        const clean = rawLine
          .replace(/^["'`《「『【\[\(]+|["'`》」』】\]\)]+$/g, '')
          .replace(/[。.!！?？:：;；]+$/g, '')
          .replace(/\s+/g, ' ')
          .trim()
        if (!clean || clean.length > 48) return
        if (this.running.has(convId)) return
        await onAutoTitle(convId, clean)
      } catch {
        /* ignore background title generation failures */
      } finally {
        if (
          restoreTarget &&
          restoreTarget.provider.managedBy === 'relaypulse' &&
          (restoreTarget.provider.id !== provider.id || restoreTarget.model !== targetModel)
        ) {
          await this.deps.onBeforeModelCall?.(restoreTarget.provider, restoreTarget.model).catch(() => undefined)
        }
      }
    })()
    return true
  }

  private toAssistantMessage(
    result: ChatResult,
    mode: AgentMode,
    workScene: WorkScene,
    incomplete?: 'token_limit' | 'stream_interrupted' | 'aborted',
    meta?: { model?: string; providerId?: string; orchestratorPhase?: OrchestratorPhase },
  ): Message {
    return {
      role: 'assistant',
      text: result.text,
      toolCalls: result.toolCalls,
      reasoning: result.reasoning,
      thinking: result.thinking,
      reasoningItems: result.reasoningItems,
      usage: result.usage,
      ...(result.telemetry ? { telemetry: result.telemetry } : {}),
      workScene,
      ...(meta?.model ? { model: meta.model } : {}),
      ...(meta?.providerId ? { providerId: meta.providerId } : {}),
      ...(meta?.orchestratorPhase ? { orchestratorPhase: meta.orchestratorPhase } : {}),
      ...(mode === 'plan' ? { mode: 'plan' as const } : {}),
      ...(incomplete ? { incomplete } : {}),
    }
  }

  private isDesktopControlAllowed(conversationId?: string): boolean {
    if (this.getSkydiveMode(conversationId)) return true
    const s = this.deps.settings.get()
    return s.desktopControlEnabled === true || s.computerUseMode === 'desktop' || !this.deps.browser
  }

  private shouldDeferMcpTools(totalMcpTools: number): boolean {
    const raw = this.deps.settings.get().mcpToolSearchThreshold
    if (raw === 0) return false
    const threshold =
      typeof raw === 'number' && Number.isFinite(raw) && raw > 0
        ? Math.floor(raw)
        : DEFAULT_MCP_TOOL_SEARCH_THRESHOLD
    return totalMcpTools > threshold
  }

  private activateMcpToolForConversation(conversationId: string, exposedName: string): void {
    let set = this.activatedMcpTools.get(conversationId)
    if (!set) {
      set = new Set()
      this.activatedMcpTools.set(conversationId, set)
    }
    set.add(exposedName)
  }

  private runMcpToolSearch(
    conversationId: string,
    input: Record<string, unknown>,
  ): { output: string; isError: boolean } {
    const allMcp = this.deps.mcp.tools()
    if (allMcp.length === 0) {
      return { output: 'No MCP tools are currently available.', isError: false }
    }
    const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : ''
    const serverFilter = typeof input.server === 'string' ? input.server.trim().toLowerCase() : ''
    const rawLimit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.floor(input.limit) : 10
    const limit = Math.max(1, Math.min(25, rawLimit))
    const terms = query ? query.split(/[\s,._/-]+/).filter((t) => t.length >= 2 || query.length < 2) : []

    const candidates = allMcp.filter(
      (m) =>
        !serverFilter ||
        m.serverName.toLowerCase().includes(serverFilter) ||
        m.serverId.toLowerCase() === serverFilter,
    )

    const scored = candidates.map((m) => {
      if (terms.length === 0) return { item: m, score: 1 }
      const nameL = m.tool.name.toLowerCase()
      const expL = m.exposedName.toLowerCase()
      const srvL = m.serverName.toLowerCase()
      const descL = m.tool.description.toLowerCase()
      let score = 0
      if (expL === query || nameL === query) score += 40
      for (const term of terms) {
        if (nameL.includes(term)) score += 12
        else if (srvL.includes(term)) score += 8
        else if (descL.includes(term)) score += 4
      }
      return { item: m, score }
    })

    const matched = (terms.length > 0 ? scored.filter((s) => s.score > 0) : scored)
      .sort((a, b) => b.score - a.score || a.item.exposedName.localeCompare(b.item.exposedName))
      .slice(0, limit)
      .map((s) => s.item)

    if (matched.length === 0) {
      const serverNames = [...new Set(allMcp.map((m) => m.serverName))].join(', ')
      return {
        output: `No MCP tools matched "${query}". Connected servers: ${serverNames}. Try broader keywords or omit \`query\` to browse.`,
        isError: false,
      }
    }

    for (const m of matched) {
      this.activateMcpToolForConversation(conversationId, m.exposedName)
    }

    const lines = [
      `Activated ${matched.length} MCP tool schema(s) (out of ${allMcp.length} total). You can now call them directly:`,
    ]
    for (const m of matched) {
      const props =
        m.tool.inputSchema && typeof m.tool.inputSchema.properties === 'object' && m.tool.inputSchema.properties
          ? Object.keys(m.tool.inputSchema.properties as Record<string, unknown>)
          : []
      const reqList = Array.isArray(m.tool.inputSchema?.required)
        ? (m.tool.inputSchema.required as unknown[]).map(String)
        : []
      const reqSet = new Set(reqList)
      const paramHint = props.length
        ? `(${props.map((p) => (reqSet.has(p) ? p : `${p}?`)).join(', ')})`
        : '()'
      lines.push(`- ${m.exposedName}${paramHint} [${m.serverName}]: ${m.tool.description || 'No description.'}`)
    }
    return { output: lines.join('\n'), isError: false }
  }

  private toolDefs(
    workspace: string | undefined,
    mode: AgentMode,
    orchestratorPhase?: OrchestratorPhase,
    conversationId?: string,
  ): ToolDef[] {
    const skydiveMode = this.getSkydiveMode(conversationId)
    const defs: ToolDef[] = []
    if (this.deps.allowSubagents !== false && !skydiveMode) defs.push(UPDATE_PLAN_TOOL)
    if (workspace) {
      if (mode === 'plan') {
        defs.push(...FILE_TOOLS.filter((t) => READ_ONLY_FILE_TOOLS.has(t.name)))
        if (this.deps.terminal) defs.push(BG_TOOLS[1]!)
        if (this.deps.preview) {
          const logsTool = PREVIEW_TOOLS.find((t) => t.name === 'preview_logs')
          if (logsTool) defs.push(logsTool)
        }
      } else {
        defs.push(...FILE_TOOLS, SHELL_TOOL)
        if (this.deps.terminal) defs.push(...BG_TOOLS)
        if (this.deps.preview) defs.push(...PREVIEW_TOOLS)
      }
    }
    if (this.deps.skills) defs.push(LOAD_SKILL_TOOL)
    if (this.deps.memory) {
      if (mode === 'plan') {
        defs.push(MEMORY_TOOLS.find((t) => t.name === 'search_memory')!)
      } else {
        defs.push(...MEMORY_TOOLS)
      }
    }
    if (this.deps.knowledge) defs.push(...KNOWLEDGE_TOOLS)
    if (this.deps.ideBridge && (workspace || this.deps.ideBridge.getStatus().clients.length > 0)) {
      defs.push(GET_IDE_DIAGNOSTICS_TOOL)
    }
    const cuEnabled = this.deps.settings.get().computerUseEnabled !== false || Boolean(skydiveMode)
    if (this.deps.browser) {
      if (mode === 'plan' || !cuEnabled) {
        defs.push(...BROWSER_TOOLS.filter((t) => t.name === 'browser_open' || t.name === 'browser_screenshot'))
      } else {
        defs.push(...BROWSER_TOOLS)
      }
    }
    if (this.deps.computer && cuEnabled && this.isDesktopControlAllowed(conversationId)) {
      if (skydiveMode === 'guide') {
        defs.push(...SKYDIVE_GUIDE_TOOLS)
      } else if (mode === 'plan') {
        defs.push(...COMPUTER_TOOLS.filter((t) => t.name === 'desktop_screenshot' || t.name === 'desktop_annotate'))
      } else {
        defs.push(...COMPUTER_TOOLS)
      }
    }
    if (this.deps.settings.get().webEnabled !== false) defs.push(...WEB_TOOLS)
    if (mode !== 'plan' && (workspace || this.deps.mcp.tools().length > 0)) defs.push(RUN_TOOL_SCRIPT_TOOL)
    if (this.deps.allowSubagents !== false) defs.push(RUN_SUBAGENT_TOOL)
    if (orchestratorPhase === 'plan' || orchestratorPhase === 'review') {
      defs.push(EXIT_PLAN_MODE_TOOL)
    } else if (orchestratorPhase === 'execute') {
      defs.push(REQUEST_PLAN_REVIEW_TOOL)
    }
    if ((this.deps.mcp.resources?.().length ?? 0) > 0) {
      defs.push(MCP_LIST_RESOURCES_TOOL, MCP_READ_RESOURCE_TOOL)
    }
    if (mode !== 'plan') {
      const allMcp = this.deps.mcp.tools()
      if (allMcp.length > 0 && this.shouldDeferMcpTools(allMcp.length)) {
        const byServer = new Map<string, number>()
        for (const m of allMcp) byServer.set(m.serverName, (byServer.get(m.serverName) ?? 0) + 1)
        const summary = [...byServer.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([name, cnt]) => `${name}: ${cnt}`)
          .join(', ')
        defs.push(buildMcpSearchToolsDef(summary))
        const activeSet = conversationId ? this.activatedMcpTools.get(conversationId) : undefined
        if (activeSet && activeSet.size > 0) {
          // Append lazily activated MCP tools strictly in insertion order so earlier tool definitions keep a stable cache prefix.
          const byExposed = new Map(allMcp.map((mcp) => [mcp.exposedName, mcp]))
          for (const exposedName of activeSet) {
            const mcp = byExposed.get(exposedName)
            if (mcp) {
              defs.push({
                name: mcp.exposedName,
                description: `${mcp.serverName}: ${mcp.tool.description}`,
                inputSchema: mcp.tool.inputSchema,
              })
            }
          }
        }
      } else {
        const sortedMcp = [...allMcp].sort((a, b) => a.exposedName.localeCompare(b.exposedName))
        for (const mcp of sortedMcp) {
          defs.push({ name: mcp.exposedName, description: `${mcp.serverName}: ${mcp.tool.description}`, inputSchema: mcp.tool.inputSchema })
        }
      }
    }
    if (this.deps.toolFilter) {
      return defs.filter(
        (d) =>
          ORCHESTRATOR_TOOL_NAMES.has(d.name) ||
          d.name === UPDATE_PLAN_TOOL_NAME ||
          d.name === 'mcp_search_tools' ||
          this.deps.toolFilter!(d.name),
      )
    }
    return defs
  }

  private isAllowedInPlanMode(name: string, orchestratorPhase?: OrchestratorPhase): boolean {
    if (name === UPDATE_PLAN_TOOL_NAME) return true
    if (name === 'exit_plan_mode' && (orchestratorPhase === 'plan' || orchestratorPhase === 'review')) {
      return true
    }
    return (
      READ_ONLY_FILE_TOOLS.has(name) ||
      READ_ONLY_WEB_TOOLS.has(name) ||
      name === 'load_skill' ||
      name === 'run_subagent' ||
      name === 'mcp_search_tools' ||
      name === 'read_background' ||
      name === 'preview_logs' ||
      name === 'search_memory' ||
      name === 'knowledge_search' ||
      name === 'get_ide_diagnostics' ||
      name === 'mcp_list_resources' ||
      name === 'mcp_read_resource' ||
      name === 'browser_open' ||
      name === 'browser_screenshot' ||
      name === 'desktop_screenshot' ||
      name === 'desktop_annotate'
    )
  }

  private isConcurrentReadOnly(
    call: ToolCall,
    mode: AgentMode,
    turnCustomAgents: ReadonlyMap<string, CustomAgentInfo>,
  ): boolean {
    if (call.name === UPDATE_PLAN_TOOL_NAME) return false
    if (ORCHESTRATOR_TOOL_NAMES.has(call.name)) return false
    if (this.deps.mcp.findTool(call.name)) return false
    if (
      call.name === 'load_skill' ||
      call.name === 'read_background' ||
      call.name === 'search_memory' ||
      call.name === 'knowledge_search' ||
      call.name === 'get_ide_diagnostics' ||
      call.name === 'mcp_list_resources' ||
      call.name === 'mcp_read_resource' ||
      call.name === 'mcp_search_tools'
    ) {
      return true
    }
    if (call.name === 'run_subagent') {
      if (mode === 'plan') return true
      if (call.input?.isolation === 'worktree') return true
      const rawAgent =
        typeof call.input?.agent === 'string'
          ? call.input.agent
          : typeof call.input?.subagent_type === 'string'
            ? call.input.subagent_type
            : ''
      if (rawAgent.trim()) {
        const custom = turnCustomAgents.get(rawAgent.trim().toLowerCase())
        if (custom) return custom.readOnly || custom.isolation === 'worktree'
      }
      return call.input?.role !== 'worker'
    }
    return READ_ONLY_FILE_TOOLS.has(call.name) || READ_ONLY_WEB_TOOLS.has(call.name)
  }

  private async executeReadOnly(
    conversation: Conversation,
    call: ToolCall,
    workspace: string | undefined,
    signal: AbortSignal,
    mode: AgentMode,
    turnIndex: number,
    turnCustomAgents: ReadonlyMap<string, CustomAgentInfo>,
  ): Promise<{ output: string; isError: boolean; images?: ImageAttachment[]; subagentUsage?: TokenUsage; subagentCalls?: number }> {
    if (
      this.deps.toolFilter &&
      call.name !== UPDATE_PLAN_TOOL_NAME &&
      call.name !== 'mcp_search_tools' &&
      !ORCHESTRATOR_TOOL_NAMES.has(call.name) &&
      !this.deps.toolFilter(call.name)
    ) {
      return { output: `Tool "${call.name}" is disabled for this custom subagent.`, isError: true }
    }
    if (call.name === 'mcp_search_tools') {
      return this.runMcpToolSearch(conversation.id, call.input ?? {})
    }
    if (READ_ONLY_WEB_TOOLS.has(call.name)) {
      if (this.deps.settings.get().webEnabled === false) {
        return { output: 'Built-in web tools are turned off in Settings.', isError: true }
      }
      return runWebTool(call.name, call.input, { signal })
    }
    if (call.name === 'read_background') {
      if (!this.deps.terminal) return { output: 'Terminal manager is unavailable.', isError: true }
      return runReadBackground(this.deps.terminal, call.input)
    }
    if (call.name === 'search_memory') {
      if (!this.deps.memory) return { output: 'Memory store is unavailable.', isError: true }
      return runMemoryTool(this.deps.memory, call.name, call.input, workspace, conversation.id)
    }
    if (call.name === 'knowledge_search') {
      if (!this.deps.knowledge) return { output: 'Knowledge base is unavailable.', isError: true }
      return runKnowledgeTool(this.deps.knowledge, call.input, workspace)
    }
    if (call.name === 'get_ide_diagnostics') {
      return runIdeDiagnosticsTool(this.deps.ideBridge, workspace, call.input ?? {})
    }
    if (call.name === 'mcp_list_resources') {
      const filter = typeof call.input.server === 'string' ? call.input.server.trim().toLowerCase() : ''
      const list = (this.deps.mcp.resources?.() ?? []).filter(
        (r) => !filter || r.serverName.toLowerCase().includes(filter) || r.serverId.toLowerCase() === filter,
      )
      if (list.length === 0) return { output: 'No matching MCP resources found.', isError: false }
      return {
        output: list
          .map(
            (r) =>
              `- [${r.serverName} · server_id="${r.serverId}"] ${r.name} (${r.uri})${r.mimeType ? ` · ${r.mimeType}` : ''}${r.description ? `\n  ${r.description}` : ''}`,
          )
          .join('\n'),
        isError: false,
      }
    }
    if (call.name === 'mcp_read_resource') {
      const serverId = typeof call.input.server_id === 'string' ? call.input.server_id.trim() : ''
      const uri = typeof call.input.uri === 'string' ? call.input.uri.trim() : ''
      if (!serverId || !uri) return { output: 'Both `server_id` and `uri` are required.', isError: true }
      try {
        const content = await raceWithSignal(this.deps.mcp.readResource(serverId, uri, signal), signal)
        return {
          output: content.text || (content.images?.length ? `[${content.images.length} image(s) from ${uri}]` : '(empty resource)'),
          isError: false,
          ...(content.images?.length ? { images: content.images } : {}),
        }
      } catch (err) {
        return { output: err instanceof Error ? err.message : String(err), isError: true }
      }
    }
    if (call.name === 'load_skill') {
      if (!this.deps.skills) return { output: 'Skills manager is unavailable.', isError: true }
      const file = typeof call.input.file === 'string' ? call.input.file : undefined
      return this.deps.skills.runLoadSkill(workspace, String(call.input.name ?? ''), file)
    }
    if (call.name === 'run_subagent') {
      return this.executeSubagent(conversation, call, workspace, signal, mode, turnIndex, turnCustomAgents)
    }
    const attachedFiles = attachedFilePaths(conversation)
    if (!workspace && call.name === 'read_file' && attachedFiles.length > 0) {
      return runReadTool(attachedFiles[0]!, call.name, call.input, { extraReadFiles: attachedFiles })
    }
    if (!workspace) {
      return { output: 'No workspace folder is set. Ask the user to pick one in Settings.', isError: true }
    }
    const extraReadDirs = this.deps.dataDir ? [toolSpillDir(this.deps.dataDir)] : undefined
    const extraReadFiles = attachedFiles
    return runReadTool(workspace, call.name, call.input, {
      ...(extraReadDirs ? { extraReadDirs } : {}),
      ...(extraReadFiles.length ? { extraReadFiles } : {}),
    })
  }

  private isWorkspaceTrustedForHooks(workspace: string | undefined, conversation?: Conversation): boolean {
    if (this.deps.trustAllWorkspaces) return true
    const check = (dir: string | undefined): boolean => {
      if (!dir?.trim()) return false
      if (typeof this.deps.settings.isWorkspaceTrusted === 'function') {
        return this.deps.settings.isWorkspaceTrusted(dir)
      }
      if (process.env.ATRIUM_TRUST_WORKSPACE === '1' || process.env.ATRIUM_TRUST_WORKSPACE === 'true') {
        return true
      }
      const list = this.deps.settings.get().trustedWorkspaces ?? []
      const norm = (p: string) => {
        const cleaned = p.trim().replace(/[\\/]+$/, '')
        return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned
      }
      const target = norm(dir)
      return list.some((entry) => norm(entry) === target)
    }
    if (check(workspace)) return true
    if (conversation?.worktreeBaseWorkspace && check(conversation.worktreeBaseWorkspace)) return true
    return false
  }

  private async activeHookSources(
    workspace: string | undefined,
    conversation?: Conversation,
  ): Promise<PluginHookSource[]> {
    if (this.deps.settings.get().enablePluginHooks !== true) return []
    const [pluginSources, wsSource] = await Promise.all([
      this.deps.plugins ? this.deps.plugins.activeHookSources() : Promise.resolve([]),
      loadWorkspaceHookSource(workspace),
    ])
    if (!wsSource) return pluginSources
    if (this.isWorkspaceTrustedForHooks(workspace, conversation)) {
      return [...pluginSources, wsSource]
    }
    if (conversation && !this.untrustedHookWarned.has(conversation.id)) {
      this.untrustedHookWarned.add(conversation.id)
      this.deps.emit({
        type: 'hook_event',
        conversationId: conversation.id,
        event: 'SessionStart',
        pluginName: 'Workspace Security',
        decision: 'warn',
        message:
          'Skipped project-local hooks because this workspace is not trusted yet. Trust this folder in the banner or run /trust (or pass --trust in CLI).',
      })
    }
    return pluginSources
  }

  private emitHookNotices(conversationId: string, notices: HookRunEventNotice[]): void {
    for (const n of notices) {
      if (n.decision === 'allow' && !n.message) continue
      this.deps.emit({
        type: 'hook_event',
        conversationId,
        event: n.event,
        pluginName: n.pluginName,
        ...(n.toolName ? { toolName: n.toolName } : {}),
        decision: n.decision,
        ...(n.message ? { message: n.message } : {}),
      })
    }
  }

  private async runWithToolHooks(
    conversation: Conversation,
    call: ToolCall,
    workspace: string | undefined,
    signal: AbortSignal,
    runner: () => Promise<{ output: string; isError: boolean; images?: ImageAttachment[]; subagentUsage?: TokenUsage; subagentCalls?: number }>,
  ): Promise<{ output: string; isError: boolean; images?: ImageAttachment[]; subagentUsage?: TokenUsage; subagentCalls?: number }> {
    const hookSources = await this.activeHookSources(workspace, conversation)
    if (hookSources.length === 0) return runner()

    const pre = await this.hookEngine.run({
      event: 'PreToolUse',
      conversationId: conversation.id,
      workspace,
      toolName: call.name,
      toolInput: call.input,
      signal,
      sources: hookSources,
    })
    this.emitHookNotices(conversation.id, pre.notices)
    if (pre.decision === 'block') {
      return { output: `Blocked by plugin hook: ${pre.reason || 'PreToolUse hook denied this action.'}`, isError: true }
    }

    const outcome = await runner()
    if (
      signal.aborted ||
      outcome.output === 'The user denied this action.' ||
      outcome.output === 'The user denied this desktop action.' ||
      outcome.output.includes('is disabled in Plan Mode')
    ) {
      return outcome
    }

    const post = await this.hookEngine.run({
      event: 'PostToolUse',
      conversationId: conversation.id,
      workspace,
      toolName: call.name,
      toolInput: call.input,
      toolOutput: outcome.output,
      isError: outcome.isError,
      signal,
      sources: hookSources,
    })
    this.emitHookNotices(conversation.id, post.notices)
    let nextOutput = outcome.output
    let nextError = outcome.isError
    if (post.additionalContext) {
      nextOutput = `${nextOutput}\n\n[Hook feedback]\n${post.additionalContext}`
    }
    if (post.decision === 'block') {
      nextError = true
      nextOutput = `${nextOutput}\n\n[Hook blocked post-check]: ${post.reason || 'PostToolUse hook reported an error.'}`
    }
    return {
      ...outcome,
      output: nextOutput,
      isError: nextError,
    }
  }

  private async runTools(
    conversation: Conversation,
    result: ChatResult,
    workspace: string | undefined,
    signal: AbortSignal,
    mode: AgentMode,
    turnIndex: number,
    turnCustomAgents: ReadonlyMap<string, CustomAgentInfo>,
    orchCtx?: {
      phase: OrchestratorPhase
      plannerModel: string
      executorModel: string
      handoffCount: number
      maxHandoffs: number
      pendingTransition?: { nextPhase: OrchestratorPhase }
    },
    doomLoop?: DoomLoopGuard,
  ): Promise<{ nextPhase?: OrchestratorPhase; doomBreakNotice?: string }> {
    const hitTokenLimit = truncationReason(result) === 'token_limit'
    const nameById = new Map(result.toolCalls.map((c) => [c.id, c.name]))
    let doomBreakNotice: string | undefined
    for (const [id, raw] of Object.entries(result.badArguments)) {
      const name = nameById.get(id) ?? 'unknown'
      const msg = hitTokenLimit
        ? `The tool arguments were truncated by the output token limit before valid JSON completed. Split large file writes or calls into smaller chunks. Raw prefix: ${raw}`
        : `The tool arguments were not valid JSON: ${raw}`
      await this.recordTool(conversation, id, name, msg, true)
    }
    const calls = result.toolCalls.filter((c) => !(c.id in result.badArguments))
    for (let i = 0; i < calls.length; ) {
      if (signal.aborted) return { nextPhase: orchCtx?.pendingTransition?.nextPhase, doomBreakNotice }
      if (this.isConcurrentReadOnly(calls[i]!, mode, turnCustomAgents)) {
        const batch: ToolCall[] = []
        while (i < calls.length && this.isConcurrentReadOnly(calls[i]!, mode, turnCustomAgents)) {
          batch.push(calls[i]!)
          i++
        }
        for (const call of batch) {
          this.deps.emit({ type: 'tool_call', conversationId: conversation.id, call })
          this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        }
        const outcomes = await Promise.all(
          batch.map((call) =>
            this.runWithToolHooks(conversation, call, workspace, signal, () =>
              this.executeReadOnly(conversation, call, workspace, signal, mode, turnIndex, turnCustomAgents),
            ),
          ),
        )
        for (let k = 0; k < batch.length; k++) {
          const call = batch[k]!
          const outcome = outcomes[k]!
          let outText = outcome.output
          if (doomLoop) {
            const dec = doomLoop.record(call.name, call.input, outcome.isError)
            if (dec.action === 'nudge') outText = `${outText}${dec.notice}`
            else if (dec.action === 'break') doomBreakNotice = dec.notice
          }
          await this.recordTool(
            conversation,
            call.id,
            call.name,
            outText,
            outcome.isError,
            outcome.images,
            outcome.subagentUsage,
            outcome.subagentCalls,
          )
        }
        if (doomBreakNotice) {
          // Record synthetic tool_result for any remaining unexecuted calls so wire history stays valid.
          while (i < calls.length) {
            const skipped = calls[i++]!
            await this.recordTool(conversation, skipped.id, skipped.name, 'Skipped: doom-loop breaker paused this turn.', true)
          }
          return { nextPhase: orchCtx?.pendingTransition?.nextPhase, doomBreakNotice }
        }
        continue
      }
      const call = calls[i++]!
      const nextCall = calls[i]
      const isChainableDesktop = (c: ToolCall | undefined): boolean =>
        Boolean(
          c &&
            (c.name === 'desktop_mouse' ||
              c.name === 'desktop_keyboard' ||
              c.name === 'desktop_batch' ||
              (c.name === 'desktop_window' && String(c.input.action ?? '') !== 'list')),
        )
      // When the model emits multiple consecutive desktop_* actions in one turn without explicit captureAfter,
      // skip redundant intermediate screenshots so actions chain fluidly and cached UI element refs stay intact.
      const elideCaptureAfter =
        isChainableDesktop(call) &&
        call.input.captureAfter === undefined &&
        Boolean(
          nextCall &&
            (isChainableDesktop(nextCall) || nextCall.name === 'desktop_screenshot' || nextCall.name === 'desktop_wait'),
        )
      const mcp = this.deps.mcp.findTool(call.name)
      this.deps.emit({ type: 'tool_call', conversationId: conversation.id, call, serverName: mcp?.serverName })
      const outcome = await this.runWithToolHooks(conversation, call, workspace, signal, () =>
        this.execute(
          conversation,
          call,
          workspace,
          mcp?.serverId,
          signal,
          mode,
          turnIndex,
          turnCustomAgents,
          orchCtx,
          elideCaptureAfter,
        ),
      )
      let outText = outcome.output
      if (doomLoop) {
        const dec = doomLoop.record(call.name, call.input, outcome.isError)
        if (dec.action === 'nudge') outText = `${outText}${dec.notice}`
        else if (dec.action === 'break') doomBreakNotice = dec.notice
      }
      await this.recordTool(
        conversation,
        call.id,
        call.name,
        outText,
        outcome.isError,
        outcome.images,
        outcome.subagentUsage,
        outcome.subagentCalls,
      )
      if (doomBreakNotice) {
        while (i < calls.length) {
          const skipped = calls[i++]!
          await this.recordTool(conversation, skipped.id, skipped.name, 'Skipped: doom-loop breaker paused this turn.', true)
        }
        return { nextPhase: orchCtx?.pendingTransition?.nextPhase, doomBreakNotice }
      }
    }
    return { nextPhase: orchCtx?.pendingTransition?.nextPhase, doomBreakNotice }
  }

  private async execute(
    conversation: Conversation,
    call: ToolCall,
    workspace: string | undefined,
    serverId: string | undefined,
    signal: AbortSignal,
    mode: AgentMode,
    turnIndex: number,
    turnCustomAgents: ReadonlyMap<string, CustomAgentInfo>,
    orchCtx?: {
      phase: OrchestratorPhase
      plannerModel: string
      executorModel: string
      handoffCount: number
      maxHandoffs: number
      pendingTransition?: { nextPhase: OrchestratorPhase }
    },
    elideCaptureAfter = false,
  ): Promise<{ output: string; isError: boolean; images?: ImageAttachment[]; subagentUsage?: TokenUsage; subagentCalls?: number }> {
    try {
      if (signal.aborted) return { output: 'Stopped.', isError: true }
      if (
        this.deps.toolFilter &&
        call.name !== UPDATE_PLAN_TOOL_NAME &&
        call.name !== 'mcp_search_tools' &&
        !ORCHESTRATOR_TOOL_NAMES.has(call.name) &&
        !this.deps.toolFilter(call.name)
      ) {
        return { output: `Tool "${call.name}" is disabled for this custom subagent.`, isError: true }
      }
      if (mode === 'plan' && !this.isAllowedInPlanMode(call.name, orchCtx?.phase)) {
        return {
          output: `Tool "${call.name}" is disabled in Plan Mode (read-only). Deliver the plan first and switch permission mode before making changes.`,
          isError: true,
        }
      }
      if (call.name === 'exit_plan_mode') {
        if (!orchCtx || (orchCtx.phase !== 'plan' && orchCtx.phase !== 'review')) {
          return { output: 'exit_plan_mode is only available during planning or review phases.', isError: true }
        }
        const plan = typeof call.input.plan === 'string' ? call.input.plan.trim() : ''
        if (!plan) {
          return { output: 'exit_plan_mode requires a non-empty `plan` string.', isError: true }
        }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        orchCtx.pendingTransition = { nextPhase: 'execute' }
        return {
          output: `Plan handed off to executor (${orchCtx.executorModel}). Proceeding to execution phase.`,
          isError: false,
        }
      }
      if (call.name === 'request_plan_review') {
        if (!orchCtx || orchCtx.phase !== 'execute') {
          return { output: 'request_plan_review is only available during the execution phase.', isError: true }
        }
        const reason = typeof call.input.reason === 'string' ? call.input.reason.trim() : ''
        const report = typeof call.input.report === 'string' ? call.input.report.trim() : ''
        if (!reason && !report) {
          return { output: 'request_plan_review requires `reason` and `report`.', isError: true }
        }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        if (orchCtx.handoffCount >= orchCtx.maxHandoffs) {
          return {
            output: `Maximum orchestrator plan-review handoffs (${orchCtx.maxHandoffs}) reached for this turn. Wrap up cleanly and report current progress and any remaining blockers to the user.`,
            isError: false,
          }
        }
        orchCtx.pendingTransition = { nextPhase: 'review' }
        return {
          output: `Handing back to planner (${orchCtx.plannerModel}) for [plan review].`,
          isError: false,
        }
      }
      if (call.name === UPDATE_PLAN_TOOL_NAME) {
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        const planId = conversation.plan?.id ?? `plan_${conversation.id}_${turnIndex}`
        const parsed = parsePlanInput(call.input ?? {}, Date.now(), planId)
        if (!parsed.ok) {
          return { output: parsed.error, isError: true }
        }
        if (parsed.plan) {
          conversation.plan = parsed.plan
          delete conversation.planClearedMessageCount
          delete conversation.planStopped
        } else {
          delete conversation.plan
          delete conversation.planStopped
          conversation.planClearedMessageCount = conversation.messages.length
        }
        await this.deps.save(conversation)
        this.deps.emit({ type: 'plan_update', conversationId: conversation.id, plan: parsed.plan })
        return { output: formatPlanToolOutput(parsed.plan), isError: false }
      }
      if (
        call.name === 'load_skill' ||
        call.name === 'run_subagent' ||
        call.name === 'mcp_search_tools' ||
        call.name === 'search_memory' ||
        call.name === 'knowledge_search' ||
        call.name === 'get_ide_diagnostics' ||
        call.name === 'mcp_list_resources' ||
        call.name === 'mcp_read_resource'
      ) {
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        return this.executeReadOnly(conversation, call, workspace, signal, mode, turnIndex, turnCustomAgents)
      }
      if (call.name === 'run_tool_script') {
        const code = typeof call.input.code === 'string' ? call.input.code : ''
        const timeoutMs =
          typeof call.input.timeout_ms === 'number' && Number.isFinite(call.input.timeout_ms)
            ? call.input.timeout_ms
            : undefined
        const approval = await this.ask(
          conversation,
          call,
          undefined,
          signal,
          mode,
          code,
          workspace,
          typeof call.input.description === 'string' && call.input.description.trim()
            ? `Run tool script: ${call.input.description.trim()}`
            : undefined,
        )
        if (!approval.allowed) return { output: formatDeniedOutput(approval.feedback), isError: true }
        this.deps.emit({
          type: 'tool_status',
          conversationId: conversation.id,
          toolCallId: call.id,
          status: 'running',
          output: 'Executing PTC script…',
        })
        let ptcSeq = 0
        return executePtcScript({
          code,
          readOnly: mode === 'plan',
          timeoutMs,
          signal,
          onStep: (stepSummary, stepCount) => {
            this.deps.emit({
              type: 'tool_status',
              conversationId: conversation.id,
              toolCallId: call.id,
              status: 'running',
              output: `PTC running · step ${stepCount}: ${stepSummary}`,
            })
          },
          invokeTool: async (innerName, innerArgs) => {
            if (
              innerName === 'run_tool_script' ||
              innerName === 'run_subagent' ||
              innerName === 'exit_plan_mode' ||
              innerName === 'request_plan_review'
            ) {
              return { output: `Tool "${innerName}" cannot be nested inside run_tool_script.`, isError: true }
            }
            const innerCall: ToolCall = {
              id: `${call.id}_ptc_${++ptcSeq}`,
              name: innerName,
              input: innerArgs,
            }
            const innerMcp = this.deps.mcp.findTool(innerName)
            const res = await this.runWithToolHooks(conversation, innerCall, workspace, signal, () =>
              this.execute(conversation, innerCall, workspace, innerMcp?.serverId, signal, mode, turnIndex, turnCustomAgents),
            )
            return { output: res.output, isError: res.isError }
          },
        })
      }
      const checkpointConvId = this.deps.checkpointConversationId ?? conversation.id
      if (call.name === 'read_background') {
        if (!this.deps.terminal) return { output: 'Terminal manager is unavailable.', isError: true }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        return runReadBackground(this.deps.terminal, call.input)
      }
      if (call.name === 'stop_background') {
        if (!this.deps.terminal) return { output: 'Terminal manager is unavailable.', isError: true }
        const approval = await this.ask(conversation, call, serverId, signal, mode, undefined, workspace)
        if (!approval.allowed) return { output: formatDeniedOutput(approval.feedback), isError: true }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        return runStopBackground(this.deps.terminal, call.input)
      }
      if (!workspace && (FILE_TOOLS.some((t) => t.name === call.name) || call.name === 'run_command' || call.name === 'start_background' || PREVIEW_TOOLS.some((t) => t.name === call.name))) {
        return { output: 'No workspace folder is set. Ask the user to pick one in Settings.', isError: true }
      }
      if (call.name === 'preview_logs') {
        if (!this.deps.preview) return { output: 'Preview server manager is unavailable.', isError: true }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        const browserConvId = this.deps.checkpointConversationId ?? conversation.id
        return runPreviewTool(this.deps.preview, this.deps.browser, call.name, call.input, {
          workspace: workspace!,
          conversationId: browserConvId,
          signal,
        })
      }
      if (call.name === 'preview_stop') {
        if (!this.deps.preview) return { output: 'Preview server manager is unavailable.', isError: true }
        const approval = await this.ask(conversation, call, serverId, signal, mode, undefined, workspace)
        if (!approval.allowed) return { output: formatDeniedOutput(approval.feedback), isError: true }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        const browserConvId = this.deps.checkpointConversationId ?? conversation.id
        return runPreviewTool(this.deps.preview, this.deps.browser, call.name, call.input, {
          workspace: workspace!,
          conversationId: browserConvId,
          signal,
        })
      }
      if (call.name === 'preview_start') {
        if (!this.deps.preview) return { output: 'Preview server manager is unavailable.', isError: true }
        const cmdDecision = await evaluateCommandPolicy(workspace!, String(call.input.command ?? ''))
        if (!cmdDecision.allowed) {
          return { output: cmdDecision.reason ?? 'Blocked by project command security policy.', isError: true }
        }
        const approval = await this.ask(conversation, call, serverId, signal, mode, undefined, workspace)
        if (!approval.allowed) return { output: formatDeniedOutput(approval.feedback), isError: true }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        const browserConvId = this.deps.checkpointConversationId ?? conversation.id
        return runPreviewTool(this.deps.preview, this.deps.browser, call.name, call.input, {
          workspace: workspace!,
          conversationId: browserConvId,
          signal,
        })
      }
      if (call.name === 'edit_file') {
        const prepared = await prepareEdit(workspace!, call.input)
        const approval = await this.ask(conversation, call, serverId, signal, mode, prepared.diff, workspace)
        if (!approval.allowed) return { output: formatDeniedOutput(approval.feedback), isError: true }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        const before = await snapshotExistingFile(workspace!, prepared.path)
        await writeApproved(workspace!, prepared.path, prepared.nextContent)
        await this.deps.checkpoints?.record(checkpointConvId, [before])
        await this.deps.checkpoints?.recordTurn(checkpointConvId, turnIndex, [before])
        const matchNote =
          prepared.matchMode === 'indent_tolerant'
            ? ', indent-tolerant match'
            : prepared.matchMode === 'trailing_ws'
              ? ', whitespace-tolerant match'
              : ''
        return {
          output: `Edited ${prepared.path} (${prepared.replacements} replacement${prepared.replacements === 1 ? '' : 's'}${matchNote}).`,
          isError: false,
        }
      }
      if (call.name === 'write_file') {
        const path = String(call.input.path ?? '')
        const content = String(call.input.content ?? '')
        const diffOrContent = await prepareWriteDiff(workspace!, path, content)
        const approval = await this.ask(conversation, call, serverId, signal, mode, diffOrContent, workspace)
        if (!approval.allowed) return { output: formatDeniedOutput(approval.feedback), isError: true }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        const before = await snapshotExistingFile(workspace!, path)
        await writeApproved(workspace!, path, content)
        await this.deps.checkpoints?.record(checkpointConvId, [before])
        await this.deps.checkpoints?.recordTurn(checkpointConvId, turnIndex, [before])
        return { output: `Wrote ${path}.`, isError: false }
      }
      if (call.name === 'apply_patch') {
        const prepared = await preparePatch(workspace!, call.input)
        const approval = await this.ask(conversation, call, serverId, signal, mode, prepared.diff, workspace, prepared.summary)
        if (!approval.allowed) return { output: formatDeniedOutput(approval.feedback), isError: true }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        await applyPreparedPatch(prepared)
        const snaps = prepared.files.map((f) => ({
          path: f.path,
          fromPath: f.fromPath,
          beforeExists: f.beforeExists,
          beforeContent: f.beforeContent,
        }))
        await this.deps.checkpoints?.record(checkpointConvId, snaps)
        await this.deps.checkpoints?.recordTurn(checkpointConvId, turnIndex, snaps)
        const summaryLines = prepared.files.map((f) => `${f.status}: ${f.fromPath ? `${f.fromPath} -> ${f.path}` : f.path}`)
        return { output: `Applied patch to ${prepared.files.length} file(s):\n${summaryLines.join('\n')}`, isError: false }
      }
      if (READ_ONLY_WEB_TOOLS.has(call.name)) {
        if (this.deps.settings.get().webEnabled === false) {
          return { output: 'Built-in web tools are turned off in Settings.', isError: true }
        }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        return runWebTool(call.name, call.input, { signal })
      }
      if (call.name === 'run_command' || call.name === 'start_background') {
        const rawCmd = String(call.input.command ?? '')
        const cmdDecision = await evaluateCommandPolicy(workspace!, rawCmd)
        if (!cmdDecision.allowed) {
          return { output: cmdDecision.reason ?? 'Blocked by project command security policy.', isError: true }
        }
        const s = this.deps.settings.get()
        if (this.deps.computer && s.computerUseEnabled !== false && this.isDesktopControlAllowed(conversation.id)) {
          const hijackReason = await detectPhysicalMouseShellHijack(rawCmd, workspace)
          if (hijackReason) {
            return {
              output:
                `Blocked physical-mouse shell automation (${hijackReason}) because Global OS Desktop Computer Use is active. ` +
                'Do NOT hijack the user’s physical mouse via shell/PowerShell/Python scripts — use Atrium’s built-in `desktop_screenshot`, `desktop_mouse`, `desktop_keyboard`, `desktop_window`, and `desktop_wait` tools so Atrium’s dedicated virtual desktop cursor is used.',
              isError: true,
            }
          }
        }
      }
      if (call.name === 'run_command' || call.name === 'start_background' || serverId) {
        const approval = await this.ask(conversation, call, serverId, signal, mode, undefined, workspace)
        if (!approval.allowed) return { output: formatDeniedOutput(approval.feedback), isError: true }
      }
      this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
      if (call.name === 'start_background') {
        if (!this.deps.terminal) return { output: 'Terminal manager is unavailable.', isError: true }
        return runStartBackground(this.deps.terminal, workspace!, call.input, signal)
      }
      if (call.name === 'run_command') {
        const seconds = Number(call.input.timeoutSeconds ?? 120)
        const s = this.deps.settings.get()
        const policy = await inspectWorkspacePolicy(workspace!)
        const effSandbox = resolveEffectiveSandbox(s.shellSandbox, s.sandboxAllowNetwork, policy)
        return runCommand(
          workspace!,
          String(call.input.command ?? ''),
          Number.isFinite(seconds) ? seconds : 120,
          signal,
          (liveOutput) =>
            this.deps.emit({
              type: 'tool_status',
              conversationId: conversation.id,
              toolCallId: call.id,
              status: 'running',
              output: liveOutput,
            }),
          {
            sandboxMode: effSandbox.sandboxMode,
            allowNetwork: effSandbox.allowNetwork,
            allowedDomains: effSandbox.allowedDomains,
            dataDir: this.deps.dataDir,
          },
        )
      }
      if (call.name === 'save_memory' || call.name === 'delete_memory') {
        if (!this.deps.memory) return { output: 'Memory store is unavailable.', isError: true }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        return runMemoryTool(this.deps.memory, call.name, call.input, workspace, conversation.id)
      }
      if (BROWSER_TOOLS.some((t) => t.name === call.name)) {
        if (!this.deps.browser) return { output: 'Built-in browser engine is unavailable.', isError: true }
        if (
          call.name === 'browser_click' ||
          call.name === 'browser_mouse' ||
          call.name === 'browser_type' ||
          call.name === 'browser_key' ||
          call.name === 'browser_scroll' ||
          call.name === 'browser_eval'
        ) {
          const approval = await this.ask(conversation, call, undefined, signal, mode, undefined, workspace)
          if (!approval.allowed) return { output: formatDeniedOutput(approval.feedback), isError: true }
        }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        const browserConvId = this.deps.checkpointConversationId ?? conversation.id
        const res = await raceWithSignal(
          runBrowserTool(this.deps.browser, call.name, call.input, { conversationId: browserConvId }),
          signal,
        )
        return { output: res.output, isError: res.isError, images: res.images }
      }
      if (COMPUTER_TOOLS.some((t) => t.name === call.name)) {
        const skydiveMode = this.getSkydiveMode(conversation.id)
        if (!this.deps.computer || (this.deps.settings.get().computerUseEnabled === false && !skydiveMode)) {
          return { output: 'Desktop Computer Use is disabled or unavailable.', isError: true }
        }
        if (!this.isDesktopControlAllowed(conversation.id)) {
          return {
            output:
              'Direct OS desktop control is currently off because Computer Use prioritizes the built-in browser. Use `browser_*` tools in the built-in browser instead, or ask the user to enable Direct OS Desktop Control.',
            isError: true,
          }
        }
        if (skydiveMode === 'guide' && !SKYDIVE_GUIDE_TOOL_NAMES.has(call.name)) {
          return {
            output:
              'Live Guide Mode is read-only: only `desktop_screenshot`, `desktop_annotate`, and `desktop_wait` are permitted. Draw visual highlights for the user instead of clicking or typing.',
            isError: true,
          }
        }
        const desktopRisk = assessDesktopActionRisk(
          call.name,
          call.input,
          this.lastDesktopSnapshots.get(conversation.id),
        )
        const skipApproval =
          desktopRisk.level !== 'high' &&
          (call.name === 'desktop_annotate' ||
            (skydiveMode === 'guide' && SKYDIVE_GUIDE_TOOL_NAMES.has(call.name)) ||
            (skydiveMode === 'collaborate' && desktopRisk.level === 'safe'))
        if (!skipApproval) {
          const riskSummary =
            desktopRisk.level === 'high' && desktopRisk.reason
              ? `⚠️ High-risk desktop action: ${desktopRisk.reason} — ${describeComputerAction(call.name, call.input)}`
              : undefined
          const approval = await this.ask(
            conversation,
            call,
            undefined,
            signal,
            mode,
            undefined,
            workspace,
            riskSummary,
            desktopRisk.level === 'high',
          )
          if (!approval.allowed) {
            return { output: formatDeniedOutput(approval.feedback, 'The user denied this desktop action.'), isError: true }
          }
        }
        if (signal.aborted) return { output: 'Stopped.', isError: true }
        this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'running' })
        // Fire-and-forget HUD/label update: computer.ts serializes HUD visibility via monotonic hudSeq,
        // avoiding a blocking IPC + JS round-trip before every single desktop action.
        void this.deps.computer
          .setHud({ active: true, label: describeComputerAction(call.name, call.input) })
          .catch(() => undefined)
        if (signal.aborted) return { output: 'Stopped.', isError: true }
        const effectiveInput: Record<string, unknown> =
          call.name === 'desktop_screenshot' && call.input.som === undefined
            ? { ...call.input, som: this.deps.settings.get().skydiveSomOverlay !== false }
            : elideCaptureAfter && call.input.captureAfter === undefined
              ? { ...call.input, captureAfter: false }
              : call.input
        const toolTimeoutMs = call.name === 'desktop_batch' ? 45_000 : 25_000
        const toolTimeoutAc = new AbortController()
        const toolTimer = setTimeout(() => toolTimeoutAc.abort(), toolTimeoutMs)
        toolTimer.unref?.()
        let res: Awaited<ReturnType<typeof runComputerTool>>
        try {
          res = await raceWithSignal(
            runComputerTool(this.deps.computer, call.name, effectiveInput),
            AbortSignal.any([signal, toolTimeoutAc.signal]),
          )
        } catch (toolErr) {
          if (!signal.aborted && toolTimeoutAc.signal.aborted) {
            void this.deps.computer.abort?.().catch(() => undefined)
            return {
              output: `Desktop action "${call.name}" timed out after ${Math.round(toolTimeoutMs / 1000)}s.`,
              isError: true,
            }
          }
          throw toolErr
        } finally {
          clearTimeout(toolTimer)
        }
        if (res.snapshot) {
          const prevSnap = this.lastDesktopSnapshots.get(conversation.id)
          const strippedSnap = stripSnapshotScreenshot(res.snapshot)
          if (!res.snapshot.screenshotDataUrl && !res.snapshot.elements?.length && prevSnap?.elements?.length) {
            this.lastDesktopSnapshots.set(conversation.id, { ...strippedSnap, elements: prevSnap.elements })
          } else {
            this.lastDesktopSnapshots.set(conversation.id, strippedSnap)
          }
        }
        return { output: res.output, isError: res.isError, images: res.images }
      }
      if (FILE_TOOLS.some((t) => t.name === call.name)) {
        const extraReadDirs = this.deps.dataDir ? [toolSpillDir(this.deps.dataDir)] : undefined
        const extraReadFiles = attachedFilePaths(conversation)
        const readWorkspace = workspace ?? (call.name === 'read_file' ? extraReadFiles[0] : undefined)
        if (!readWorkspace) return { output: 'No workspace folder is set. Ask the user to pick one in Settings.', isError: true }
        return runReadTool(readWorkspace, call.name, call.input, {
          ...(extraReadDirs ? { extraReadDirs } : {}),
          ...(extraReadFiles.length ? { extraReadFiles } : {}),
        })
      }
      if (serverId) {
        this.activateMcpToolForConversation(conversation.id, call.name)
        return raceWithSignal(this.deps.mcp.callTool(call.name, call.input, signal), signal)
      }
      return { output: `Unknown tool "${call.name}".`, isError: true }
    } catch (err) {
      if (signal.aborted) return { output: 'Stopped.', isError: true }
      return { output: err instanceof Error ? err.message : String(err), isError: true }
    }
  }

  private isUltracodeActive(): boolean {
    return this.deps.settings.get().ultracode === true && this.deps.allowSubagents !== false
  }

  private resolveCustomAgentModelTarget(
    modelSpec: string,
    baseProvider: ProviderConfig | undefined,
    baseModel: string,
  ): { provider: ProviderConfig; model: string; isFast?: boolean } | null {
    const clean = modelSpec.trim()
    const lower = clean.toLowerCase()
    if (!clean || lower === 'inherit') return null
    const providers = this.safeListProviders()
    const usable = providers.filter(
      (p) => p.hasKey || isLocalProviderUrl(p.baseUrl) || p.id === baseProvider?.id,
    )
    if ((lower === 'haiku' || lower === 'fast') && baseProvider) {
      const exec = resolveOrchestratorExecutor(usable, { ...baseProvider, model: baseModel }, this.deps.settings.get())
      return { provider: exec.provider, model: exec.model, isFast: true }
    }
    const ordered = baseProvider
      ? [baseProvider, ...usable.filter((p) => p.id !== baseProvider.id)]
      : usable
    for (const p of ordered) {
      const list = p.models?.length ? p.models : [p.model]
      const exact = list.find((m) => m.toLowerCase() === lower)
      if (exact) return { provider: p, model: exact }
    }
    for (const p of ordered) {
      const list = p.models?.length ? p.models : [p.model]
      const partial = list.find((m) => m.toLowerCase().includes(lower))
      if (partial) return { provider: p, model: partial }
    }
    if (baseProvider && lower !== 'sonnet' && lower !== 'opus') {
      return { provider: baseProvider, model: clean }
    }
    return null
  }

  private async executeSubagent(
    parentConversation: Conversation,
    parentCall: ToolCall,
    workspace: string | undefined,
    signal: AbortSignal,
    parentMode: AgentMode,
    turnIndex: number,
    turnCustomAgents: ReadonlyMap<string, CustomAgentInfo>,
  ): Promise<{ output: string; isError: boolean; subagentUsage?: TokenUsage; subagentCalls?: number }> {
    if (this.deps.allowSubagents === false) {
      return { output: 'Nested subagent calls are disabled.', isError: true }
    }
    const ultracode = this.isUltracodeActive()
    const parsed = parseSubagentInput(parentCall.input, parentMode, { ultracode })
    const { task } = parsed
    if (!task) return { output: 'Subagent `task` is required.', isError: true }
    if (signal.aborted) return { output: 'Stopped.', isError: true }

    const customDetail =
      parsed.agent && this.deps.customAgents
        ? await this.deps.customAgents.get(parsed.agent, workspace)
        : null
    if (parsed.agent && (!customDetail || !customDetail.enabled)) {
      const available = [...turnCustomAgents.keys()]
      return {
        output: available.length
          ? `Unknown or disabled custom subagent "${parsed.agent}". Available subagents: ${available.join(', ')}.`
          : `Unknown custom subagent "${parsed.agent}".`,
        isError: true,
      }
    }

    const effectiveIsolation: 'worktree' | undefined =
      parentMode !== 'plan' && (parsed.isolation === 'worktree' || customDetail?.isolation === 'worktree')
        ? 'worktree'
        : undefined
    const role: SubagentRole =
      parentMode === 'plan' || customDetail?.readOnly
        ? 'explorer'
        : customDetail && !customDetail.readOnly && parentCall.input?.role === undefined
          ? 'worker'
          : effectiveIsolation === 'worktree' && parentCall.input?.role === undefined
            ? 'worker'
            : parsed.role
    const cap = ultracode ? 30 : 25
    const maxRounds = Math.max(
      1,
      Math.min(cap, parsed.explicitMaxRounds ?? customDetail?.maxRounds ?? parsed.maxRounds),
    )

    const steps: string[] = []
    const activeSteps = new Map<string, string>()
    let stoppedEarly: string | undefined
    let childError: string | undefined
    const agentLabel = customDetail?.name
    const emitProgress = () =>
      this.deps.emit({
        type: 'tool_status',
        conversationId: parentConversation.id,
        toolCallId: parentCall.id,
        status: 'running',
        output: buildSubagentProgressText(role, steps, [...activeSteps.values()].pop(), agentLabel),
      })

    emitProgress()

    let subWorkspace = workspace
    let createdWt: { worktreePath: string; branch: string; baseBranch?: string; baseWorkspace: string } | null = null
    if (effectiveIsolation === 'worktree' && workspace && this.deps.dataDir && role === 'worker') {
      const quickGit = await getGitQuickStatus(workspace).catch(() => ({ isRepo: false, dirtyCount: 0 }))
      if (quickGit.isRepo) {
        const subWtId = `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
        createdWt = await createGitWorktree(workspace, this.deps.dataDir, subWtId, undefined, {
          copyEnv: this.deps.settings.get().copyEnvOnWorktree !== false,
        })
        subWorkspace = createdWt.worktreePath
      }
    }

    const subParentTarget = this.resolveTargetForConversation(parentConversation)
    const subBaseProvider = subParentTarget?.provider ?? this.deps.settings.activeProvider()
    const subBaseModel = subParentTarget?.model ?? subBaseProvider?.model ?? ''
    const isForked = Boolean(parsed.fork)
    const parentSnapshot = isForked ? this.sessionPromptSnapshots.get(parentConversation.id) : undefined
    const forkedMessages = isForked ? trimMessagesToCompleteBoundary(parentConversation.messages) : []
    const safeCallId = parentCall.id.replace(/[^a-zA-Z0-9._-]+/g, '_')
    const childConv: Conversation = {
      id: `${parentConversation.id}__sub__${safeCallId}`,
      title: `Subagent (${agentLabel ?? role}${isForked ? ' · forked' : ''})`,
      workspace: subWorkspace,
      providerId: subBaseProvider?.id ?? parentConversation.providerId,
      ...(subBaseModel ? { model: subBaseModel } : {}),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: forkedMessages,
    }
    const subAppSettings = this.deps.settings.get()
    const subBaseMode = normalizeAgentMode(this.deps.forcedMode ?? subAppSettings.agentMode, 'manual')
    const customModelTarget =
      customDetail?.model
        ? this.resolveCustomAgentModelTarget(customDetail.model, subBaseProvider, subBaseModel)
        : null
    const routeSubagentToExecutor =
      !customModelTarget &&
      subAppSettings.orchestratorEnabled === true &&
      subBaseMode !== 'plan' &&
      subAppSettings.orchestratorSubagentsUseExecutor !== false &&
      Boolean(subBaseProvider)
    const subExecChoice =
      routeSubagentToExecutor && subBaseProvider
        ? resolveOrchestratorExecutor(
            this.safeListProviders(),
            { ...subBaseProvider, model: subBaseModel },
            subAppSettings,
          )
        : null

    const toolFilter =
      customDetail && (customDetail.tools?.length || customDetail.disallowedTools?.length)
        ? (toolName: string) => isToolAllowedForCustomAgent(toolName, customDetail)
        : undefined

    const childLoop = new AgentLoop({
      ...this.deps,
      allowSubagents: false,
      enableAutoTitle: false,
      onAutoTitle: undefined,
      ...(toolFilter ? { toolFilter } : {}),
      forcedMode: role === 'explorer' ? 'plan' : parentMode,
      ...(customModelTarget
        ? {
            forcedProviderId: customModelTarget.provider.id,
            forcedModel: customModelTarget.model,
            ...(customModelTarget.isFast ? { forcedEffort: executorEffortFor(subAppSettings.reasoningEffort) } : {}),
          }
        : subExecChoice
          ? {
              forcedProviderId: subExecChoice.provider.id,
              forcedModel: subExecChoice.model,
              forcedEffort: executorEffortFor(subAppSettings.reasoningEffort),
            }
          : subBaseProvider
            ? {
                forcedProviderId: subBaseProvider.id,
                forcedModel: subBaseModel,
              }
            : {}),
      checkpointConversationId: createdWt ? childConv.id : (this.deps.checkpointConversationId ?? parentConversation.id),
      checkpointTurnIndex: createdWt ? 0 : turnIndex,
      maxRounds,
      sharedApprovals: this.approvals,
      sharedSessionAllows: this.sessionAllows,
      ...(isForked && parentSnapshot ? { inheritedPromptSnapshot: parentSnapshot } : {}),
      ...(isForked ? { inheritedCacheKey: parentConversation.id } : {}),
      emit: (ev) => {
        if (ev.type === 'tool_call') {
          activeSteps.set(ev.call.id, formatSubagentStep(ev.call.name, ev.call.input))
          emitProgress()
        } else if (ev.type === 'tool_status' && (ev.status === 'done' || ev.status === 'error' || ev.status === 'denied')) {
          const done = activeSteps.get(ev.toolCallId)
          if (done) {
            steps.push(done)
            activeSteps.delete(ev.toolCallId)
          }
          emitProgress()
        } else if (ev.type === 'approval') {
          this.deps.emit({ ...ev, request: { ...ev.request, conversationId: parentConversation.id } })
        } else if (ev.type === 'error') {
          childError = ev.message
        } else if (ev.type === 'turn_end' && ev.reason !== 'done') {
          stoppedEarly = ev.reason === 'max_rounds' ? `Reached step limit (${maxRounds}).` : `Subagent ended (${ev.reason}).`
        }
      },
      save: async () => undefined,
      systemPrompt: isForked
        ? (ws, notes, opts) => this.deps.systemPrompt(ws, notes, { ...opts, mode: parentMode })
        : (ws, notes, opts) =>
            buildSubagentPrompt(
              this.deps.systemPrompt(ws, notes, opts),
              role,
              customDetail ? { name: customDetail.name, instructions: customDetail.instructions } : undefined,
            ),
    })

    const childTaskPrompt = isForked
      ? buildForkSubagentTaskPrompt(
          role,
          task,
          customDetail ? { name: customDetail.name, instructions: customDetail.instructions } : undefined,
        )
      : task

    let preservedWorktree: { path: string; branch: string; changedFiles: number } | undefined
    let worktreeCleaned = false
    // Track index before childLoop.run so forked parent history is never double-counted in subagent usage.
    const childStartIndex = childConv.messages.length
    const onAbort = () => childLoop.stop(childConv.id)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      await childLoop.run(childConv, childTaskPrompt)
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (createdWt) {
        const wtChanges = await getGitChanges(createdWt.worktreePath, createdWt.baseBranch).catch(() => [])
        if (wtChanges.length === 0) {
          await removeGitWorktree(createdWt.baseWorkspace, createdWt.worktreePath, createdWt.branch).catch(() => undefined)
          worktreeCleaned = true
        } else {
          preservedWorktree = {
            path: createdWt.worktreePath,
            branch: createdWt.branch,
            changedFiles: wtChanges.length,
          }
        }
      }
    }

    const subAgg = aggregateUsageRange(childConv.messages, childStartIndex, childConv.messages.length - 1)
    const subMeta =
      subAgg && (subAgg.inputTokens > 0 || subAgg.outputTokens > 0)
        ? {
            subagentUsage: {
              inputTokens: subAgg.inputTokens,
              outputTokens: subAgg.outputTokens,
              ...(subAgg.cacheReadTokens > 0 ? { cacheReadTokens: subAgg.cacheReadTokens } : {}),
              ...(subAgg.cacheWriteTokens > 0 ? { cacheWriteTokens: subAgg.cacheWriteTokens } : {}),
            },
            subagentCalls: Math.max(1, subAgg.modelCalls + subAgg.subagentCalls),
          }
        : {}

    if (signal.aborted) return { output: 'Stopped.', isError: true, ...subMeta }
    let summary = ''
    for (let i = childConv.messages.length - 1; i >= childStartIndex; i--) {
      const m = childConv.messages[i]
      if (m?.role === 'assistant' && m.text.trim()) {
        summary = m.text
        break
      }
    }
    if (childError && !summary) return { output: childError, isError: true, ...subMeta }
    return {
      output: formatSubagentReport(role, steps, summary, stoppedEarly ?? childError, {
        ...(agentLabel ? { agentName: agentLabel } : {}),
        ...(isForked ? { forked: true } : {}),
        ...(preservedWorktree ? { worktree: preservedWorktree } : {}),
        ...(worktreeCleaned ? { worktreeCleaned: true } : {}),
      }),
      isError: false,
      ...subMeta,
    }
  }

  private isAutoApprovedByMode(mode: AgentMode, kind: ApprovalKind, call: ToolCall): boolean {
    if (mode === 'bypass') return this.deps.settings.get().allowBypassPermissions !== false
    if (mode === 'manual' || mode === 'plan') return false
    if (call.name === 'run_tool_script') return false
    if (mode === 'accept_edits') return kind === 'edit' || kind === 'write'
    if (mode === 'auto') {
      if (kind === 'edit' || kind === 'write') return true
      if (
        call.name === 'browser_click' ||
        call.name === 'browser_mouse' ||
        call.name === 'browser_type' ||
        call.name === 'browser_key' ||
        call.name === 'browser_scroll'
      ) {
        return true
      }
      if (kind === 'shell') return !isDangerousShellCommand(String(call.input.command ?? ''))
      return false
    }
    return false
  }

  /** Returns approval result (allowed + optional denial feedback) when prompting the user. */
  private async ask(
    conversation: Conversation,
    call: ToolCall,
    serverId: string | undefined,
    signal: AbortSignal,
    mode: AgentMode,
    detailOverride?: string,
    workspace?: string,
    summaryOverride?: string,
    forcePrompt = false,
  ): Promise<{ allowed: boolean; feedback?: string }> {
    const kind: ApprovalKind =
      call.name === 'edit_file' || call.name === 'apply_patch'
        ? 'edit'
        : call.name === 'write_file'
          ? 'write'
          : call.name === 'run_command' ||
              call.name === 'run_tool_script' ||
              call.name === 'start_background' ||
              call.name === 'stop_background' ||
              call.name === 'preview_start' ||
              call.name === 'preview_stop'
            ? 'shell'
            : call.name.startsWith('desktop_')
              ? 'computer'
              : 'mcp'
    if (mode === 'bypass' && this.deps.settings.get().allowBypassPermissions !== false) return { allowed: true }
    if (!forcePrompt && this.isAutoApprovedByMode(mode, kind, call)) return { allowed: true }
    const isBrowser = call.name.startsWith('browser_')
    const isComputer = kind === 'computer'
    const isPtc = call.name === 'run_tool_script'
    const allowKey = isPtc
      ? 'ptc'
      : isBrowser
        ? 'browser'
        : isComputer
          ? 'computer'
          : kind === 'mcp'
            ? `mcp:${serverId}`
            : kind
    const wsScope = workspace ?? conversation.workspace
    const scope = this.scopeKey(wsScope)
    const allowedSet = this.sessionAllows.get(scope)
    if (!forcePrompt && allowedSet?.has(allowKey)) return { allowed: true }
    const persistentRules = this.deps.settings.allowedRulesFor?.(wsScope) ?? []
    if (!forcePrompt && matchesAllowedRules(call, kind, serverId, persistentRules)) return { allowed: true }
    if (this.deps.unattended) return { allowed: false }
    const builtRule = buildAlwaysAllowRule(call, kind, serverId)
    const request: ApprovalRequest = {
      approvalId: `apr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      conversationId: conversation.id,
      toolCallId: call.id,
      kind,
      toolName: call.name,
      summary: summaryOverride ?? summaryFor(call),
      detail: detailOverride ?? detailFor(call),
      serverName: serverId ? this.deps.mcp.findTool(call.name)?.serverName : isBrowser ? 'Browser' : isComputer ? 'Computer Use' : undefined,
      alwaysRuleLabel: builtRule.label,
    }
    // Register the pending approval (and the Stop handler) before telling
    // anyone about it, so an immediate answer or Stop is never lost.
    const answered = new Promise<ApprovalAnswer>((resolve) => {
      this.approvals.set(request.approvalId, { request, resolve })
      const onAbort = () => {
        if (this.approvals.delete(request.approvalId)) resolve({ decision: 'deny' })
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'awaiting_approval' })
    this.deps.emit({ type: 'approval', request })
    const answer = await answered
    if (answer.decision === 'allow_session') {
      let set = this.sessionAllows.get(scope)
      if (!set) {
        set = new Set()
        this.sessionAllows.set(scope, set)
      }
      set.add(allowKey)
    } else if (answer.decision === 'allow_always') {
      await this.deps.settings.addAllowedRule?.(wsScope, builtRule.rule)
    }
    if (answer.decision === 'deny') {
      this.deps.emit({ type: 'tool_status', conversationId: conversation.id, toolCallId: call.id, status: 'denied' })
    }
    return { allowed: answer.decision !== 'deny', ...(answer.feedback ? { feedback: answer.feedback } : {}) }
  }

  private async recordTool(
    conversation: Conversation,
    toolCallId: string,
    name: string,
    output: string,
    isError: boolean,
    images?: ImageAttachment[],
    subagentUsage?: TokenUsage,
    subagentCalls?: number,
  ): Promise<void> {
    const spilled = await truncateOrSpillOutput(output, {
      dataDir: this.deps.dataDir,
      callId: toolCallId,
      toolName: name,
      limit: OUTPUT_LIMIT || DEFAULT_OUTPUT_LIMIT,
    })
    const trimmed = spilled.text
    const message: Message = {
      role: 'tool',
      toolCallId,
      name,
      output: trimmed,
      isError,
      ...(images?.length ? { images } : {}),
      ...(subagentUsage ? { subagentUsage } : {}),
      ...(subagentCalls && subagentCalls > 0 ? { subagentCalls } : {}),
    }
    conversation.messages.push(message)
    this.deps.emit({
      type: 'tool_status',
      conversationId: conversation.id,
      toolCallId,
      status: isError ? 'error' : 'done',
      output: trimmed,
      ...(images?.length ? { images } : {}),
    })
    this.deps.emit({ type: 'message_saved', conversationId: conversation.id, message })
  }
}

function stripSnapshotScreenshot(snapshot: DesktopSnapshot): DesktopSnapshot {
  if (snapshot.screenshotDataUrl === undefined) return snapshot
  const { screenshotDataUrl: _stripped, ...rest } = snapshot
  return rest
}

function summaryFor(call: ToolCall): string {
  if (call.name === 'edit_file') return `Edit ${String(call.input.path ?? '')}`
  if (call.name === 'write_file') return `Write ${String(call.input.path ?? '')}`
  if (call.name === 'apply_patch') return 'Apply multi-file patch'
  if (call.name === 'run_tool_script') {
    const desc = typeof call.input.description === 'string' ? call.input.description.trim() : ''
    return desc ? `Run tool script: ${desc}` : 'Run sandboxed tool script'
  }
  if (call.name === 'run_command' || call.name === 'start_background' || call.name === 'preview_start') return String(call.input.command ?? '')
  if (call.name === 'preview_stop') return `Stop preview server ${String(call.input.serverId ?? '')}`.trim()
  if (call.name === 'stop_background') return `Stop background session ${String(call.input.sessionId ?? '')}`
  if (call.name === 'browser_click') {
    if (call.input.ref || call.input.selector) return `Click browser element ${String(call.input.ref ?? call.input.selector ?? '')}`
    return `Click browser coordinates (${Math.round(Number(call.input.x ?? 0))}, ${Math.round(Number(call.input.y ?? 0))})`
  }
  if (call.name === 'browser_mouse') {
    const act = String(call.input.action ?? 'move')
    if (call.input.ref || call.input.selector) return `Browser virtual cursor ${act} ${String(call.input.ref ?? call.input.selector ?? '')}`
    return `Browser virtual cursor ${act} (${Math.round(Number(call.input.x ?? 0))}, ${Math.round(Number(call.input.y ?? 0))})`
  }
  if (call.name === 'browser_type') return `Type into browser element ${String(call.input.ref ?? call.input.selector ?? '')}`
  if (call.name === 'browser_key') return `Press key ${String(call.input.key ?? '')} in built-in browser`
  if (call.name === 'browser_scroll') return `Scroll browser (${Number(call.input.deltaY ?? 480)}px)`
  if (call.name === 'browser_eval') return 'Run JavaScript in built-in browser'
  if (call.name.startsWith('desktop_')) return describeComputerAction(call.name, call.input)
  return call.name
}

function detailFor(call: ToolCall): string | undefined {
  if (call.name === 'write_file') return String(call.input.content ?? '')
  if (call.name === 'run_tool_script') return String(call.input.code ?? '')
  if (call.name === 'run_command' || call.name === 'start_background' || call.name === 'preview_start') return undefined
  return JSON.stringify(call.input, null, 2)
}

function formatForSummary(messages: Message[]): string {
  const lines: string[] = []
  for (const m of messages) {
    if (m.role === 'user') {
      const imgs = m.images?.length ? ` [+${m.images.length} image(s)]` : ''
      const docs = m.documents?.length ? ` [+${m.documents.length} doc(s): ${m.documents.map((d) => d.name).join(', ')}]` : ''
      const files = m.files?.length ? ` [+${m.files.length} file(s): ${m.files.map((f) => f.relativePath ?? f.path).join(', ')}]` : ''
      lines.push(`USER${imgs}${docs}${files}: ${m.text.slice(0, 2000)}`)
    } else if (m.role === 'assistant') {
      const calls = m.toolCalls.map((c) => `${c.name}(${JSON.stringify(c.input).slice(0, 120)})`).join(', ')
      if (m.text.trim()) lines.push(`ASSISTANT: ${m.text.slice(0, 2000)}`)
      if (calls) lines.push(`TOOLS CALLED: ${calls}`)
    } else {
      const status = m.isError ? 'ERROR' : 'OK'
      const imgs = m.images?.length ? ` [+${m.images.length} image(s)]` : ''
      lines.push(`TOOL RESULT [${m.name} ${status}]${imgs}: ${m.output.slice(0, 1200)}`)
    }
  }
  return lines.join('\n\n')
}

export type { ConnectionTest }
