// Verification for Windows taskbar/tray icon packaging, AppUserModelID consistency, and desktop tray prefs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SettingsStore } from '../src/core/settings.ts'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

test('Windows AppUserModelID matches electron-builder appId and unpacked icons exist', async () => {
  const builderYml = await readFile(join(repoRoot, 'electron-builder.yml'), 'utf8')
  const appIconSrc = await readFile(join(repoRoot, 'src/main/appIcon.ts'), 'utf8')
  const mainIndexSrc = await readFile(join(repoRoot, 'src/main/index.ts'), 'utf8')

  const ymlMatch = /^appId:\s*(\S+)/m.exec(builderYml)
  assert.ok(ymlMatch?.[1], 'electron-builder.yml must declare appId')
  assert.ok(
    appIconSrc.includes(`ATRIUM_APP_USER_MODEL_ID = '${ymlMatch[1]}'`),
    `appIcon.ts AppUserModelID must match electron-builder appId (${ymlMatch[1]})`,
  )
  assert.ok(mainIndexSrc.includes('app.setAppUserModelId(ATRIUM_APP_USER_MODEL_ID)'))
  assert.ok(!mainIndexSrc.includes('com.atrium.app'), 'stale com.atrium.app AppUserModelID must be removed')

  // Unpacked extraResources ensure native Windows .ico/.png are always outside app.asar
  assert.ok(builderYml.includes('from: build/icon.ico'))
  assert.ok(builderYml.includes('to: icon.ico'))
  assert.ok(builderYml.includes('from: build/icon.png'))
  assert.ok(builderYml.includes('to: icon.png'))

  // Production icon.ico has all 7 multi-DPI frames (16..256) and legacy build/logo drafts are removed
  const icoBuf = await readFile(join(repoRoot, 'build/icon.ico'))
  assert.equal(icoBuf.readUInt16LE(0), 0)
  assert.equal(icoBuf.readUInt16LE(2), 1)
  assert.ok(icoBuf.readUInt16LE(4) >= 7, 'icon.ico must embed multi-DPI frames (16..256)')
  await assert.rejects(() => access(join(repoRoot, 'build/logo')), 'legacy build/logo drafts should be removed')
  await access(join(repoRoot, 'src/renderer/public/favicon.svg'))
})

test('SettingsStore persists close-to-tray, showTrayIcon, openAtLogin, and startMinimized preferences', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-desktop-prefs-'))
  try {
    const store = new SettingsStore(dir)
    await store.load()
    assert.equal(Boolean(store.get().runInBackground), false)
    assert.equal(Boolean(store.get().showTrayIcon), false)
    assert.equal(Boolean(store.get().openAtLogin), false)
    assert.equal(Boolean(store.get().startMinimized), false)

    await store.update({
      runInBackground: true,
      showTrayIcon: true,
      openAtLogin: true,
      startMinimized: true,
    })

    const reloaded = new SettingsStore(dir)
    await reloaded.load()
    assert.equal(reloaded.get().runInBackground, true)
    assert.equal(reloaded.get().showTrayIcon, true)
    assert.equal(reloaded.get().openAtLogin, true)
    assert.equal(reloaded.get().startMinimized, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
