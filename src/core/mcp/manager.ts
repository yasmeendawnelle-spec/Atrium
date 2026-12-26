// Owns every configured MCP server: persistence, connections, warm tool schema
// caching for zero-spawn lazy stdio startup, and the tool catalogue for AgentLoop.
// Tool names are namespaced as `mcp__<serverId>__<tool>` so servers never collide.
import { join } from 'node:path'
import type {
  McpPromptInfo,
  McpPromptResult,
  McpResourceContent,
  McpResourceInfo,
  McpServerConfig,
  McpServerStatus,
  McpTestResult,
  ToolInfo,
} from '../../shared/types.ts'
import { newId, readJson, writeJson } from '../store.ts'
import { getSecret, setSecret, secretKey } from '../secrets.ts'
import { McpClient, testServer } from './client.ts'
import { clearMcpOAuth, startMcpOAuthFlow } from './oauth.ts'

const PREFIX = 'mcp__'

export interface McpTool {
  serverId: string
  serverName: string
  tool: ToolInfo
  /** The name the model sees. */
  exposedName: string
}

interface McpCachedCatalog {
  tools: ToolInfo[]
  resources?: McpResourceInfo[]
  prompts?: McpPromptInfo[]
  updatedAt: number
}

export class McpManager {
  private configs: McpServerConfig[] = []
  private clients = new Map<string, McpClient>()
  private cache: Record<string, McpCachedCatalog> = {}
  private standbyIds = new Set<string>()
  private inFlightConnects = new Map<string, Promise<void>>()
  private cacheWriteChain: Promise<void> = Promise.resolve()
  private toolIndex = new Map<string, McpTool>()
  private cachedTools: McpTool[] = []
  private toolIndexDirty = true
  private readonly dir: string
  private readonly onStatus: (status: McpServerStatus) => void
  private readonly openExternal?: (url: string) => Promise<void>

  constructor(dir: string, onStatus: (status: McpServerStatus) => void, openExternal?: (url: string) => Promise<void>) {
    this.dir = dir
    this.onStatus = onStatus
    this.openExternal = openExternal
  }

  private path(): string {
    return join(this.dir, 'mcp-servers.json')
  }

  private cachePath(): string {
    return join(this.dir, 'mcp-cache.json')
  }

  private persistCache(): Promise<void> {
    const snapshot = structuredClone(this.cache)
    const next = this.cacheWriteChain.catch(() => undefined).then(() => writeJson(this.cachePath(), snapshot))
    this.cacheWriteChain = next
    return next
  }

  private captureCache(id: string, client: McpClient): boolean {
    if (client.status.state !== 'connected') return false
    this.cache[id] = {
      tools: structuredClone(client.status.tools),
      ...(client.status.resources?.length ? { resources: structuredClone(client.status.resources) } : {}),
      ...(client.status.prompts?.length ? { prompts: structuredClone(client.status.prompts) } : {}),
      updatedAt: Date.now(),
    }
    return true
  }

  async load(opts?: { connect?: boolean; lazyStdio?: boolean }): Promise<void> {
    const [configs, cached] = await Promise.all([
      readJson(this.path(), [] as McpServerConfig[]),
      readJson<Record<string, McpCachedCatalog>>(this.cachePath(), {}),
    ])
    this.configs = Array.isArray(configs) ? configs : []
    this.cache = cached && typeof cached === 'object' && !Array.isArray(cached) ? cached : {}
    this.standbyIds.clear()
    this.invalidateToolIndex()
    if (opts?.connect === false) return
    this.connectEnabled({ lazyStdio: opts?.lazyStdio })
  }

  /** Starts enabled servers that have no client yet (or enters warm standby for cached stdio servers). */
  connectEnabled(opts?: { lazyStdio?: boolean }): void {
    const useLazy = Boolean(opts?.lazyStdio)
    for (const config of this.configs) {
      if (!config.enabled || this.clients.has(config.id) || this.standbyIds.has(config.id)) continue
      const cached = this.cache[config.id]
      if ((useLazy || config.lazy) && config.transport === 'stdio' && cached && cached.tools.length > 0) {
        this.standbyIds.add(config.id)
        this.invalidateToolIndex()
        this.onStatus(this.statusOf(config.id))
      } else {
        void this.connect(config)
      }
    }
  }

  /** True when an enabled server is serving cached schemas without a spawned child process yet. */
  isStandby(id: string): boolean {
    return this.standbyIds.has(id) && !this.clients.has(id)
  }

  list(): McpServerConfig[] {
    return this.configs.map(redact)
  }

  statuses(): McpServerStatus[] {
    return this.configs.map((c) => this.statusOf(c.id))
  }

  private invalidateToolIndex(): void {
    this.toolIndexDirty = true
  }

