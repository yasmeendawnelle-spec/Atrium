// Windows sandbox: Node keeps working when Low Integrity cannot read the drive root (C:\).
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  detectSandboxCapabilities,
  runSandboxedCommand,
  sandboxDriveRoots,
  usesPnpmLayout,
  withNodeRealpathCompat,
} from '../src/core/sandbox.ts'

test('Node realpath compat flags merge into NODE_OPTIONS without duplicates', () => {
  assert.equal(withNodeRealpathCompat(undefined), '--preserve-symlinks --preserve-symlinks-main')
  assert.equal(withNodeRealpathCompat('--max-old-space-size=4096'), '--max-old-space-size=4096 --preserve-symlinks --preserve-symlinks-main')
  assert.equal(withNodeRealpathCompat('--preserve-symlinks'), '--preserve-symlinks --preserve-symlinks-main')
  assert.equal(withNodeRealpathCompat(' --preserve-symlinks-main  --preserve-symlinks '), '--preserve-symlinks-main --preserve-symlinks')
})

test('sandbox drive roots cover the system drive and the workspace drive', () => {
  assert.deepEqual(sandboxDriveRoots('D:\\work\\repo', 'C:'), process.platform === 'win32' ? ['C:', 'D:'] : ['C:'])
  if (process.platform === 'win32') {
    assert.deepEqual(sandboxDriveRoots('c:\\Users\\me\\repo', 'C:'), ['C:'])
    assert.deepEqual(sandboxDriveRoots('\\\\server\\share\\repo', 'C:'), ['C:'])
  }
})

test('pnpm workspaces are detected so they keep real symlink resolution', async (t) => {
  const ws = await mkdtemp(join(tmpdir(), 'atrium-pnpm-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  assert.equal(usesPnpmLayout(ws), false)
  await mkdir(join(ws, 'node_modules', '.pnpm'), { recursive: true })
  assert.equal(usesPnpmLayout(ws), true)
})

test('Windows sandbox runs node scripts, ESM imports and npm for a workspace on the system drive', { timeout: 120_000 }, async (t) => {
  if (process.platform !== 'win32') return
  if (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true') {
    t.skip('Windows CI runs in Session 0, where the Low Integrity sandbox cannot start user32 (0xC0000142)')
    return
  }
  if (!detectSandboxCapabilities().supported) return
  const ws = await mkdtemp(join(tmpdir(), 'atrium-sb-node-'))
  t.after(() => rm(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 }))
  await writeFile(join(ws, 'lib.cjs'), 'module.exports = { v: 1 }\n')
  await writeFile(join(ws, 'main.cjs'), 'console.log("CJS_" + require("./lib.cjs").v)\n')
  await writeFile(join(ws, 'lib.mjs'), 'export const v = 2\n')
  await writeFile(join(ws, 'main.mjs'), 'import { v } from "./lib.mjs"; console.log("ESM_" + v)\n')

  const run = (command: string) =>
    runSandboxedCommand({
      workspace: ws,
      command,
      mode: 'workspace_write',
      dataDir: ws,
      timeoutSeconds: 90,
      signal: new AbortController().signal,
    })

  const cjs = await run('node main.cjs')
  assert.match(cjs.output, /CJS_1/, cjs.output)
  const esm = await run('node main.mjs')
  assert.match(esm.output, /ESM_2/, esm.output)
  const npm = await run('npm --version')
  assert.equal(npm.exitCode, 0, npm.output)
  assert.match(npm.output, /\d+\.\d+\.\d+/)
})
