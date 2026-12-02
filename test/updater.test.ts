import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AppUpdaterController,
  compareVersions,
  formatReleaseNotes,
  isPlaceholderFeedUrl,
  normalizeFeedUrl,
  readFeedUrlFromAppUpdateYml,
  resolveUpdateConfig,
  sanitizeUpdaterErrorMessage,
  type AutoUpdaterLike,
} from '../src/main/updater.ts'
import { CLI_VERSION } from '../src/cli/index.ts'
import { mergeMacManifests } from '../scripts/merge-mac-manifest.mjs'
import type { UpdateState } from '../src/shared/types.ts'

class MockAutoUpdater extends EventEmitter implements AutoUpdaterLike {
  autoDownload = true
  autoInstallOnAppQuit = true
  autoRunAppAfterInstall = true
  forceDevUpdateConfig = false
  logger = null

  feedHistory: unknown[] = []
  checkCalls = 0
  downloadCalls = 0
  quitAndInstallArgs: Array<{ isSilent?: boolean; isForceRunAfter?: boolean }> = []
  onCheck?: () => Promise<void> | void
  onDownload?: () => Promise<void> | void

  setFeedURL(options: { provider: 'generic'; url: string; useMultipleRangeRequest?: boolean } | string): void {
    this.feedHistory.push(options)
  }

  async checkForUpdates(): Promise<unknown> {
    this.checkCalls += 1
    await this.onCheck?.()
    return null
  }

  async downloadUpdate(): Promise<unknown> {
    this.downloadCalls += 1
    await this.onDownload?.()
    return []
  }

  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void {
    this.quitAndInstallArgs.push({ isSilent, isForceRunAfter })
  }
}

test('feed URL normalization and placeholder filtering', () => {
  assert.equal(normalizeFeedUrl('  https://cdn.example.com/win///  '), 'https://cdn.example.com/win')
  assert.equal(normalizeFeedUrl('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080')
  assert.equal(
    normalizeFeedUrl('https://github.com/myorg/atrium/'),
    'https://github.com/myorg/atrium/releases/latest/download',
  )
  assert.equal(
    normalizeFeedUrl('https://github.com/myorg/atrium/releases'),
    'https://github.com/myorg/atrium/releases/latest/download',
  )
  assert.equal(normalizeFeedUrl('file:///C:/updates'), undefined)
  assert.equal(normalizeFeedUrl('   '), undefined)

  assert.equal(isPlaceholderFeedUrl('https://releases.atrium.local/win'), true)
  assert.equal(isPlaceholderFeedUrl('https://example.com/win'), true)
  assert.equal(isPlaceholderFeedUrl('http://127.0.0.1:8080'), false)
  assert.equal(isPlaceholderFeedUrl('https://updates.myteam.dev/atrium'), false)
  assert.equal(isPlaceholderFeedUrl('https://updates.rpulse.top/win'), false)
})

test('resolveUpdateConfig follows override -> env -> settings.json -> app-update.yml priority', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-updater-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const ymlPath = join(dir, 'app-update.yml')
  await writeFile(ymlPath, 'provider: generic\nurl: https://releases.atrium.local/win\n', 'utf8')

  // Placeholder app-update.yml leaves updater unconfigured; default autoUpdate prompts before download
  const unconfigured = resolveUpdateConfig({ userDataDir: dir, appUpdateYmlPath: ymlPath })
  assert.equal(unconfigured.configured, false)
  assert.equal(unconfigured.feedUrl, undefined)
  assert.equal(unconfigured.autoUpdate, false)

  // Real URL in app-update.yml configures updates
  await writeFile(ymlPath, 'provider: generic\nurl: "https://dist.myorg.dev/atrium/"\n', 'utf8')
  assert.equal(readFeedUrlFromAppUpdateYml(ymlPath), 'https://dist.myorg.dev/atrium')
  const fromYml = resolveUpdateConfig({ userDataDir: dir, appUpdateYmlPath: ymlPath })
  assert.equal(fromYml.configured, true)
  assert.equal(fromYml.feedUrl, 'https://dist.myorg.dev/atrium')

  // settings.json overrides app-update.yml and sets autoUpdate
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ updateUrl: 'http://localhost:9000/win/', autoUpdate: false }))
  const fromSettings = resolveUpdateConfig({ userDataDir: dir, appUpdateYmlPath: ymlPath })
  assert.equal(fromSettings.feedUrl, 'http://localhost:9000/win')
  assert.equal(fromSettings.autoUpdate, false)

  // env and override take precedence in order
  const fromEnv = resolveUpdateConfig({ userDataDir: dir, appUpdateYmlPath: ymlPath, envUrl: 'https://env.myorg.dev/win' })
  assert.equal(fromEnv.feedUrl, 'https://env.myorg.dev/win')

  const fromOverride = resolveUpdateConfig({
    userDataDir: dir,
    appUpdateYmlPath: ymlPath,
    envUrl: 'https://env.myorg.dev/win',
    overrideUrl: 'https://manual.myorg.dev/win/',
  })
  assert.equal(fromOverride.feedUrl, 'https://manual.myorg.dev/win')
})

