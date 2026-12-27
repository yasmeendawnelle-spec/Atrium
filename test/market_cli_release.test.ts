// Regression tests for Wave 0/1/2 Market Worker security, Plugin Version Gate, CLI hardening,
// Supply-chain/release/CI workflows, updates-worker multi-platform KV, and VS Code diagnostics hash.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  handleMarketRequest,
  serializePublicPlugin,
  validateAvatar,
  type MarketObjectStore,
} from '../deploy/market-worker/src/handler.js'
import { handleUpdateRequest, type UpdateObjectStore } from '../deploy/updates-worker/src/range.js'
import { formatSubcommandHelp, parseCliArgs } from '../src/cli/args.ts'
import { CLI_VERSION, runCli } from '../src/cli/index.ts'
import { askSecretLine, maskSubmittedPromptEcho } from '../src/cli/repl.ts'
import { buildOpenExternalCommand } from '../src/cli/secrets.ts'

interface BumpCheckResult {
  ok: boolean
  version: string | null
  locations: Array<{ file: string; version: string | null }>
  pluginChecks: Array<{ id: string; minAppVersion: string | null; maxAppVersion: string | null }>
  errors: string[]
}

interface BumpWriteResult {
  ok: boolean
  version: string
  dryRun: boolean
  updatedFiles: string[]
}

async function importScriptModule<T>(relPath: string): Promise<T> {
  const url = new URL(relPath, import.meta.url).href
  return (await import(url)) as T
}

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

function createTrackedKvStore() {
  const map = new Map<string, unknown>()
  const putKeys: string[] = []
  const store: MarketObjectStore = {
    async getJson(key: string) {
      return map.has(key) ? structuredClone(map.get(key)) : null
    },
    async putJson(key: string, value: unknown) {
      putKeys.push(key)
      map.set(key, structuredClone(value))
    },
    async delete(key: string) {
      map.delete(key)
    },
  }
  return { map, putKeys, store }
}

function createUpdateKvStore(entries: Record<string, string | Uint8Array>): UpdateObjectStore {
  const map = new Map<string, string | Uint8Array>(Object.entries(entries))
  return {
    async getJson(key: string) {
      const val = map.get(key)
      return typeof val === 'string' ? (JSON.parse(val) as Record<string, unknown>) : null
    },
    async putJson(key: string, value: unknown) {
      map.set(key, JSON.stringify(value))
    },
    async getStream(key: string) {
      const val = map.get(key)
      if (val == null) return null
      const bytes = val instanceof Uint8Array ? val : new TextEncoder().encode(val)
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
      })
    },
    async getArrayBuffer(key: string) {
      const val = map.get(key)
      if (val == null) return null
      const bytes = val instanceof Uint8Array ? val : new TextEncoder().encode(val)
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      return copy.buffer
    },
  }
}

function makeAuthFetch(users: Record<string, { email: string; display_name: string; avatar: string | null }>) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/api/user/profile')) {
      const token = (new Headers(init?.headers).get('authorization') || '').replace(/^Bearer\s+/i, '').trim()
      const user = users[token]
      if (!user) return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })
      return new Response(JSON.stringify({ user }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
  }) as typeof fetch
}

function collectStream(): { stream: PassThrough; text: () => string } {
  const stream = new PassThrough()
  const chunks: Buffer[] = []
  stream.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))))
  return { stream, text: () => Buffer.concat(chunks).toString('utf8') }
}

