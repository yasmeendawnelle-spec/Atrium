// Remote Workspace client transport (HTTP `atrium serve` daemon + zero-install `ssh://` stdio bridge).
import { createHash } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { netFetch } from './net.ts'
import { getSecret, setSecret } from './secrets.ts'

export interface RemoteWorkspaceHealth {
  ok: boolean
  workspace: string
  platform: string
  hostname: string
  version: string
}

export type ParsedRemoteWorkspace =
  | {
      transport: 'http'
      canonicalUri: string
      httpBaseUrl: string
      subpath?: string
    }
  | {
      transport: 'ssh'
      canonicalUri: string
      sshTarget: string
      port?: number
      remotePath: string
    }

const memoryTokens = new Map<string, string>()

function tokenSecretKey(canonicalUri: string): string {
  const hash = createHash('sha256').update(canonicalUri.toLowerCase()).digest('hex').slice(0, 20)
  return `remote:ws:${hash}:token`
}

/** True when `workspace` is an Atrium Remote Daemon (`atrium-remote(s)://`) or SSH (`ssh://`) URI. */
export function isRemoteWorkspaceUri(workspace: string | undefined): boolean {
  if (!workspace) return false
  return /^(?:atrium-remotes?|ssh):\/\//i.test(workspace.trim())
}

/** Formats a friendly display label for UI badges (`user@host:/repo` or `host:4318`). */
export function formatRemoteWorkspaceLabel(workspace: string): string {
  const parsed = parseRemoteWorkspaceUri(workspace)
  if (!parsed) return workspace
  if (parsed.transport === 'ssh') {
    return `${parsed.sshTarget}:${parsed.remotePath}`
  }
  try {
    const u = new URL(parsed.httpBaseUrl)
    return parsed.subpath ? `${u.host}/${parsed.subpath}` : u.host
  } catch {
    return workspace
  }
}

/**
 * Normalizes user input (`http://127.0.0.1:4318?token=abc`, `atrium-remote://host:4318`, or `ssh://user@host/path`)
 * into a token-free canonical URI plus any extracted bearer token.
 */
