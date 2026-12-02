import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AtriumCompanionClient } from '../extensions/vscode-atrium/src/client.ts'
import { ArtifactAppManager, MAX_ARTIFACT_STORAGE_VALUE_BYTES } from '../src/core/artifactApps.ts'
import { ChatStore } from '../src/core/chats.ts'
import { IdeBridgeManager, installIdeCompanionExtension, type IdeActionRequest } from '../src/core/ideBridge.ts'
import { bindSecrets } from '../src/core/secrets.ts'
import { SettingsStore } from '../src/core/settings.ts'
import { runIdeDiagnosticsTool } from '../src/core/tools/ide_tools.ts'
import { buildArtifactBridgeBootstrapScript } from '../src/shared/artifactBridgeBootstrap.ts'
import { buildReactArtifactHtml } from '../src/renderer/src/lib/reactArtifactHost.ts'

const memSecrets = new Map<string, string>()
bindSecrets((async (method: string, key: string, val?: string | null) => {
  if (method === 'secrets.get') return memSecrets.get(key) ?? null
  if (method === 'secrets.set') {
    if (val === null || val === undefined) memSecrets.delete(key)
    else memSecrets.set(key, val)
    return
  }
  return null
}) as never)

test('P2-1a: ArtifactAppManager pins apps, migrates preview storage, updates versions in-place, and enforces KV quotas', async () => {
  const root = await mkdtemp(join(tmpdir(), 'atrium-p2-apps-'))
  try {
    const settings = new SettingsStore(root)
    await settings.load()
    const chats = new ChatStore(join(root, 'data'))
    await chats.load()

    let changeEvents = 0
    const apps = new ArtifactAppManager({
      dataDir: join(root, 'data'),
      settings,
      chats,
      onChange: () => {
        changeEvents++
      },
    })
    await apps.load()

    // Seed preview storage as if the user interacted with the artifact in chat before pinning
    await apps.storageSet('preview:conv_alpha:kanban-board', 'columns', JSON.stringify(['Todo', 'Done']))

    const pinnedV1 = await apps.pin({
      identifier: 'kanban-board',
      title: 'Sprint Kanban v1',
      kind: 'react',
      language: 'tsx',
      content: 'export default function App() { return <div>v1</div> }',
      conversationId: 'conv_alpha',
      workspace: root,
    })

    assert.equal(pinnedV1.title, 'Sprint Kanban v1')
    assert.equal(pinnedV1.storageKeysCount, 1)
    assert.ok(pinnedV1.storageBytes > 0)
    assert.ok(changeEvents >= 1)

    // Verify migrated key is readable from the pinned app scope
    const migrated = await apps.storageGet(`app:${pinnedV1.id}`, 'columns')
    assert.deepEqual(migrated, {
      key: 'columns',
      value: '["Todo","Done"]',
      shared: false,
    })

    // Re-pinning newer version with same identifier + conversationId updates in-place and preserves data
    const pinnedV2 = await apps.pin({
      identifier: 'kanban-board',
      title: 'Sprint Kanban v2',
      kind: 'react',
      language: 'tsx',
      content: 'export default function App() { return <div>v2</div> }',
      conversationId: 'conv_alpha',
    })
    assert.equal(pinnedV2.id, pinnedV1.id)
    assert.equal(pinnedV2.title, 'Sprint Kanban v2')
    assert.match(pinnedV2.content, /v2/)
    assert.equal(pinnedV2.storageKeysCount, 1)

    // Shared storage namespace works across scopes without leaking private keys
    await apps.storageSet(`app:${pinnedV1.id}`, 'theme', 'warm-dark', true)
    const sharedFromOther = await apps.storageGet('app:another_app', 'theme', true)
    assert.equal(sharedFromOther?.value, 'warm-dark')
    const privateLeak = await apps.storageGet('app:another_app', 'columns', false)
    assert.equal(privateLeak, null)

    // Prefix listing & deletion
    await apps.storageSet(`app:${pinnedV1.id}`, 'task:1', 'Ship P2')
    await apps.storageSet(`app:${pinnedV1.id}`, 'task:2', 'Verify build')
    const taskKeys = await apps.storageList(`app:${pinnedV1.id}`, 'task:')
    assert.deepEqual(taskKeys.keys, ['task:1', 'task:2'])

    const delRes = await apps.storageDelete(`app:${pinnedV1.id}`, 'task:1')
    assert.equal(delRes.deleted, true)

    // Single-key value byte limit enforced
    const oversized = 'x'.repeat(MAX_ARTIFACT_STORAGE_VALUE_BYTES + 32)
    await assert.rejects(() => apps.storageSet(`app:${pinnedV1.id}`, 'huge', oversized), /exceeds single-key limit/)

    // Reload from disk preserves everything
    const reloaded = new ArtifactAppManager({
      dataDir: join(root, 'data'),
      settings,
      chats,
    })
    await reloaded.load()
    const list = await reloaded.list()
    assert.equal(list.length, 1)
    assert.equal(list[0]!.id, pinnedV1.id)
    assert.equal(list[0]!.storageKeysCount, 2) // columns + task:2

    const cleared = await reloaded.storageClear(`app:${pinnedV1.id}`)
    assert.equal(cleared.clearedKeys, 2)

    const removed = await reloaded.remove(pinnedV1.id)
    assert.equal(removed, true)
    assert.equal((await reloaded.list()).length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('P2-1b: ArtifactAppManager.complete invokes tool-free LLM completion and sandbox bridge escapes script tags safely', async () => {
  const root = await mkdtemp(join(tmpdir(), 'atrium-p2-ai-'))
  let capturedBody = null as Record<string, unknown> | null
  const mockLlm = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: ' concise micro-app answer ' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 5 },
        }),
      )
    })
  })
  await new Promise<void>((r) => mockLlm.listen(0, '127.0.0.1', () => r()))
  const llmPort = (mockLlm.address() as { port: number }).port

  try {
    const settings = new SettingsStore(root)
    await settings.load()
    const prov = await settings.saveProvider({
      name: 'Local Mock',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${llmPort}/v1`,
      model: 'mock-mini-v2',
      models: ['mock-mini-v2'],
      apiKey: 'sk-test-local',
    })
    await settings.selectProviderModel(prov.id, 'mock-mini-v2')

    const chats = new ChatStore(join(root, 'data'))
    await chats.load()
    const apps = new ArtifactAppManager({
      dataDir: join(root, 'data'),
      settings,
      chats,
    })
    await apps.load()

    const out = await apps.complete({
      scopeId: 'app:test_1',
      prompt: 'Summarize Q4 metrics',
      system: 'Reply in 4 words max.',
      maxTokens: 256,
    })
    assert.equal(out.model, 'mock-mini-v2')
    assert.equal(out.text.trim(), 'concise micro-app answer')
    assert.ok(capturedBody)
    assert.equal(capturedBody!.tools, undefined) // OpenAI adapter omits tools when tools=[] so zero host tools are exposed!

    const bridgeJs = buildArtifactBridgeBootstrapScript({
      scopeId: 'app:test_1',
      appId: 'test_1',
      title: 'Evil </script><script>alert(1)</script>',
      pinned: true,
    })
    assert.ok(!bridgeJs.includes('</script>'))
    assert.ok(bridgeJs.includes('window.storage'))
    assert.ok(bridgeJs.includes('window.claude'))
    assert.ok(bridgeJs.includes('window.atriumApp'))

    const html = buildReactArtifactHtml('export default function App(){return null}', '/*rt*/', true, bridgeJs)
    assert.ok(html.includes('window.atriumApp'))
  } finally {
    await new Promise<void>((r) => mockLlm.close(() => r()))
    await rm(root, { recursive: true, force: true })
  }
})

test('P2-2a: IdeBridgeManager + VS Code AtriumCompanionClient sync live context, LSP diagnostics, and quick actions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'atrium-p2-ide-'))
  const discoveryFile = join(root, 'ide-bridge.json')
  const workspaceDir = join(root, 'sample-repo')

  let receivedAction = null as { req: IdeActionRequest; prompt: string } | null
  let autoInclude = true

  const bridge = new IdeBridgeManager({
    discoveryFile,
    getAutoInclude: () => autoInclude,
    setAutoInclude: async (next) => {
      autoInclude = next
    },
    getDefaultWorkspace: () => workspaceDir,
    onAction: async (req, formattedPrompt) => {
      receivedAction = { req, prompt: formattedPrompt }
      return { ok: true, conversationId: 'conv_ide_1', autoSent: Boolean(req.autoSend) }
    },
  })

  try {
    const startStatus = await bridge.start()
    assert.equal(startStatus.running, true)
    assert.ok(startStatus.port && startStatus.port > 0)
    assert.ok(existsSync(discoveryFile))

    // Unauthorized request without Bearer token is rejected with 401
    const unauthRes = await fetch(`http://127.0.0.1:${startStatus.port}/v1/ide/health`)
    assert.equal(unauthRes.status, 401)

    // Real VS Code extension companion client discovers bridge and syncs editor + LSP state
    const companion = new AtriumCompanionClient({ discoveryFile, clientId: 'cursor_win_1' })
    assert.equal(await companion.ping(), true)

    const synced = await companion.sync({
      ideName: 'Cursor',
      ideVersion: '1.96.0',
      workspaceFolders: [workspaceDir],
      activeFile: join(workspaceDir, 'src', 'auth.ts'),
      languageId: 'typescript',
      cursor: { line: 42, column: 10 },
      selection: {
        file: join(workspaceDir, 'src', 'auth.ts'),
        startLine: 40,
        startColumn: 1,
        endLine: 45,
        endColumn: 2,
        text: 'const token: number = "bad-type";',
      },
      openTabs: [join(workspaceDir, 'src', 'auth.ts')],
      diagnostics: [
        {
          file: join(workspaceDir, 'src', 'auth.ts'),
          line: 40,
          column: 7,
          severity: 'error',
          source: 'ts',
          code: '2322',
          message: "Type 'string' is not assignable to type 'number'.",
        },
        {
          file: join(workspaceDir, 'src', 'auth.ts'),
          line: 12,
          column: 1,
          severity: 'warning',
          source: 'eslint',
          code: 'no-unused-vars',
          message: "'legacyFlag' is defined but never used.",
        },
      ],
    })
    assert.equal(synced, true)

    // Verify get_ide_diagnostics Agent tool filtering & formatting
    const errOnly = runIdeDiagnosticsTool(bridge, workspaceDir, { severity: 'error' })
    assert.equal(errOnly.isError, false)
    assert.match(errOnly.output, /Connected IDE: Cursor/)
    assert.match(errOnly.output, /ts 2322/)
    assert.ok(!errOnly.output.includes('no-unused-vars'))

    // Verify live prompt context injection
    const livePrompt = bridge.formatLiveContextPrompt(workspaceDir)
    assert.match(livePrompt, /<ide_live_context ide="Cursor">/)
    assert.match(livePrompt, /const token: number = "bad-type"/)
    assert.match(livePrompt, /\[ERROR\].*ts 2322/)

    // Trigger VS Code Fix Diagnostics quick action
    const actRes = await companion.sendAction({
      ideName: 'Cursor',
      action: 'fix_diagnostics',
      workspace: workspaceDir,
      file: join(workspaceDir, 'src', 'auth.ts'),
      languageId: 'typescript',
      diagnostics: [
        {
          file: join(workspaceDir, 'src', 'auth.ts'),
          line: 40,
          column: 7,
          severity: 'error',
          source: 'ts',
          code: '2322',
          message: "Type 'string' is not assignable to type 'number'.",
        },
      ],
      autoSend: true,
    })
    assert.equal(actRes.ok, true)
    assert.equal(actRes.conversationId, 'conv_ide_1')
    assert.equal(actRes.autoSent, true)
    assert.ok(receivedAction)
    assert.match(receivedAction!.prompt, /fix the following IDE \/ LSP diagnostics/)
    assert.match(receivedAction!.prompt, /2322/)

    await companion.disconnect()
    assert.equal(bridge.getStatus().clients.length, 0)
  } finally {
    await bridge.shutdown()
    assert.equal(existsSync(discoveryFile), false)
    await rm(root, { recursive: true, force: true })
  }
})

