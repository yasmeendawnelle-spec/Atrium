// Custom Subagents: discovers `.atrium/agents/*.md`, `.claude/agents/*.md`, `~/.claude/agents/*.md`,
// and enabled plugin `agents/*.md` files with YAML frontmatter (tools, disallowedTools, model, maxTurns, isolation).
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join } from 'node:path'
import type { CustomAgentDetail, CustomAgentInfo, CustomAgentScope } from '../../shared/types.ts'
import { isRemoteWorkspaceUri } from '../remoteClient.ts'

const MAX_AGENT_FILE_BYTES = 160_000

const CLAUDE_TOOL_NAME_MAP: Record<string, readonly string[]> = {
  read: ['read_file'],
  write: ['write_file'],
  edit: ['edit_file'],
  multiedit: ['edit_file', 'apply_patch'],
  patch: ['apply_patch'],
  bash: ['run_command', 'start_background', 'read_background', 'stop_background'],
  shell: ['run_command'],
  grep: ['search'],
  glob: ['list_dir'],
  ls: ['list_dir'],
  webfetch: ['web_fetch'],
  websearch: ['web_search'],
  skill: ['load_skill'],
  todowrite: ['update_plan'],
  ptc: ['run_tool_script'],
  diagnostics: ['get_ide_diagnostics'],
}

const READ_ONLY_AGENT_TOOLS = new Set([
  'list_dir',
  'read_file',
  'search',
  'web_search',
  'web_fetch',
  'load_skill',
  'read_background',
  'preview_logs',
  'search_memory',
  'knowledge_search',
  'get_ide_diagnostics',
  'mcp_list_resources',
  'mcp_read_resource',
  'browser_open',
  'browser_screenshot',
  'update_plan',
])

const MUTATING_CORE_TOOLS = ['write_file', 'edit_file', 'apply_patch', 'run_command'] as const

export interface PluginAgentSource {
  pluginId: string
  pluginName: string
  dir: string
  extraDirs?: string[]
}

interface AgentDiscoveryRoot {
  root: string
  scope: CustomAgentScope
  source: string
  pluginId?: string
  pluginName?: string
}

export interface ParsedCustomAgent {
  name: string
  description: string
  instructions: string
  raw: string
  tools?: string[]
  disallowedTools?: string[]
  model?: string
  maxRounds?: number
  isolation?: 'worktree'
  readOnly: boolean
}

function unquoteYaml(val: string): string {
  const s = val.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"')
  }
  return s
}

function slugifyAgentName(input: string): string {
  return (
    input
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'agent'
  )
}

export function normalizeAgentToolList(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (t: string) => {
    const clean = t.trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }
  for (const raw of items) {
    const token = unquoteYaml(raw).trim()
    if (!token) continue
    const mapped = CLAUDE_TOOL_NAME_MAP[token.toLowerCase()]
    if (mapped) {
      for (const m of mapped) push(m)
    } else {
      push(token)
    }
  }
  return out
}

function parseYamlListValue(inline: string, lines: string[], startIndex: number): { values: string[]; nextIndex: number } {
  const trimmed = inline.trim()
  if (!trimmed) {
    const list: string[] = []
    let i = startIndex
    while (i + 1 < lines.length && /^[ \t]*-\s+/.test(lines[i + 1] ?? '')) {
      i++
      const item = (lines[i] ?? '').replace(/^[ \t]*-\s+/, '').trim()
      if (item) list.push(unquoteYaml(item))
    }
    return { values: list, nextIndex: i }
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return { values: [], nextIndex: startIndex }
    return {
      values: inner
        .split(',')
        .map((s) => unquoteYaml(s))
        .filter(Boolean),
      nextIndex: startIndex,
    }
  }
  return {
    values: unquoteYaml(trimmed)
      .split(',')
      .map((s) => unquoteYaml(s))
      .filter(Boolean),
    nextIndex: startIndex,
  }
}

export function isToolAllowedForCustomAgent(
  toolName: string,
  agent: Pick<CustomAgentInfo, 'tools' | 'disallowedTools'>,
): boolean {
  const matchesPattern = (pat: string, target: string): boolean => {
    if (pat === '*') return true
    if (pat.endsWith('*')) return target.startsWith(pat.slice(0, -1))
    return pat === target
  }
  if (agent.disallowedTools?.length) {
    if (agent.disallowedTools.some((pat) => matchesPattern(pat, toolName))) return false
  }
  if (agent.tools?.length) {
    return agent.tools.some((pat) => matchesPattern(pat, toolName))
  }
  return true
}

function computeReadOnly(tools?: string[], disallowedTools?: string[], explicitMode?: string): boolean {
  if (explicitMode === 'plan' || explicitMode === 'readonly' || explicitMode === 'read-only') return true
  if (tools && tools.length > 0) {
    return tools.every((t) => READ_ONLY_AGENT_TOOLS.has(t))
  }
  if (disallowedTools && disallowedTools.length > 0) {
    const probe = { tools, disallowedTools }
    return MUTATING_CORE_TOOLS.every((m) => !isToolAllowedForCustomAgent(m, probe))
  }
  return false
}

