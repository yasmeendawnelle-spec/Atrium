// Git workspace inspection and isolated Git worktree management.
import { execFile, spawn } from 'node:child_process'
import { copyFile, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type {
  CodeReviewResult,
  FileChangeEntry,
  GitCommitResult,
  GitHubIssueSummary,
  GitHubPrCheck,
  GitHubPrCreateResult,
  GitHubPrPostReviewResult,
  GitHubPrStatus,
  GitPrUrlResult,
  GitPushResult,
  GitRepoStatus,
  WorktreeMergeResult,
} from '../../shared/types.ts'
import { netFetch } from '../net.ts'
import { callRemoteWorkspace, isRemoteWorkspaceUri } from '../remoteClient.ts'
import { buildCompactDiff } from './patch.ts'

const DIFF_CHAR_CAP = 48_000

export function countDiffLines(diff: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
}

function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 10_000,
  maxBuffer = 4 * 1024 * 1024,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    let settled = false
    const finish = (res: { code: number | null; stdout: string; stderr: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      done(res)
    }
    const child = execFile('git', args, { cwd, windowsHide: true, maxBuffer }, (err, out, errOut) => {
      const code = err && typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : err ? 1 : 0
      finish({ code, stdout: out ?? '', stderr: errOut ?? '' })
    })
    const timer = setTimeout(() => {
      child.kill()
      finish({ code: 1, stdout: '', stderr: 'Git command timed out.' })
    }, timeoutMs)
  })
}

function runGitWithStdin(
  cwd: string,
  args: string[],
  stdinText: string,
  timeoutMs = 15_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    const finish = (res: { code: number | null; stdout: string; stderr: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      done(res)
    }
    const child = spawn('git', args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      finish({ code: 1, stdout, stderr: stderr || 'Git command timed out.' })
    }, timeoutMs)
    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < 512 * 1024) stdout += d.toString('utf8')
    })
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 512 * 1024) stderr += d.toString('utf8')
    })
    child.on('error', (err) => finish({ code: 1, stdout, stderr: err.message }))
    child.on('close', (code) => finish({ code, stdout, stderr }))
    child.stdin?.on('error', () => undefined)
    try {
      child.stdin?.end(stdinText, 'utf8')
    } catch {
      /* ignore */
    }
  })
}

/** Extracts `owner/repo` from HTTPS or SSH GitHub remote URLs. */
export function parseGitHubRepo(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim()
  if (!trimmed) return undefined
  const match = /(?:^|[@/])github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git|\/)?$/i.exec(trimmed)
  if (!match) return undefined
  const owner = match[1]
  const repo = match[2]
  if (!owner || !repo) return undefined
  return `${owner}/${repo}`
}

/** Extracts a specific GitHub issue number from `#123`, `123`, or an issue URL. */
export function parseGitHubIssueQuery(raw?: string): number | undefined {
  const s = (raw ?? '').trim()
  if (!s) return undefined
  const numMatch = /^#?(\d+)$/.exec(s)
  if (numMatch) {
    const n = Number(numMatch[1])
    return Number.isInteger(n) && n > 0 ? n : undefined
  }
  const urlMatch = /github\.com\/[^/\s]+\/[^/\s]+\/issues\/(\d+)/i.exec(s)
  if (urlMatch) {
    const n = Number(urlMatch[1])
    return Number.isInteger(n) && n > 0 ? n : undefined
  }
  return undefined
}

/** Returns quick Git status summary for a workspace directory. */
export async function getGitRepoStatus(dir: string | undefined): Promise<GitRepoStatus> {
  if (!dir) return { isRepo: false, dirtyCount: 0 }
  if (isRemoteWorkspaceUri(dir)) {
    return callRemoteWorkspace<GitRepoStatus>(dir, 'git.repoStatus', {}).catch(() => ({ isRepo: false, dirtyCount: 0 }))
  }
  const top = await runGit(dir, ['rev-parse', '--show-toplevel'])
  if (top.code !== 0) return { isRepo: false, dirtyCount: 0 }
  const [branchRes, headRes, statusRes, originRes, allRemotesRes] = await Promise.all([
    runGit(dir, ['branch', '--show-current']),
    runGit(dir, ['rev-parse', '--short', 'HEAD']),
    runGit(dir, ['status', '--porcelain=v1']),
    runGit(dir, ['remote', 'get-url', 'origin']),
    runGit(dir, ['remote', '-v']),
  ])
  let githubRepo = originRes.code === 0 ? parseGitHubRepo(originRes.stdout) : undefined
  if (!githubRepo && allRemotesRes.code === 0) {
    for (const line of allRemotesRes.stdout.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/)
      if (parts[1]) {
        githubRepo = parseGitHubRepo(parts[1])
        if (githubRepo) break
      }
    }
  }
  const dirtyCount = statusRes.code === 0 ? statusRes.stdout.split(/\r?\n/).filter((l) => l.trim()).length : 0
  return {
    isRepo: true,
    branch: branchRes.stdout.trim() || undefined,
    head: headRes.code === 0 ? headRes.stdout.trim() || undefined : undefined,
    dirtyCount,
    ...(githubRepo ? { githubRepo } : {}),
  }
}

/**
 * Branch and dirty count from a single `git status` (one process instead of the six
 * `getGitRepoStatus` spawns), for status lines that must not slow a startup down.
 * `--no-optional-locks` keeps it from fighting an editor's git for `index.lock`.
 */
export async function getGitQuickStatus(
  dir: string | undefined,
  timeoutMs = 3_000,
): Promise<{ isRepo: boolean; branch?: string; dirtyCount: number }> {
  if (!dir) return { isRepo: false, dirtyCount: 0 }
  if (isRemoteWorkspaceUri(dir)) {
    return callRemoteWorkspace<{ isRepo: boolean; branch?: string; dirtyCount: number }>(
      dir,
      'git.quickStatus',
      {},
      { timeoutMs },
    ).catch(() => ({ isRepo: false, dirtyCount: 0 }))
  }
  const res = await runGit(dir, ['--no-optional-locks', 'status', '--porcelain=v1', '--branch'], timeoutMs)
  if (res.code !== 0) return { isRepo: false, dirtyCount: 0 }
  const lines = res.stdout.split(/\r?\n/)
  const head = lines[0]?.startsWith('## ') ? lines[0].slice(3) : ''
  const dirtyCount = lines.filter((l, i) => !(i === 0 && head) && l.trim()).length
  const branch = parseStatusBranch(head)
  return { isRepo: true, ...(branch ? { branch } : {}), dirtyCount }
}

/** `main...origin/main [ahead 1]` → `main`; `No commits yet on dev` → `dev`; detached HEAD → undefined. */
export function parseStatusBranch(head: string): string | undefined {
  const text = head.trim()
  if (!text || text.startsWith('HEAD (no branch)')) return undefined
  const unborn = /^(?:No commits yet on|Initial commit on) (.+)$/.exec(text)
  if (unborn) return unborn[1]?.trim() || undefined
  return text.split('...')[0]?.split(' ')[0]?.trim() || undefined
}