test('AppUpdaterController handles unconfigured background vs manual checks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-updater-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const mock = new MockAutoUpdater()
  const ctrl = new AppUpdaterController({
    updater: mock,
    currentVersion: '0.1.0',
    userDataDir: dir,
  })
  t.after(() => ctrl.dispose())

  const bg = await ctrl.checkForUpdates({ background: true })
  assert.equal(bg.status, 'idle')
  assert.equal(bg.configured, false)
  assert.equal(mock.checkCalls, 0)

  const manual = await ctrl.checkForUpdates()
  assert.equal(manual.status, 'error')
  assert.equal(manual.error, 'NOT_CONFIGURED')
})

test('AppUpdaterController transitions through download to Restart to upgrade and shuts down core first', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-updater-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ updateUrl: 'https://updates.example.org/invalid-ignored' }))
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ updateUrl: 'https://updates.myorg.dev/win', autoUpdate: true }))

  const events: UpdateState[] = []
  const callOrder: string[] = []
  const mock = new MockAutoUpdater()
  const origQuit = mock.quitAndInstall.bind(mock)
  mock.quitAndInstall = (isSilent?: boolean, isForceRunAfter?: boolean) => {
    callOrder.push('quitAndInstall')
    origQuit(isSilent, isForceRunAfter)
  }
  mock.onCheck = () => {
    mock.emit('checking-for-update')
    mock.emit('update-available', { version: '0.2.0', releaseNotes: '<p>Bug fixes & performance</p>' })
    mock.emit('download-progress', { percent: 42.4 })
    mock.emit('update-downloaded', { version: '0.2.0' })
  }

  const ctrl = new AppUpdaterController({
    updater: mock,
    currentVersion: '0.1.0',
    userDataDir: dir,
    onStateChange: (s) => events.push(s),
    beforeInstall: async () => {
      callOrder.push('beforeInstall')
    },
  })
  t.after(() => ctrl.dispose())

  assert.deepEqual(mock.feedHistory, [
    { provider: 'generic', url: 'https://updates.myorg.dev/win', useMultipleRangeRequest: false },
  ])
  assert.equal(mock.forceDevUpdateConfig, true)

  const finalState = await ctrl.checkForUpdates()
  assert.equal(finalState.status, 'downloaded')
  assert.equal(finalState.version, '0.2.0')
  assert.equal(finalState.percent, 100)
  assert.equal(finalState.releaseNotes, 'Bug fixes & performance')
  assert.deepEqual(
    events.map((s) => s.status),
    ['checking', 'available', 'downloading', 'downloaded'],
  )

  // Background error after download completes must preserve 'downloaded' state
  await ctrl.checkForUpdates({ background: true })
  mock.emit('error', new Error('offline'))
  assert.equal(ctrl.getState().status, 'downloaded')

  await ctrl.installUpdate()
  assert.deepEqual(callOrder, ['beforeInstall', 'quitAndInstall'])
  assert.deepEqual(mock.quitAndInstallArgs, [{ isSilent: true, isForceRunAfter: true }])
})