export function parseCustomAgentMarkdown(raw: string, fallbackName: string): ParsedCustomAgent {
  const normalized = raw.replace(/\r\n/g, '\n')
  let name = ''
  let description = ''
  let body = normalized
  let tools: string[] | undefined
  let disallowedTools: string[] | undefined
  let model: string | undefined
  let maxRounds: number | undefined
  let isolation: 'worktree' | undefined
  let explicitMode: string | undefined

  if (normalized.startsWith('---\n')) {
    const closeIdx = normalized.indexOf('\n---\n', 4)
    const eofCloseIdx = closeIdx === -1 && normalized.endsWith('\n---') ? normalized.length - 4 : closeIdx
    if (eofCloseIdx !== -1) {
      const fm = normalized.slice(4, eofCloseIdx)
      body = normalized.slice(eofCloseIdx + (closeIdx !== -1 ? 5 : 4)).trimStart()
      const lines = fm.split('\n')
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? ''
        const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/)
        if (!m?.[1]) continue
        const key = m[1].toLowerCase()
        const rawVal = (m[2] ?? '').trim()

        if (key === 'tools' || key === 'allowed-tools' || key === 'allowedtools') {
          const parsedList = parseYamlListValue(rawVal, lines, i)
          i = parsedList.nextIndex
          const norm = normalizeAgentToolList(parsedList.values)
          if (norm.length > 0) tools = norm
          continue
        }
        if (key === 'disallowedtools' || key === 'disallowed-tools') {
          const parsedList = parseYamlListValue(rawVal, lines, i)
          i = parsedList.nextIndex
          const norm = normalizeAgentToolList(parsedList.values)
          if (norm.length > 0) disallowedTools = norm
          continue
        }

        let value = rawVal
        if (value === '|' || value === '>') {
          const block: string[] = []
          while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1] ?? '')) {
            i++
            block.push((lines[i] ?? '').replace(/^[ \t]{1,2}/, ''))
          }
          value = block.join(value === '>' ? ' ' : '\n').trim()
        } else {
          value = unquoteYaml(value)
        }

        if (key === 'name' && value) name = slugifyAgentName(value)
        else if (key === 'description' && value) description = value
        else if (key === 'model' && value) model = value.trim()
        else if ((key === 'maxturns' || key === 'max_rounds' || key === 'maxrounds') && value) {
          const n = Number.parseInt(value, 10)
          if (Number.isFinite(n) && n >= 1) maxRounds = Math.max(1, Math.min(40, n))
        } else if (key === 'isolation' && value.trim().toLowerCase() === 'worktree') {
          isolation = 'worktree'
        } else if ((key === 'permissionmode' || key === 'mode') && value) {
          explicitMode = value.trim().toLowerCase()
        }
      }
    }
  }

  if (!name) name = slugifyAgentName(fallbackName)
  if (!description) {
    const firstProse = body
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#') && !l.startsWith('```') && !l.startsWith('---'))
    description = (firstProse ?? `${name} specialized subagent`).slice(0, 200)
  }

  const readOnly = computeReadOnly(tools, disallowedTools, explicitMode)

  return {
    name,
    description: description.trim(),
    instructions: body.trim(),
    raw: normalized,
    ...(tools ? { tools } : {}),
    ...(disallowedTools ? { disallowedTools } : {}),
    ...(model ? { model } : {}),
    ...(maxRounds ? { maxRounds } : {}),
    ...(isolation ? { isolation } : {}),
    readOnly,
  }
}

export interface CustomAgentsDeps {
  appDir?: string
  homeDir?: string
  getDisabled: () => string[]
  setDisabled: (names: string[]) => void
  getPluginSources?: () => Promise<PluginAgentSource[]>
}

export class CustomAgentsManager {
  private readonly deps: CustomAgentsDeps

  constructor(deps: CustomAgentsDeps) {
    this.deps = deps
  }