export async function isLinkedWorktree(dir: string): Promise<boolean> {
  if (isRemoteWorkspaceUri(dir)) return false
  const [gitDir, commonDir] = await Promise.all([
    runGit(dir, ['rev-parse', '--git-dir']),
    runGit(dir, ['rev-parse', '--git-common-dir']),
  ])
  if (gitDir.code !== 0 || commonDir.code !== 0) return false
  return resolve(dir, gitDir.stdout.trim()) !== resolve(dir, commonDir.stdout.trim())
}

export interface CreatedWorktree {
  worktreePath: string
  branch: string
  baseBranch?: string
  baseWorkspace: string
}

const SKIP_ENV_EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist'])

async function copyLocalEnvFiles(sourceDir: string, targetDir: string): Promise<void> {
  const entries = await readdir(sourceDir, { withFileTypes: true }).catch(() => [])
  for (const ent of entries) {
    if (!ent.isFile()) continue
    const name = ent.name
    if (name !== '.env' && !name.startsWith('.env.')) continue
    if (SKIP_ENV_EXAMPLES.has(name.toLowerCase())) continue
    const src = join(sourceDir, name)
    const dst = join(targetDir, name)
    if (existsSync(dst)) continue
    const info = await stat(src).catch(() => null)
    if (!info || info.size > 512 * 1024) continue
    await copyFile(src, dst).catch(() => undefined)
  }
}

/** Creates an isolated git worktree under `<dataDir>/worktrees/<chatId>`. */
export async function createGitWorktree(
  baseWorkspace: string,
  dataDir: string,
  chatId: string,
  branchHint?: string,
  opts?: { copyEnv?: boolean },
): Promise<CreatedWorktree> {
  const status = await getGitRepoStatus(baseWorkspace)
  if (!status.isRepo) {
    throw new Error('Selected workspace is not a Git repository.')
  }
  const headCheck = await runGit(baseWorkspace, ['rev-parse', '--verify', 'HEAD'])
  if (headCheck.code !== 0) {
    throw new Error('Git repository has no commits yet. Make an initial commit before creating a worktree.')
  }
  const topRes = await runGit(baseWorkspace, ['rev-parse', '--show-toplevel'])
  const repoRoot = topRes.code === 0 && topRes.stdout.trim() ? topRes.stdout.trim() : baseWorkspace
  const slug = (branchHint || chatId).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || chatId
  const branch = branchHint ? slug : `atrium/${slug}`
  const worktreesDir = join(dataDir, 'worktrees')
  await mkdir(worktreesDir, { recursive: true })
  const worktreePath = join(worktreesDir, chatId)

  const add = await runGit(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, 'HEAD'], 20_000)
  if (add.code !== 0) {
    await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined)
    throw new Error(add.stderr.trim() || add.stdout.trim() || 'Could not create Git worktree.')
  }
  if (opts?.copyEnv !== false) {
    await copyLocalEnvFiles(repoRoot, worktreePath)
  }
  return {
    worktreePath,
    branch,
    baseBranch: status.branch || status.head,
    baseWorkspace: repoRoot,
  }
}

/** Safely removes an Atrium-created Git worktree when its conversation is deleted. */
export async function removeGitWorktree(
  baseWorkspace: string | undefined,
  worktreePath: string,
  branch?: string,
  forceDeleteMergedBranch = false,
): Promise<void> {
  if (baseWorkspace) {
    await runGit(baseWorkspace, ['worktree', 'remove', '--force', worktreePath], 15_000)
    await runGit(baseWorkspace, ['worktree', 'prune'], 10_000)
    if (branch && (forceDeleteMergedBranch || branch.startsWith('atrium/'))) {
      // `branch -d` safely deletes only if fully merged, preventing accidental unmerged loss.
      await runGit(baseWorkspace, ['branch', '-d', branch], 5_000)
    }
  }
  await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined)
}

/** Stages changes (all or scoped paths; respects already-staged selection when `paths` is omitted) and creates a Git commit in `dir`. */
export async function commitGitChanges(dir: string, message: string, paths?: string[]): Promise<GitCommitResult> {
  if (isRemoteWorkspaceUri(dir)) {
    return callRemoteWorkspace<GitCommitResult>(dir, 'git.commit', { message, ...(paths ? { paths } : {}) })
  }
  const cleanMsg = message.trim()
  if (!cleanMsg) throw new Error('Commit message is required.')
  const status = await getGitRepoStatus(dir)
  if (!status.isRepo) throw new Error('Workspace is not a Git repository.')

  const cleanPaths = (paths ?? []).map((p) => p.trim()).filter(Boolean)
  if (cleanPaths.length > 0) {
    const addRes = await runGit(dir, ['add', '-A', '--', ...cleanPaths], 15_000)
    if (addRes.code !== 0) {
      throw new Error(addRes.stderr.trim() || addRes.stdout.trim() || 'Could not stage changes for commit.')
    }
  } else {
    const preStaged = await runGit(dir, ['diff', '--cached', '--quiet'])
    if (preStaged.code === 0) {
      const addRes = await runGit(dir, ['add', '-A'], 15_000)
      if (addRes.code !== 0) {
        throw new Error(addRes.stderr.trim() || addRes.stdout.trim() || 'Could not stage changes for commit.')
      }
    }
  }

  const diffCheck = await runGit(dir, ['diff', '--cached', '--quiet'])
  if (diffCheck.code === 0) {
    throw new Error('No staged changes to commit.')
  }

  const commitRes = await runGit(dir, ['commit', '-m', cleanMsg], 20_000)
  if (commitRes.code !== 0) {
    throw new Error(commitRes.stderr.trim() || commitRes.stdout.trim() || 'Git commit failed.')
  }

  const [hashRes, summaryRes, branchRes] = await Promise.all([
    runGit(dir, ['rev-parse', '--short', 'HEAD']),
    runGit(dir, ['log', '-1', '--pretty=%s']),
    runGit(dir, ['branch', '--show-current']),
  ])
  return {
    commitHash: hashRes.stdout.trim() || 'HEAD',
    summary: summaryRes.stdout.trim() || cleanMsg.split('\n')[0] || cleanMsg,
    branch: branchRes.stdout.trim() || status.branch,
  }
}

export async function stageGitFiles(dir: string, paths: string[], staged: boolean): Promise<void> {
  if (isRemoteWorkspaceUri(dir)) {
    await callRemoteWorkspace(dir, 'git.stage', { paths, stage: staged })
    return
  }
  const cleanPaths = paths.map((p) => p.trim()).filter(Boolean)
  if (staged) {
    const args = cleanPaths.length > 0 ? ['add', '-A', '--', ...cleanPaths] : ['add', '-A']
    const res = await runGit(dir, args, 15_000)
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || res.stdout.trim() || 'Could not stage file(s).')
    }
    return
  }
  const hasHead = await runGit(dir, ['rev-parse', '--verify', 'HEAD'])
  if (hasHead.code === 0) {
    const args = cleanPaths.length > 0 ? ['reset', 'HEAD', '--', ...cleanPaths] : ['reset', 'HEAD']
    const res = await runGit(dir, args, 15_000)
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || res.stdout.trim() || 'Could not unstage file(s).')
    }
    return
  }
  const args =
    cleanPaths.length > 0
      ? ['rm', '--cached', '-r', '--ignore-unmatch', '--', ...cleanPaths]
      : ['rm', '--cached', '-r', '--ignore-unmatch', '.']
  await runGit(dir, args, 15_000)
}