test('AppUpdaterController supports manual download when autoUpdate is disabled', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-updater-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ updateUrl: 'https://updates.myorg.dev/win', autoUpdate: false }))

  const mock = new MockAutoUpdater()
  mock.onCheck = () => {
    mock.emit('checking-for-update')
    mock.emit('update-available', { version: '0.3.0' })
  }
  mock.onDownload = () => {
    mock.emit('download-progress', { percent: 80 })
    mock.emit('update-downloaded', { version: '0.3.0' })
  }

  const ctrl = new AppUpdaterController({
    updater: mock,
    currentVersion: '0.1.0',
    userDataDir: dir,
  })
  t.after(() => ctrl.dispose())

  assert.equal(mock.autoDownload, false)
  const afterCheck = await ctrl.checkForUpdates()
  assert.equal(afterCheck.status, 'available')
  assert.equal(afterCheck.version, '0.3.0')

  const afterDownload = await ctrl.downloadUpdate()
  assert.equal(mock.downloadCalls, 1)
  assert.equal(afterDownload.status, 'downloaded')
  assert.equal(afterDownload.version, '0.3.0')
})

test('formatReleaseNotes preserves multiline markdown lists and HTML paragraphs', () => {
  assert.equal(formatReleaseNotes('<p>Bug fixes</p><p>Better speed</p>'), 'Bug fixes\nBetter speed')
  assert.equal(formatReleaseNotes('Atrium v0.2.0\n- Item A\n- Item B\n'), 'Atrium v0.2.0\n- Item A\n- Item B')
})

test('AppUpdaterController runs background schedule even when autoUpdate is false, extracts size/date, and throttles focus checks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-updater-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    join(dir, 'settings.json'),
    JSON.stringify({ updateUrl: 'https://updates.rpulse.top/win', autoUpdate: false, skippedUpdateVersion: '0.1.9' }),
  )

  const mock = new MockAutoUpdater()
  mock.onCheck = () => {
    mock.emit('checking-for-update')
    mock.emit('update-available', {
      version: '0.2.0',
      releaseDate: '2026-11-15T12:00:00.000Z',
      files: [{ url: 'Atrium-Setup-0.2.0.exe', size: 161_000_000 }],
      releaseNotes: '- Release A\n- Release B',
    })
  }

  const ctrl = new AppUpdaterController({
    updater: mock,
    currentVersion: '0.1.0',
    userDataDir: dir,
  })
  t.after(() => ctrl.dispose())

  ctrl.startSchedule({ initialDelayMs: 25, intervalMs: 60_000 })
  await new Promise((r) => setTimeout(r, 80))

  const state = ctrl.getState()
  assert.equal(mock.checkCalls, 1)
  assert.equal(state.status, 'available')
  assert.equal(state.version, '0.2.0')
  assert.equal(state.source, 'auto')
  assert.equal(state.downloadSize, 161_000_000)
  assert.equal(state.releaseDate, '2026-11-15T12:00:00.000Z')
  assert.equal(state.releaseNotes, '- Release A\n- Release B')

  // Focus check immediately afterwards is throttled inside 30m window
  assert.equal(ctrl.checkOnFocus(30 * 60 * 1000), false)
  // With 0ms throttle it runs immediately
  assert.equal(ctrl.checkOnFocus(0), true)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(mock.checkCalls, 2)
})

test('AppUpdaterController suppresses autoDownload when background check matches skippedUpdateVersion', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-updater-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    join(dir, 'settings.json'),
    JSON.stringify({ updateUrl: 'https://updates.rpulse.top/win', autoUpdate: true, skippedUpdateVersion: '0.2.0' }),
  )

  const mock = new MockAutoUpdater()
  let observedAutoDownloadDuringAvailable = true
  mock.onCheck = () => {
    mock.emit('checking-for-update')
    mock.emit('update-available', { version: '0.2.0' })
    observedAutoDownloadDuringAvailable = mock.autoDownload
  }

  const ctrl = new AppUpdaterController({
    updater: mock,
    currentVersion: '0.1.0',
    userDataDir: dir,
  })
  t.after(() => ctrl.dispose())

  await ctrl.checkForUpdates({ background: true })
  assert.equal(observedAutoDownloadDuringAvailable, false)
  // Restored cleanly afterward for any newer non-skipped release
  assert.equal(mock.autoDownload, true)
})

