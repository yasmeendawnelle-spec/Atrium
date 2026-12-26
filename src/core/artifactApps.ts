// Controlled host store, persistent KV storage, and rate-limited AI completion bridge
// for Atrium interactive Artifacts and standalone Pinned Desktop Micro-Apps ("Pin as App").
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveConversationTarget } from '../shared/orchestrator.ts'
import type {
  ArtifactAppKind,
  ArtifactAppStorageDelta,
  ArtifactCompleteRequest,
  ArtifactCompleteResult,
  ArtifactStorageDeleteResult,
  ArtifactStorageGetResult,
  ArtifactStorageListResult,
  PinArtifactAppDraft,
  PinnedArtifactApp,
  ProviderConfig,
} from '../shared/types.ts'

export type { ArtifactAppStorageDelta }
import type { ChatStore } from './chats.ts'
import { chat, endpointFor } from './providers/index.ts'
import type { SettingsStore } from './settings.ts'
import { newId, readJson, writeJson } from './store.ts'

export const MAX_ARTIFACT_STORAGE_KEY_LEN = 200
export const MAX_ARTIFACT_STORAGE_VALUE_BYTES = 256 * 1024
export const MAX_ARTIFACT_STORAGE_KEYS = 200
export const MAX_ARTIFACT_STORAGE_TOTAL_BYTES = 2 * 1024 * 1024
export const MAX_ARTIFACT_COMPLETE_PROMPT_CHARS = 32_000
export const MAX_ARTIFACT_COMPLETE_SYSTEM_CHARS = 8_000
const RATE_LIMIT_WINDOW_MS = 60_000
const RATE_LIMIT_MAX_CALLS = 20
const MAX_CONCURRENT_COMPLETIONS = 3

interface PersistedAppMeta {
  id: string
  identifier: string
  title: string
  kind: ArtifactAppKind
  language?: string
  icon?: string
  conversationId?: string
  workspace?: string
  alwaysOnTop?: boolean
  createdAt: number
  updatedAt: number
  lastOpenedAt?: number
}

interface ScopeStorageData {
  entries: Record<string, string>
  updatedAt: number
}

function normalizeScopeKey(scopeId: string, shared?: boolean): string {
  if (shared) return 'shared'
  const clean = (scopeId || '').trim()
  if (!clean) throw new Error('Artifact storage scopeId is required.')
  if (clean.startsWith('app:')) return clean
  return clean
}

function storageFilenameForScope(scopeKey: string): string {
  const slug = scopeKey
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48)
  const hash = createHash('sha256').update(scopeKey).digest('hex').slice(0, 16)
  return `${slug || 'scope'}-${hash}.json`
}

function validateStorageKey(key: string): string {
  if (typeof key !== 'string') throw new Error('Storage key must be a string.')
  const trimmed = key.trim()
  if (!trimmed) throw new Error('Storage key cannot be empty.')
  if (trimmed.length > MAX_ARTIFACT_STORAGE_KEY_LEN) {
    throw new Error(`Storage key exceeds maximum length (${MAX_ARTIFACT_STORAGE_KEY_LEN} characters).`)
  }
  return trimmed
}

function computeStorageStats(entries: Record<string, string>): { count: number; bytes: number } {
  let count = 0
  let bytes = 0
  for (const [k, v] of Object.entries(entries)) {
    count++
    bytes += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8')
  }
  return { count, bytes }
}

function normalizeKind(kind: string): ArtifactAppKind {
  if (kind === 'react' || kind === 'html' || kind === 'svg' || kind === 'mermaid') return kind
  return 'html'
}

export class ArtifactAppManager {
  private readonly rootDir: string
  private readonly indexFile: string
  private readonly sourcesDir: string
  private readonly storageDir: string
  private readonly settings: SettingsStore
  private readonly chats: ChatStore
  private readonly onChange?: (apps: PinnedArtifactApp[]) => void
  private readonly onStorageChange?: (delta: ArtifactAppStorageDelta) => void
  private readonly onBeforeModelCall?: (provider: ProviderConfig, model: string) => Promise<void>