/** Extracts a standalone unified patch for a single 0-based hunk index inside a file diff. */
export function buildSingleHunkPatch(fileDiff: string, hunkIndex: number, fallbackPath?: string): string | null {
  if (!fileDiff.trim() || hunkIndex < 0) return null
  // Split on LF only: in a file stored with CRLF the "\r" ends every content line, and
  // `git apply` rejects a hunk whose lines lost it. Only header lines get a stray "\r" removed.
  const lines = fileDiff.split('\n')
  const headers: string[] = []
  const hunks: string[][] = []
  let currentHunk: string[] | null = null

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '')
    if (line.startsWith('@@ ')) {
      currentHunk = [line]
      hunks.push(currentHunk)
      continue
    }
    if (currentHunk) {
      currentHunk.push(rawLine)
    } else if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('new file mode') ||
      line.startsWith('deleted file mode')
    ) {
      headers.push(line)
    }
  }

  const target = hunks[hunkIndex]
  if (!target || target.length === 0) return null

  // Drop trailing empty lines that came from splitting a trailing newline.
  while (target.length > 1 && target[target.length - 1] === '') {
    target.pop()
  }

  const hasMinus = headers.some((h) => h.startsWith('--- '))
  const hasPlus = headers.some((h) => h.startsWith('+++ '))
  const finalHeaders = [...headers]
  if (!hasMinus || !hasPlus) {
    const cleanRel = (fallbackPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
    if (!cleanRel) return null
    if (!hasMinus) finalHeaders.push(`--- a/${cleanRel}`)
    if (!hasPlus) finalHeaders.push(`+++ b/${cleanRel}`)
  }

  return `${finalHeaders.join('\n')}\n${target.join('\n')}\n`
}

/** Stages or unstages a single unified diff hunk in the Git index. */
export async function stageGitHunk(dir: string, hunkPatch: string, staged: boolean): Promise<void> {
  if (isRemoteWorkspaceUri(dir)) {
    await callRemoteWorkspace(dir, 'git.stageHunk', { hunkPatch, stage: staged })
    return
  }
  const patch = hunkPatch.endsWith('\n') ? hunkPatch : `${hunkPatch}\n`
  if (!patch.includes('\n@@ ') && !patch.startsWith('@@ ')) {
    throw new Error('Invalid diff hunk patch.')
  }
  const baseArgs = staged
    ? ['apply', '--cached', '--unidiff-zero', '--whitespace=nowarn', '-']
    : ['apply', '--cached', '-R', '--unidiff-zero', '--whitespace=nowarn', '-']
  let res = await runGitWithStdin(dir, baseArgs, patch)
  if (res.code !== 0) {
    const fallbackArgs = staged
      ? ['apply', '--cached', '--recount', '--whitespace=nowarn', '-']
      : ['apply', '--cached', '-R', '--recount', '--whitespace=nowarn', '-']
    res = await runGitWithStdin(dir, fallbackArgs, patch)
  }
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() ||
        res.stdout.trim() ||
        (staged ? 'Could not stage diff hunk.' : 'Could not unstage diff hunk (it may not be staged yet).'),
    )
  }
}

/** Reverts a single unified diff hunk from the working tree (and index if staged). */
export async function revertGitHunk(dir: string, hunkPatch: string): Promise<void> {
  if (isRemoteWorkspaceUri(dir)) {
    await callRemoteWorkspace(dir, 'git.revertHunk', { hunkPatch })
    return
  }
  const patch = hunkPatch.endsWith('\n') ? hunkPatch : `${hunkPatch}\n`
  if (!patch.includes('\n@@ ') && !patch.startsWith('@@ ')) {
    throw new Error('Invalid diff hunk patch.')
  }
  // Check whether the hunk is also staged in the index so reverting removes it cleanly everywhere.
  const indexCheck = await runGitWithStdin(dir, ['apply', '--cached', '-R', '--check', '--unidiff-zero', '-'], patch)
  if (indexCheck.code === 0) {
    await runGitWithStdin(dir, ['apply', '--cached', '-R', '--unidiff-zero', '--whitespace=nowarn', '-'], patch)
  }
  let res = await runGitWithStdin(dir, ['apply', '-R', '--unidiff-zero', '--whitespace=nowarn', '-'], patch)
  if (res.code !== 0) {
    res = await runGitWithStdin(dir, ['apply', '-R', '--recount', '--whitespace=nowarn', '-'], patch)
  }
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || 'Could not revert diff hunk.')
  }
}

export async function listGitBranches(dir: string): Promise<string[]> {
  if (isRemoteWorkspaceUri(dir)) {
    return callRemoteWorkspace<string[]>(dir, 'git.branches', {}).catch(() => [])
  }
  const res = await runGit(dir, ['for-each-ref', '--format=%(refname:short)', '--sort=-committerdate', 'refs/heads'])
  if (res.code !== 0) return []
  return res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
}

export async function getGitAheadBehind(dir: string): Promise<{ ahead: number; behind: number }> {
  if (isRemoteWorkspaceUri(dir)) {
    return callRemoteWorkspace<{ ahead: number; behind: number }>(dir, 'git.aheadBehind', {}).catch(() => ({
      ahead: 0,
      behind: 0,
    }))
  }
  const res = await runGit(dir, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD'])
  if (res.code !== 0) return { ahead: 0, behind: 0 }
  const parts = res.stdout.trim().split(/\s+/)
  const behind = Number(parts[0]) || 0
  const ahead = Number(parts[1]) || 0
  return { ahead, behind }
}

export async function checkoutGitBranch(dir: string, branch: string, createNew = false): Promise<GitRepoStatus> {
  if (isRemoteWorkspaceUri(dir)) {
    return callRemoteWorkspace<GitRepoStatus>(dir, 'git.checkout', { branch, createNew })
  }
  const clean = branch.trim()
  if (!clean || clean.startsWith('-')) throw new Error('Invalid branch name.')
  const valid = await runGit(dir, ['check-ref-format', '--branch', clean])
  if (valid.code !== 0) throw new Error(`Invalid Git branch name "${clean}".`)
  const args = createNew ? ['checkout', '-b', clean] : ['checkout', clean]
  const res = await runGit(dir, args, 15_000)
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `Could not switch to branch "${clean}".`)
  }
  return getGitRepoStatus(dir)
}

export async function pushGitBranch(dir: string): Promise<GitPushResult> {
  if (isRemoteWorkspaceUri(dir)) {
    return callRemoteWorkspace<GitPushResult>(dir, 'git.push', {})
  }
  const status = await getGitRepoStatus(dir)
  if (!status.isRepo) throw new Error('Workspace is not a Git repository.')
  if (!status.branch) throw new Error('Cannot push from a detached HEAD. Checkout a branch first.')
  const remoteRes = await runGit(dir, ['remote'])
  const remotes = remoteRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  const remote = remotes.includes('origin') ? 'origin' : remotes[0]
  if (!remote) throw new Error('No Git remote configured to push to.')
  const pushRes = await runGit(dir, ['push', '-u', remote, status.branch], 30_000)
  if (pushRes.code !== 0) {
    throw new Error(pushRes.stderr.trim() || pushRes.stdout.trim() || 'Git push failed.')
  }
  return { branch: status.branch, remote }
}

