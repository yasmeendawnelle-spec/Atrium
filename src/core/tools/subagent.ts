// Subagent tool definition, input normalization, progress formatting, and child system prompts.
import type { AgentMode, ToolInfo } from '../../shared/types.ts'

export type SubagentRole = 'explorer' | 'worker'

export const RUN_SUBAGENT_TOOL: ToolInfo = {
  name: 'run_subagent',
  description:
    'Launch an isolated sub-agent to focus on a self-contained subtask and return a concise summary. Multiple "explorer" calls (or "worker" calls with isolation="worktree") in the same turn run in parallel.',
  inputSchema: {
    type: 'object',
    properties: {
      role: {
        type: 'string',
        enum: ['explorer', 'worker'],
        description:
          '"explorer" (default) is strictly read-only and safe to run concurrently. "worker" can edit files and run commands.',
      },
      agent: {
        type: 'string',
        description:
          'Optional custom subagent name from <available_subagents> (e.g. "security-reviewer" or "code-architect").',
      },
      isolation: {
        type: 'string',
        enum: ['none', 'worktree'],
        description:
          'Set to "worktree" when launching parallel worker subagents in a Git repository so each worker edits inside an isolated temporary Git worktree.',
      },
      task: {
        type: 'string',
        description: 'Self-contained goal and relevant file paths or constraints for the sub-agent.',
      },
      max_rounds: {
        type: 'number',
        description: 'Maximum tool rounds before wrapping up (1-30, default 10).',
      },
    },
    required: ['task'],
  },
}

export const ULTRACODE_SUBAGENT_MAX_ROUNDS = 30

export interface ParsedSubagentTask {
  role: SubagentRole
  agent?: string
  isolation?: 'worktree'
  task: string
  maxRounds: number
  explicitMaxRounds?: number
}

export function parseSubagentInput(
  input: Record<string, unknown>,
  parentMode: AgentMode,
  opts?: { ultracode?: boolean },
): ParsedSubagentTask {
  const requestedRole = input.role === 'worker' ? 'worker' : 'explorer'
  // Plan mode must never escalate privileges through a subagent.
  const role: SubagentRole = parentMode === 'plan' ? 'explorer' : requestedRole
  const rawAgent = typeof input.agent === 'string' ? input.agent : typeof input.subagent_type === 'string' ? input.subagent_type : ''
  const agent = rawAgent.trim() || undefined
  const isolation = parentMode !== 'plan' && input.isolation === 'worktree' ? 'worktree' : undefined
  const rawTask =
    typeof input.task === 'string' ? input.task : typeof input.prompt === 'string' ? input.prompt : ''
  const task = rawTask.trim()
  // Ultracode workflows hand each subagent a larger piece, so they get a higher ceiling.
  const cap = opts?.ultracode ? ULTRACODE_SUBAGENT_MAX_ROUNDS : 20
  const fallback = opts?.ultracode ? 15 : 10
  const explicit =
    typeof input.max_rounds === 'number' && Number.isFinite(input.max_rounds) ? Math.floor(input.max_rounds) : undefined
  const maxRounds = Math.max(1, Math.min(cap, explicit ?? fallback))
  return {
    role,
    ...(agent ? { agent } : {}),
    ...(isolation ? { isolation } : {}),
    task,
    maxRounds,
    ...(explicit !== undefined ? { explicitMaxRounds: explicit } : {}),
  }
}

export function formatSubagentStep(toolName: string, input: Record<string, unknown>): string {
  const path = typeof input.path === 'string' ? input.path : ''
  const query = typeof input.query === 'string' ? input.query : ''
  const cmd = typeof input.command === 'string' ? input.command : ''
  const name = typeof input.name === 'string' ? input.name : ''
  const detail = path || query || name || (cmd ? cmd.slice(0, 48) : '')
  return detail ? `${toolName}(${detail})` : toolName
}

export function buildSubagentProgressText(
  role: SubagentRole,
  steps: string[],
  activeStep?: string,
  agentLabel?: string,
): string {
  const prefix = agentLabel ? `Subagent [${agentLabel}]` : role === 'explorer' ? 'Explorer subagent' : 'Worker subagent'
  const header = role === 'explorer' ? `${prefix} researching…` : `${prefix} executing…`
  const recent = steps.slice(-5)
  const lines = [header, ...recent.map((s) => `  ✓ ${s}`)]
  if (activeStep) lines.push(`  • ${activeStep}`)
  return lines.join('\n')
}

export function buildSubagentPrompt(
  basePrompt: string,
  role: SubagentRole,
  customAgent?: { name: string; instructions: string },
): string {
  const directive =
    role === 'explorer'
      ? [
          '',
          '<subagent_role>',
          'You are a focused read-only Explorer subagent.',
          '- Investigate carefully using read-only tools and report concrete findings with exact file paths and symbol names.',
          '- Do NOT fabricate paths or test outputs. Do NOT attempt to edit files.',
          '- Keep your final response concise, structured, and directly actionable for the parent agent.',
          '</subagent_role>',
        ].join('\n')
      : [
          '',
          '<subagent_role>',
          'You are a focused Worker subagent.',
          '- Complete the assigned scoped change cleanly and verify your work before finishing.',
          '- Report exact modified files, symbols, and command/test results to the parent agent.',
          '</subagent_role>',
        ].join('\n')
  const customBlock = customAgent?.instructions
    ? `\n<custom_subagent name="${customAgent.name}">\n${customAgent.instructions}\n</custom_subagent>`
    : ''
  return `${basePrompt}${directive}${customBlock}`
}

export function formatSubagentReport(
  role: SubagentRole,
  steps: string[],
  summary: string,
  stoppedEarly?: string,
  meta?: {
    agentName?: string
    worktree?: { path: string; branch: string; changedFiles: number }
    worktreeCleaned?: boolean
  },
): string {
  const roleTag = meta?.agentName ? `${meta.agentName} · ${role}` : role
  const head = `[Subagent (${roleTag}) · ${steps.length} tool step${steps.length === 1 ? '' : 's'}]`
  const trace = steps.length ? `Steps: ${steps.length > 8 ? '… -> ' : ''}${steps.slice(-8).join(' -> ')}` : ''
  const wtLine = meta?.worktree
    ? `[Isolated Worktree: ${meta.worktree.path} · branch: ${meta.worktree.branch} · ${meta.worktree.changedFiles} changed file(s)]`
    : meta?.worktreeCleaned
      ? '[Isolated Worktree: clean — temporary worktree auto-removed]'
      : ''
  const warn = stoppedEarly ? `Note: ${stoppedEarly}` : ''
  return [head, wtLine, trace, warn, '', summary.trim() || '(no text summary returned)'].filter(Boolean).join('\n')
}
