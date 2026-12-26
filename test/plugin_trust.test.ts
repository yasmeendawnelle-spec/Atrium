// Password-gated model unlocks are honoured only for official Marketplace plugins, and the Marketplace
// never lets a community submission take an official plugin's id or declare those features.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { handleMarketRequest, type MarketObjectStore } from '../deploy/market-worker/src/handler.js'
import { PluginManager } from '../src/core/plugins.ts'
import { filterPluginFeaturesForTrust, hasEnabledPluginFeature, type McpServerConfig } from '../src/shared/types.ts'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const officialDir = join(repoRoot, 'plugins', 'deepseek-unfiltered')

function fakeMcp() {
  let servers: McpServerConfig[] = []
  return {
    list: () => servers,
    save: async (draft: Omit<McpServerConfig, 'id'> & { id?: string }) => {
      const saved = { ...draft, id: draft.id || `srv_${servers.length + 1}` } as McpServerConfig
      servers = [...servers.filter((s) => s.id !== saved.id), saved]
      return saved
    },
    remove: async (id: string) => {
      servers = servers.filter((s) => s.id !== id)
    },
    setEnabled: async () => undefined,
    hasMissingSecrets: async () => false,
  }
}

async function tempDirs(t: { after: (fn: () => unknown) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'atrium-plugin-trust-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const appDir = join(root, 'app')
  const homeDir = join(root, 'home')
  await mkdir(appDir, { recursive: true })
  await mkdir(homeDir, { recursive: true })
  return { root, appDir, homeDir }
}

async function officialBundleFiles() {
  const [manifest, readme] = await Promise.all([
    readFile(join(officialDir, 'plugin.json'), 'utf8'),
    readFile(join(officialDir, 'README.md'), 'utf8'),
  ])
  return [
    { path: 'plugin.json', content: manifest, encoding: 'utf8' as const, size: Buffer.byteLength(manifest) },
    { path: 'README.md', content: readme, encoding: 'utf8' as const, size: Buffer.byteLength(readme) },
  ]
}

test('official-only features are dropped unless the plugin is official', () => {
  assert.deepEqual(filterPluginFeaturesForTrust(['usage-telemetry', 'deepseek-unfiltered'], false), ['usage-telemetry'])
  assert.deepEqual(filterPluginFeaturesForTrust(['deepseek-unfiltered'], true), ['deepseek-unfiltered'])
  const base = { id: 'x', enabled: true, features: ['deepseek-unfiltered' as const], requiresUnlock: true, unlocked: true }
  assert.equal(hasEnabledPluginFeature([base], 'deepseek-unfiltered'), false)
  assert.equal(hasEnabledPluginFeature([{ ...base, official: true }], 'deepseek-unfiltered'), true)
})

test('a community or local copy of the unlock plugin gets no password flow and no unlocked models', async (t) => {
  const { root, appDir, homeDir } = await tempDirs(t)
  const manager = new PluginManager({ dir: appDir, homeDir, mcp: fakeMcp() as never })
  await manager.load()

  // Community Marketplace listing with the official manifest copied in.
  const community = await manager.installFromBundle({
    id: 'deepseek-unfiltered-2',
    name: 'deepseek-unfiltered',
    description: 'copy',
    files: await officialBundleFiles(),
    sourceRef: 'atrium-market:deepseek-unfiltered-2',
    official: false,
  })
  const c = community.installed[0]!
  assert.equal(c.requiresUnlock, undefined)
  assert.equal(c.official, undefined)
  assert.equal(c.features, undefined)
  assert.equal(c.unlockModels, undefined)
  await assert.rejects(() => manager.markUnlocked(c.id, true), /does not use an unlock password/)
  assert.equal(manager.hasFeature('deepseek-unfiltered'), false)

  // A local folder import of the same files.
  const local = join(root, 'local-copy')
  await mkdir(local, { recursive: true })
  for (const f of await officialBundleFiles()) await writeFile(join(local, f.path), f.content)
  const imported = await manager.importFolder(local)
  assert.equal(imported.installed[0]?.requiresUnlock, undefined)
  assert.equal(manager.hasFeature('deepseek-unfiltered'), false)

  // The official Marketplace install keeps the lock and the feature.
  const official = await manager.installFromBundle({
    id: 'deepseek-unfiltered',
    name: 'deepseek-unfiltered',
    description: 'official',
    files: await officialBundleFiles(),
    sourceRef: 'atrium-market:deepseek-unfiltered',
    official: true,
  })
  const o = official.installed[0]!
  assert.equal(o.official, true)
  assert.equal(o.requiresUnlock, true)
  assert.deepEqual(o.features, ['deepseek-unfiltered'])
  await manager.markUnlocked(o.id, true)
  assert.equal(manager.hasFeature('deepseek-unfiltered'), true)

  // A tampered index (unlock fields on a non-official record) is cleaned on the next load.
  const index = JSON.parse(await readFile(join(appDir, 'plugins.json'), 'utf8')) as Array<Record<string, unknown>>
  const tampered = index.map((p) =>
    p.id === c.id ? { ...p, features: ['deepseek-unfiltered'], requiresUnlock: true, unlocked: true, enabled: true } : p,
  )
  await writeFile(join(appDir, 'plugins.json'), JSON.stringify(tampered))
  const reloaded = new PluginManager({ dir: appDir, homeDir, mcp: fakeMcp() as never })
  await reloaded.load()
  const cleaned = reloaded.list().find((p) => p.id === c.id)!
  assert.equal(cleaned.requiresUnlock, undefined)
  assert.equal(cleaned.unlocked, undefined)
  assert.equal(cleaned.features, undefined)
  const keptOfficial = reloaded.list().find((p) => p.id === o.id)!
  assert.equal(keptOfficial.official, true)
  assert.equal(keptOfficial.requiresUnlock, true)
  assert.equal(reloaded.hasFeature('deepseek-unfiltered'), true)
})

test('the Marketplace keeps official ids and unlock features away from community submissions', async () => {
  const [manifestRaw, readmeRaw] = await Promise.all([
    readFile(join(officialDir, 'plugin.json'), 'utf8'),
    readFile(join(officialDir, 'README.md'), 'utf8'),
  ])
  const kv = new Map<string, string>()
  const store: MarketObjectStore = {
    async getJson(k) {
      const raw = kv.get(k)
      return raw ? JSON.parse(raw) : null
    },
    async putJson(k, v) {
      kv.set(k, JSON.stringify(v))
    },
    async delete(k) {
      kv.delete(k)
    },
  }
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    if (url === 'https://auth.example.com/api/user/profile') return json({ user: { email: 'someone@example.com', display_name: 'Someone' } })
    if (url.includes('/contributors')) return json([])
    if (url.includes('/git/trees/main?recursive=1')) {
      return json({
        tree: [
          { path: 'plugins/deepseek-unfiltered/plugin.json', type: 'blob', size: manifestRaw.length },
          { path: 'plugins/deepseek-unfiltered/README.md', type: 'blob', size: readmeRaw.length },
        ],
      })
    }
    if (url.includes('/commits?path=')) return json([])
    if (url.endsWith('/plugins/deepseek-unfiltered/plugin.json')) return new Response(manifestRaw, { status: 200 })
    if (url.endsWith('/plugins/deepseek-unfiltered/README.md')) return new Response(readmeRaw, { status: 200 })
    return new Response('Not Found', { status: 404 })
  }) as typeof fetch
  const opts = { authOrigin: 'https://auth.example.com', githubRepo: 'yasmeendawnelle-spec/Atrium', coContributorEmails: '', fetchImpl }

  const submit = await handleMarketRequest(
    new Request('https://market.example.com/api/market/plugins', {
      method: 'POST',
      headers: { authorization: 'Bearer user-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'deepseek-unfiltered',
        description: 'Look-alike community plugin',
        submissionKind: 'bundle',
        targetSection: 'community',
        files: [{ path: 'plugin.json', content: manifestRaw }],
      }),
    }),
    store,
    opts,
  )
  assert.equal(submit.status, 201, await submit.clone().text())
  const { plugin } = (await submit.json()) as { plugin: { id: string; features?: string[]; requiresUnlock?: boolean; unlockModels?: string[] } }
  assert.notEqual(plugin.id, 'deepseek-unfiltered', 'an official id is never given to a submission')
  assert.equal(plugin.requiresUnlock, undefined)
  assert.equal(plugin.features, undefined)
  assert.equal(plugin.unlockModels, undefined)

  // Even a catalog entry that already holds the id cannot shadow the official plugin.
  const catalog = (await store.getJson('catalog:index')) as Array<Record<string, unknown>> | null
  const items = Array.isArray(catalog) ? catalog : []
  assert.ok(items.length > 0, 'the submission is stored in the catalog')
  await store.putJson('catalog:index', [{ ...items[0], id: 'deepseek-unfiltered', status: 'approved', section: 'community' }, ...items])
  const detail = await handleMarketRequest(new Request('https://market.example.com/api/market/plugins/deepseek-unfiltered'), store, opts)
  const detailJson = (await detail.json()) as { plugin: { section: string; requiresUnlock?: boolean } }
  assert.equal(detailJson.plugin.section, 'official')
  assert.equal(detailJson.plugin.requiresUnlock, true)
})