test('Windows NSIS installer config enforces silent --updated upgrades and skips redundant mode prompt', () => {
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
  const nshPath = join(repoRoot, 'build', 'installer.nsh')
  const ymlPath = join(repoRoot, 'electron-builder.yml')

  assert.equal(existsSync(nshPath), true)
  const nsh = readFileSync(nshPath, 'utf8')
  assert.match(nsh, /!macro\s+customInit[\s\S]*\$\{isUpdated\}[\s\S]*SetSilent\s+silent/)
  assert.match(nsh, /!macro\s+customInstallMode[\s\S]*!ifndef\s+BUILD_UNINSTALLER[\s\S]*\$isForceCurrentInstall[\s\S]*\$isForceMachineInstall/)

  const builderYml = readFileSync(ymlPath, 'utf8')
  assert.match(builderYml, /include:\s*build\/installer\.nsh/)
})

test('AppUpdaterController allows strictly newer release to supersede already-downloaded version while preserving equal/empty checks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-updater-supersede-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ updateUrl: 'https://updates.rpulse.top/latest', autoUpdate: false }))

  let mode: '1.0.1' | 'same' | 'none' | '1.0.2' = '1.0.1'
  const mock = new MockAutoUpdater()
  mock.onCheck = () => {
    mock.emit('checking-for-update')
    if (mode === '1.0.1' || mode === 'same') {
      mock.emit('update-available', { version: '1.0.1', releaseNotes: 'v1.0.1 notes' })
    } else if (mode === 'none') {
      mock.emit('update-not-available', { version: '1.0.0' })
    } else if (mode === '1.0.2') {
      mock.emit('update-available', { version: '1.0.2', releaseNotes: 'v1.0.2 notes' })
    }
  }
  let downloadTarget = '1.0.1'
  mock.onDownload = () => {
    mock.emit('download-progress', { percent: 50 })
    mock.emit('update-downloaded', { version: downloadTarget, releaseNotes: `v${downloadTarget} notes` })
  }

  const ctrl = new AppUpdaterController({
    updater: mock,
    currentVersion: '1.0.0',
    userDataDir: dir,
  })
  t.after(() => ctrl.dispose())

  assert.equal(compareVersions('1.0.2', '1.0.1'), 1)
  assert.equal(compareVersions('1.0.1', '1.0.1'), 0)

  await ctrl.checkForUpdates()
  await ctrl.downloadUpdate()
  assert.equal(ctrl.getState().status, 'downloaded')
  assert.equal(ctrl.getState().version, '1.0.1')

  // Checking again and receiving the same downloaded version (1.0.1) or update-not-available preserves 'downloaded' (1.0.1)
  mode = 'same'
  await ctrl.checkForUpdates()
  assert.equal(ctrl.getState().status, 'downloaded')
  assert.equal(ctrl.getState().version, '1.0.1')

  mode = 'none'
  await ctrl.checkForUpdates()
  assert.equal(ctrl.getState().status, 'downloaded')
  assert.equal(ctrl.getState().version, '1.0.1')

  // Checking again and discovering strictly newer 1.0.2 supersedes 1.0.1 so user can update directly to 1.0.2
  mode = '1.0.2'
  downloadTarget = '1.0.2'
  const availableNext = await ctrl.checkForUpdates()
  assert.equal(availableNext.status, 'available')
  assert.equal(availableNext.version, '1.0.2')
  assert.equal(availableNext.releaseNotes, 'v1.0.2 notes')

  const downloadedNext = await ctrl.downloadUpdate()
  assert.equal(mock.downloadCalls, 2)
  assert.equal(downloadedNext.status, 'downloaded')
  assert.equal(downloadedNext.version, '1.0.2')
})

