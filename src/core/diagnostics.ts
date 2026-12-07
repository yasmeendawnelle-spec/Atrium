// Context, Skill, Plugin Rule, and MCP Schema token budget diagnostics (Atrium `/doctor` & `/context`).
import type { ContextBudgetEntry, ContextBudgetReport } from '../shared/studio_features.ts'
import type { KnowledgeBaseManager } from './knowledge.ts'
import type { McpManager } from './mcp/manager.ts'
import type { MemoryStore } from './memory.ts'
import type { PluginManager } from './plugins.ts'
import { formatPolicyPromptNote, inspectWorkspacePolicy } from './policy.ts'
import { systemPrompt } from './prompt.ts'
import type { SettingsStore } from './settings.ts'
import type { CustomAgentsManager } from './tools/customAgents.ts'
import { loadProjectInstructions } from './tools/files.ts'
import type { SkillsManager } from './tools/skills.ts'

export function estimateTokens(chars: number): number {
  if (chars <= 0) return 0
  return Math.ceil(chars / 3.5)
}

export interface ContextBudgetDeps {
  workspace?: string
  settings: SettingsStore
  mcp?: McpManager
  skills?: SkillsManager
  customAgents?: CustomAgentsManager
  plugins?: PluginManager
  memory?: MemoryStore
  knowledge?: KnowledgeBaseManager
}