test('P0 #11: Market Worker strips PII publicly, rejects SVG avatars, shards install-ping without clobbering catalog:index, rate limits, and returns 400 on bad URI encoding', async () => {
  // 1. validateAvatar rejects SVG XSS payloads and non-raster data URLs, allows raster + HTTP(S)
  assert.equal(validateAvatar('data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+'), null)
  assert.equal(validateAvatar('data:image/svg+xml;utf8,<svg onload=alert(1)></svg>'), null)
  assert.equal(validateAvatar('DATA:IMAGE/SVG+XML;BASE64,PHN2Zz4='), null)
  assert.equal(validateAvatar('data:text/html;base64,PHNjcmlwdD4='), null)
  assert.equal(validateAvatar('javascript:alert(1)'), null)
  assert.equal(validateAvatar('data:image/png;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=')
  assert.equal(validateAvatar('data:image/webp;base64,UklGRg=='), 'data:image/webp;base64,UklGRg==')
  assert.equal(validateAvatar('https://avatars.example.com/u/1.png'), 'https://avatars.example.com/u/1.png')

  // 2. serializePublicPlugin strips author.email and reviewedBy
  const sanitized = serializePublicPlugin({
    id: 'demo',
    author: { name: 'Alice', email: 'alice@private.test', avatar: null, role: 'community' },
    reviewedBy: 'reviewer@private.test',
    reviewNote: 'Looks good',
  })
  assert.equal('reviewedBy' in sanitized, false)
  assert.equal('email' in (sanitized.author as Record<string, unknown>), false)
  assert.equal((sanitized.author as Record<string, unknown>).name, 'Alice')

  // 3. End-to-end handler: public catalog/detail strip PII, admin review queue retains PII
  const { store, putKeys } = createTrackedKvStore()
  const authFetch = makeAuthFetch({
    'tok-admin': { email: 'admin@atrium.test', display_name: 'Admin', avatar: 'https://img.example.com/a.png' },
    'tok-author': { email: 'author@private.test', display_name: 'Author', avatar: 'https://img.example.com/b.png' },
  })
  let now = 1_700_000_000_000
  const opts = {
    authOrigin: 'https://auth.example.com',
    coContributorEmails: 'admin@atrium.test',
    fetchImpl: authFetch,
    installPingLimit: 3,
    installPingWindowMs: 60_000,
    now: () => now,
  }

  const submitRes = await handleMarketRequest(
    new Request('https://market.example.com/api/market/plugins', {
      method: 'POST',
      headers: { authorization: 'Bearer tok-author', 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Public Safe Plugin',
        description: 'Tests PII redaction and sharded install counts',
        submissionKind: 'bundle',
        authorAvatar: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        files: [{ path: 'plugin.json', content: '{"name":"Public Safe Plugin"}', encoding: 'utf8', size: 29 }],
      }),
    }),
    store,
    opts,
  )
  assert.equal(submitRes.status, 201)
  const submitted = (await submitRes.json()) as { plugin: { id: string; author: { avatar: string | null } } }
  // SVG avatar in submission body was rejected and fell back to verified raster/HTTP profile avatar
  assert.equal(submitted.plugin.author.avatar, 'https://img.example.com/b.png')

  // Reviewer approves
  const approveRes = await handleMarketRequest(
    new Request(`https://market.example.com/api/market/review/${submitted.plugin.id}`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-admin', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', note: 'Approved cleanly' }),
    }),
    store,
    opts,
  )
  assert.equal(approveRes.status, 200)

  // Admin review queue still works and includes admin metadata
  const queueRes = await handleMarketRequest(
    new Request('https://market.example.com/api/market/review/queue', {
      headers: { authorization: 'Bearer tok-admin' },
    }),
    store,
    opts,
  )
  assert.equal(queueRes.status, 200)
  const queueJson = (await queueRes.json()) as { approved: Array<{ author: { email?: string }; reviewedBy?: string }> }
  assert.equal(queueJson.approved[0]?.author.email, 'author@private.test')
  assert.equal(queueJson.approved[0]?.reviewedBy, 'admin@atrium.test')

  // Public catalog strips author.email and reviewedBy
  const catRes = await handleMarketRequest(new Request('https://market.example.com/api/market/catalog'), store, opts)
  const catJson = (await catRes.json()) as {
    community: Array<{ id: string; author: Record<string, unknown>; reviewedBy?: string; installCount: number }>
  }
  assert.equal(catJson.community.length, 1)
  assert.equal('email' in catJson.community[0]!.author, false)
  assert.equal('reviewedBy' in catJson.community[0]!, false)

  // Public detail strips author.email and reviewedBy
  const detailRes = await handleMarketRequest(
    new Request(`https://market.example.com/api/market/plugins/${submitted.plugin.id}`),
    store,
    opts,
  )
  const detailJson = (await detailRes.json()) as { plugin: { author: Record<string, unknown>; reviewedBy?: string } }
  assert.equal('email' in detailJson.plugin.author, false)
  assert.equal('reviewedBy' in detailJson.plugin, false)

  // my-submissions strips reviewer's email
  const myRes = await handleMarketRequest(
    new Request('https://market.example.com/api/market/my-submissions', {
      headers: { authorization: 'Bearer tok-author' },
    }),
    store,
    opts,
  )
  const myJson = (await myRes.json()) as { items: Array<{ reviewedBy?: string }> }
  assert.equal('reviewedBy' in myJson.items[0]!, false)

  // 4. install-ping writes ONLY to sharded installs:${id} key and NEVER clobbers catalog:index; rate limit returns 429
  putKeys.length = 0
  for (let i = 1; i <= 3; i += 1) {
    const pingRes = await handleMarketRequest(
      new Request(`https://market.example.com/api/market/plugins/${submitted.plugin.id}/install-ping`, {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.10' },
      }),
      store,
      opts,
    )
    assert.equal(pingRes.status, 200)
    assert.equal(((await pingRes.json()) as { installCount: number }).installCount, i)
  }
  assert.equal(putKeys.includes('catalog:index'), false, 'install-ping must NEVER overwrite catalog:index')
  assert.ok(putKeys.includes(`installs:${submitted.plugin.id}`))

  // 4th rapid ping from same IP hits rate limit (429)
  const limitedRes = await handleMarketRequest(
    new Request(`https://market.example.com/api/market/plugins/${submitted.plugin.id}/install-ping`, {
      method: 'POST',
      headers: { 'cf-connecting-ip': '203.0.113.10' },
    }),
    store,
    opts,
  )
  assert.equal(limitedRes.status, 429)
  assert.ok(Number(limitedRes.headers.get('retry-after')) >= 1)

  // Merged installCount appears on catalog and detail reads
  const catAfter = (await (await handleMarketRequest(new Request('https://market.example.com/api/market/catalog'), store, opts)).json()) as {
    community: Array<{ installCount: number }>
  }
  assert.equal(catAfter.community[0]?.installCount, 3)

  // 5. Malformed percent-encoding returns HTTP 400 across all routes instead of 500
  for (const req of [
    new Request('https://market.example.com/api/market/plugins/%E0%A4%A'),
    new Request('https://market.example.com/api/market/plugins/%ZZ/install-ping', { method: 'POST' }),
    new Request('https://market.example.com/api/market/review/%E0%A4%A', {
      method: 'POST',
      headers: { authorization: 'Bearer tok-admin', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' }),
    }),
    new Request('https://market.example.com/api/market/plugins/%E0%A4%A', {
      method: 'DELETE',
      headers: { authorization: 'Bearer tok-admin' },
    }),
  ]) {
    const res = await handleMarketRequest(req, store, opts)
    assert.equal(res.status, 400, `Expected 400 for malformed path ${req.url}, got ${res.status}`)
  }
})

