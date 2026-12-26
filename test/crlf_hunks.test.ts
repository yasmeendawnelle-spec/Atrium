// Hunk stage / unstage / revert on files whose line endings or trailing spaces are part of the content.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { buildSingleHunkPatch, getGitChanges, revertGitHunk, stageGitHunk } from '../src/core/tools/git.ts'
import { extractHunkPatch } from '../src/renderer/src/lib/diff.ts'

const execFileAsync = promisify(execFile)

async function initRepo(t: { after: (fn: () => unknown) => void }): Promise<{ repo: string; git: (args: string[]) => Promise<string> }> {
  const repo = await mkdtemp(join(tmpdir(), 'atrium-crlf-hunk-'))
  t.after(() => rm(repo, { recursive: true, force: true }).catch(() => undefined))
  const git = async (args: string[]) => (await execFileAsync('git', args, { cwd: repo, windowsHide: true })).stdout
  await git(['init'])
  await git(['config', 'core.autocrlf', 'false'])
  await git(['config', 'user.email', 'test@atrium.local'])
  await git(['config', 'user.name', 'Atrium Test'])
  return { repo, git }
}

test('hunk stage, unstage and revert work on a file committed with CRLF line endings', { timeout: 20_000 }, async (t) => {
  const { repo, git } = await initRepo(t)
  const base = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
  const file = join(repo, 'crlf.txt')
  await writeFile(file, `${base.join('\r\n')}\r\n`)
  await git(['add', 'crlf.txt'])
  await git(['commit', '-m', 'init'])

  const edited = [...base]
  edited[2] = 'line 3 CHANGED_A'
  edited[27] = 'line 28 CHANGED_B'
  await writeFile(file, `${edited.join('\r\n')}\r\n`)

  const [change] = await getGitChanges(repo)
  assert.ok(change, 'expected one changed file')
  const hunk0 = buildSingleHunkPatch(change.diff, 0, 'crlf.txt')
  const hunk1 = buildSingleHunkPatch(change.diff, 1, 'crlf.txt')
  assert.ok(hunk0?.includes('CHANGED_A') && !hunk0.includes('CHANGED_B'))
  assert.ok(hunk1?.includes('CHANGED_B') && !hunk1.includes('CHANGED_A'))
  // The desktop UI builds the same patch from the same diff text.
  assert.equal(extractHunkPatch(change.diff, 0, 'crlf.txt'), hunk0)
  assert.equal(extractHunkPatch(change.diff, 1, 'crlf.txt'), hunk1)
  assert.match(hunk1!, /line 30\r\n$/, 'the last context line keeps its \\r')

  await stageGitHunk(repo, hunk0!, true)
  const staged = await git(['diff', '--cached'])
  assert.match(staged, /CHANGED_A/)
  assert.doesNotMatch(staged, /CHANGED_B/)

  await stageGitHunk(repo, hunk0!, false)
  assert.equal((await git(['diff', '--cached'])).trim(), '')

  await revertGitHunk(repo, hunk1!)
  const after = await readFile(file, 'utf8')
  assert.match(after, /line 3 CHANGED_A\r\n/)
  assert.doesNotMatch(after, /CHANGED_B/)
  assert.match(after, /\r\nline 28\r\n/)
  assert.equal(after.split('\r\n').length, 31, 'every line still ends with CRLF')
  assert.doesNotMatch(after.replace(/\r\n/g, ''), /\n/, 'no bare LF was introduced')
})

test('hunk revert keeps working when the last context line ends with spaces', { timeout: 20_000 }, async (t) => {
  const { repo, git } = await initRepo(t)
  const base = Array.from({ length: 12 }, (_, i) => `row ${i + 1}`)
  base[11] = 'row 12   '
  const file = join(repo, 'spaces.txt')
  await writeFile(file, `${base.join('\n')}\n`)
  await git(['add', 'spaces.txt'])
  await git(['commit', '-m', 'init'])

  const edited = [...base]
  edited[9] = 'row 10 CHANGED'
  await writeFile(file, `${edited.join('\n')}\n`)

  const [change] = await getGitChanges(repo)
  const hunk = buildSingleHunkPatch(change!.diff, 0, 'spaces.txt')
  assert.match(hunk!, / row 12 {3}\n$/, 'trailing spaces of the last context line are kept')
  await revertGitHunk(repo, hunk!)
  assert.equal(await readFile(file, 'utf8'), `${base.join('\n')}\n`)
})