/** Computes a per-source breakdown of static system prompt & tool schema overhead affecting context and cache cost. */
export async function analyzeContextBudget(deps: ContextBudgetDeps): Promise<ContextBudgetReport> {
  const s = deps.settings.get()
  const ws = deps.workspace ?? s.workspace
  const mode = s.agentMode ?? 'auto'
  const workScene = s.workScene === 'work' ? 'work' : 'code'

  const [projectInstructions, policyInspection, skillsList, skillsSummary, agentsList, agentsSummary, pluginRulesPrompt, knowledgeHint] =
    await Promise.all([
      loadProjectInstructions(ws).catch(() => ''),
      inspectWorkspacePolicy(ws).catch(() => null),
      deps.skills ? deps.skills.list(ws).catch(() => []) : Promise.resolve([]),
      deps.skills ? deps.skills.formatAvailableSkillsPrompt(ws).catch(() => '') : Promise.resolve(''),
      deps.customAgents ? deps.customAgents.list(ws).catch(() => []) : Promise.resolve([]),
      deps.customAgents ? deps.customAgents.formatAvailableAgentsPrompt(ws).catch(() => '') : Promise.resolve(''),
      deps.plugins ? deps.plugins.formatActiveRulesPrompt().catch(() => '') : Promise.resolve(''),
      deps.knowledge ? deps.knowledge.formatPromptHint(ws).catch(() => undefined) : Promise.resolve(undefined),
    ])

  const basePromptText = systemPrompt(ws, undefined, { mode, workScene })
  const policyNoteText = policyInspection ? formatPolicyPromptNote(policyInspection) : ''
  const memoryPromptText = deps.memory && s.memoryEnabled !== false ? (deps.memory.formatPromptBlock(ws) ?? '') : ''
  const memoryCount = deps.memory && s.memoryEnabled !== false ? deps.memory.list(ws).length : 0
  const knowledgeText = knowledgeHint ?? ''

  const enabledSkills = skillsList.filter((sk) => sk.enabled)
  const skillItems: ContextBudgetEntry[] = enabledSkills
    .map((sk) => {
      const lineChars = sk.name.length + sk.description.length + (sk.source?.length ?? 0) + 18
      return {
        name: sk.name,
        chars: lineChars,
        estimatedTokens: estimateTokens(lineChars),
        detail: sk.scope,
      }
    })
    .sort((a, b) => b.chars - a.chars)

  const enabledAgents = agentsList.filter((a) => a.enabled)
  const agentItems: ContextBudgetEntry[] = enabledAgents
    .map((a) => {
      const lineChars = a.name.length + a.description.length + 24
      return {
        name: a.name,
        chars: lineChars,
        estimatedTokens: estimateTokens(lineChars),
        detail: a.readOnly ? 'read-only' : 'worker',
      }
    })
    .sort((a, b) => b.chars - a.chars)

  const pluginRuleItems: ContextBudgetEntry[] = []
  if (deps.plugins) {
    for (const p of deps.plugins.list()) {
      if (!p.enabled || !p.ruleFiles.length) continue
      pluginRuleItems.push({
        name: p.displayName || p.name,
        chars: p.ruleFiles.length * 400,
        estimatedTokens: estimateTokens(p.ruleFiles.length * 400),
        detail: `${p.ruleFiles.length} rule file(s)`,
      })
    }
  }

  const mcpServers: ContextBudgetEntry[] = []
  let mcpToolCount = 0
  let mcpTotalChars = 0
  const threshold = s.mcpToolSearchThreshold ?? 16
  if (deps.mcp) {
    const configs = new Map(deps.mcp.list().map((c) => [c.id, c]))
    for (const st of deps.mcp.statuses()) {
      if (st.state !== 'connected' || st.tools.length === 0) continue
      const cfg = configs.get(st.id)
      const chars = st.tools.reduce(
        (acc, t) => acc + t.name.length + t.description.length + JSON.stringify(t.inputSchema ?? {}).length + 40,
        0,
      )
      mcpToolCount += st.tools.length
      mcpTotalChars += chars
      mcpServers.push({
        name: cfg?.name || st.id,
        chars,
        estimatedTokens: estimateTokens(chars),
        detail: `${st.tools.length} tool(s)${st.lazyStandby ? ' · standby' : ''}`,
      })
    }
    mcpServers.sort((a, b) => b.chars - a.chars)
  }
  const lazySearchActive = threshold > 0 && mcpToolCount > threshold
  const effectiveMcpChars = lazySearchActive ? Math.min(mcpTotalChars, 1200 + mcpServers.length * 140) : mcpTotalChars

  const totalChars =
    basePromptText.length +
    projectInstructions.length +
    policyNoteText.length +
    skillsSummary.length +
    agentsSummary.length +
    pluginRulesPrompt.length +
    memoryPromptText.length +
    knowledgeText.length +
    effectiveMcpChars

  const warnings: string[] = []
  if (projectInstructions.length >= 10_000 || projectInstructions.includes('…(truncated)')) {
    warnings.push(
      `Project instructions (CLAUDE.md/AGENTS.md) are ${projectInstructions.length.toLocaleString()} chars (~${estimateTokens(projectInstructions.length).toLocaleString()} tokens${projectInstructions.includes('…(truncated)') ? ', truncated at 12k limit' : ''}). Consider moving rarely-needed guides into on-demand Skills.`,
    )
  }
  if (skillsSummary.length > 6_000) {
    warnings.push(
      `Enabled skills summary uses ~${estimateTokens(skillsSummary.length).toLocaleString()} tokens across ${enabledSkills.length} skills. Disable unused skills to reduce per-turn overhead.`,
    )
  }
  for (const sk of skillItems.slice(0, 3)) {
    if (sk.chars > 650) {
      warnings.push(
        `Skill "${sk.name}" has a verbose description (${sk.chars} chars). Trim its frontmatter description to save tokens on every turn.`,
      )
    }
  }
  if (pluginRulesPrompt.length > 10_000) {
    warnings.push(
      `Active plugin rules add ~${estimateTokens(pluginRulesPrompt.length).toLocaleString()} tokens to every request.`,
    )
  }
  if (!lazySearchActive && mcpTotalChars > 14_000) {
    warnings.push(
      `Connected MCP servers inject ${mcpToolCount} tool schemas (~${estimateTokens(mcpTotalChars).toLocaleString()} tokens). Enable/lower mcpToolSearchThreshold to defer schemas behind mcp_search_tools.`,
    )
  }
  for (const srv of mcpServers.slice(0, 2)) {
    if (srv.chars > 12_000 && !lazySearchActive) {
      warnings.push(
        `MCP server "${srv.name}" contributes ~${srv.estimatedTokens.toLocaleString()} tokens of tool schemas (${srv.detail}).`,
      )
    }
  }

  return {
    ...(ws ? { workspace: ws } : {}),
    totalChars,
    totalEstimatedTokens: estimateTokens(totalChars),
    sections: {
      basePrompt: {
        name: 'Base System Prompt',
        chars: basePromptText.length,
        estimatedTokens: estimateTokens(basePromptText.length),
        detail: `${workScene} · ${mode}`,
      },
      projectInstructions: {
        name: 'Project Instructions',
        chars: projectInstructions.length,
        estimatedTokens: estimateTokens(projectInstructions.length),
      },
      securityPolicy: {
        name: 'Security Policy Note',
        chars: policyNoteText.length,
        estimatedTokens: estimateTokens(policyNoteText.length),
      },
      skills: {
        totalChars: skillsSummary.length,
        estimatedTokens: estimateTokens(skillsSummary.length),
        count: enabledSkills.length,
        items: skillItems,
      },
      customAgents: {
        totalChars: agentsSummary.length,
        estimatedTokens: estimateTokens(agentsSummary.length),
        count: enabledAgents.length,
        items: agentItems,
      },
      pluginRules: {
        totalChars: pluginRulesPrompt.length,
        estimatedTokens: estimateTokens(pluginRulesPrompt.length),
        items: pluginRuleItems,
      },
      memories: {
        totalChars: memoryPromptText.length,
        estimatedTokens: estimateTokens(memoryPromptText.length),
        count: memoryCount,
      },
      knowledge: {
        totalChars: knowledgeText.length,
        estimatedTokens: estimateTokens(knowledgeText.length),
      },
      mcpTools: {
        totalChars: effectiveMcpChars,
        estimatedTokens: estimateTokens(effectiveMcpChars),
        toolCount: mcpToolCount,
        lazySearchActive,
        servers: mcpServers,
      },
    },
    warnings,
  }
}
