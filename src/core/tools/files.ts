// Built-in file tools. Reads are free; writes wait for the user's approval.
import { execFile, spawn } from 'node:child_process'
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ToolInfo, WorkspaceFilePreview } from '../../shared/types.ts'
import { classifyDocumentExt, extractDocument, MAX_DOCUMENT_BYTES } from './documents.ts'
import { getCachedWorkspaceFiles, invalidateWorkspaceFilesCache, setCachedWorkspaceFiles } from './fileCache.ts'
import { ATRIUM_IGNORE_FILE, loadAtriumIgnore, type AtriumIgnore } from './ignore.ts'
import { APPLY_PATCH_TOOL } from './patch.ts'
import { evaluateFileReadPolicy, evaluateFileWritePolicy, inspectWorkspacePolicy } from '../policy.ts'
import { callRemoteWorkspace, isRemoteWorkspaceUri } from '../remoteClient.ts'
import { isDirectory, resolveInsideReal, WorkspaceError } from './workspace.ts'

export { invalidateWorkspaceFilesCache }

const READ_LIMIT = 200_000
const MAX_RESULTS = 200

export const FILE_TOOLS: ToolInfo[] = [
  {
    name: 'list_dir',
    description: 'List files and folders inside the workspace. Path is relative to the workspace root.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Directory to list. Defaults to the workspace root.' } },
    },
  },
  {
    name: 'read_file',
    description:
      'Read a text file or extract text from PDF, DOCX, XLSX, or PPTX documents inside the workspace. Returns at most 200 KB.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the workspace.' },
        offset: { type: 'number', description: 'Line number to start at (1-based).' },
        limit: { type: 'number', description: 'Maximum number of lines.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search',
    description: 'Fast workspace search (uses ripgrep when available) for text or regular expressions.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text or regular expression to find.' },
        path: { type: 'string', description: 'Directory to search. Defaults to the workspace root.' },
        glob: { type: 'string', description: 'Only files matching this glob, e.g. "*.ts".' },
        case_sensitive: { type: 'boolean', description: 'Match case strictly. Defaults to false.' },
        context_lines: { type: 'number', description: 'Optional lines of surrounding context (0-5).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'edit_file',
    description:
      'Replace an exact string in an existing text file inside the workspace. Prefer this over write_file when modifying existing files. The user must approve the diff first.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the workspace.' },
        old_string: { type: 'string', description: 'Exact existing text to replace.' },
        new_string: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a single unique match.' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a text file inside the workspace. The user must approve it first.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the workspace.' },
        content: { type: 'string', description: 'The full new contents of the file.' },
      },
      required: ['path', 'content'],
    },
  },
  APPLY_PATCH_TOOL,
]

export interface FileToolResult {
  output: string
  isError: boolean
}

function str(input: Record<string, unknown>, key: string): string {
  const value = input[key]
  return typeof value === 'string' ? value : ''
}

export async function runReadTool(
  workspace: string,
  name: string,
  input: Record<string, unknown>,
  opts?: { extraReadDirs?: string[]; extraReadFiles?: string[] },
): Promise<FileToolResult> {
  if (name === 'read_file' && opts?.extraReadFiles?.length) {
    const attached = await tryReadAttachedFile(str(input, 'path'), input, opts.extraReadFiles)
    if (attached !== null) return { output: attached, isError: false }
  }
  if (name === 'read_file' && opts?.extraReadDirs?.length) {
    const extra = await tryReadFromExtraDirs(str(input, 'path'), input, opts.extraReadDirs)
    if (extra !== null) {
      return { output: extra, isError: false }
    }
  }
  if (isRemoteWorkspaceUri(workspace)) {
    try {
      if (name === 'read_file') {
        const requested = str(input, 'path')
        if (requested) {
          const decision = await evaluateFileReadPolicy(workspace, requested)
          if (!decision.allowed) {
            return {
              output: decision.reason ?? `Reading "${requested}" is blocked by project security policy.`,
              isError: true,
            }
          }
        }
      }
      return await callRemoteWorkspace<FileToolResult>(workspace, 'files.readTool', { name, input })
    } catch (err) {
      return { output: err instanceof Error ? err.message : String(err), isError: true }
    }
  }
  try {
    if (name === 'list_dir') return { output: await listDir(workspace, str(input, 'path')), isError: false }
    if (name === 'read_file') return { output: await readText(workspace, input), isError: false }
    if (name === 'search') return { output: await search(workspace, input), isError: false }
    return { output: `Unknown tool: ${name}`, isError: true }
  } catch (err) {
    return { output: err instanceof WorkspaceError ? err.message : (err as Error).message, isError: true }
  }
}

async function tryReadAttachedFile(
  requested: string,
  input: Record<string, unknown>,
  extraReadFiles: string[],
): Promise<string | null> {
  const clean = requested.trim()
  if (!clean || !isAbsolute(clean)) return null
  let realFile: string
  try {
    realFile = await realpath(clean)
  } catch {
    return null
  }
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const allowed = await Promise.any(
    extraReadFiles.map(async (candidate) => {
      const realCandidate = await realpath(candidate)
      if (norm(realCandidate) !== norm(realFile)) throw new Error('not the selected file')
      return true
    }),
  ).catch(() => false)
  if (!allowed) return null
  const info = await stat(realFile)
  if (!info.isFile()) return null
  const loaded = await loadReadableContent(realFile, info.size, 5_000_000)
  const all = loaded.text.split(/\r?\n/)
  const offset = Math.max(1, Number(input.offset) || 1)
  const limit = Math.min(all.length, Number(input.limit) || all.length)
  const slice = all.slice(offset - 1, offset - 1 + limit).join('\n')
  return slice.length > READ_LIMIT ? `${slice.slice(0, READ_LIMIT)}\n… truncated` : slice
}