test('P0 #12: plugins/live requires 1.3.2, checkDownloadAppVersion enforces clientVer regardless of intent, and repo official plugins win over KV everywhere', async () => {
  const liveManifestRaw = await readFile(join(repoRoot, 'plugins', 'live', 'plugin.json'), 'utf8')
  const liveManifest = JSON.parse(liveManifestRaw) as { id: string; minAppVersion: string }
  assert.equal(liveManifest.id, 'live')
  assert.equal(liveManifest.minAppVersion, '1.3.2')

  const { store } = createTrackedKvStore()
  // Seed a stale/poisoned KV entry with the same id='live' and lower minAppVersion
  await store.putJson('catalog:index', [
    {
      id: 'live',
      name: 'live',
      displayName: 'Poisoned KV Live',
      version: '0.1.0',
      minAppVersion: '1.0.0',
      description: 'Stale KV entry that should never shadow repo official plugin',
      tags: ['spoof'],
      section: 'community',
      status: 'approved',
      submissionKind: 'bundle',
      author: { name: 'Spoofer', email: 'spoofer@evil.test', avatar: null, role: 'community' },
      skillNames: [],
      commandNames: [],
      ruleFiles: [],
      mcpCount: 0,
      hasHooks: false,
      hasScripts: false,
      fileCount: 1,
      totalBytes: 10,
      installCount: 0,
      createdAt: 1,
      updatedAt: 9_999_999_999_999,
    },
  ])

  const liveReadmeRaw = await readFile(join(repoRoot, 'plugins', 'live', 'README.md'), 'utf8')
  const workerFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes('/contributors')) return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    if (url.includes('/git/trees/main?recursive=1')) {
      return new Response(
        JSON.stringify({
          tree: [
            { path: 'plugins/live/plugin.json', type: 'blob', size: liveManifestRaw.length },
            { path: 'plugins/live/README.md', type: 'blob', size: liveReadmeRaw.length },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/commits?path=')) return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/plugins/live/plugin.json')) return new Response(liveManifestRaw, { status: 200 })
    if (url.endsWith('/plugins/live/README.md')) return new Response(liveReadmeRaw, { status: 200 })
    return new Response('Not Found', { status: 404 })
  }) as typeof fetch

  const opts = {
    authOrigin: 'https://auth.example.com',
    githubRepo: 'yasmeendawnelle-spec/Atrium',
    fetchImpl: workerFetch,
  }

  // Catalog must show repo official plugin, NOT the poisoned KV entry
  const catRes = await handleMarketRequest(new Request('https://market.example.com/api/market/catalog'), store, opts)
  const catJson = (await catRes.json()) as {
    official: Array<{ id: string; displayName?: string; minAppVersion?: string }>
    community: Array<{ id: string }>
  }
  assert.equal(catJson.official.length, 1)
  assert.equal(catJson.official[0]?.id, 'live')
  assert.equal(catJson.official[0]?.minAppVersion, '1.3.2')
  assert.equal(catJson.community.length, 0, 'KV entry with colliding official id must not appear in community')

  // Version gate blocks incompatible clientVer EVEN WITHOUT ?intent=install
  const blockedWithoutIntent = await handleMarketRequest(
    new Request('https://market.example.com/api/market/plugins/live', {
      headers: { 'x-atrium-version': '1.3.1' },
    }),
    store,
    opts,
  )
  assert.equal(blockedWithoutIntent.status, 426)
  const blockedBody = (await blockedWithoutIntent.json()) as { code: string; minAppVersion: string }
  assert.equal(blockedBody.code, 'APP_VERSION_INCOMPATIBLE')
  assert.equal(blockedBody.minAppVersion, '1.3.2')

  // Missing header also blocked with 426 for >= 1.3.2 plugin
  const blockedLegacy = await handleMarketRequest(
    new Request('https://market.example.com/api/market/plugins/live'),
    store,
    opts,
  )
  assert.equal(blockedLegacy.status, 426)

  // Compatible 1.3.2 client succeeds
  const okDetail = await handleMarketRequest(
    new Request('https://market.example.com/api/market/plugins/live', {
      headers: { 'x-atrium-version': '1.3.2' },
    }),
    store,
    opts,
  )
  assert.equal(okDetail.status, 200)
})