  private ensureToolIndex(): void {
    if (!this.toolIndexDirty) return
    const nextMap = new Map<string, McpTool>()
    const out: McpTool[] = []
    for (const config of this.configs) {
      if (!config.enabled) continue
      const st = this.statusOf(config.id)
      if (st.state !== 'connected') continue
      const sortedTools = [...st.tools].sort((a, b) => a.name.localeCompare(b.name))
      for (const tool of sortedTools) {
        const entry: McpTool = {
          serverId: config.id,
          serverName: config.name,
          tool,
          exposedName: expose(config.id, tool.name),
        }
        out.push(entry)
        nextMap.set(entry.exposedName, entry)
      }
    }
    this.toolIndex = nextMap
    this.cachedTools = out
    this.toolIndexDirty = false
  }

  tools(): McpTool[] {
    this.ensureToolIndex()
    return [...this.cachedTools]
  }

  resources(): Array<McpResourceInfo & { serverId: string; serverName: string }> {
    const out: Array<McpResourceInfo & { serverId: string; serverName: string }> = []
    for (const config of this.configs) {
      if (!config.enabled) continue
      const st = this.statusOf(config.id)
      if (st.state !== 'connected') continue
      for (const res of st.resources ?? []) {
        out.push({ ...res, serverId: config.id, serverName: config.name })
      }
    }
    return out
  }

  prompts(): Array<McpPromptInfo & { serverId: string; serverName: string }> {
    const out: Array<McpPromptInfo & { serverId: string; serverName: string }> = []
    for (const config of this.configs) {
      if (!config.enabled) continue
      const st = this.statusOf(config.id)
      if (st.state !== 'connected') continue
      for (const prompt of st.prompts ?? []) {
        out.push({ ...prompt, serverId: config.id, serverName: config.name })
      }
    }
    return out
  }

  async ensureConnected(serverId: string): Promise<McpClient> {
    const config = this.require(serverId)
    if (!config.enabled) {
      throw new Error(`Server "${config.name}" is disabled.`)
    }
    const existing = this.clients.get(serverId)
    if (existing && existing.status.state === 'connected') return existing

    let pending = this.inFlightConnects.get(serverId)
    if (!pending) {
      pending = this.connect(config).finally(() => {
        this.inFlightConnects.delete(serverId)
      })
      this.inFlightConnects.set(serverId, pending)
    }
    await pending
    const client = this.clients.get(serverId)
    if (!client || client.status.state !== 'connected') {
      throw new Error(client?.status.error || `Server "${config.name}" is not connected.`)
    }
    return client
  }

  async readResource(serverId: string, uri: string, signal?: AbortSignal): Promise<McpResourceContent> {
    const client = await this.ensureConnected(serverId)
    return client.readResource(uri, signal)
  }