async function tryReadFromExtraDirs(
  requested: string,
  input: Record<string, unknown>,
  extraReadDirs: string[],
): Promise<string | null> {
  const clean = requested.trim()
  if (!clean || !isAbsolute(clean)) return null
  const lower = clean.toLowerCase()
  if (!lower.endsWith('.log') && !lower.endsWith('.txt')) return null
  let realFile: string
  try {
    realFile = await realpath(clean)
  } catch {
    return null
  }
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const normFile = norm(realFile)
  let allowed = false
  for (const dir of extraReadDirs) {
    try {
      const realDir = await realpath(dir)
      const normDir = norm(realDir)
      const prefix = normDir.endsWith(sep) ? normDir : `${normDir}${sep}`
      if (normFile.startsWith(prefix)) {
        allowed = true
        break
      }
    } catch {
      /* dir may not exist yet */
    }
  }
  if (!allowed) return null
  const info = await stat(realFile)
  if (!info.isFile()) return null
  const loaded = await loadReadableContent(realFile, info.size, 15_000_000)
  const all = loaded.text.split(/\r?\n/)
  const offset = Math.max(1, Number(input.offset) || 1)
  const limit = Math.min(all.length, Number(input.limit) || 400)
  const slice = all.slice(offset - 1, offset - 1 + limit).join('\n')
  const body = slice.length > READ_LIMIT ? `${slice.slice(0, READ_LIMIT)}\n… truncated` : slice
  const endLine = Math.min(all.length, offset - 1 + limit)
  return `[Spilled log lines ${offset}-${endLine} of ${all.length}]\n${body}`
}

async function listDir(workspace: string, requested: string): Promise<string> {
  const wsReal = await resolveInsideReal(workspace, '.')
  const dir = await resolveInsideReal(workspace, requested || '.')
  if (!(await isDirectory(dir))) return `"${requested || '.'}" is not a directory.`
  const dirRel = relative(wsReal, dir).replace(/\\/g, '/')
  const [policy, atriumIgnore, entries] = await Promise.all([
    inspectWorkspacePolicy(workspace),
    loadAtriumIgnore(wsReal),
    readdir(dir, { withFileTypes: true }),
  ])
  const visible = entries.filter((e) => {
    if (!atriumIgnore) return true
    const entryRel = dirRel && dirRel !== '.' ? `${dirRel}/${e.name}` : e.name
    return !atriumIgnore.isIgnored(entryRel, e.isDirectory())
  })
  const lines: string[] = []
  for (const e of visible.slice(0, MAX_RESULTS)) {
    if (e.isDirectory()) {
      lines.push(`dir  ${e.name}`)
      continue
    }
    const entryRel = dirRel && dirRel !== '.' ? `${dirRel}/${e.name}` : e.name
    const dec = await evaluateFileReadPolicy(workspace, entryRel, policy)
    lines.push(dec.allowed ? `file ${e.name}` : `file ${e.name} [protected]`)
  }
  if (visible.length > MAX_RESULTS) lines.push(`… and ${visible.length - MAX_RESULTS} more`)
  return lines.join('\n') || '(empty directory)'
}

async function loadReadableContent(
  file: string,
  size: number,
  maxTextBytes: number,
): Promise<{ text: string; kind: 'text' | 'document' }> {
  const docKind = classifyDocumentExt(file)
  if (docKind === 'legacy_office') {
    throw new WorkspaceError('Legacy binary Office formats (.doc/.xls/.ppt) are not supported. Save as .docx/.xlsx/.pptx or PDF.')
  }
  if (docKind) {
    if (size > MAX_DOCUMENT_BYTES) {
      throw new WorkspaceError(`Document is ${Math.round(size / (1024 * 1024))} MB, exceeding the 25 MB limit.`)
    }
    const buf = await readFile(file)
    const extracted = await extractDocument(file, buf)
    const details = [
      extracted.docKind.toUpperCase(),
      extracted.pageCount ? `${extracted.pageCount} pages` : '',
      extracted.sheetCount ? `${extracted.sheetCount} sheets (${extracted.sheetNames?.join(', ') ?? ''})` : '',
      extracted.slideCount ? `${extracted.slideCount} slides` : '',
    ]
      .filter(Boolean)
      .join(' · ')
    return {
      text: `[Extracted ${details}]\n\n${extracted.content}`,
      kind: 'document',
    }
  }
  if (size > maxTextBytes) {
    throw new WorkspaceError(`File is ${size} bytes, too large to read whole. Narrow it with offset and limit.`)
  }
  const text = await readFile(file, 'utf8')
  if (text.includes('\u0000')) {
    throw new WorkspaceError('Binary file cannot be previewed or read as text.')
  }
  return { text, kind: 'text' }
}