export function normalizeRemoteWorkspaceInput(
  rawInput: string,
  explicitToken?: string,
): { canonicalUri: string; token?: string; parsed: ParsedRemoteWorkspace } {
  const trimmed = rawInput.trim()
  if (!trimmed) throw new Error('Remote workspace address is required.')

  if (/^ssh:\/\//i.test(trimmed)) {
    const parsed = parseRemoteWorkspaceUri(trimmed)
    if (!parsed) {
      throw new Error('Invalid SSH workspace URI. Expected format: ssh://user@host/absolute/path')
    }
    return { canonicalUri: parsed.canonicalUri, token: explicitToken?.trim() || undefined, parsed }
  }

  let normalizedUrl = trimmed
  if (/^atrium-remotes:\/\//i.test(normalizedUrl)) {
    normalizedUrl = `https://${normalizedUrl.slice('atrium-remotes://'.length)}`
  } else if (/^atrium-remote:\/\//i.test(normalizedUrl)) {
    normalizedUrl = `http://${normalizedUrl.slice('atrium-remote://'.length)}`
  } else if (!/^https?:\/\//i.test(normalizedUrl)) {
    normalizedUrl = `http://${normalizedUrl}`
  }

  let u: URL
  try {
    u = new URL(normalizedUrl)
  } catch {
    throw new Error(`Invalid remote workspace URL: "${rawInput}"`)
  }

  let extractedToken = explicitToken?.trim() || u.searchParams.get('token')?.trim() || undefined
  if (!extractedToken && u.hash) {
    const hashParams = new URLSearchParams(u.hash.replace(/^#/, ''))
    extractedToken = hashParams.get('token')?.trim() || undefined
  }

  const scheme = u.protocol === 'https:' ? 'atrium-remotes' : 'atrium-remote'
  const cleanPath = u.pathname.replace(/^\/+|\/+$/g, '')
  const canonicalUri = cleanPath ? `${scheme}://${u.host}/${cleanPath}` : `${scheme}://${u.host}`
  const parsed = parseRemoteWorkspaceUri(canonicalUri)
  if (!parsed) throw new Error(`Invalid remote workspace URI: "${canonicalUri}"`)
  return { canonicalUri, ...(extractedToken ? { token: extractedToken } : {}), parsed }
}

export function parseRemoteWorkspaceUri(workspace: string | undefined): ParsedRemoteWorkspace | null {
  if (!workspace) return null
  const trimmed = workspace.trim()
  if (/^atrium-remotes?:\/\//i.test(trimmed)) {
    const isSecure = /^atrium-remotes:\/\//i.test(trimmed)
    const rest = trimmed.replace(/^atrium-remotes?:\/\//i, '')
    let u: URL
    try {
      u = new URL(`${isSecure ? 'https' : 'http'}://${rest}`)
    } catch {
      return null
    }
    const subpath = u.pathname.replace(/^\/+|\/+$/g, '') || undefined
    const canonicalUri = subpath
      ? `${isSecure ? 'atrium-remotes' : 'atrium-remote'}://${u.host}/${subpath}`
      : `${isSecure ? 'atrium-remotes' : 'atrium-remote'}://${u.host}`
    return {
      transport: 'http',
      canonicalUri,
      httpBaseUrl: `${isSecure ? 'https' : 'http'}://${u.host}`,
      ...(subpath ? { subpath } : {}),
    }
  }

  if (/^ssh:\/\//i.test(trimmed)) {
    let u: URL
    try {
      u = new URL(trimmed)
    } catch {
      return null
    }
    if (!u.hostname) return null
    let username = ''
    if (u.username) {
      try {
        username = decodeURIComponent(u.username)
      } catch {
        return null
      }
    }
    // Block OpenSSH option injection (e.g. `ssh://-oProxyCommand=...@host/path`) and unsafe chars.
    const UNSAFE_SSH_TARGET_RE = /[\x00-\x1f\x7f\s@/\\]/
    if (
      (username && (username.startsWith('-') || UNSAFE_SSH_TARGET_RE.test(username))) ||
      u.hostname.startsWith('-') ||
      UNSAFE_SSH_TARGET_RE.test(u.hostname)
    ) {
      return null
    }
    const sshTarget = username ? `${username}@${u.hostname}` : u.hostname
    let port: number | undefined
    if (u.port) {
      const parsedPort = Number(u.port)
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null
      port = parsedPort
    }
    let remotePath: string
    try {
      remotePath = decodeURIComponent(u.pathname || '/')
    } catch {
      return null
    }
    if (!remotePath || remotePath === '/' || /[\0\r\n]/.test(remotePath)) return null
    const canonicalUri = `ssh://${sshTarget}${port ? `:${port}` : ''}${remotePath.startsWith('/') ? remotePath : `/${remotePath}`}`
    return {
      transport: 'ssh',
      canonicalUri,
      sshTarget,
      ...(port ? { port } : {}),
      remotePath,
    }
  }

  return null
}

/** Saves a bearer token for a canonical `atrium-remote(s)://` URI in memory and OS secret storage. */
export async function saveRemoteWorkspaceToken(canonicalUri: string, token: string | undefined): Promise<void> {
  const clean = token?.trim()
  if (!clean) return
  memoryTokens.set(canonicalUri.toLowerCase(), clean)
  try {
    await setSecret(tokenSecretKey(canonicalUri), clean)
  } catch {
    /* headless / test environments without bound secret host keep in-memory token */
  }
}

export async function getRemoteWorkspaceToken(canonicalUri: string): Promise<string | undefined> {
  const mem = memoryTokens.get(canonicalUri.toLowerCase())
  if (mem) return mem
  try {
    const stored = await getSecret(tokenSecretKey(canonicalUri))
    if (stored?.trim()) {
      memoryTokens.set(canonicalUri.toLowerCase(), stored.trim())
      return stored.trim()
    }
  } catch {
    /* ignore */
  }
  return undefined
}

// ---- Zero-Install SSH Stdio Node Worker ----

export const SSH_REMOTE_NODE_AGENT = `
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');

const ROOT = path.resolve(process.env.ATRIUM_SSH_ROOT || process.cwd());
const SKIP = new Set(['.git', 'node_modules', 'dist', 'out', 'build', '.next', 'target', '__pycache__']);

function isInsideReal(realRoot, targetPath) {
  if (process.platform === 'win32') {
    const r = realRoot.toLowerCase();
    const p = targetPath.toLowerCase();
    const prefix = r.endsWith(path.sep) ? r : r + path.sep;
    return p === r || p.startsWith(prefix);
  }
  const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  return targetPath === realRoot || targetPath.startsWith(prefix);
}

async function resolveSafe(rel) {
  const realRoot = fsSync.realpathSync(ROOT);
  const clean = String(rel || '.').replace(/\\\\/g, '/');
  const candidate = path.resolve(realRoot, clean);
  if (!isInsideReal(realRoot, candidate)) {
    throw new Error('Path escapes workspace: ' + rel);
  }
  // Walk upward to resolve the target or nearest existing ancestor via realpathSync
  // so symlinks (including symlinked parent dirs and dangling symlinks) can never escape ROOT.
  let probe = candidate;
  const tailParts = [];
  while (true) {
    try {
      const realProbe = fsSync.realpathSync(probe);
      if (!isInsideReal(realRoot, realProbe)) {
        throw new Error('Path escapes workspace via symlink: ' + rel);
      }
      const finalTarget = tailParts.length ? path.join(realProbe, ...tailParts.reverse()) : realProbe;
      if (!isInsideReal(realRoot, finalTarget)) {
        throw new Error('Path escapes workspace via symlink: ' + rel);
      }
      return { realRoot, target: finalTarget };
    } catch (err) {
      if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        throw err;
      }
      // Reject dangling symlinks that realpathSync reports as ENOENT.
      try {
        const lst = fsSync.lstatSync(probe);
        if (lst.isSymbolicLink()) {
          const linkTarget = fsSync.readlinkSync(probe);
          const resolvedLink = path.resolve(path.dirname(probe), linkTarget);
          if (!isInsideReal(realRoot, resolvedLink)) {
            throw new Error('Path escapes workspace via dangling symlink: ' + rel);
          }
          throw new Error('Refusing to follow dangling symlink inside workspace: ' + rel);
        }
      } catch (lstatErr) {
        if (lstatErr && lstatErr.code !== 'ENOENT' && lstatErr.code !== 'ENOTDIR') {
          throw lstatErr;
        }
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new Error('Path escapes workspace: ' + rel);
      }
      tailParts.push(path.basename(probe));
      probe = parent;
    }
  }
}

function escapeSeatbelt(val) {
  return String(val).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
}

function buildSshShellSpawn(realRoot, command, sandboxMode, allowNetwork) {
  const needsSandbox = sandboxMode !== 'off' || !allowNetwork;
  if (!needsSandbox) {
    return { ok: true, cmd: command, args: [], shell: true };
  }
  if (process.platform === 'linux') {
    const whichRes = cp.spawnSync('which', ['bwrap'], { encoding: 'utf8' });
    const bwrap = whichRes.status === 0 ? String(whichRes.stdout || '').trim() : '';
    if (!bwrap) {
      return {
        ok: false,
        error: 'Remote SSH sandbox (' + sandboxMode + (allowNetwork ? '' : ', offline') + ') requires bubblewrap (bwrap) on Linux.',
      };
    }
    const args = ['--ro-bind', '/', '/', '--tmpfs', '/tmp', '--dev', '/dev', '--proc', '/proc'];
    args.push(sandboxMode === 'workspace_write' ? '--bind' : '--ro-bind', realRoot, realRoot);
    args.push('--die-with-parent', '--chdir', realRoot);
    if (!allowNetwork) args.push('--unshare-net');
    args.push('/bin/sh', '-c', command);
    return { ok: true, cmd: bwrap, args, shell: false };
  }
  if (process.platform === 'darwin') {
    if (!fsSync.existsSync('/usr/bin/sandbox-exec')) {
      return { ok: false, error: 'Remote SSH sandbox requires /usr/bin/sandbox-exec on macOS.' };
    }
    const rules = [
      '(version 1)',
      '(deny default)',
      '(allow process-exec)',
      '(allow process-fork)',
      '(allow signal (target self))',
      '(allow signal (target same-sandbox))',
      '(allow mach-lookup)',
      '(allow sysctl-read)',
      '(allow ipc-posix-shm)',
      '(allow file-read*)',
      '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (regex #"^/dev/fd/"))',
    ];
    if (sandboxMode === 'workspace_write') {
      rules.push('(allow file-write* (subpath "' + escapeSeatbelt(realRoot) + '"))');
    }
    if (allowNetwork) {
      rules.push('(allow network*)');
    }
    return { ok: true, cmd: '/usr/bin/sandbox-exec', args: ['-p', rules.join('\\n'), '/bin/sh', '-c', command], shell: false };
  }
  return {
    ok: false,
    error: 'Remote SSH sandbox (' + sandboxMode + (allowNetwork ? '' : ', offline') + ') is not supported on platform "' + process.platform + '".',
  };
}

function execGit(args) {
  return new Promise((done) => {
    cp.execFile('git', ['-c', 'core.quotePath=false', ...args], { cwd: ROOT, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      done({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

async function walkFiles(dir, realRoot, out, limit) {
  if (out.length >= limit) return;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (out.length >= limit) break;
    if (SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walkFiles(full, realRoot, out, limit);
    else if (e.isFile()) out.push(path.relative(realRoot, full).replace(/\\\\/g, '/'));
  }
}

async function handle(method, params) {
  if (method === 'remote.ping') {
    return { ok: true, workspace: ROOT, platform: process.platform, hostname: os.hostname(), version: 'ssh-bridge-1' };
  }
  if (method === 'files.list') {
    const limit = Number(params.limit) || 1500;
    const g = await execGit(['ls-files', '--cached', '--others', '--exclude-standard']);
    if (g.code === 0 && g.stdout.trim()) {
      return g.stdout.split(/\\r?\\n/).filter(Boolean).slice(0, limit);
    }
    const { realRoot } = await resolveSafe('.');
    const out = [];
    await walkFiles(realRoot, realRoot, out, limit);
    return out.sort();
  }
  if (method === 'files.readRaw') {
    const { target } = await resolveSafe(params.path);
    try {
      const content = await fs.readFile(target, 'utf8');
      return { exists: true, content };
    } catch {
      return { exists: false };
    }
  }
  if (method === 'files.readPreview') {
    const { target } = await resolveSafe(params.path);
    const st = await fs.stat(target);
    const raw = await fs.readFile(target, 'utf8');
    const truncated = raw.length > 200000;
    return { path: params.path, content: truncated ? raw.slice(0, 200000) + '\\n...(truncated)' : raw, truncated, size: st.size };
  }
  if (method === 'files.readTool') {
    const name = params.name;
    const inp = params.input || {};
    if (name === 'list_dir') {
      const { target } = await resolveSafe(inp.path || '.');
      const entries = await fs.readdir(target, { withFileTypes: true });
      const lines = entries.slice(0, 200).map((e) => (e.isDirectory() ? 'dir  ' : 'file ') + e.name);
      return { output: lines.join('\\n') || '(empty directory)', isError: false };
    }
    if (name === 'read_file') {
      const { target } = await resolveSafe(inp.path);
      const raw = await fs.readFile(target, 'utf8');
      const allLines = raw.replace(/\\r\\n/g, '\\n').split('\\n');
      const start = Math.max(1, Number(inp.offset) || 1);
      const lim = Math.max(1, Math.min(2000, Number(inp.limit) || allLines.length));
      const slice = allLines.slice(start - 1, start - 1 + lim).map((l, idx) => String(start + idx) + ': ' + l);
      return { output: slice.join('\\n'), isError: false };
    }
    if (name === 'search') {
      const q = String(inp.query || '');
      const { realRoot, target } = await resolveSafe(inp.path || '.');
      const files = [];
      const st = await fs.stat(target);
      if (st.isFile()) files.push(path.relative(realRoot, target).replace(/\\\\/g, '/'));
      else await walkFiles(target, realRoot, files, 600);
      const re = new RegExp(q, inp.case_sensitive ? '' : 'i');
      const hits = [];
      for (const rel of files) {
        if (hits.length >= 120) break;
        const txt = await fs.readFile(path.join(realRoot, rel), 'utf8').catch(() => '');
        const ls = txt.split(/\\r?\\n/);
        for (let i = 0; i < ls.length; i++) {
          if (re.test(ls[i])) {
            hits.push(rel + ':' + (i + 1) + ': ' + ls[i]);
            if (hits.length >= 120) break;
          }
        }
      }
      return { output: hits.join('\\n') || 'No matches found.', isError: false };
    }
    return { output: 'Unknown read tool: ' + name, isError: true };
  }
  if (method === 'files.writeApproved' || method === 'files.saveArtifact') {
    const { realRoot, target } = await resolveSafe(params.path);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, String(params.content ?? ''), 'utf8');
    return method === 'files.saveArtifact' ? path.relative(realRoot, target).replace(/\\\\/g, '/') : { ok: true };
  }
  if (method === 'files.deleteFile') {
    const { target } = await resolveSafe(params.path);
    await fs.rm(target, { force: true });
    return { ok: true };
  }
  if (method === 'files.loadInstructions') {
    for (const f of ['AGENTS.md', 'CLAUDE.md']) {
      try {
        const { target } = await resolveSafe(f);
        const txt = await fs.readFile(target, 'utf8');
        if (txt.trim()) return '# Workspace Instructions\\n## ' + f + '\\n' + txt.slice(0, 12000);
      } catch {}
    }
    return '';
  }
  if (method === 'shell.run') {
    const timeoutMs = Math.min(600, Math.max(5, Number(params.timeoutSeconds) || 120)) * 1000;
    const rawSandbox = typeof params.sandboxMode === 'string' ? params.sandboxMode : 'off';
    const sandboxMode = rawSandbox === 'read_only' || rawSandbox === 'workspace_write' ? rawSandbox : 'off';
    const allowNetwork = params.allowNetwork !== false;
    const realRoot = fsSync.realpathSync(ROOT);
    const spec = buildSshShellSpawn(realRoot, String(params.command || ''), sandboxMode, allowNetwork);
    if (!spec.ok) {
      return { output: spec.error, isError: true, exitCode: null };
    }
    return new Promise((done) => {
      const child = spec.shell
        ? cp.spawn(spec.cmd, { cwd: realRoot, shell: true })
        : cp.spawn(spec.cmd, spec.args, { cwd: realRoot, shell: false });
      let out = '';
      const collect = (d) => { if (out.length < 100000) out += d.toString('utf8'); };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      const t = setTimeout(() => { child.kill('SIGKILL'); }, timeoutMs);
      child.on('close', (code) => {
        clearTimeout(t);
        done({ output: out + '\\nExit code: ' + (code ?? 'unknown'), isError: code !== 0, exitCode: code });
      });
      child.on('error', (err) => {
        clearTimeout(t);
        done({ output: 'Could not start command: ' + err.message, isError: true, exitCode: null });
      });
    });
  }
  if (method === 'git.repoStatus') {
    const b = await execGit(['rev-parse', '--abbrev-ref', 'HEAD']);
    if (b.code !== 0) return { isRepo: false };
    const h = await execGit(['rev-parse', '--short', 'HEAD']);
    return { isRepo: true, branch: b.stdout.trim(), head: h.stdout.trim() };
  }
  if (method === 'git.quickStatus') {
    const s = await execGit(['status', '--porcelain=v1']);
    if (s.code !== 0) return { isRepo: false, dirtyCount: 0 };
    const b = await execGit(['rev-parse', '--abbrev-ref', 'HEAD']);
    return { isRepo: true, branch: b.stdout.trim(), dirtyCount: s.stdout.split(/\\r?\\n/).filter(Boolean).length };
  }
  if (method === 'git.branches') {
    const b = await execGit(['branch', '--format=%(refname:short)']);
    return b.code === 0 ? b.stdout.split(/\\r?\\n/).filter(Boolean) : [];
  }
  if (method === 'git.aheadBehind') {
    return { ahead: 0, behind: 0 };
  }
  if (method === 'git.changes') {
    const s = await execGit(['status', '--porcelain=v1']);
    if (s.code !== 0) return [];
    const items = [];
    for (const line of s.stdout.split(/\\r?\\n/).filter(Boolean).slice(0, 50)) {
      const rel = line.slice(3).trim();
      const d = await execGit(['diff', 'HEAD', '--', rel]);
      const diff = d.stdout || '';
      items.push({ path: rel, status: line.includes('?') ? 'added' : 'modified', additions: 0, deletions: 0, diff, revertible: false });
    }
    return items;
  }
  throw new Error('Unsupported SSH bridge method: ' + method);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    Promise.resolve(handle(msg.method, msg.params || {}))
      .then((result) => process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result }) + '\\n'))
      .catch((err) => process.stdout.write(JSON.stringify({ id: msg.id, ok: false, error: err && err.message ? err.message : String(err) }) + '\\n'));
  }
});
`

class SshRpcConnection {
  private child: ChildProcess | null = null
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private nextId = 1
  private stdoutBuf = ''
  private readonly spec: Extract<ParsedRemoteWorkspace, { transport: 'ssh' }>

  constructor(spec: Extract<ParsedRemoteWorkspace, { transport: 'ssh' }>) {
    this.spec = spec
  }

  private ensureStarted(): ChildProcess {
    if (this.child && !this.child.killed && this.child.exitCode === null) return this.child
    if (!this.spec.sshTarget || this.spec.sshTarget.startsWith('-')) {
      throw new Error(`Invalid SSH target "${this.spec.sshTarget}".`)
    }
    const sshArgs: string[] = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10']
    if (this.spec.port) sshArgs.push('-p', String(this.spec.port))
    const b64 = Buffer.from(SSH_REMOTE_NODE_AGENT, 'utf8').toString('base64')
    const escapedRoot = this.spec.remotePath.replace(/'/g, "'\\''")
    const remoteCmd = `ATRIUM_SSH_ROOT='${escapedRoot}' node -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`
    // Terminate option parsing with `--` so `sshTarget` can never be treated as an ssh CLI option.
    sshArgs.push('--', this.spec.sshTarget, remoteCmd)

    const child = spawn('ssh', sshArgs, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    this.stdoutBuf = ''

    let stderrTail = ''
    child.stderr?.on('data', (d: Buffer) => {
      if (stderrTail.length < 4096) stderrTail += d.toString('utf8')
    })

    child.stdout?.on('data', (d: Buffer) => {
      this.stdoutBuf += d.toString('utf8')
      let nl = this.stdoutBuf.indexOf('\n')
      while (nl >= 0) {
        const line = this.stdoutBuf.slice(0, nl).trim()
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1)
        if (line.startsWith('{')) {
          try {
            const parsed = JSON.parse(line) as { id?: number; ok?: boolean; result?: unknown; error?: string }
            if (typeof parsed.id === 'number') {
              const waiter = this.pending.get(parsed.id)
              if (waiter) {
                this.pending.delete(parsed.id)
                if (parsed.ok) waiter.resolve(parsed.result)
                else waiter.reject(new Error(parsed.error || 'Remote SSH error'))
              }
            }
          } catch {
            /* ignore non-JSON banner lines */
          }
        }
        nl = this.stdoutBuf.indexOf('\n')
      }
    })

    const failAll = (reason: string) => {
      for (const [, w] of this.pending) {
        w.reject(new Error(stderrTail.trim() ? `${reason}: ${stderrTail.trim()}` : reason))
      }
      this.pending.clear()
      if (this.child === child) this.child = null
    }
    child.on('error', (err) => failAll(`Failed to launch ssh: ${err.message}`))
    child.on('close', (code) => failAll(`SSH connection closed (code ${code ?? 'null'})`))
    return child
  }

  call<T>(method: string, params: Record<string, unknown>, timeoutMs = 60_000, signal?: AbortSignal): Promise<T> {
    const proc = this.ensureStarted()
    const id = this.nextId++
    return new Promise<T>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectCall(new Error(`SSH remote call "${method}" timed out.`))
      }, timeoutMs)
      const onAbort = () => {
        clearTimeout(timer)
        this.pending.delete(id)
        rejectCall(new Error('Stopped.'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolveCall(val as T)
        },
        reject: (err) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          rejectCall(err)
        },
      })
      try {
        proc.stdin?.write(`${JSON.stringify({ id, method, params })}\n`, 'utf8')
      } catch (err) {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.pending.delete(id)
        rejectCall(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  close(): void {
    try {
      this.child?.kill()
    } catch {
      /* ignore */
    }
    this.child = null
  }
}

const sshPool = new Map<string, SshRpcConnection>()

export function closeAllRemoteConnections(): void {
  for (const conn of sshPool.values()) conn.close()
  sshPool.clear()
}

/** Invokes a remote workspace RPC method over HTTP (`atrium serve`) or SSH (`ssh://`). */
export async function callRemoteWorkspace<T>(
  workspace: string,
  method: string,
  params: Record<string, unknown> = {},
  opts?: { timeoutMs?: number; signal?: AbortSignal; tokenOverride?: string },
): Promise<T> {
  const parsed = parseRemoteWorkspaceUri(workspace)
  if (!parsed) {
    throw new Error(`Not a valid remote workspace URI: "${workspace}"`)
  }
  const timeoutMs = opts?.timeoutMs ?? 60_000

  if (parsed.transport === 'ssh') {
    let conn = sshPool.get(parsed.canonicalUri)
    if (!conn) {
      conn = new SshRpcConnection(parsed)
      sshPool.set(parsed.canonicalUri, conn)
    }
    return conn.call<T>(method, params, timeoutMs, opts?.signal)
  }

  const token = opts?.tokenOverride?.trim() || (await getRemoteWorkspaceToken(parsed.canonicalUri))
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  }
  const reqParams = parsed.subpath ? { ...params, __subpath: parsed.subpath } : params
  const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)]
  if (opts?.signal) signals.push(opts.signal)
  const combinedSignal = AbortSignal.any ? AbortSignal.any(signals) : signals[0]!

  const res = await netFetch(`${parsed.httpBaseUrl}/v1/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ method, params: reqParams }),
    signal: combinedSignal,
  })

  const rawText = await res.text()
  let payload: { ok?: boolean; result?: T; error?: string } = {}
  try {
    payload = JSON.parse(rawText) as { ok?: boolean; result?: T; error?: string }
  } catch {
    throw new Error(`Remote daemon returned HTTP ${res.status}: ${rawText.slice(0, 200)}`)
  }
  if (!res.ok || !payload.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        payload.error || 'Remote workspace rejected authentication token (HTTP 401). Verify the --token from `atrium serve`.',
      )
    }
    throw new Error(payload.error || `Remote workspace RPC "${method}" failed with HTTP ${res.status}.`)
  }
  return payload.result as T
}

/** Tests connectivity & authentication against a remote workspace input URL/SSH target and stores token on success. */
export async function connectRemoteWorkspace(
  rawInput: string,
  explicitToken?: string,
): Promise<{ canonicalUri: string; health: RemoteWorkspaceHealth }> {
  const { canonicalUri, token } = normalizeRemoteWorkspaceInput(rawInput, explicitToken)
  const health = await callRemoteWorkspace<RemoteWorkspaceHealth>(
    canonicalUri,
    'remote.ping',
    {},
    { timeoutMs: 12_000, tokenOverride: token },
  )
  if (token) {
    await saveRemoteWorkspaceToken(canonicalUri, token)
  }
  return { canonicalUri, health }
}