  private metas: PersistedAppMeta[] = []
  private readonly sourceCache = new Map<string, string>()
  private readonly storageCache = new Map<string, ScopeStorageData>()
  private readonly completionTimestamps = new Map<string, number[]>()
  private activeCompletions = 0

  constructor(opts: {
    dataDir: string
    settings: SettingsStore
    chats: ChatStore
    onChange?: (apps: PinnedArtifactApp[]) => void
    onStorageChange?: (delta: ArtifactAppStorageDelta) => void
    onBeforeModelCall?: (provider: ProviderConfig, model: string) => Promise<void>
  }) {
    this.rootDir = join(opts.dataDir, 'artifact-apps')
    this.indexFile = join(this.rootDir, 'index.json')
    this.sourcesDir = join(this.rootDir, 'sources')
    this.storageDir = join(this.rootDir, 'storage')
    this.settings = opts.settings
    this.chats = opts.chats
    this.onChange = opts.onChange
    this.onStorageChange = opts.onStorageChange
    this.onBeforeModelCall = opts.onBeforeModelCall
  }

  async load(): Promise<void> {
    await mkdir(this.sourcesDir, { recursive: true })
    await mkdir(this.storageDir, { recursive: true })
    const saved = await readJson<PersistedAppMeta[]>(this.indexFile, [])
    this.metas = Array.isArray(saved) ? saved.filter((m) => Boolean(m && typeof m.id === 'string')) : []
  }