export async function buildGitHubPrUrl(dir: string, title?: string): Promise<GitPrUrlResult> {
  const status = await getGitRepoStatus(dir)
  if (!status.isRepo) throw new Error('Workspace is not a Git repository.')
  if (!status.githubRepo) throw new Error('This repository does not have a GitHub remote.')
  if (!status.branch) throw new Error('Checkout a branch before creating a Pull Request.')
  const symRes = await runGit(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  const defaultBase =
    symRes.code === 0 && symRes.stdout.trim()
      ? symRes.stdout.trim().replace(/^origin\//, '')
      : 'main'
  let pushed = false
  const aheadRes = await getGitAheadBehind(dir)
  const upstreamCheck = await runGit(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  if (upstreamCheck.code !== 0 || aheadRes.ahead > 0) {
    await pushGitBranch(dir)
    pushed = true
  }
  const baseBranch = status.branch === defaultBase ? defaultBase : defaultBase
  const query = new URLSearchParams({ expand: '1' })
  if (title?.trim()) query.set('title', title.trim())
  const url =
    status.branch === baseBranch
      ? `https://github.com/${status.githubRepo}/pulls`
      : `https://github.com/${status.githubRepo}/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(status.branch)}?${query.toString()}`
  return { url, branch: status.branch, baseBranch, pushed }
}

/** Merges an isolated worktree branch back into `baseWorkspace` safely with conflict protection. */
export async function mergeWorktreeToBase(opts: {
  baseWorkspace: string
  worktreePath: string
  branch: string
  baseBranch?: string
  commitMessage?: string
  cleanupWorktree?: boolean
}): Promise<WorktreeMergeResult> {
  const baseStatus = await getGitRepoStatus(opts.baseWorkspace)
  if (!baseStatus.isRepo) {
    throw new Error('Base workspace is no longer a valid Git repository.')
  }
  if (baseStatus.dirtyCount > 0) {
    throw new Error(
      `Main workspace has ${baseStatus.dirtyCount} uncommitted change(s). Commit or revert them before merging "${opts.branch}".`,
    )
  }

  const wtStatus = await getGitRepoStatus(opts.worktreePath)
  let autoCommitted = false
  if (wtStatus.isRepo && wtStatus.dirtyCount > 0) {
    const fallbackMsg = opts.commitMessage?.trim() || `chore(worktree): merge ${opts.branch}`
    await commitGitChanges(opts.worktreePath, fallbackMsg)
    autoCommitted = true
  }

  let targetBranch = baseStatus.branch
  if (opts.baseBranch && opts.baseBranch !== baseStatus.branch) {
    const refCheck = await runGit(opts.baseWorkspace, ['show-ref', '--verify', '--quiet', `refs/heads/${opts.baseBranch}`])
    if (refCheck.code === 0) {
      const co = await runGit(opts.baseWorkspace, ['checkout', opts.baseBranch], 15_000)
      if (co.code !== 0) {
        throw new Error(co.stderr.trim() || co.stdout.trim() || `Could not switch to base branch "${opts.baseBranch}".`)
      }
      targetBranch = opts.baseBranch
    }
  }

  const mergeRes = await runGit(opts.baseWorkspace, ['merge', '--no-edit', opts.branch], 25_000)
  if (mergeRes.code !== 0) {
    await runGit(opts.baseWorkspace, ['merge', '--abort'], 10_000)
    const detail = (mergeRes.stderr || mergeRes.stdout).trim()
    throw new Error(
      detail
        ? `Merge conflict when merging "${opts.branch}". Merge was aborted cleanly to keep the base repository untouched:\n${detail}`
        : `Could not merge "${opts.branch}" cleanly; aborted.`,
    )
  }

  const headRes = await runGit(opts.baseWorkspace, ['rev-parse', '--short', 'HEAD'])
  const cleanedUp = opts.cleanupWorktree !== false
  if (cleanedUp) {
    await removeGitWorktree(opts.baseWorkspace, opts.worktreePath, opts.branch, true).catch(() => undefined)
  }
  return {
    baseWorkspace: opts.baseWorkspace,
    baseBranch: targetBranch,
    branch: opts.branch,
    mergedCommit: headRes.stdout.trim() || undefined,
    autoCommitted,
    cleanedUp,
  }
}

const BATCH_DIFF_MAX_BUFFER = 16 * 1024 * 1024

/** Decodes a Git C-quoted or octal-escaped relative path token into UTF-8. */
export function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed
  const inner = trimmed.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (ch === '\\' && i + 1 < inner.length) {
      const oct = inner.slice(i + 1, i + 4)
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(parseInt(oct, 8))
        i += 3
        continue
      }
      const next = inner[i + 1]!
      i += 1
      switch (next) {
        case 'a': bytes.push(7); break
        case 'b': bytes.push(8); break
        case 't': bytes.push(9); break
        case 'n': bytes.push(10); break
        case 'v': bytes.push(11); break
        case 'f': bytes.push(12); break
        case 'r': bytes.push(13); break
        case '\\': bytes.push(92); break
        case '"': bytes.push(34); break
        default: bytes.push(...Buffer.from(next, 'utf8')); break
      }
      continue
    }
    bytes.push(...Buffer.from(ch, 'utf8'))
  }
  return Buffer.from(bytes).toString('utf8')
}

function stripDiffPrefix(token: string, prefix: 'a/' | 'b/'): string {
  const clean = unquoteGitPath(token)
  return clean.startsWith(prefix) ? clean.slice(prefix.length) : clean
}

function parseDiffGitHeader(line: string): string | null {
  if (!line.startsWith('diff --git ')) return null
  const rest = line.slice(11)
  if (rest.startsWith('"')) {
    let i = 1
    while (i < rest.length) {
      if (rest[i] === '\\') {
        i += 2
        continue
      }
      if (rest[i] === '"') break
      i++
    }
    const bToken = rest.slice(i + 1).trim()
    return bToken ? stripDiffPrefix(bToken, 'b/') : null
  }
  if ((rest.length - 1) % 2 === 0) {
    const half = (rest.length - 1) / 2
    if (rest.startsWith('a/') && rest[half] === ' ' && rest.slice(2, half) === rest.slice(half + 3)) {
      return rest.slice(2, half)
    }
  }
  const quotedIdx = rest.lastIndexOf(' "b/')
  if (quotedIdx >= 0) return stripDiffPrefix(rest.slice(quotedIdx + 1), 'b/')
  const bIdx = rest.lastIndexOf(' b/')
  return bIdx >= 0 ? rest.slice(bIdx + 3) : null
}

function extractPathFromDiffBlock(block: string): string | null {
  let renameTo: string | null = null
  let plusPath: string | null = null
  let minusPath: string | null = null
  let headerPath: string | null = null

  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (line.startsWith('@@ ') || line.startsWith('GIT binary patch')) break
    if (!headerPath && line.startsWith('diff --git ')) {
      headerPath = parseDiffGitHeader(line)
      continue
    }
    if (line.startsWith('rename to ')) {
      renameTo = unquoteGitPath(line.slice(10))
      continue
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4)
      if (p.trim() !== '/dev/null') plusPath = stripDiffPrefix(p, 'b/')
      continue
    }
    if (line.startsWith('--- ')) {
      const p = line.slice(4)
      if (p.trim() !== '/dev/null') minusPath = stripDiffPrefix(p, 'a/')
    }
  }
  const resolved = plusPath ?? renameTo ?? minusPath ?? headerPath
  return resolved ? resolved.replace(/\\/g, '/') : null
}