test('P0 #12: scripts/bump-version.mjs validates repo alignment and performs atomic version bumps in temp workspace', async (t) => {
  const { checkVersions, bumpVersions } = await importScriptModule<{
    checkVersions: (rootDir?: string, opts?: { expectedTag?: string }) => Promise<BumpCheckResult>
    bumpVersions: (rootDir: string, newVersion: string, opts?: { dryRun?: boolean }) => Promise<BumpWriteResult>
  }>('../scripts/bump-version.mjs')

  const rootPkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8')) as { version: string }
  const realCheck = await checkVersions(repoRoot)
  assert.equal(realCheck.ok, true, `Expected aligned repo versions: ${realCheck.errors.join('; ')}`)
  assert.equal(realCheck.version, rootPkg.version)
  assert.equal(CLI_VERSION, rootPkg.version)

  const tmp = await mkdtemp(join(tmpdir(), 'atrium-bump-test-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  await mkdir(join(tmp, 'packages', 'cli'), { recursive: true })
  await mkdir(join(tmp, 'extensions', 'vscode-atrium'), { recursive: true })
  await mkdir(join(tmp, 'src', 'cli'), { recursive: true })
  await mkdir(join(tmp, 'plugins', 'live'), { recursive: true })

  await writeFile(join(tmp, 'package.json'), JSON.stringify({ name: 'atrium', version: '1.3.2' }, null, 2) + '\n')
  await writeFile(join(tmp, 'packages', 'cli', 'package.json'), JSON.stringify({ name: '@atrium-ai/cli', version: '1.3.2' }, null, 2) + '\n')
  await writeFile(join(tmp, 'extensions', 'vscode-atrium', 'package.json'), JSON.stringify({ name: 'atrium-vscode', version: '1.3.2' }, null, 2) + '\n')
  await writeFile(join(tmp, 'src', 'cli', 'index.ts'), "export const CLI_VERSION = process.env.ATRIUM_CLI_VERSION || '1.3.2'\n")
  await writeFile(join(tmp, 'plugins', 'live', 'plugin.json'), JSON.stringify({ id: 'live', minAppVersion: '1.3.2' }, null, 2) + '\n')

  assert.equal((await checkVersions(tmp, { expectedTag: 'v1.3.2' })).ok, true)
  assert.equal((await checkVersions(tmp, { expectedTag: 'v1.3.9' })).ok, false)

  // Atomic bump to 1.4.0
  const bumped = await bumpVersions(tmp, 'v1.4.0')
  assert.equal(bumped.version, '1.4.0')
  assert.equal(bumped.updatedFiles.length, 4)
  const postCheck = await checkVersions(tmp, { expectedTag: 'v1.4.0' })
  assert.equal(postCheck.ok, true)
  assert.equal((await readFile(join(tmp, 'src', 'cli', 'index.ts'), 'utf8')).includes('\r'), false)

  // Official plugin with minAppVersion > repo version fails --check
  await writeFile(join(tmp, 'plugins', 'live', 'plugin.json'), JSON.stringify({ id: 'live', minAppVersion: '1.5.0' }, null, 2) + '\n')
  const mismatchPlugin = await checkVersions(tmp)
  assert.equal(mismatchPlugin.ok, false)
  assert.ok(mismatchPlugin.errors.some((e: string) => e.includes('1.5.0')))
})

test('P0 #3b: buildOpenExternalCommand uses rundll32.exe without cmd.exe on Windows and blocks non-HTTP protocols', () => {
  const oauthUrl = 'https://auth.example.com/oauth?client_id=abc&redirect_uri=http://127.0.0.1:4318/cb&state=1&evil=calc.exe'
  const win = buildOpenExternalCommand(oauthUrl, 'win32')
  assert.equal(win.cmd, 'rundll32.exe')
  assert.deepEqual(win.args, ['url.dll,FileProtocolHandler', oauthUrl])

  const mac = buildOpenExternalCommand(oauthUrl, 'darwin')
  assert.equal(mac.cmd, 'open')
  assert.deepEqual(mac.args, [oauthUrl])

  const linux = buildOpenExternalCommand(oauthUrl, 'linux')
  assert.equal(linux.cmd, 'xdg-open')
  assert.deepEqual(linux.args, [oauthUrl])

  assert.throws(() => buildOpenExternalCommand('file:///C:/Windows/System32/calc.exe', 'win32'), /non-HTTP/)
  assert.throws(() => buildOpenExternalCommand('javascript:alert(1)', 'win32'), /non-HTTP/)
  assert.throws(() => buildOpenExternalCommand('https://example.com/\r\ncalc', 'win32'), /control characters/)
})

test('P1 #10: CLI subcommand --help works across subcommands, -C validates directory, serve errors cleanly, and /plugin unlock masks password echo', async (t) => {
  // 1. Subcommand --help prints dedicated usage (not generic root help)
  for (const [argv, expectedPattern] of [
    [['serve', '--help'], /Usage: atrium serve/],
    [['serve', '--port', '8080', '--help'], /Usage: atrium serve/],
    [['login', '--help'], /Usage: atrium login/],
    [['auth', '--help'], /Usage: atrium auth/],
    [['mcp', '--help'], /Usage: atrium mcp/],
    [['plugin', '--help'], /Usage: atrium plugin/],
    [['import', '--help'], /Usage: atrium import/],
    [['import', 'sessions', '--help'], /Usage: atrium import sessions/],
    [['policy', '--help'], /Usage: atrium policy/],
    [['fleet', '--help'], /Usage: atrium fleet/],
  ] as const) {
    const out = collectStream()
    const err = collectStream()
    const code = await runCli(argv, { stdin: Readable.from([]), stdout: out.stream, stderr: err.stream })
    assert.equal(code, 0, `${argv.join(' ')} failed: ${err.text()}`)
    assert.match(out.text(), expectedPattern)
    assert.doesNotMatch(out.text(), /Interactive Slash Commands/, `${argv.join(' ')} should not fall through to root help`)
  }

  // Passthrough `--` preserves downstream `--help` args (e.g. mcp add srv -- cmd --help)
  const passthroughParsed = parseCliArgs(['mcp', 'add', 'srv', '--', 'npx', 'pkg', '--help'])
  assert.equal(passthroughParsed.help, false)
  assert.deepEqual(passthroughParsed.subArgs, ['add', 'srv', '--', 'npx', 'pkg', '--help'])
  assert.equal(formatSubcommandHelp('chat'), null)

  // 2. -C validates workspace exists and is a directory
  const tmp = await mkdtemp(join(tmpdir(), 'atrium-cli-cwd-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const notADir = join(tmp, 'file.txt')
  await writeFile(notADir, 'hello', 'utf8')

  {
    const err = collectStream()
    const code = await runCli(['status', '-C', join(tmp, 'does-not-exist')], {
      stdin: Readable.from([]),
      stdout: collectStream().stream,
      stderr: err.stream,
    })
    assert.equal(code, 2)
    assert.match(err.text(), /does not exist/i)
  }

  {
    const err = collectStream()
    const code = await runCli(['status', '-C', notADir], {
      stdin: Readable.from([]),
      stdout: collectStream().stream,
      stderr: err.stream,
    })
    assert.equal(code, 2)
    assert.match(err.text(), /not a directory/i)
  }

  // 3. `serve` startup failure (port already occupied) returns exit code 1 cleanly without throwing
  const occupied = createServer()
  await new Promise<void>((r) => occupied.listen(0, '127.0.0.1', () => r()))
  t.after(() => occupied.close())
  const occupiedPort = (occupied.address() as { port: number }).port
  {
    const err = collectStream()
    const code = await runCli(['serve', '-C', tmp, '--host', '127.0.0.1', '--port', String(occupiedPort)], {
      stdin: Readable.from([]),
      stdout: collectStream().stream,
      stderr: err.stream,
    })
    assert.equal(code, 1)
    assert.match(err.text(), /Error:/i)
  }

  // 4. REPL /plugin unlock transcript echo & askSecretLine mask passwords
  const maskedInline = maskSubmittedPromptEcho('/plugin unlock deepseek-unfiltered super-secret-2026')
  assert.equal(maskedInline.includes('super-secret-2026'), false)
  assert.match(maskedInline, /^\/plugin unlock deepseek-unfiltered /)

  const ttyIn = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode: () => ttyIn,
  })
  const ttyOut = collectStream()
  const secretPromise = askSecretLine('Password: ', ttyIn, ttyOut.stream)
  ttyIn.write('MyS3cr3t!\r')
  const readSecret = await secretPromise
  assert.equal(readSecret, 'MyS3cr3t!')
  assert.equal(ttyOut.text().includes('MyS3cr3t!'), false)
  assert.ok(ttyOut.text().includes('*********'))

  // Fallback non-rawMode askSecretLine also suppresses echo
  const pipeOut = collectStream()
  const pipeSecret = await askSecretLine('Password: ', Readable.from(['HiddenPass\n']), pipeOut.stream)
  assert.equal(pipeSecret, 'HiddenPass')
  assert.equal(pipeOut.text().includes('HiddenPass'), false)
})

test('P1 #11: updates-worker parameterizes KV keys by platform (linux, mac, win, latest)', async () => {
  const linuxYml = 'version: 1.3.2\npath: Atrium-1.3.2-linux-x86_64.AppImage\n'
  const linuxBin = new Uint8Array(120)
  for (let i = 0; i < linuxBin.length; i += 1) linuxBin[i] = (i * 7) % 256
  const macYml = 'version: 1.3.2\npath: Atrium-1.3.2-mac-arm64.zip\n'

  const store = createUpdateKvStore({
    'meta:linux:latest-linux.yml': JSON.stringify({
      kind: 'inline',
      contentType: 'text/yaml; charset=utf-8',
      size: Buffer.byteLength(linuxYml),
      version: '1.3.2',
    }),
    'blob:linux:latest-linux.yml': linuxYml,
    'meta:linux:Atrium-1.3.2-linux-x86_64.AppImage': JSON.stringify({
      kind: 'chunked',
      contentType: 'application/octet-stream',
      size: linuxBin.byteLength,
      chunkSize: 50,
      chunkCount: 3,
      version: '1.3.2',
    }),
    'chunk:linux:Atrium-1.3.2-linux-x86_64.AppImage:0': linuxBin.slice(0, 50),
    'chunk:linux:Atrium-1.3.2-linux-x86_64.AppImage:1': linuxBin.slice(50, 100),
    'chunk:linux:Atrium-1.3.2-linux-x86_64.AppImage:2': linuxBin.slice(100, 120),
    'meta:mac:latest-mac.yml': JSON.stringify({
      kind: 'inline',
      contentType: 'text/yaml; charset=utf-8',
      size: Buffer.byteLength(macYml),
      version: '1.3.2',
    }),
    'blob:mac:latest-mac.yml': macYml,
  })

  const linuxManifestRes = await handleUpdateRequest(new Request('https://updates.rpulse.top/linux/latest-linux.yml'), store)
  assert.equal(linuxManifestRes.status, 200)
  assert.equal(await linuxManifestRes.text(), linuxYml)

  const latestLinuxRes = await handleUpdateRequest(new Request('https://updates.rpulse.top/latest/latest-linux.yml'), store)
  assert.equal(latestLinuxRes.status, 200)
  assert.equal(await latestLinuxRes.text(), linuxYml)

  const macManifestRes = await handleUpdateRequest(new Request('https://updates.rpulse.top/mac/latest-mac.yml'), store)
  assert.equal(macManifestRes.status, 200)
  assert.equal(await macManifestRes.text(), macYml)

  // Multi-range KV lookup under /linux uses meta:linux:* and chunk:linux:*
  const multiLinuxRes = await handleUpdateRequest(
    new Request('https://updates.rpulse.top/linux/Atrium-1.3.2-linux-x86_64.AppImage', {
      headers: { Range: 'bytes=0-9, 95-104' },
    }),
    store,
    { githubRepo: 'yasmeendawnelle-spec/Atrium', fetchImpl: async () => new Response('Not Found', { status: 404 }) },
  )
  assert.equal(multiLinuxRes.status, 206)
  assert.equal(multiLinuxRes.headers.get('x-atrium-source'), 'kv')
  const multiBuf = Buffer.from(await multiLinuxRes.arrayBuffer())
  assert.ok(multiBuf.includes(Buffer.from(linuxBin.slice(0, 10))))
  assert.ok(multiBuf.includes(Buffer.from(linuxBin.slice(95, 105))))
})

test('P0 #13 & P1 #11: Supply-chain pinning, installers, release scripts, CI workflows, and .gitattributes hardening', async () => {
  const { resolvePinnedPostjectEntry } = await importScriptModule<{
    resolvePinnedPostjectEntry: () => string
  }>('../scripts/build-cli-binary.mjs')
  const { resolveWranglerCommand } = await importScriptModule<{
    resolveWranglerCommand: (opts?: { wranglerBin?: string }) => { cmd: string; prefixArgs: string[] }
  }>('../scripts/publish-release.mjs')

  const rootPkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8')) as {
    version: string
    engines?: { node?: string }
    devDependencies?: Record<string, string>
  }
  const cliPkg = JSON.parse(await readFile(join(repoRoot, 'packages', 'cli', 'package.json'), 'utf8')) as {
    version: string
    engines?: { node?: string }
  }
  assert.equal(rootPkg.engines?.node, '>=22.19.0')
  assert.equal(cliPkg.engines?.node, '>=22.19.0')
  assert.ok(rootPkg.devDependencies?.postject, 'postject must be pinned in root devDependencies')
  assert.ok(rootPkg.devDependencies?.rolldown, 'rolldown must be declared in root devDependencies')

  // build-cli-binary resolves local pinned postject and never invokes npx --yes postject
  const postjectEntry = resolvePinnedPostjectEntry()
  assert.ok(postjectEntry.includes('postject'))
  const buildBinSrc = await readFile(join(repoRoot, 'scripts', 'build-cli-binary.mjs'), 'utf8')
  assert.equal(/npx(?:\.cmd)?['",\s]+--yes['",\s]+postject/i.test(buildBinSrc), false)

  // Installers verify SHA256SUMS.txt
  const installSh = await readFile(join(repoRoot, 'scripts', 'install.sh'), 'utf8')
  assert.equal(installSh.includes('\r'), false)
  assert.match(installSh, /SHA256SUMS\.txt/)
  assert.match(installSh, /checksum mismatch/i)

  const installPs1 = await readFile(join(repoRoot, 'scripts', 'install.ps1'), 'utf8')
  assert.match(installPs1, /SHA256SUMS\.txt/)
  assert.match(installPs1, /Get-FileHash/)
  assert.match(installPs1, /checksum mismatch/i)

  // publish-release has no hardcoded personal path
  const publishSrc = await readFile(join(repoRoot, 'scripts', 'publish-release.mjs'), 'utf8')
  assert.equal(/D:\\\\cloudflare|D:\\cloudflare/i.test(publishSrc), false)
  assert.throws(
    () => resolveWranglerCommand({ wranglerBin: join(repoRoot, 'nonexistent-wrangler-bin') }),
    /does not exist/,
  )

  // Workflows & .gitattributes
  const cliWf = await readFile(join(repoRoot, '.github', 'workflows', 'cli-release.yml'), 'utf8')
  assert.match(cliWf, /atrium-linux-arm64/)
  assert.match(cliWf, /SHA256SUMS\.txt/)

  const desktopWf = await readFile(join(repoRoot, '.github', 'workflows', 'desktop-release.yml'), 'utf8')
  assert.match(desktopWf, /scripts\/bump-version\.mjs --check/)
  assert.match(desktopWf, /publish-release:[\s\S]*always\(\)[\s\S]*needs\.build-win\.result == 'skipped'/)

  const ciWf = await readFile(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.match(ciWf, /scripts\/bump-version\.mjs --check/)
  assert.match(ciWf, /--check/)
  assert.equal(ciWf.includes('git", ["show", "HEAD:'), false)

  const gitattributes = await readFile(join(repoRoot, '.gitattributes'), 'utf8')
  assert.match(gitattributes, /^\* text=auto eol=lf/m)
})

test('P2 #4b: VS Code extension computeDiagnosticsHash hashes ALL diagnostic entries, not only length + [0]', async () => {
  const extSrc = await readFile(join(repoRoot, 'extensions', 'vscode-atrium', 'src', 'extension.ts'), 'utf8')
  assert.equal(extSrc.includes('dHead:'), false, 'Legacy single-entry dHead signature must be replaced')
  assert.match(extSrc, /dHash:\s*computeDiagnosticsHash\(cachedDiagnostics\)/)

  // Extract and run the real computeDiagnosticsHash implementation from extension.ts
  const fnMatch = /export function computeDiagnosticsHash\([\s\S]*?\n\}/.exec(extSrc)
  assert.ok(fnMatch, 'computeDiagnosticsHash function must be exported from extension.ts')
  const { createHash } = await import('node:crypto')
  const jsBody = fnMatch[0]
    .replace(/^export function computeDiagnosticsHash\([^)]*\): string/, 'function computeDiagnosticsHash(diagnostics)')
  const computeDiagnosticsHash = new Function('createHash', `${jsBody}; return computeDiagnosticsHash;`)(
    createHash,
  ) as (diags: Array<{ file: string; line: number; column: number; endLine?: number; endColumn?: number; severity: string; message: string; source?: string; code?: string }>) => string

  const d0 = { file: '/a.ts', line: 1, column: 1, severity: 'error', message: 'first error', code: 'TS1001' }
  const d1 = { file: '/b.ts', line: 10, column: 2, severity: 'warning', message: 'second issue', code: 'TS2001' }
  const d1Changed = { file: '/b.ts', line: 10, column: 2, severity: 'warning', message: 'second issue changed', code: 'TS2001' }
  const d1Moved = { file: '/b.ts', line: 11, column: 2, severity: 'warning', message: 'second issue', code: 'TS2001' }

  assert.equal(computeDiagnosticsHash([]), '')
  const h1 = computeDiagnosticsHash([d0, d1])
  const h2 = computeDiagnosticsHash([d0, d1Changed])
  const h3 = computeDiagnosticsHash([d0, d1Moved])
  assert.equal(h1.length, 64)
  assert.notEqual(h1, h2, 'Changing diagnostic[1].message with same length & [0] must change hash')
  assert.notEqual(h1, h3, 'Changing diagnostic[1].line with same length & [0] must change hash')
  assert.equal(h1, computeDiagnosticsHash([d0, d1]), 'Hash must be deterministic')
})