  private async discoveryRoots(workspace?: string): Promise<AgentDiscoveryRoot[]> {
    const roots: AgentDiscoveryRoot[] = []
    if (workspace && !isRemoteWorkspaceUri(workspace)) {
      roots.push(
        { root: join(workspace, '.atrium', 'agents'), scope: 'workspace', source: '.atrium/agents' },
        { root: join(workspace, '.claude', 'agents'), scope: 'workspace', source: '.claude/agents' },
        { root: join(workspace, '.agents', 'agents'), scope: 'workspace', source: '.agents/agents' },
      )
    }
    const home = this.deps.homeDir ?? homedir()
    if (this.deps.appDir) {
      roots.push({ root: join(this.deps.appDir, 'agents'), scope: 'user', source: 'Atrium agents' })
    }
    if (home) {
      roots.push(
        { root: join(home, '.atrium', 'agents'), scope: 'user', source: '~/.atrium/agents' },
        { root: join(home, '.claude', 'agents'), scope: 'user', source: '~/.claude/agents' },
        { root: join(home, '.agents', 'agents'), scope: 'user', source: '~/.agents/agents' },
      )
    }
    if (this.deps.getPluginSources) {
      const sources = await this.deps.getPluginSources()
      for (const ps of sources) {
        const dirs = [ps.dir, ...(ps.extraDirs ?? [])]
        for (const dir of dirs) {
          roots.push({
            root: dir,
            scope: 'plugin',
            source: ps.pluginName,
            pluginId: ps.pluginId,
            pluginName: ps.pluginName,
          })
        }
      }
    }
    return roots
  }

  private async scanAll(workspace?: string): Promise<CustomAgentDetail[]> {
    const roots = await this.discoveryRoots(workspace)
    const disabled = new Set((this.deps.getDisabled() ?? []).map((n) => n.toLowerCase()))
    const seen = new Map<string, CustomAgentDetail>()

    for (const rootSpec of roots) {
      let entries
      try {
        entries = await readdir(rootSpec.root, { withFileTypes: true })
      } catch {
        continue
      }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        if (extname(entry.name).toLowerCase() !== '.md') continue
        if (entry.name.toLowerCase() === 'readme.md') continue
        const fullPath = join(rootSpec.root, entry.name)
        const st = await stat(fullPath).catch(() => null)
        if (!st || !st.isFile() || st.size > MAX_AGENT_FILE_BYTES) continue
        const raw = await readFile(fullPath, 'utf8').catch(() => '')
        if (!raw.trim()) continue
        const fallback = basename(entry.name, extname(entry.name))
        const parsed = parseCustomAgentMarkdown(raw, fallback)
        const key = parsed.name.toLowerCase()
        if (seen.has(key)) continue
        seen.set(key, {
          name: parsed.name,
          description: parsed.description,
          scope: rootSpec.scope,
          source: rootSpec.source,
          ...(rootSpec.pluginId ? { pluginId: rootSpec.pluginId } : {}),
          ...(rootSpec.pluginName ? { pluginName: rootSpec.pluginName } : {}),
          ...(parsed.tools ? { tools: parsed.tools } : {}),
          ...(parsed.disallowedTools ? { disallowedTools: parsed.disallowedTools } : {}),
          ...(parsed.model ? { model: parsed.model } : {}),
          ...(parsed.maxRounds ? { maxRounds: parsed.maxRounds } : {}),
          ...(parsed.isolation ? { isolation: parsed.isolation } : {}),
          readOnly: parsed.readOnly,
          enabled: !disabled.has(key),
          instructions: parsed.instructions,
          raw: parsed.raw,
          path: fullPath,
        })
      }
    }

    return [...seen.values()]
  }

  private toInfo(detail: CustomAgentDetail): CustomAgentInfo {
    const { instructions: _i, raw: _r, path: _p, ...info } = detail
    return info
  }

  async list(workspace?: string): Promise<CustomAgentInfo[]> {
    const all = await this.scanAll(workspace)
    return all.map((d) => this.toInfo(d))
  }

  async get(name: string, workspace?: string): Promise<CustomAgentDetail | null> {
    const clean = name.trim().toLowerCase()
    if (!clean) return null
    const all = await this.scanAll(workspace)
    return all.find((d) => d.name.toLowerCase() === clean) ?? null
  }

  async setEnabled(name: string, enabled: boolean, workspace?: string): Promise<CustomAgentInfo[]> {
    const key = name.trim().toLowerCase()
    const cur = new Set((this.deps.getDisabled() ?? []).map((n) => n.toLowerCase()))
    if (enabled) cur.delete(key)
    else cur.add(key)
    this.deps.setDisabled([...cur])
    return this.list(workspace)
  }

  async formatAvailableAgentsPrompt(workspace?: string): Promise<string> {
    const all = (await this.list(workspace)).filter((a) => a.enabled)
    if (all.length === 0) return ''
    const lines = [
      '<available_subagents>',
      'Specialized custom subagents discovered for this workspace (invoke via `run_subagent` with `agent: "<name>"` and a self-contained `task`):',
    ]
    for (const a of all.slice(0, 24)) {
      const tags: string[] = [a.readOnly ? 'read-only' : 'worker']
      if (a.isolation === 'worktree') tags.push('worktree-isolated')
      if (a.model && a.model.toLowerCase() !== 'inherit') tags.push(`model:${a.model}`)
      lines.push(`- ${a.name} [${tags.join(', ')}]: ${a.description}`)
    }
    lines.push('</available_subagents>')
    return lines.join('\n')
  }
}