test('mergeMacManifests combines arm64 and x64 latest-mac.yml manifests cleanly', () => {
  const arm64 = [
    'version: 1.0.2',
    'files:',
    '  - url: Atrium-1.0.2-mac-arm64.zip',
    '    sha512: sha-arm64-zip',
    '    size: 180000000',
    '  - url: Atrium-1.0.2-mac-arm64.dmg',
    '    sha512: sha-arm64-dmg',
    '    size: 188000000',
    'path: Atrium-1.0.2-mac-arm64.zip',
    'sha512: sha-arm64-zip',
    "releaseDate: '2026-11-28T16:10:00.000Z'",
    '',
  ].join('\n')

  const x64 = [
    'version: 1.0.2',
    'files:',
    '  - url: Atrium-1.0.2-mac-x64.zip',
    '    sha512: sha-x64-zip',
    '    size: 184000000',
    '  - url: Atrium-1.0.2-mac-x64.dmg',
    '    sha512: sha-x64-dmg',
    '    size: 192000000',
    'path: Atrium-1.0.2-mac-x64.zip',
    'sha512: sha-x64-zip',
    "releaseDate: '2026-11-28T16:15:00.000Z'",
    '',
  ].join('\n')

  const merged = mergeMacManifests([arm64, x64])
  assert.match(merged, /^version: 1\.0\.2$/m)
  assert.match(merged, /url: Atrium-1\.0\.2-mac-arm64\.zip/)
  assert.match(merged, /url: Atrium-1\.0\.2-mac-arm64\.dmg/)
  assert.match(merged, /url: Atrium-1\.0\.2-mac-x64\.zip/)
  assert.match(merged, /url: Atrium-1\.0\.2-mac-x64\.dmg/)
  assert.match(merged, /releaseDate: '2026-11-28T16:15:00\.000Z'/)
})

test('sanitizeUpdaterErrorMessage redacts internal rpulse.top URLs and updater never leaks them in error state', async (t) => {
  const sanitized = sanitizeUpdaterErrorMessage(
    'HttpError: 404 Not Found\nmethod: GET url: https://updates.rpulse.top/win/latest.yml\nRelayPulse origin unreachable (api.rpulse.top)',
  )
  assert.doesNotMatch(sanitized, /rpulse\.top/i)
  assert.doesNotMatch(sanitized, /relaypulse/i)
  assert.match(sanitized, /404 Not Found/)

  const dir = await mkdtemp(join(tmpdir(), 'atrium-updater-redact-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ updateUrl: 'https://updates.rpulse.top/win' }))

  const mock = new MockAutoUpdater()
  mock.onCheck = () => {
    mock.emit('checking-for-update')
    mock.emit(
      'error',
      new Error('net::ERR_CONNECTION_TIMED_OUT url: https://updates.rpulse.top/win/latest.yml'),
    )
  }

  const ctrl = new AppUpdaterController({
    updater: mock,
    currentVersion: '1.0.2',
    userDataDir: dir,
  })
  t.after(() => ctrl.dispose())

  const state = await ctrl.checkForUpdates()
  assert.equal(state.status, 'error')
  assert.ok(state.error)
  assert.doesNotMatch(state.error, /rpulse\.top/i)
  assert.match(state.error, /ERR_CONNECTION_TIMED_OUT/)
})

test('release versions stay synchronized across root app, CLI package, and VS Code extension', () => {
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
  const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version: string }
  const cliPkg = JSON.parse(readFileSync(join(repoRoot, 'packages', 'cli', 'package.json'), 'utf8')) as { version: string }
  const vscodePkg = JSON.parse(
    readFileSync(join(repoRoot, 'extensions', 'vscode-atrium', 'package.json'), 'utf8'),
  ) as { version: string }

  assert.ok(rootPkg.version && /^\d+\.\d+\.\d+/.test(rootPkg.version))
  assert.equal(cliPkg.version, rootPkg.version, 'packages/cli/package.json version must match root package.json')
  assert.equal(
    vscodePkg.version,
    rootPkg.version,
    'extensions/vscode-atrium/package.json version must match root package.json',
  )
  assert.equal(CLI_VERSION, rootPkg.version, 'src/cli/index.ts CLI_VERSION must match root package.json')
})