  private sourceFile(id: string): string {
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '')
    return join(this.sourcesDir, `${safeId}.txt`)
  }

  private async readSource(id: string): Promise<string> {
    const cached = this.sourceCache.get(id)
    if (cached !== undefined) return cached
    try {
      const content = await readFile(this.sourceFile(id), 'utf8')
      this.sourceCache.set(id, content)
      return content
    } catch {
      return ''
    }
  }

  private async writeSource(id: string, content: string): Promise<void> {
    await mkdir(this.sourcesDir, { recursive: true })
    await writeFile(this.sourceFile(id), content, 'utf8')
    this.sourceCache.set(id, content)
  }

  private async loadScopeStorage(scopeKey: string): Promise<ScopeStorageData> {
    const cached = this.storageCache.get(scopeKey)
    if (cached) return cached
    const file = join(this.storageDir, storageFilenameForScope(scopeKey))
    const raw = await readJson<ScopeStorageData>(file, { entries: {}, updatedAt: 0 })
    const cleanEntries: Record<string, string> = {}
    if (raw && raw.entries && typeof raw.entries === 'object') {
      for (const [k, v] of Object.entries(raw.entries)) {
        if (typeof k === 'string' && typeof v === 'string') cleanEntries[k] = v
      }
    }
    const data: ScopeStorageData = { entries: cleanEntries, updatedAt: raw?.updatedAt ?? 0 }
    this.storageCache.set(scopeKey, data)
    return data
  }

  private async saveScopeStorage(scopeKey: string, data: ScopeStorageData): Promise<void> {
    await mkdir(this.storageDir, { recursive: true })
    const file = join(this.storageDir, storageFilenameForScope(scopeKey))
    data.updatedAt = Date.now()
    this.storageCache.set(scopeKey, data)
    await writeJson(file, data)
  }

  private async hydrate(meta: PersistedAppMeta): Promise<PinnedArtifactApp> {
    const [content, scopeData] = await Promise.all([
      this.readSource(meta.id),
      this.loadScopeStorage(`app:${meta.id}`),
    ])
    const stats = computeStorageStats(scopeData.entries)
    return {
      ...meta,
      content,
      storageKeysCount: stats.count,
      storageBytes: stats.bytes,
    }
  }

  async list(): Promise<PinnedArtifactApp[]> {
    const sorted = [...this.metas].sort((a, b) => b.updatedAt - a.updatedAt)
    return Promise.all(sorted.map((m) => this.hydrate(m)))
  }

  async get(id: string): Promise<PinnedArtifactApp | null> {
    const meta = this.metas.find((m) => m.id === id)
    if (!meta) return null
    return this.hydrate(meta)
  }

  private async saveIndexAndNotify(): Promise<PinnedArtifactApp[]> {
    await writeJson(this.indexFile, this.metas)
    const items = await this.list()
    this.onChange?.(items)
    return items
  }

  async pin(draft: PinArtifactAppDraft): Promise<PinnedArtifactApp> {
    const title = (draft.title || '').trim() || 'Untitled App'
    const identifier = (draft.identifier || '').trim() || newId('art')
    const kind = normalizeKind(draft.kind)
    const content = typeof draft.content === 'string' ? draft.content : ''
    if (!content.trim()) throw new Error('Artifact content cannot be empty.')

    const now = Date.now()
    let existing = draft.id ? this.metas.find((m) => m.id === draft.id) : undefined
    if (!existing) {
      existing = this.metas.find(
        (m) =>
          m.identifier.toLowerCase() === identifier.toLowerCase() &&
          ((draft.conversationId && m.conversationId === draft.conversationId) || (!draft.conversationId && !m.conversationId)),
      )
    }

    if (existing) {
      existing.title = title
      existing.kind = kind
      existing.identifier = identifier
      if (draft.language !== undefined) existing.language = draft.language
      if (draft.icon !== undefined) existing.icon = draft.icon
      if (draft.conversationId !== undefined) existing.conversationId = draft.conversationId
      if (draft.workspace !== undefined) existing.workspace = draft.workspace
      if (draft.alwaysOnTop !== undefined) existing.alwaysOnTop = draft.alwaysOnTop
      existing.updatedAt = now
      await this.writeSource(existing.id, content)
      await this.saveIndexAndNotify()
      return this.hydrate(existing)
    }

    const id = newId('app')
    const meta: PersistedAppMeta = {
      id,
      identifier,
      title,
      kind,
      language: draft.language,
      icon: draft.icon,
      conversationId: draft.conversationId,
      workspace: draft.workspace,
      alwaysOnTop: Boolean(draft.alwaysOnTop),
      createdAt: now,
      updatedAt: now,
    }
    this.metas.unshift(meta)
    await this.writeSource(id, content)

    // Seed app storage from preview storage if the user already interacted with this artifact in chat!
    if (draft.conversationId) {
      const previewScope = `preview:${draft.conversationId}:${identifier.toLowerCase()}`
      const previewStorage = await this.loadScopeStorage(previewScope)
      if (Object.keys(previewStorage.entries).length > 0) {
        await this.saveScopeStorage(`app:${id}`, {
          entries: { ...previewStorage.entries },
          updatedAt: now,
        })
      }
    }

    await this.saveIndexAndNotify()
    return this.hydrate(meta)
  }

  async updateMeta(
    id: string,
    patch: { title?: string; icon?: string; alwaysOnTop?: boolean; markOpened?: boolean },
  ): Promise<PinnedArtifactApp> {
    const meta = this.metas.find((m) => m.id === id)
    if (!meta) throw new Error(`Pinned app "${id}" not found.`)
    if (patch.title !== undefined && patch.title.trim()) meta.title = patch.title.trim()
    if (patch.icon !== undefined) meta.icon = patch.icon || undefined
    if (patch.alwaysOnTop !== undefined) meta.alwaysOnTop = Boolean(patch.alwaysOnTop)
    if (patch.markOpened) meta.lastOpenedAt = Date.now()
    meta.updatedAt = Date.now()
    await this.saveIndexAndNotify()
    return this.hydrate(meta)
  }

  async remove(id: string, opts?: { deleteStorage?: boolean }): Promise<boolean> {
    const idx = this.metas.findIndex((m) => m.id === id)
    if (idx < 0) return false
    this.metas.splice(idx, 1)
    this.sourceCache.delete(id)
    await rm(this.sourceFile(id), { force: true }).catch(() => undefined)
    if (opts?.deleteStorage !== false) {
      const scopeKey = `app:${id}`
      this.storageCache.delete(scopeKey)
      await rm(join(this.storageDir, storageFilenameForScope(scopeKey)), { force: true }).catch(() => undefined)
    }
    await this.saveIndexAndNotify()
    return true
  }

  // ---- Controlled Persistent KV Storage ----

  private emitStorageDelta(scopeKey: string, data: ScopeStorageData): void {
    if (!scopeKey.startsWith('app:') || !this.onStorageChange) return
    const appId = scopeKey.slice(4)
    if (!appId) return
    const stats = computeStorageStats(data.entries)
    this.onStorageChange({
      appId,
      storageKeysCount: stats.count,
      storageBytes: stats.bytes,
      updatedAt: data.updatedAt,
    })
  }

  async storageGet(scopeId: string, key: string, shared = false): Promise<ArtifactStorageGetResult | null> {
    const cleanKey = validateStorageKey(key)
    const scopeKey = normalizeScopeKey(scopeId, shared)
    const data = await this.loadScopeStorage(scopeKey)
    if (!(cleanKey in data.entries)) return null
    return { key: cleanKey, value: data.entries[cleanKey]!, shared: Boolean(shared) }
  }

  async storageSet(scopeId: string, key: string, value: string, shared = false): Promise<ArtifactStorageGetResult> {
    const cleanKey = validateStorageKey(key)
    const strVal = typeof value === 'string' ? value : JSON.stringify(value ?? '')
    const valBytes = Buffer.byteLength(strVal, 'utf8')
    if (valBytes > MAX_ARTIFACT_STORAGE_VALUE_BYTES) {
      throw new Error(`Storage value exceeds single-key limit (${MAX_ARTIFACT_STORAGE_VALUE_BYTES} bytes).`)
    }

    const scopeKey = normalizeScopeKey(scopeId, shared)
    const data = await this.loadScopeStorage(scopeKey)
    const isNewKey = !(cleanKey in data.entries)
    if (isNewKey && Object.keys(data.entries).length >= MAX_ARTIFACT_STORAGE_KEYS) {
      throw new Error(`Storage key limit reached (${MAX_ARTIFACT_STORAGE_KEYS} keys per app).`)
    }

    const nextEntries = { ...data.entries, [cleanKey]: strVal }
    const stats = computeStorageStats(nextEntries)
    if (stats.bytes > MAX_ARTIFACT_STORAGE_TOTAL_BYTES) {
      throw new Error(`App storage quota exceeded (${MAX_ARTIFACT_STORAGE_TOTAL_BYTES} bytes max).`)
    }

    data.entries = nextEntries
    await this.saveScopeStorage(scopeKey, data)
    this.emitStorageDelta(scopeKey, data)
    return { key: cleanKey, value: strVal, shared: Boolean(shared) }
  }

  async storageDelete(scopeId: string, key: string, shared = false): Promise<ArtifactStorageDeleteResult> {
    const cleanKey = validateStorageKey(key)
    const scopeKey = normalizeScopeKey(scopeId, shared)
    const data = await this.loadScopeStorage(scopeKey)
    const existed = cleanKey in data.entries
    if (existed) {
      delete data.entries[cleanKey]
      await this.saveScopeStorage(scopeKey, data)
      this.emitStorageDelta(scopeKey, data)
    }
    return { key: cleanKey, deleted: existed, shared: Boolean(shared) }
  }

  async storageList(scopeId: string, prefix?: string, shared = false): Promise<ArtifactStorageListResult> {
    const scopeKey = normalizeScopeKey(scopeId, shared)
    const data = await this.loadScopeStorage(scopeKey)
    const cleanPrefix = typeof prefix === 'string' ? prefix : ''
    const keys = Object.keys(data.entries)
      .filter((k) => !cleanPrefix || k.startsWith(cleanPrefix))
      .sort()
    return {
      keys,
      ...(cleanPrefix ? { prefix: cleanPrefix } : {}),
      shared: Boolean(shared),
    }
  }

  async storageClear(scopeId: string): Promise<{ clearedKeys: number }> {
    const scopeKey = normalizeScopeKey(scopeId, false)
    const data = await this.loadScopeStorage(scopeKey)
    const clearedKeys = Object.keys(data.entries).length
    data.entries = {}
    await this.saveScopeStorage(scopeKey, data)
    this.emitStorageDelta(scopeKey, data)
    return { clearedKeys }
  }

  // ---- Controlled Sandboxed AI Completion Bridge ----

  async complete(req: ArtifactCompleteRequest): Promise<ArtifactCompleteResult> {
    const scopeKey = normalizeScopeKey(req.scopeId || 'ephemeral', false)
    const prompt = typeof req.prompt === 'string' ? req.prompt.trim() : ''
    if (!prompt) throw new Error('Completion prompt cannot be empty.')
    if (prompt.length > MAX_ARTIFACT_COMPLETE_PROMPT_CHARS) {
      throw new Error(`Prompt exceeds maximum length (${MAX_ARTIFACT_COMPLETE_PROMPT_CHARS} chars).`)
    }
    const customSystem =
      typeof req.system === 'string' && req.system.trim()
        ? req.system.trim().slice(0, MAX_ARTIFACT_COMPLETE_SYSTEM_CHARS)
        : 'You are an AI engine embedded inside a sandboxed Atrium Artifact micro-app. Follow the prompt instructions directly and concisely.'

    const now = Date.now()
    for (const [k, stamps] of this.completionTimestamps.entries()) {
      const fresh = stamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS)
      if (fresh.length === 0) this.completionTimestamps.delete(k)
      else if (fresh.length !== stamps.length) this.completionTimestamps.set(k, fresh)
    }
    const history = this.completionTimestamps.get(scopeKey) ?? []
    if (history.length >= RATE_LIMIT_MAX_CALLS) {
      throw new Error(`Rate limit exceeded for this app (${RATE_LIMIT_MAX_CALLS} AI calls per minute).`)
    }
    if (this.activeCompletions >= MAX_CONCURRENT_COMPLETIONS) {
      throw new Error('Too many concurrent Artifact AI requests. Please wait a moment.')
    }

    const conv = req.conversationId ? await this.chats.get(req.conversationId) : null
    const resolved = resolveConversationTarget(
      this.settings.listProviders(),
      this.settings.get().activeProviderId,
      conv,
    )
    const provider = resolved?.provider ?? this.settings.activeProvider()
    const model = resolved?.model ?? provider?.model ?? ''
    if (!provider || !model) {
      throw new Error('No active AI provider/model is configured in Atrium.')
    }
    const apiKey = await this.settings.providerKey(provider.id)
    const isLocal = /^https?:\/\/(localhost|127\.)/.test(provider.baseUrl)
    if (!apiKey && !isLocal) {
      throw new Error(`API key missing for provider "${provider.name}".`)
    }

    history.push(now)
    this.completionTimestamps.set(scopeKey, history)
    this.activeCompletions++
    try {
      await this.onBeforeModelCall?.(provider, model)
      const endpoint = endpointFor(provider, apiKey, { model })
      const maxTokens = Math.min(4096, Math.max(64, Math.round(req.maxTokens ?? 1536)))
      const res = await chat(
        provider.protocol,
        endpoint,
        {
          model,
          system: customSystem,
          messages: [{ role: 'user', text: prompt }],
          tools: [],
          maxTokens,
          signal: AbortSignal.timeout(45_000),
        },
        { onText: () => undefined },
      )
      return {
        text: res.text,
        model,
      }
    } finally {
      this.activeCompletions = Math.max(0, this.activeCompletions - 1)
    }
  }
}