/** Splits a multi-file `git diff` output into a map keyed by normalized relative path. */
export function splitUnifiedGitDiff(raw: string): Map<string, string> {
  const out = new Map<string, string>()
  if (!raw.trim()) return out
  const chunks = raw.split(/^(?=diff --git )/m)
  for (const chunk of chunks) {
    if (!chunk.startsWith('diff --git ')) continue
    const path = extractPathFromDiffBlock(chunk)
    if (!path) continue
    // Drop only the final line feeds. In a CRLF file the last line's "\r" (and any trailing
    // spaces on a context line) are content, and a hunk patch built without them no longer applies.
    out.set(path, chunk.replace(/\n+$/, '').slice(0, DIFF_CHAR_CAP))
  }
  return out
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  async function run(): Promise<void> {
    while (next < items.length) {
      const idx = next++
      results[idx] = await worker(items[idx]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => run()))
  return results
}

async function batchDiffMap(
  dir: string,
  refArgs: string[],
  fallbackPaths: string[],
  fallbackRef: string,
): Promise<Map<string, string>> {
  if (fallbackPaths.length === 0) return new Map()
  const batch = await runGit(dir, ['diff', '--no-ext-diff', '-M', ...refArgs], 15_000, BATCH_DIFF_MAX_BUFFER)
  if (batch.code === 0) return splitUnifiedGitDiff(batch.stdout)

  // Unborn repo has no HEAD yet: staged files can still be diffed via --cached.
  if (refArgs.length === 1 && refArgs[0] === 'HEAD') {
    const cached = await runGit(dir, ['diff', '--no-ext-diff', '-M', '--cached'], 15_000, BATCH_DIFF_MAX_BUFFER)
    if (cached.code === 0) return splitUnifiedGitDiff(cached.stdout)
  }

  // Fallback for oversized combined diffs (>16MB) or odd repo states: bounded per-file diff.
  const entries = await mapWithConcurrency(fallbackPaths, 8, async (relPath) => {
    const res = await runGit(dir, ['diff', '--no-ext-diff', fallbackRef, '--', relPath])
    return [relPath, res.code === 0 ? res.stdout.slice(0, DIFF_CHAR_CAP) : ''] as const
  })
  return new Map(entries)
}

interface ParsedStatusEntry {
  relPath: string
  fromPath?: string
  status: FileChangeEntry['status']
  staged: boolean
  unstaged: boolean
  isUntracked: boolean
}

/** Reads uncommitted working tree diffs (or commits vs baseBranch in worktree mode). */
export async function getGitChanges(dir: string, baseBranch?: string): Promise<FileChangeEntry[]> {
  if (isRemoteWorkspaceUri(dir)) {
    return callRemoteWorkspace<FileChangeEntry[]>(dir, 'git.changes', { ...(baseBranch ? { baseBranch } : {}) }).catch(
      () => [],
    )
  }
  const statusRes = await runGit(dir, ['status', '--porcelain=v1', '-uall'])
  if (statusRes.code !== 0) return []

  const items = new Map<string, FileChangeEntry>()
  const parsed: ParsedStatusEntry[] = []

  for (const line of statusRes.stdout.split(/\r?\n/).filter(Boolean).slice(0, 60)) {
    const x = line[0] ?? ' '
    const y = line[1] ?? ' '
    const rawPath = line.slice(3).trim()
    if (!rawPath) continue
    const renamed = rawPath.includes(' -> ') ? rawPath.split(' -> ') : null
    const relPath = unquoteGitPath(renamed ? renamed[1]! : rawPath).replace(/\\/g, '/')
    const fromPath = renamed ? unquoteGitPath(renamed[0]!).replace(/\\/g, '/') : undefined

    let status: FileChangeEntry['status'] = 'modified'
    if (x === '?' || y === '?') status = 'added'
    else if (x === 'D' || y === 'D') status = 'deleted'
    else if (x === 'A' || y === 'A') status = 'added'
    else if (renamed) status = 'renamed'

    parsed.push({
      relPath,
      fromPath,
      status,
      staged: x !== ' ' && x !== '?',
      unstaged: x === '?' || y !== ' ',
      isUntracked: status === 'added' && x === '?',
    })
  }

  const untrackedEntries = parsed.filter((e) => e.isUntracked)
  const trackedPaths = parsed.filter((e) => !e.isUntracked).map((e) => e.relPath)

  const [untrackedDiffs, trackedDiffMap] = await Promise.all([
    mapWithConcurrency(untrackedEntries, 8, async (entry) => {
      try {
        const raw = await readFile(join(dir, entry.relPath), 'utf8')
        if (!raw.includes('\u0000')) {
          return [entry.relPath, buildCompactDiff(entry.relPath, undefined, raw.slice(0, DIFF_CHAR_CAP))] as const
        }
      } catch {
        /* ignore unreadable untracked file */
      }
      return [entry.relPath, ''] as const
    }),
    batchDiffMap(dir, ['HEAD'], trackedPaths, 'HEAD'),
  ])
  const untrackedMap = new Map(untrackedDiffs)

  for (const entry of parsed) {
    const diff = entry.isUntracked ? (untrackedMap.get(entry.relPath) ?? '') : (trackedDiffMap.get(entry.relPath) ?? '')
    const { additions, deletions } = countDiffLines(diff)
    items.set(entry.relPath, {
      path: entry.relPath,
      ...(entry.fromPath ? { fromPath: entry.fromPath } : {}),
      status: entry.status,
      additions,
      deletions,
      diff,
      revertible: false,
      staged: entry.staged,
      unstaged: entry.unstaged,
    })
  }

  // If running in a worktree with committed work on the worktree branch relative to baseBranch, include committed changes too.
  if (baseBranch) {
    const commitStatus = await runGit(dir, ['diff', '--name-status', `${baseBranch}...HEAD`])
    if (commitStatus.code === 0) {
      const committed: Array<{ rel: string; code: string }> = []
      for (const line of commitStatus.stdout.split(/\r?\n/).filter(Boolean).slice(0, 40)) {
        const parts = line.split('\t')
        const code = parts[0]?.[0] ?? 'M'
        const rel = unquoteGitPath(parts[parts.length - 1] ?? '').replace(/\\/g, '/')
        if (!rel || items.has(rel)) continue
        committed.push({ rel, code })
      }
      if (committed.length > 0) {
        const commitDiffs = await batchDiffMap(
          dir,
          [`${baseBranch}...HEAD`],
          committed.map((c) => c.rel),
          `${baseBranch}...HEAD`,
        )
        for (const { rel, code } of committed) {
          const diff = commitDiffs.get(rel) ?? ''
          const { additions, deletions } = countDiffLines(diff)
          items.set(rel, {
            path: rel,
            status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : code === 'R' ? 'renamed' : 'modified',
            additions,
            deletions,
            diff,
            revertible: false,
          })
        }
      }
    }
  }

  return [...items.values()]
}

/** Resolves the repository's default base branch (preferred, origin/HEAD, main, master, develop). */
export async function detectDefaultBaseBranch(dir: string, preferred?: string): Promise<string | undefined> {
  const candidates: string[] = []
  if (preferred?.trim()) candidates.push(preferred.trim())
  const sym = await runGit(dir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  if (sym.code === 0 && sym.stdout.trim()) {
    const shortRef = sym.stdout.trim()
    candidates.push(shortRef)
    if (shortRef.startsWith('origin/')) candidates.push(shortRef.slice('origin/'.length))
  }
  candidates.push('main', 'master', 'develop', 'origin/main', 'origin/master')
  const seen = new Set<string>()
  for (const ref of candidates) {
    if (!ref || seen.has(ref)) continue
    seen.add(ref)
    const verify = await runGit(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    if (verify.code === 0) return ref
  }
  return undefined
}

/** Reads committed + uncommitted diffs between the merge-base of `baseBranch` and the current working tree / HEAD. */
export async function getGitBranchChanges(
  dir: string,
  preferredBase?: string,
): Promise<{ baseRef: string; headRef: string; items: FileChangeEntry[] } | null> {
  if (isRemoteWorkspaceUri(dir)) {
    return callRemoteWorkspace<{ baseRef: string; headRef: string; items: FileChangeEntry[] } | null>(
      dir,
      'git.branchChanges',
      { ...(preferredBase ? { preferredBase } : {}) },
    ).catch(() => null)
  }
  const baseRef = await detectDefaultBaseBranch(dir, preferredBase)
  if (!baseRef) return null
  const headBranchRes = await runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const headRef = headBranchRes.code === 0 && headBranchRes.stdout.trim() ? headBranchRes.stdout.trim() : 'HEAD'
  const mbRes = await runGit(dir, ['merge-base', baseRef, 'HEAD'])
  const mergeBase = mbRes.code === 0 && mbRes.stdout.trim() ? mbRes.stdout.trim() : baseRef

  const statusRes = await runGit(dir, ['diff', '--name-status', '-M', mergeBase])
  if (statusRes.code !== 0) return null

  const parsed: Array<{ rel: string; fromPath?: string; status: FileChangeEntry['status'] }> = []
  for (const line of statusRes.stdout.split(/\r?\n/).filter(Boolean).slice(0, 60)) {
    const parts = line.split('\t')
    const code = parts[0]?.[0] ?? 'M'
    const rel = unquoteGitPath(parts[parts.length - 1] ?? '').replace(/\\/g, '/')
    if (!rel) continue
    const fromPath =
      code === 'R' && parts.length >= 3 ? unquoteGitPath(parts[1] ?? '').replace(/\\/g, '/') : undefined
    parsed.push({
      rel,
      ...(fromPath ? { fromPath } : {}),
      status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : code === 'R' ? 'renamed' : 'modified',
    })
  }

  const diffMap = await batchDiffMap(
    dir,
    [mergeBase],
    parsed.map((p) => p.rel),
    mergeBase,
  )
  const items: FileChangeEntry[] = parsed.map((entry) => {
    const diff = diffMap.get(entry.rel) ?? ''
    const { additions, deletions } = countDiffLines(diff)
    return {
      path: entry.rel,
      ...(entry.fromPath ? { fromPath: entry.fromPath } : {}),
      status: entry.status,
      additions,
      deletions,
      diff,
      revertible: false,
    }
  })

  // Also include untracked working-tree files so branch review sees newly created un-staged files.
  const workingItems = await getGitChanges(dir)
  const seen = new Set(items.map((i) => i.path))
  for (const wi of workingItems) {
    if (!seen.has(wi.path)) {
      items.push(wi)
      seen.add(wi.path)
    }
  }

  return { baseRef, headRef, items }
}

function normalizeGitHubIssue(item: Record<string, unknown>): GitHubIssueSummary {
  const labels = Array.isArray(item.labels)
    ? item.labels
        .map((l) => (l && typeof l === 'object' && 'name' in l ? String((l as { name?: unknown }).name ?? '') : ''))
        .filter(Boolean)
    : []
  const userObj = item.user && typeof item.user === 'object' ? (item.user as { login?: unknown }) : undefined
  return {
    number: Number(item.number ?? 0),
    title: String(item.title ?? ''),
    url: String(item.html_url ?? ''),
    state: String(item.state ?? 'open'),
    ...(userObj?.login ? { author: String(userObj.login) } : {}),
    labels,
    body: String(item.body ?? ''),
    updatedAt: String(item.updated_at ?? ''),
  }
}

let cachedGhToken: { token?: string; fetchedAt: number } | null = null

/** Resolves an authenticated GitHub token from `GH_TOKEN`/`GITHUB_TOKEN` or `gh auth token`. */
export async function resolveGitHubToken(cwd?: string): Promise<string | undefined> {
  const envTok = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim()
  if (envTok) return envTok
  if (cachedGhToken && Date.now() - cachedGhToken.fetchedAt < 60_000) {
    return cachedGhToken.token
  }
  const token = await new Promise<string | undefined>((done) => {
    const child = execFile('gh', ['auth', 'token'], { cwd, windowsHide: true, timeout: 4_000 }, (err, stdout) => {
      if (err) {
        done(undefined)
        return
      }
      const val = (stdout ?? '').trim()
      done(val || undefined)
    })
    child.on('error', () => done(undefined))
  })
  cachedGhToken = { token, fetchedAt: Date.now() }
  return token
}

function githubHeaders(token?: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Atrium-Desktop',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

/** Fetches open GitHub issues (or a specific `#number` / issue URL) for the workspace's GitHub remote. */
export async function fetchGitHubIssues(dir: string | undefined, query?: string): Promise<GitHubIssueSummary[]> {
  const status = await getGitRepoStatus(dir)
  if (!status.githubRepo) {
    throw new Error('This folder does not have a GitHub remote.')
  }
  const token = await resolveGitHubToken(dir && !isRemoteWorkspaceUri(dir) ? dir : undefined)
  const headers = githubHeaders(token)
  const issueNum = parseGitHubIssueQuery(query)
  if (issueNum) {
    const res = await netFetch(`https://api.github.com/repos/${status.githubRepo}/issues/${issueNum}`, {
      headers,
      signal: AbortSignal.timeout(12_000),
    })
    if (!res.ok) {
      throw new Error(res.status === 404 ? `Issue #${issueNum} not found in ${status.githubRepo}.` : `GitHub API returned HTTP ${res.status}.`)
    }
    const raw = (await res.json()) as Record<string, unknown>
    return [normalizeGitHubIssue(raw)]
  }

  const res = await netFetch(
    `https://api.github.com/repos/${status.githubRepo}/issues?state=open&per_page=15&sort=updated`,
    { headers, signal: AbortSignal.timeout(12_000) },
  )
  if (!res.ok) {
    throw new Error(
      res.status === 403 || res.status === 429
        ? 'GitHub API rate limit reached. Sign in via `gh auth login` or set GITHUB_TOKEN.'
        : `GitHub API returned HTTP ${res.status}.`,
    )
  }
  const list = (await res.json()) as Array<Record<string, unknown>>
  const needle = (query ?? '').trim().toLowerCase()
  return list
    .filter((item) => !item.pull_request)
    .map(normalizeGitHubIssue)
    .filter((item) => !needle || item.title.toLowerCase().includes(needle) || String(item.number).includes(needle))
}

function classifyCheckConclusion(statusRaw: string, conclusionRaw: string): GitHubPrCheck['status'] {
  const s = statusRaw.toLowerCase()
  const c = conclusionRaw.toLowerCase()
  if (s && s !== 'completed') return 'pending'
  if (c === 'success') return 'pass'
  if (c === 'failure' || c === 'timed_out' || c === 'action_required' || c === 'startup_failure' || c === 'error') {
    return 'fail'
  }
  if (c === 'neutral' || c === 'skipped' || c === 'cancelled' || c === 'stale') return 'neutral'
  return s === 'pending' || s === 'queued' || s === 'in_progress' ? 'pending' : 'neutral'
}

/** Fetches the active branch's open GitHub Pull Request, CI checks, and review status. */
export async function getGitHubPrStatus(dir: string | undefined): Promise<GitHubPrStatus> {
  const status = await getGitRepoStatus(dir)
  if (!status.isRepo || !status.githubRepo) {
    return { available: false, authenticated: false }
  }
  const token = await resolveGitHubToken(dir && !isRemoteWorkspaceUri(dir) ? dir : undefined)
  const authenticated = Boolean(token)
  if (!status.branch) {
    return { available: true, authenticated, repo: status.githubRepo }
  }
  const owner = status.githubRepo.split('/')[0] ?? ''
  const headers = githubHeaders(token)
  try {
    const listUrl = `https://api.github.com/repos/${status.githubRepo}/pulls?head=${encodeURIComponent(`${owner}:${status.branch}`)}&state=open&per_page=1`
    const listRes = await netFetch(listUrl, { headers, signal: AbortSignal.timeout(12_000) })
    if (!listRes.ok) {
      return {
        available: true,
        authenticated,
        repo: status.githubRepo,
        branch: status.branch,
        error:
          listRes.status === 401 || listRes.status === 403
            ? 'GitHub authentication required (run `gh auth login` or set GITHUB_TOKEN).'
            : `GitHub API HTTP ${listRes.status}`,
      }
    }
    const pulls = (await listRes.json()) as Array<Record<string, unknown>>
    const first = pulls[0]
    if (!first) {
      return { available: true, authenticated, repo: status.githubRepo, branch: status.branch }
    }
    const prNum = Number(first.number ?? 0)
    const headObj = first.head && typeof first.head === 'object' ? (first.head as Record<string, unknown>) : {}
    const baseObj = first.base && typeof first.base === 'object' ? (first.base as Record<string, unknown>) : {}
    const headSha = typeof headObj.sha === 'string' ? headObj.sha : ''

    const [detailRes, checksRes, reviewsRes] = await Promise.all([
      netFetch(`https://api.github.com/repos/${status.githubRepo}/pulls/${prNum}`, {
        headers,
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null),
      headSha
        ? netFetch(`https://api.github.com/repos/${status.githubRepo}/commits/${headSha}/check-runs?per_page=50`, {
            headers,
            signal: AbortSignal.timeout(10_000),
          }).catch(() => null)
        : Promise.resolve(null),
      netFetch(`https://api.github.com/repos/${status.githubRepo}/pulls/${prNum}/reviews?per_page=20`, {
        headers,
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null),
    ])

    const detail = detailRes?.ok ? ((await detailRes.json()) as Record<string, unknown>) : first
    const checks: GitHubPrCheck[] = []
    if (checksRes?.ok) {
      const payload = (await checksRes.json()) as { check_runs?: Array<Record<string, unknown>> }
      for (const run of payload.check_runs ?? []) {
        const name = String(run.name ?? 'check')
        const st = String(run.status ?? '')
        const conc = String(run.conclusion ?? '')
        const out = run.output && typeof run.output === 'object' ? (run.output as Record<string, unknown>) : undefined
        const summary =
          (typeof out?.title === 'string' && out.title.trim()) ||
          (typeof out?.summary === 'string' && out.summary.trim().slice(0, 240)) ||
          undefined
        checks.push({
          name,
          status: classifyCheckConclusion(st, conc),
          ...(conc ? { conclusion: conc } : {}),
          ...(typeof run.html_url === 'string' ? { url: run.html_url } : {}),
          ...(summary ? { summary } : {}),
        })
      }
    }

    let reviewDecision: string | undefined
    if (reviewsRes?.ok) {
      const revList = (await reviewsRes.json()) as Array<Record<string, unknown>>
      const latestByUser = new Map<string, string>()
      for (const r of revList) {
        const u = r.user && typeof r.user === 'object' ? String((r.user as { login?: unknown }).login ?? '') : ''
        const state = String(r.state ?? '')
        if (u && (state === 'APPROVED' || state === 'CHANGES_REQUESTED')) {
          latestByUser.set(u, state)
        }
      }
      const states = [...latestByUser.values()]
      if (states.includes('CHANGES_REQUESTED')) reviewDecision = 'CHANGES_REQUESTED'
      else if (states.includes('APPROVED')) reviewDecision = 'APPROVED'
    }

    const failingChecks = checks.filter((c) => c.status === 'fail').length
    const pendingChecks = checks.filter((c) => c.status === 'pending').length
    const passingChecks = checks.filter((c) => c.status === 'pass').length

    return {
      available: true,
      authenticated,
      repo: status.githubRepo,
      branch: status.branch,
      pr: {
        number: prNum,
        title: String(detail.title ?? first.title ?? `PR #${prNum}`),
        url: String(detail.html_url ?? first.html_url ?? ''),
        state: String(detail.state ?? 'open').toUpperCase(),
        isDraft: Boolean(detail.draft),
        baseBranch: typeof baseObj.ref === 'string' ? baseObj.ref : undefined,
        headBranch: typeof headObj.ref === 'string' ? headObj.ref : status.branch,
        mergeable:
          typeof detail.mergeable_state === 'string'
            ? detail.mergeable_state
            : detail.mergeable === true
              ? 'clean'
              : detail.mergeable === false
                ? 'dirty'
                : undefined,
        ...(reviewDecision ? { reviewDecision } : {}),
        additions: typeof detail.additions === 'number' ? detail.additions : undefined,
        deletions: typeof detail.deletions === 'number' ? detail.deletions : undefined,
        changedFiles: typeof detail.changed_files === 'number' ? detail.changed_files : undefined,
        checks,
        failingChecks,
        pendingChecks,
        passingChecks,
        reviewCommentsCount: typeof detail.review_comments === 'number' ? detail.review_comments : undefined,
      },
    }
  } catch (err) {
    return {
      available: true,
      authenticated,
      repo: status.githubRepo,
      branch: status.branch,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/** Creates a real GitHub Pull Request via REST API (when authenticated) or falls back to a prefilled compare URL. */
export async function createGitHubPr(
  dir: string,
  opts?: { title?: string; body?: string; base?: string; draft?: boolean },
): Promise<GitHubPrCreateResult> {
  const status = await getGitRepoStatus(dir)
  if (!status.isRepo) throw new Error('Workspace is not a Git repository.')
  if (!status.githubRepo) throw new Error('This repository does not have a GitHub remote.')
  if (!status.branch) throw new Error('Checkout a feature branch before creating a Pull Request.')

  const baseBranch = (opts?.base?.trim() || (await detectDefaultBaseBranch(dir)) || 'main').replace(/^origin\//, '')
  if (status.branch === baseBranch) {
    throw new Error(`Current branch "${status.branch}" is the default base branch. Create a feature branch first.`)
  }

  let pushed = false
  const aheadRes = await getGitAheadBehind(dir)
  const upstreamCheck = isRemoteWorkspaceUri(dir)
    ? { code: 1 }
    : await runGit(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  if (upstreamCheck.code !== 0 || aheadRes.ahead > 0) {
    await pushGitBranch(dir)
    pushed = true
  }

  let prTitle = opts?.title?.trim() || ''
  if (!prTitle && !isRemoteWorkspaceUri(dir)) {
    const logRes = await runGit(dir, ['log', '-1', '--pretty=%s'])
    prTitle = logRes.stdout.trim() || status.branch
  }
  if (!prTitle) prTitle = status.branch

  const token = await resolveGitHubToken(isRemoteWorkspaceUri(dir) ? undefined : dir)
  if (token) {
    const res = await netFetch(`https://api.github.com/repos/${status.githubRepo}/pulls`, {
      method: 'POST',
      headers: { ...githubHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: prTitle,
        body: opts?.body?.trim() || '',
        head: status.branch,
        base: baseBranch,
        draft: Boolean(opts?.draft),
      }),
      signal: AbortSignal.timeout(15_000),
    })
    if (res.ok) {
      const created = (await res.json()) as { number?: number; html_url?: string; title?: string }
      return {
        number: created.number,
        url: String(created.html_url ?? ''),
        title: String(created.title ?? prTitle),
        branch: status.branch,
        baseBranch,
        createdVia: 'api',
        pushed,
      }
    }
    const errText = await res.text().catch(() => '')
    // If PR already exists (422), look up and return the existing PR cleanly.
    if (res.status === 422 && /pull request already exists/i.test(errText)) {
      const existing = await getGitHubPrStatus(dir)
      if (existing.pr) {
        return {
          number: existing.pr.number,
          url: existing.pr.url,
          title: existing.pr.title,
          branch: status.branch,
          baseBranch,
          createdVia: 'api',
          pushed,
        }
      }
    }
  }

  const fallback = await buildGitHubPrUrl(dir, prTitle)
  return {
    url: fallback.url,
    title: prTitle,
    branch: fallback.branch,
    baseBranch: fallback.baseBranch ?? baseBranch,
    createdVia: 'browser',
    pushed: pushed || Boolean(fallback.pushed),
  }
}

/** Posts structured AI Code Review findings to an open GitHub Pull Request as inline review comments. */
export async function postGitHubPrReview(
  dir: string,
  prNumber: number,
  review: CodeReviewResult,
): Promise<GitHubPrPostReviewResult> {
  const status = await getGitRepoStatus(dir)
  if (!status.isRepo || !status.githubRepo) {
    throw new Error('This workspace does not have a GitHub remote.')
  }
  const token = await resolveGitHubToken(isRemoteWorkspaceUri(dir) ? undefined : dir)
  if (!token) {
    throw new Error('GitHub authentication is required to post PR reviews. Run `gh auth login` or set GITHUB_TOKEN.')
  }

  const headers = { ...githubHeaders(token), 'Content-Type': 'application/json' }
  const summaryLines = [
    `### Atrium AI Code Review (${review.verdict.toUpperCase()})`,
    '',
    review.summary,
  ]
  if (review.findings.length > 0) {
    summaryLines.push('', `**Findings (${review.findings.length}):**`)
    for (const f of review.findings) {
      const loc = f.line ? `\`${f.path}:L${f.line}\`` : `\`${f.path}\``
      summaryLines.push(`- **[${f.severity.toUpperCase()}]** ${loc} — ${f.title}: ${f.body}`)
    }
  }

  const inlineComments = review.findings
    .filter((f) => typeof f.line === 'number' && f.line >= 1)
    .slice(0, 25)
    .map((f) => ({
      path: f.path,
      line: f.line!,
      side: 'RIGHT',
      body: `**[${f.severity.toUpperCase()}] ${f.title}**\n\n${f.body}${f.suggestion ? `\n\n**Suggestion:** ${f.suggestion}` : ''}`,
    }))

  const event = review.verdict === 'blocking' ? 'REQUEST_CHANGES' : 'COMMENT'
  const res = await netFetch(`https://api.github.com/repos/${status.githubRepo}/pulls/${prNumber}/reviews`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      body: summaryLines.join('\n'),
      event,
      ...(inlineComments.length ? { comments: inlineComments } : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  })

  if (res.ok) {
    const data = (await res.json()) as { html_url?: string }
    return {
      posted: inlineComments.length || 1,
      reviewUrl: data.html_url,
      summary: `Posted review (${inlineComments.length} inline comment${inlineComments.length === 1 ? '' : 's'}) to PR #${prNumber}.`,
    }
  }

  // Fallback: if any inline line wasn't part of the PR diff hunk (422), post as a consolidated PR comment.
  const fallbackRes = await netFetch(`https://api.github.com/repos/${status.githubRepo}/issues/${prNumber}/comments`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body: summaryLines.join('\n') }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!fallbackRes.ok) {
    const errText = await fallbackRes.text().catch(() => '')
    throw new Error(`GitHub PR review post failed (HTTP ${fallbackRes.status}): ${errText.slice(0, 200)}`)
  }
  const fbData = (await fallbackRes.json()) as { html_url?: string }
  return {
    posted: review.findings.length || 1,
    reviewUrl: fbData.html_url,
    summary: `Posted consolidated AI review comment to PR #${prNumber}.`,
  }
}

/** Builds a structured `/ship` end-to-end delivery workflow prompt for the agent. */
export function buildShipWorkflowPrompt(opts: {
  branch?: string
  baseBranch?: string
  pr?: GitHubPrStatus['pr']
  dirtyCount: number
  ahead: number
  extraHint?: string
}): string {
  const lines: string[] = [
    'Execute the `/ship` delivery workflow end-to-end for the current branch:',
    '',
    `Current Git context: branch=\`${opts.branch ?? 'unknown'}\`, base=\`${opts.baseBranch ?? 'main'}\`, uncommitted=${opts.dirtyCount}, ahead=${opts.ahead}${opts.pr ? `, open PR=#${opts.pr.number} (${opts.pr.url})` : ', no open PR yet'}.`,
    '',
    'Steps:',
    '1. Inspect `git status` and recent diff; run the project verification commands (typecheck / unit tests / build) and fix any failures before shipping.',
    '2. If there are uncommitted changes, stage them carefully (excluding secrets/temporary artifacts) and create a clean Conventional Commit.',
    '3. Push the branch to origin (`git push -u origin HEAD`).',
    opts.pr
      ? `4. Review PR #${opts.pr.number} status and CI checks (\`gh pr checks ${opts.pr.number}\`); if any check failed, inspect the failure logs, fix the root cause, re-verify, and push.`
      : '4. Create a Pull Request against the base branch (`gh pr create`) with a concise summary and verification checklist, then check its CI status.',
    '5. Report the final commit hash, PR URL, and CI/check readiness clearly.',
  ]
  if (opts.extraHint?.trim()) {
    lines.push('', `Additional user instructions: ${opts.extraHint.trim()}`)
  }
  return lines.join('\n')
}