async function readText(workspace: string, input: Record<string, unknown>): Promise<string> {
  const wsReal = await resolveInsideReal(workspace, '.')
  const file = await resolveInsideReal(workspace, str(input, 'path'))
  const rel = relative(wsReal, file).replace(/\\/g, '/') || str(input, 'path')
  const decision = await evaluateFileReadPolicy(workspace, rel)
  if (!decision.allowed) {
    throw new WorkspaceError(decision.reason ?? `Access to "${rel}" is blocked by project security policy.`)
  }
  const info = await stat(file)
  if (info.isDirectory()) return `"${str(input, 'path')}" is a directory. Use list_dir.`
  const loaded = await loadReadableContent(file, info.size, 5_000_000)
  const all = loaded.text.split(/\r?\n/)
  const offset = Math.max(1, Number(input.offset) || 1)
  const limit = Math.min(all.length, Number(input.limit) || all.length)
  const slice = all.slice(offset - 1, offset - 1 + limit).join('\n')
  return slice.length > READ_LIMIT ? `${slice.slice(0, READ_LIMIT)}\n… truncated` : slice
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', '.next', 'build', '.venv', 'venv', '__pycache__', 'target', '.turbo', '.cache', 'coverage'])

async function search(workspace: string, input: Record<string, unknown>): Promise<string> {
  const query = str(input, 'query')
  if (!query) return 'A query is required.'
  const wsReal = await resolveInsideReal(workspace, '.')
  const root = await resolveInsideReal(workspace, str(input, 'path') || '.')
  const glob = str(input, 'glob')
  const caseSensitive = input.case_sensitive === true
  const rawCtx = Number(input.context_lines)
  const contextLines = Number.isFinite(rawCtx) ? Math.min(5, Math.max(0, Math.floor(rawCtx))) : 0
  const [policy, atriumIgnore] = await Promise.all([inspectWorkspacePolicy(workspace), loadAtriumIgnore(wsReal)])

  const rgResult = await searchWithRipgrep(
    workspace,
    wsReal,
    root,
    query,
    glob,
    caseSensitive,
    contextLines,
    policy,
    atriumIgnore,
  )
  if (rgResult !== null) return rgResult

  return searchFallback(workspace, wsReal, root, query, glob, caseSensitive, policy, atriumIgnore)
}

async function runRg(args: string[], cwd: string, maxChars = 150_000): Promise<{ code: number | null; stdout: string; enoent?: boolean }> {
  return new Promise((done) => {
    let stdout = ''
    const child = spawn('rg', args, { cwd, windowsHide: true })
    const timer = setTimeout(() => child.kill(), 8000)
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < maxChars) stdout += d.toString('utf8')
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      const enoent = (err as NodeJS.ErrnoException).code === 'ENOENT'
      done({ code: null, stdout: '', enoent })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ code, stdout })
    })
  })
}

async function searchWithRipgrep(
  workspace: string,
  wsReal: string,
  root: string,
  query: string,
  glob: string,
  caseSensitive: boolean,
  contextLines: number,
  policy: Awaited<ReturnType<typeof inspectWorkspacePolicy>>,
  atriumIgnore: AtriumIgnore | null,
): Promise<string | null> {
  const baseArgs = ['--line-number', '--no-heading', '--color', 'never', '--max-filesize', '2M']
  baseArgs.push(caseSensitive ? '--case-sensitive' : '--ignore-case')
  if (contextLines > 0) baseArgs.push('--context', String(contextLines))
  if (atriumIgnore) baseArgs.push('--ignore-file', atriumIgnore.filePath)
  for (const dir of SKIP_DIRS) baseArgs.push('--glob', `!${dir}/**`)
  if (glob) baseArgs.push('--glob', glob)

  let res = await runRg([...baseArgs, '--', query, root], wsReal)
  if (res.enoent) return null
  if (res.code === 2) {
    // Invalid regex syntax: retry cleanly as literal substring search.
    res = await runRg([...baseArgs, '--fixed-strings', '--', query, root], wsReal)
    if (res.enoent) return null
  }
  if (res.code !== 0 && res.code !== 1) return null
  if (res.code === 1 || !res.stdout.trim()) return 'No matches.'

  const relAllowedCache = new Map<string, boolean>()
  const isRelAllowed = async (relPath: string): Promise<boolean> => {
    const cached = relAllowedCache.get(relPath)
    if (cached !== undefined) return cached
    if (atriumIgnore?.isIgnored(relPath, false)) {
      relAllowedCache.set(relPath, false)
      return false
    }
    const dec = await evaluateFileReadPolicy(workspace, relPath, policy)
    relAllowedCache.set(relPath, dec.allowed)
    return dec.allowed
  }

  const out: string[] = []
  let pendingSep = false
  let hasKeptMatch = false
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    if (!rawLine) continue
    if (rawLine === '--') {
      pendingSep = hasKeptMatch
      continue
    }
    // rg emits `<absPath>:<line>:<text>` or `<absPath>-<line>-<text>` (context).
    const m = /^(.+?)([:-])(\d+)\2(.*)$/.exec(rawLine)
    if (m) {
      const rel = relative(wsReal, m[1]!).replace(/\\/g, '/')
      if (!(await isRelAllowed(rel))) continue
      if (pendingSep) {
        out.push('--')
        pendingSep = false
      }
      hasKeptMatch = true
      out.push(`${rel}${m[2]}${m[3]}${m[2]} ${m[4]!.trim().slice(0, 200)}`)
    } else {
      if (pendingSep) {
        out.push('--')
        pendingSep = false
      }
      out.push(rawLine.slice(0, 220))
    }
    if (out.length >= MAX_RESULTS) {
      out.push(`… (limited to ${MAX_RESULTS} matches)`)
      break
    }
  }
  return out.join('\n') || 'No matches.'
}