  async getPrompt(
    serverId: string,
    name: string,
    args?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<McpPromptResult> {
    const client = await this.ensureConnected(serverId)
    return client.getPrompt(name, args, signal)
  }

  findTool(exposedName: string): McpTool | undefined {
    this.ensureToolIndex()
    return this.toolIndex.get(exposedName)
  }

  async callTool(exposedName: string, args: Record<string, unknown>, signal: AbortSignal) {
    const found = this.findTool(exposedName)
    if (!found) throw new Error(`No connected server provides "${exposedName}".`)
    const client = await this.ensureConnected(found.serverId)
    return client.callTool(found.tool.name, args, signal)
  }

  async save(
    draft: Omit<McpServerConfig, 'id'> & { id?: string },
    opts?: { connect?: boolean },
  ): Promise<McpServerConfig> {
    const id = draft.id && this.configs.some((c) => c.id === draft.id) ? draft.id : newId('mcp')
    const existing = this.configs.find((c) => c.id === id)
    const config: McpServerConfig = { ...draft, id, enabled: draft.enabled ?? existing?.enabled ?? true }
    await this.storeSecrets(config)
    this.configs = [...this.configs.filter((c) => c.id !== id), config]
    this.invalidateToolIndex()
    await writeJson(this.path(), this.configs)
    if (opts?.connect !== false) {
      if (config.enabled) void this.connect(config)
      else await this.disconnect(id)
    }
    return redact(config)
  }

  async remove(id: string): Promise<void> {
    const config = this.configs.find((c) => c.id === id)
    this.standbyIds.delete(id)
    await this.disconnect(id)
    for (const ref of config?.secretKeys ?? []) {
      const name = ref.split(':').slice(1).join(':')
      await setSecret(secretKey('mcp', id, name), null)
    }
    await clearMcpOAuth(id).catch(() => undefined)
    if (id in this.cache) {
      delete this.cache[id]
      await this.persistCache().catch(() => undefined)
    }
    this.configs = this.configs.filter((c) => c.id !== id)
    this.invalidateToolIndex()
    await writeJson(this.path(), this.configs)
  }

  async setEnabled(id: string, enabled: boolean): Promise<McpServerStatus> {
    const config = this.require(id)
    config.enabled = enabled
    this.invalidateToolIndex()
    await writeJson(this.path(), this.configs)
    if (enabled) await this.connect(config)
    else {
      this.standbyIds.delete(id)
      await this.disconnect(id)
    }
    return this.statusOf(id)
  }

  async reconnect(id: string): Promise<McpServerStatus> {
    await this.connect(this.require(id))
    return this.statusOf(id)
  }

  async oauthStart(id: string): Promise<McpServerStatus> {
    if (!this.openExternal) {
      throw new Error('Opening a browser window for OAuth is unavailable in this environment.')
    }
    const config = this.require(id)
    const { expiresAt } = await startMcpOAuthFlow(config, this.openExternal)
    config.authMode = 'oauth'
    config.oauth = {
      ...config.oauth,
      authorized: true,
      ...(expiresAt ? { expiresAt } : {}),
    }
    config.enabled = true
    await writeJson(this.path(), this.configs)
    await this.connect(config)
    return this.statusOf(id)
  }

  async oauthRevoke(id: string): Promise<McpServerStatus> {
    const config = this.require(id)
    await clearMcpOAuth(id)
    if (config.oauth) {
      config.oauth = {
        ...config.oauth,
        authorized: false,
        expiresAt: undefined,
      }
    }
    await writeJson(this.path(), this.configs)
    if (config.enabled) await this.connect(config)
    return this.statusOf(id)
  }

  async hasMissingSecrets(id: string): Promise<boolean> {
    const config = this.configs.find((c) => c.id === id)
    if (!config?.secretKeys?.length) return false
    for (const ref of config.secretKeys) {
      const [target, ...rest] = ref.split(':')
      const name = rest.join(':')
      const bag = target === 'env' ? config.env : target === 'header' ? config.headers : undefined
      if (bag?.[name]) continue
      const saved = await getSecret(secretKey('mcp', id, name))
      if (!saved) return true
    }
    return false
  }

  test(config: Omit<McpServerConfig, 'id' | 'enabled'> & { id?: string }): Promise<McpTestResult> {
    return testServer(config)
  }

  async shutdown(): Promise<void> {
    this.standbyIds.clear()
    await this.cacheWriteChain.catch(() => undefined)
    await Promise.all([...this.clients.values()].map((c) => c.close()))
    this.clients.clear()
    this.invalidateToolIndex()
  }

  private require(id: string): McpServerConfig {
    const config = this.configs.find((c) => c.id === id)
    if (!config) throw new Error(`No MCP server with id "${id}".`)
    return config
  }

  private statusOf(id: string): McpServerStatus {
    const live = this.clients.get(id)?.status
    if (live) return live
    if (this.standbyIds.has(id)) {
      const cached = this.cache[id]
      if (cached) {
        return {
          id,
          state: 'connected',
          lazyStandby: true,
          tools: cached.tools,
          resources: cached.resources ?? [],
          prompts: cached.prompts ?? [],
        }
      }
    }
    return { id, state: 'off', tools: [], resources: [], prompts: [] }
  }

  private async connect(config: McpServerConfig): Promise<void> {
    this.standbyIds.delete(config.id)
    await this.disconnect(config.id)
    const client = new McpClient(config, () => {
      if (this.captureCache(config.id, client)) {
        void this.persistCache().catch(() => undefined)
      }
      this.invalidateToolIndex()
      this.onStatus(client.status)
    })
    this.clients.set(config.id, client)
    this.invalidateToolIndex()
    this.onStatus(client.status)
    await client.connect()
    if (this.captureCache(config.id, client)) {
      await this.persistCache().catch(() => undefined)
    }
    this.invalidateToolIndex()
    this.onStatus(client.status)
  }

  private async disconnect(id: string): Promise<void> {
    const client = this.clients.get(id)
    if (!client) return
    this.clients.delete(id)
    this.invalidateToolIndex()
    await client.close()
    this.onStatus({ id, state: 'off', tools: [], resources: [], prompts: [] })
  }

  /** Moves secret values out of the config and into encrypted storage. */
  private async storeSecrets(config: McpServerConfig): Promise<void> {
    for (const ref of config.secretKeys ?? []) {
      const [target, ...rest] = ref.split(':')
      const name = rest.join(':')
      const bag = target === 'env' ? config.env : target === 'header' ? config.headers : undefined
      const value = bag?.[name]
      if (value) {
        await setSecret(secretKey('mcp', config.id, name), value)
        bag![name] = ''
      }
    }
  }
}

function expose(serverId: string, toolName: string): string {
  return `${PREFIX}${serverId}__${toolName}`
}

/** Empties secret values before anything crosses to the renderer. */
function redact(config: McpServerConfig): McpServerConfig {
  const copy: McpServerConfig = { ...config, env: { ...config.env }, headers: { ...config.headers } }
  for (const ref of copy.secretKeys ?? []) {
    const [target, ...rest] = ref.split(':')
    const name = rest.join(':')
    if (target === 'env' && copy.env) copy.env[name] = ''
    if (target === 'header' && copy.headers) copy.headers[name] = ''
  }
  return copy
}