test('P2-2b: installIdeCompanionExtension installs bundled VS Code extension and updates extensions.json registry', async () => {
  const bundledDistEntry = join(process.cwd(), 'extensions', 'vscode-atrium', 'dist', 'extension.js')
  if (!existsSync(bundledDistEntry)) {
    execFileSync(process.execPath, [join(process.cwd(), 'scripts', 'build-vscode-ext.mjs')], {
      cwd: process.cwd(),
      stdio: 'pipe',
    })
  }
  const root = await mkdtemp(join(tmpdir(), 'atrium-p2-extinstall-'))
  try {
    const vscodeExtDir = join(root, '.vscode', 'extensions')
    const cursorExtDir = join(root, '.cursor', 'extensions')
    await mkdtemp(join(root, '')) // ensure root exists
    await import('node:fs/promises').then((fs) => fs.mkdir(vscodeExtDir, { recursive: true }))
    await writeFile(
      join(vscodeExtDir, 'extensions.json'),
      JSON.stringify([{ identifier: { id: 'some.other-ext' }, version: '0.1.0' }], null, 2),
      'utf8',
    )

    const result = await installIdeCompanionExtension({
      targetHomes: [
        { name: 'VS Code', extensionsRoot: vscodeExtDir },
        { name: 'Cursor', extensionsRoot: cursorExtDir },
      ],
    })

    const extPkg = JSON.parse(
      await readFile(join(process.cwd(), 'extensions', 'vscode-atrium', 'package.json'), 'utf8'),
    ) as { version: string }
    const extFolder = `atrium.atrium-vscode-${extPkg.version}`

    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.installedTargets, ['VS Code', 'Cursor'])
    assert.ok(existsSync(join(vscodeExtDir, extFolder, 'package.json')))
    assert.ok(existsSync(join(vscodeExtDir, extFolder, 'dist', 'extension.js')))
    assert.ok(existsSync(join(cursorExtDir, extFolder, 'dist', 'extension.js')))

    const updatedRegistry = JSON.parse(await readFile(join(vscodeExtDir, 'extensions.json'), 'utf8')) as Array<{
      identifier?: { id?: string }
    }>
    assert.equal(updatedRegistry.length, 2)
    assert.ok(updatedRegistry.some((e) => e.identifier?.id === 'atrium.atrium-vscode'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