async function searchFallback(
  workspace: string,
  wsReal: string,
  root: string,
  query: string,
  glob: string,
  caseSensitive: boolean,
  policy: Awaited<ReturnType<typeof inspectWorkspacePolicy>>,
  atriumIgnore: AtriumIgnore | null,
): Promise<string> {
  const flags = caseSensitive ? '' : 'i'
  let pattern: RegExp
  try {
    pattern = new RegExp(query, flags)
  } catch {
    pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags)
  }
  const hits: string[] = []
  await walk(
    root,
    async (file) => {
      if (hits.length >= MAX_RESULTS) return
      if (glob && !matchGlob(file.slice(root.length), glob)) return
      const rel = relative(wsReal, file).replace(/\\/g, '/')
      if (atriumIgnore?.isIgnored(rel, false)) return
      const dec = await evaluateFileReadPolicy(workspace, rel, policy)
      if (!dec.allowed) return
      let text: string
      try {
        text = await readFile(file, 'utf8')
      } catch {
        return
      }
      if (text.includes('\u0000')) return
      text.split(/\r?\n/).forEach((line, i) => {
        if (hits.length < MAX_RESULTS && pattern.test(line)) {
          hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 200)}`)
        }
      })
    },
    () => hits.length >= MAX_RESULTS,
    wsReal,
    atriumIgnore,
  )
  return hits.join('\n') || 'No matches.'
}

async function walk(
  dir: string,
  visit: (file: string) => Promise<void>,
  shouldStop?: () => boolean,
  ignoreRoot?: string,
  atriumIgnore?: AtriumIgnore | null,
): Promise<void> {
  if (shouldStop?.()) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (shouldStop?.()) return
    if (SKIP_DIRS.has(entry.name)) continue
    const full = `${dir}${sep}${entry.name}`
    if (atriumIgnore && ignoreRoot) {
      const rel = relative(ignoreRoot, full).replace(/\\/g, '/')
      if (atriumIgnore.isIgnored(rel, entry.isDirectory())) continue
    }
    if (entry.isDirectory()) await walk(full, visit, shouldStop, ignoreRoot, atriumIgnore)
    else if (entry.isFile()) await visit(full)
  }
}

function hasSkipDir(rel: string): boolean {
  return rel.split('/').some((seg) => SKIP_DIRS.has(seg))
}

async function listFilesWithRg(
  root: string,
  limit: number,
  atriumIgnore: AtriumIgnore | null,
): Promise<{ files: string[]; truncated: boolean } | null> {
  const extraArgs: string[] = []
  if (atriumIgnore) extraArgs.push('--ignore-file', atriumIgnore.filePath)
  for (const dir of SKIP_DIRS) extraArgs.push('--glob', `!${dir}/**`)

  const RG_FILES_MAX_CHARS = 1_500_000
  let res = await runRg(['--files', '--hidden', '--no-require-git', ...extraArgs], root, RG_FILES_MAX_CHARS)
  if (res.enoent) return null
  if (res.code === 2) {
    res = await runRg(['--files', '--hidden', ...extraArgs], root, RG_FILES_MAX_CHARS)
    if (res.enoent) return null
  }
  if (res.code !== 0 && res.code !== 1) return null
  if (res.code === 1 && !res.stdout.trim()) return { files: [], truncated: false }

  let stdout = res.stdout
  let truncatedByCap = false
  if (stdout.length >= RG_FILES_MAX_CHARS) {
    truncatedByCap = true
    const lastNl = stdout.lastIndexOf('\n')
    if (lastNl >= 0) stdout = stdout.slice(0, lastNl)
  }

  const raw = stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((p) => p.replace(/\\/g, '/'))
    .filter((p) => !hasSkipDir(p) && !(atriumIgnore?.isIgnored(p, false)))
  const sorted = raw.sort((a, b) => a.localeCompare(b))
  return { files: sorted.slice(0, limit), truncated: truncatedByCap || sorted.length > limit }
}

async function listFilesWithGit(
  root: string,
  limit: number,
  atriumIgnore: AtriumIgnore | null,
): Promise<{ files: string[]; truncated: boolean } | null> {
  const out = await new Promise<{ code: number | null; stdout: string }>((done) => {
    let settled = false
    const finish = (res: { code: number | null; stdout: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      done(res)
    }
    const child = execFile(
      'git',
      ['-c', 'core.quotePath=false', 'ls-files', '--cached', '--others', '--exclude-standard'],
      { cwd: root, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        const code = err && typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : err ? 1 : 0
        finish({ code, stdout: stdout ?? '' })
      },
    )
    const timer = setTimeout(() => {
      child.kill()
      finish({ code: 1, stdout: '' })
    }, 8000)
  })
  if (out.code !== 0) return null
  const unique = Array.from(
    new Set(
      out.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((p) => p.replace(/\\/g, '/'))
        .filter((p) => !hasSkipDir(p) && !(atriumIgnore?.isIgnored(p, false))),
    ),
  )
  unique.sort((a, b) => a.localeCompare(b))
  return { files: unique.slice(0, limit), truncated: unique.length > limit }
}

async function atriumIgnoreStamp(root: string): Promise<string> {
  try {
    const info = await stat(join(root, ATRIUM_IGNORE_FILE))
    return info.isFile() ? `${info.mtimeMs}:${info.size}` : ''
  } catch {
    return ''
  }
}

/** Lists relative file paths inside the workspace for composer @-mentions and file drawer. */
export async function listWorkspaceFiles(workspace: string | undefined, limit = 1500): Promise<string[]> {
  if (!workspace) return []
  if (isRemoteWorkspaceUri(workspace)) {
    return callRemoteWorkspace<string[]>(workspace, 'files.list', { limit }).catch(() => [])
  }
  try {
    const root = await resolveInsideReal(workspace, '.')
    if (!(await isDirectory(root))) return []
    const stamp = await atriumIgnoreStamp(root)
    const cached = getCachedWorkspaceFiles(root, workspace, limit, stamp)
    if (cached) return cached

    const atriumIgnore = await loadAtriumIgnore(root)
    let listed = await listFilesWithRg(root, limit, atriumIgnore)
    if (!listed) listed = await listFilesWithGit(root, limit, atriumIgnore)
    if (!listed) {
      const files: string[] = []
      await walk(
        root,
        async (file) => {
          if (files.length <= limit) files.push(relative(root, file).replace(/\\/g, '/'))
        },
        () => files.length > limit,
        root,
        atriumIgnore,
      )
      const truncated = files.length > limit
      const sorted = files.slice(0, limit).sort((a, b) => a.localeCompare(b))
      listed = { files: sorted, truncated }
    }

    setCachedWorkspaceFiles(root, workspace, limit, listed.files, listed.truncated, stamp)
    return listed.files
  } catch {
    return []
  }
}

const PREVIEW_CHAR_LIMIT = 200_000

/** Reads a workspace file safely for UI preview inside the file viewer modal. */
export async function readWorkspacePreview(workspace: string | undefined, requested: string): Promise<WorkspaceFilePreview> {
  if (!workspace) throw new WorkspaceError('No workspace folder is set.')
  if (isRemoteWorkspaceUri(workspace)) {
    return callRemoteWorkspace<WorkspaceFilePreview>(workspace, 'files.readPreview', { path: requested })
  }
  const file = await resolveInsideReal(workspace, requested)
  const info = await stat(file)
  if (info.isDirectory()) throw new WorkspaceError(`"${requested}" is a directory.`)
  const docKind = classifyDocumentExt(file)
  if (!docKind && info.size > 4_000_000) {
    return {
      path: requested,
      content: `File is ${Math.round(info.size / 1024)} KB, too large to preview in full.`,
      truncated: true,
      size: info.size,
    }
  }
  const loaded = await loadReadableContent(file, info.size, 4_000_000)
  const truncated = loaded.text.length > PREVIEW_CHAR_LIMIT
  return {
    path: requested,
    content: truncated ? `${loaded.text.slice(0, PREVIEW_CHAR_LIMIT)}\n…(truncated)` : loaded.text,
    truncated,
    size: info.size,
  }
}

function matchGlob(filePath: string, glob: string): boolean {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE::')
    .replace(/\*/g, '[^/\\\\]*')
    .replace(/::DOUBLE::/g, '.*')
  return new RegExp(`${escaped}$`, 'i').test(filePath.replace(/\\/g, '/'))
}

/** Writes a file. Caller must already have the user's approval. */
export async function writeApproved(workspace: string, requested: string, content: string): Promise<void> {
  if (isRemoteWorkspaceUri(workspace)) {
    const decision = await evaluateFileWritePolicy(workspace, requested)
    if (!decision.allowed) {
      throw new WorkspaceError(decision.reason ?? `Writing to "${requested}" is blocked by project security policy.`)
    }
    await callRemoteWorkspace(workspace, 'files.writeApproved', { path: requested, content })
    return
  }
  const wsReal = await resolveInsideReal(workspace, '.')
  const file = await resolveInsideReal(workspace, requested)
  const rel = relative(wsReal, file).replace(/\\/g, '/') || requested
  const decision = await evaluateFileWritePolicy(workspace, rel)
  if (!decision.allowed) {
    throw new WorkspaceError(decision.reason ?? `Writing to "${rel}" is blocked by project security policy.`)
  }
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content, 'utf8')
  invalidateWorkspaceFilesCache(workspace)
}

/** Saves a generated artifact cleanly inside the active workspace after validating path containment and write policy. */
export async function saveArtifactFile(workspace: string | undefined, requested: string, content: string): Promise<string> {
  if (!workspace) throw new WorkspaceError('No workspace folder is set.')
  const clean = requested.trim().replace(/^[/\\]+/, '')
  if (!clean) throw new WorkspaceError('A file path is required.')
  if (isRemoteWorkspaceUri(workspace)) {
    const decision = await evaluateFileWritePolicy(workspace, clean)
    if (!decision.allowed) {
      throw new WorkspaceError(decision.reason ?? `Writing to "${clean}" is blocked by project security policy.`)
    }
    return callRemoteWorkspace<string>(workspace, 'files.saveArtifact', { path: clean, content })
  }
  const root = await resolveInsideReal(workspace, '.')
  const file = await resolveInsideReal(workspace, clean)
  const rel = relative(root, file).replace(/\\/g, '/') || clean
  const decision = await evaluateFileWritePolicy(workspace, rel)
  if (!decision.allowed) {
    throw new WorkspaceError(decision.reason ?? `Writing to "${rel}" is blocked by project security policy.`)
  }
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content, 'utf8')
  invalidateWorkspaceFilesCache(workspace)
  return rel
}

export interface PreparedEdit {
  path: string
  nextContent: string
  diff: string
  replacements: number
  matchMode?: 'exact' | 'trailing_ws' | 'indent_tolerant'
}

/** Builds a clean multi-hunk unified diff for approval review (falls back to single hunk on very large diffs). */
export function buildUnifiedDiff(filePath: string, before: string, after: string): string {
  const aLines = before.replace(/\r\n/g, '\n').split('\n')
  const bLines = after.replace(/\r\n/g, '\n').split('\n')
  let prefix = 0
  while (prefix < aLines.length && prefix < bLines.length && aLines[prefix] === bLines[prefix]) prefix++
  let suffix = 0
  while (
    suffix < aLines.length - prefix &&
    suffix < bLines.length - prefix &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix++
  }
  const midA = aLines.slice(prefix, aLines.length - suffix)
  const midB = bLines.slice(prefix, bLines.length - suffix)
  if (midA.length === 0 && midB.length === 0) {
    return `--- a/${filePath}\n+++ b/${filePath}`
  }

  const CONTEXT = 3
  const MAX_LCS_CELLS = 400_000
  if (midA.length * midB.length > MAX_LCS_CELLS) {
    const ctxBeforeStart = Math.max(0, prefix - CONTEXT)
    const ctxAfterEndA = Math.min(aLines.length, aLines.length - suffix + CONTEXT)
    const oldCount = ctxAfterEndA - ctxBeforeStart
    const newCount = prefix - ctxBeforeStart + midB.length + (ctxAfterEndA - (aLines.length - suffix))
    const header = `--- a/${filePath}\n+++ b/${filePath}\n@@ -${ctxBeforeStart + 1},${oldCount} +${ctxBeforeStart + 1},${newCount} @@`
    const out: string[] = [header]
    for (let i = ctxBeforeStart; i < prefix; i++) out.push(` ${aLines[i]}`)
    for (const l of midA) out.push(`-${l}`)
    for (const l of midB) out.push(`+${l}`)
    for (let i = aLines.length - suffix; i < ctxAfterEndA; i++) out.push(` ${aLines[i]}`)
    return out.join('\n')
  }

  // Standard LCS edit script over the trimmed middle slice.
  const m = midA.length
  const n = midB.length
  const cols = n + 1
  const dp = new Uint32Array((m + 1) * cols)
  for (let i = m - 1; i >= 0; i--) {
    const row = i * cols
    const nextRow = (i + 1) * cols
    const lineA = midA[i]!
    for (let j = n - 1; j >= 0; j--) {
      if (lineA === midB[j]) {
        dp[row + j] = dp[nextRow + j + 1]! + 1
      } else {
        const down = dp[nextRow + j]!
        const right = dp[row + j + 1]!
        dp[row + j] = down >= right ? down : right
      }
    }
  }

  type Op = { kind: 'eq' | 'del' | 'add'; line: string; aIdx: number; bIdx: number }
  const ops: Op[] = []
  for (let i = Math.max(0, prefix - CONTEXT); i < prefix; i++) {
    ops.push({ kind: 'eq', line: aLines[i]!, aIdx: i, bIdx: i })
  }
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      ops.push({ kind: 'eq', line: midA[i]!, aIdx: prefix + i, bIdx: prefix + j })
      i++
      j++
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
      ops.push({ kind: 'del', line: midA[i]!, aIdx: prefix + i, bIdx: prefix + j })
      i++
    } else {
      ops.push({ kind: 'add', line: midB[j]!, aIdx: prefix + i, bIdx: prefix + j })
      j++
    }
  }
  while (i < m) {
    ops.push({ kind: 'del', line: midA[i]!, aIdx: prefix + i, bIdx: prefix + j })
    i++
  }
  while (j < n) {
    ops.push({ kind: 'add', line: midB[j]!, aIdx: prefix + i, bIdx: prefix + j })
    j++
  }
  const suffixStartA = aLines.length - suffix
  const suffixStartB = bLines.length - suffix
  const suffixTake = Math.min(suffix, CONTEXT)
  for (let k = 0; k < suffixTake; k++) {
    ops.push({ kind: 'eq', line: aLines[suffixStartA + k]!, aIdx: suffixStartA + k, bIdx: suffixStartB + k })
  }

  // Group non-equal ops into hunks with CONTEXT lines on each side.
  const ranges: Array<{ start: number; end: number }> = []
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]!.kind === 'eq') continue
    const start = Math.max(0, idx - CONTEXT)
    const end = Math.min(ops.length - 1, idx + CONTEXT)
    const prev = ranges[ranges.length - 1]
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end)
    } else {
      ranges.push({ start, end })
    }
  }

  const out: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`]
  for (const r of ranges) {
    const slice = ops.slice(r.start, r.end + 1)
    let oldCount = 0
    let newCount = 0
    for (const op of slice) {
      if (op.kind !== 'add') oldCount++
      if (op.kind !== 'del') newCount++
    }
    const first = slice[0]!
    const oldStart = oldCount === 0 ? first.aIdx : first.aIdx + 1
    const newStart = newCount === 0 ? first.bIdx : first.bIdx + 1
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (const op of slice) {
      out.push(`${op.kind === 'eq' ? ' ' : op.kind === 'del' ? '-' : '+'}${op.line}`)
    }
  }
  return out.join('\n')
}

/** Validates an exact-match edit before asking the user for approval. */
export async function prepareEdit(workspace: string, input: Record<string, unknown>): Promise<PreparedEdit> {
  if (isRemoteWorkspaceUri(workspace)) {
    const requested = str(input, 'path')
    if (requested) {
      const policy = await inspectWorkspacePolicy(workspace)
      const readDecision = await evaluateFileReadPolicy(workspace, requested, policy)
      if (!readDecision.allowed) {
        throw new WorkspaceError(readDecision.reason ?? `Reading "${requested}" is blocked by project security policy.`)
      }
      const writeDecision = await evaluateFileWritePolicy(workspace, requested, policy)
      if (!writeDecision.allowed) {
        throw new WorkspaceError(writeDecision.reason ?? `Modifying "${requested}" is blocked by project security policy.`)
      }
    }
    return callRemoteWorkspace<PreparedEdit>(workspace, 'files.prepareEdit', { input })
  }
  const requested = str(input, 'path')
  const oldString = typeof input.old_string === 'string' ? input.old_string : ''
  const newString = typeof input.new_string === 'string' ? input.new_string : ''
  const replaceAll = input.replace_all === true

  if (!requested) throw new Error('File path is required.')
  if (!oldString) throw new Error('old_string must be a non-empty string.')
  if (oldString === newString) throw new Error('new_string must differ from old_string.')

  const wsReal = await resolveInsideReal(workspace, '.')
  const file = await resolveInsideReal(workspace, requested)
  const rel = relative(wsReal, file).replace(/\\/g, '/') || requested
  const policy = await inspectWorkspacePolicy(workspace)
  const readDecision = await evaluateFileReadPolicy(workspace, rel, policy)
  if (!readDecision.allowed) {
    throw new WorkspaceError(readDecision.reason ?? `Reading "${rel}" is blocked by project security policy.`)
  }
  const writeDecision = await evaluateFileWritePolicy(workspace, rel, policy)
  if (!writeDecision.allowed) {
    throw new WorkspaceError(writeDecision.reason ?? `Modifying "${rel}" is blocked by project security policy.`)
  }
  const info = await stat(file)
  if (info.isDirectory()) throw new Error(`"${requested}" is a directory.`)
  const current = await readFile(file, 'utf8')

  let matchOld = oldString
  let matchNew = newString
  if (!current.includes(matchOld) && current.includes('\r\n') && !oldString.includes('\r\n')) {
    const crlfOld = oldString.replace(/\n/g, '\r\n')
    if (current.includes(crlfOld)) {
      matchOld = crlfOld
      matchNew = newString.replace(/\n/g, '\r\n')
    }
  }

  const count = current.split(matchOld).length - 1
  if (count > 0) {
    if (!replaceAll && count > 1) {
      throw new Error(`old_string matched ${count} places in "${requested}". Include more context lines or set replace_all: true.`)
    }
    const nextContent = replaceAll ? current.split(matchOld).join(matchNew) : current.replace(matchOld, () => matchNew)
    return {
      path: requested,
      nextContent,
      diff: buildUnifiedDiff(requested, current, nextContent),
      replacements: replaceAll ? count : 1,
      matchMode: 'exact',
    }
  }

  // Multi-tier fuzzy fallback (strictly unique unless replace_all: true):
  // Tier 2: trailing whitespace tolerant line match; Tier 3: block-indent tolerant match.
  const fuzzy = tryFuzzyLineEdit(current, oldString, newString, replaceAll, requested)
  if (fuzzy) {
    return {
      path: requested,
      nextContent: fuzzy.nextContent,
      diff: buildUnifiedDiff(requested, current, fuzzy.nextContent),
      replacements: fuzzy.replacements,
      matchMode: fuzzy.matchMode,
    }
  }

  throw new Error(`old_string was not found in "${requested}". Read the file and copy the exact text.`)
}

function commonIndentOf(lines: string[]): string {
  let base: string | null = null
  for (const line of lines) {
    if (!line.trim()) continue
    const indent = /^[ \t]*/.exec(line)?.[0] ?? ''
    if (base === null) {
      base = indent
    } else {
      let k = 0
      while (k < base.length && k < indent.length && base[k] === indent[k]) k++
      base = base.slice(0, k)
    }
  }
  return base ?? ''
}

function stripIndentPrefix(line: string, prefix: string): string {
  if (!prefix) return line
  return line.startsWith(prefix) ? line.slice(prefix.length) : line
}

function tryFuzzyLineEdit(
  current: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  requested: string,
): { nextContent: string; replacements: number; matchMode: 'trailing_ws' | 'indent_tolerant' } | null {
  const eol = current.includes('\r\n') ? '\r\n' : '\n'
  let normOld = oldString.replace(/\r\n/g, '\n')
  let normNew = newString.replace(/\r\n/g, '\n')
  if (normOld.endsWith('\n') && normNew.endsWith('\n')) {
    normOld = normOld.slice(0, -1)
    normNew = normNew.slice(0, -1)
  } else if (normOld.endsWith('\n')) {
    return null
  }
  const fileLines = current.replace(/\r\n/g, '\n').split('\n')
  const oldLines = normOld.split('\n')
  const newLines = normNew.split('\n')
  if (oldLines.length === 0 || oldLines.length > fileLines.length) return null

  const applyLineSpans = (starts: number[], buildReplacement: (start: number) => string[]): string => {
    const out: string[] = []
    let cursor = 0
    for (const s of starts) {
      for (let i = cursor; i < s; i++) out.push(fileLines[i]!)
      out.push(...buildReplacement(s))
      cursor = s + oldLines.length
    }
    for (let i = cursor; i < fileLines.length; i++) out.push(fileLines[i]!)
    return out.join(eol)
  }

  // Tier 2: trailing-whitespace tolerant line match
  const oldTrimmed = oldLines.map((l) => l.trimEnd())
  const twMatches: number[] = []
  for (let i = 0; i <= fileLines.length - oldLines.length; i++) {
    let ok = true
    for (let k = 0; k < oldLines.length; k++) {
      if (fileLines[i + k]!.trimEnd() !== oldTrimmed[k]) {
        ok = false
        break
      }
    }
    if (ok) {
      twMatches.push(i)
      i += oldLines.length - 1
    }
  }
  if (twMatches.length > 0) {
    if (!replaceAll && twMatches.length > 1) {
      throw new Error(
        `old_string matched ${twMatches.length} places in "${requested}" (ignoring trailing whitespace). Include more context lines or set replace_all: true.`,
      )
    }
    return {
      nextContent: applyLineSpans(twMatches, () => newLines),
      replacements: twMatches.length,
      matchMode: 'trailing_ws',
    }
  }

  // Tier 3: block-indent tolerant match (require sufficient signal so tiny tokens never false-match)
  const nonEmptyOld = oldLines.filter((l) => l.trim().length > 0)
  const signalChars = nonEmptyOld.reduce((sum, l) => sum + l.trim().length, 0)
  if (nonEmptyOld.length < 2 && signalChars < 12) return null

  const oldBase = commonIndentOf(oldLines)
  const oldDedent = oldLines.map((l) => (l.trim() ? stripIndentPrefix(l, oldBase).trimEnd() : ''))
  const indentMatches: Array<{ start: number; winBase: string }> = []
  for (let i = 0; i <= fileLines.length - oldLines.length; i++) {
    const win = fileLines.slice(i, i + oldLines.length)
    const winBase = commonIndentOf(win)
    let ok = true
    for (let k = 0; k < oldLines.length; k++) {
      const wLine = win[k]!
      const oDedent = oldDedent[k]!
      if (!wLine.trim() && !oDedent) continue
      if (!wLine.trim() || !oDedent || stripIndentPrefix(wLine, winBase).trimEnd() !== oDedent) {
        ok = false
        break
      }
    }
    if (ok) {
      indentMatches.push({ start: i, winBase })
      i += oldLines.length - 1
    }
  }
  if (indentMatches.length === 0) return null
  if (!replaceAll && indentMatches.length > 1) {
    throw new Error(
      `old_string matched ${indentMatches.length} places in "${requested}" (ignoring indentation). Include more context lines or set replace_all: true.`,
    )
  }
  const winBaseByStart = new Map(indentMatches.map((m) => [m.start, m.winBase]))
  const reindentBase = oldBase || commonIndentOf(newLines)
  return {
    nextContent: applyLineSpans(
      indentMatches.map((m) => m.start),
      (start) => {
        const targetIndent = winBaseByStart.get(start) ?? ''
        return newLines.map((l) => {
          if (!l.trim()) return ''
          const stripped = stripIndentPrefix(l, reindentBase)
          return `${targetIndent}${stripped}`
        })
      },
    ),
    replacements: indentMatches.length,
    matchMode: 'indent_tolerant',
  }
}

/** Returns a unified diff if overwriting an existing file, or raw content for new files. */
export async function prepareWriteDiff(workspace: string, requested: string, newContent: string): Promise<string> {
  if (isRemoteWorkspaceUri(workspace)) {
    const writeDecision = await evaluateFileWritePolicy(workspace, requested)
    if (!writeDecision.allowed) {
      throw new WorkspaceError(writeDecision.reason ?? `Writing to "${requested}" is blocked by project security policy.`)
    }
    return callRemoteWorkspace<string>(workspace, 'files.prepareWriteDiff', { path: requested, content: newContent }).catch(
      () => newContent,
    )
  }
  const wsReal = await resolveInsideReal(workspace, '.').catch(() => resolve(workspace))
  let relForPolicy = requested
  try {
    const resolved = await resolveInsideReal(workspace, requested)
    relForPolicy = relative(wsReal, resolved).replace(/\\/g, '/') || requested
  } catch (err) {
    if (err instanceof WorkspaceError) throw err
  }
  const writeDecision = await evaluateFileWritePolicy(workspace, relForPolicy)
  if (!writeDecision.allowed) {
    throw new WorkspaceError(writeDecision.reason ?? `Writing to "${relForPolicy}" is blocked by project security policy.`)
  }
  try {
    const file = await resolveInsideReal(workspace, requested)
    const info = await stat(file)
    if (!info.isFile() || info.size > 500_000) return newContent
    const before = await readFile(file, 'utf8')
    if (before === newContent) return newContent
    return buildUnifiedDiff(requested, before, newContent)
  } catch {
    return newContent
  }
}

const INSTRUCTION_FILES = ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md']
const INSTRUCTION_CHAR_LIMIT = 12_000

/** Loads project instructions (AGENTS.md / CLAUDE.md) inside the active workspace. */
export async function loadProjectInstructions(workspace: string | undefined): Promise<string> {
  if (!workspace) return ''
  if (isRemoteWorkspaceUri(workspace)) {
    return callRemoteWorkspace<string>(workspace, 'files.loadInstructions', {}).catch(() => '')
  }
  const parts: string[] = []
  let total = 0
  for (const rel of INSTRUCTION_FILES) {
    if (total >= INSTRUCTION_CHAR_LIMIT) break
    try {
      const file = await resolveInsideReal(workspace, rel)
      const info = await stat(file)
      if (!info.isFile() || info.size > 200_000) continue
      const content = (await readFile(file, 'utf8')).trim()
      if (!content) continue
      const remaining = INSTRUCTION_CHAR_LIMIT - total
      const slice = content.length > remaining ? `${content.slice(0, remaining)}\n…(truncated)` : content
      parts.push(`## ${rel}\n${slice}`)
      total += slice.length
    } catch {
      /* optional file */
    }
  }
  return parts.length ? `# Workspace Instructions\n${parts.join('\n\n')}` : ''
}
