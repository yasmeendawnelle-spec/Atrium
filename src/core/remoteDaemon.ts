// Authenticated Atrium Remote Workspace Daemon (`atrium serve`).
// Exposes local workspace file, shell, policy, and Git operations over JSON-RPC so
// Atrium Desktop or CLI (`--remote`) on another machine can drive this workspace seamlessly.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname } from 'node:os'
import { relative, resolve } from 'node:path'
import type { SandboxMode } from '../shared/types.ts'
import type { ProjectPolicyConfig } from '../shared/studio_features.ts'
import {
  evaluateCommandPolicy,
  evaluateFileReadPolicy,
  evaluateFileWritePolicy,
  inspectWorkspacePolicy,
  resolveEffectiveSandbox,
  saveWorkspacePolicy,
} from './policy.ts'
import {
  invalidateWorkspaceFilesCache,
  listWorkspaceFiles,
  loadProjectInstructions,
  prepareEdit,
  prepareWriteDiff,
  readWorkspacePreview,
  runReadTool,
  saveArtifactFile,
  writeApproved,
} from './tools/files.ts'
import {
  checkoutGitBranch,
  commitGitChanges,
  getGitAheadBehind,
  getGitBranchChanges,
  getGitChanges,
  getGitQuickStatus,
  getGitRepoStatus,
  listGitBranches,
  pushGitBranch,
  revertGitHunk,
  stageGitFiles,
  stageGitHunk,
} from './tools/git.ts'
import { runCommand } from './tools/shell.ts'
import { resolveInsideReal } from './tools/workspace.ts'

export interface RemoteDaemonOptions {
  workspace: string
  host?: string
  port?: number
  token?: string
  version?: string
  /** Disabled by default for security: remote RPC clients cannot mutate `.atrium/policy*.json`. */
  allowPolicyWrites?: boolean
}

export interface RunningRemoteDaemon {
  host: string
  port: number
  url: string
  canonicalUri: string
  token: string
  maskedToken: string
  workspace: string
  close: () => Promise<void>
}

export function formatHostForUrl(rawHost: string): string {
  const clean = rawHost.trim().replace(/^\[|\]$/g, '')
  if (!clean || clean === '0.0.0.0') return '127.0.0.1'
  if (clean === '::') return '[::1]'
  if (clean.includes(':')) return `[${clean}]`
  return clean
}

export function maskBearerToken(token: string): string {
  const clean = token.trim()
  if (clean.length <= 8) return '****'
  return `${clean.slice(0, 4)}…${clean.slice(-4)}`
}

function constantTimeBearerMatch(header: string | undefined, expectedToken: string): boolean {
  if (!header) return false
  const prefix = 'Bearer '
  if (!header.startsWith(prefix)) return false
  const actualBuf = Buffer.from(header.slice(prefix.length).trim(), 'utf8')
  const expectedBuf = Buffer.from(expectedToken, 'utf8')
  if (actualBuf.length !== expectedBuf.length) return false
  return timingSafeEqual(actualBuf, expectedBuf)
}

function readJsonBody(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (c: Buffer) => {
      total += c.length
      if (total > maxBytes) {
        rejectBody(new Error('RPC request body exceeds 8 MB limit.'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        const parsed = raw ? (JSON.parse(raw) as unknown) : {}
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectBody(new Error('Expected JSON object body.'))
          return
        }
        resolveBody(parsed as Record<string, unknown>)
      } catch (err) {
        rejectBody(err instanceof Error ? err : new Error(String(err)))
      }
    })
    req.on('error', rejectBody)
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

export async function startRemoteWorkspaceDaemon(opts: RemoteDaemonOptions): Promise<RunningRemoteDaemon> {
  const rootWorkspace = resolve(opts.workspace)
  await mkdir(rootWorkspace, { recursive: true })
  const rootStat = await stat(rootWorkspace)
  if (!rootStat.isDirectory()) {
    throw new Error(`Workspace "${rootWorkspace}" is not a directory.`)
  }

  const host = opts.host?.trim() || '127.0.0.1'
  const requestedPort = opts.port ?? 4318
  const token = opts.token?.trim() || randomBytes(24).toString('hex')
  const version = opts.version || '1.2.0'

  const resolveEffectiveWs = async (params: Record<string, unknown>): Promise<string> => {
    const sub = typeof params.__subpath === 'string' ? params.__subpath.trim() : ''
    if (!sub) return rootWorkspace
    return resolveInsideReal(rootWorkspace, sub)
  }

  const dispatch = async (method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> => {
    const ws = await resolveEffectiveWs(params)
    switch (method) {
      case 'remote.ping':
        return {
          ok: true,
          workspace: ws,
          platform: process.platform,
          hostname: hostname(),
          version,
        }

      case 'files.list': {
        const limit = typeof params.limit === 'number' && Number.isFinite(params.limit) ? params.limit : 1500
        return listWorkspaceFiles(ws, limit)
      }

      case 'files.readPreview':
        return readWorkspacePreview(ws, String(params.path ?? ''))

      case 'files.saveArtifact': {
        const relPath = String(params.path ?? '').trim().replace(/^[/\\]+/, '')
        const wsReal = await resolveInsideReal(ws, '.')
        const abs = await resolveInsideReal(ws, relPath)
        const rel = relative(wsReal, abs).replace(/\\/g, '/') || relPath
        const decision = await evaluateFileWritePolicy(ws, rel)
        if (!decision.allowed) {
          throw new Error(decision.reason ?? `Writing to "${rel}" is blocked by project security policy.`)
        }
        return saveArtifactFile(ws, relPath, String(params.content ?? ''))
      }

      case 'files.readTool': {
        const name = String(params.name ?? '')
        const input =
          params.input && typeof params.input === 'object' && !Array.isArray(params.input)
            ? (params.input as Record<string, unknown>)
            : {}
        return runReadTool(ws, name, input)
      }

      case 'files.prepareEdit': {
        const input =
          params.input && typeof params.input === 'object' && !Array.isArray(params.input)
            ? (params.input as Record<string, unknown>)
            : {}
        return prepareEdit(ws, input)
      }

      case 'files.prepareWriteDiff':
        return prepareWriteDiff(ws, String(params.path ?? ''), String(params.content ?? ''))

      case 'files.writeApproved':
        await writeApproved(ws, String(params.path ?? ''), String(params.content ?? ''))
        return { ok: true }

      case 'files.readRaw': {
        const relPath = String(params.path ?? '')
        try {
          const wsReal = await resolveInsideReal(ws, '.')
          const abs = await resolveInsideReal(ws, relPath)
          const rel = relative(wsReal, abs).replace(/\\/g, '/') || relPath
          const readDecision = await evaluateFileReadPolicy(ws, rel)
          if (!readDecision.allowed) {
            throw new Error(readDecision.reason ?? `Reading "${rel}" is blocked by project security policy.`)
          }
          const content = await readFile(abs, 'utf8')
          return { exists: true, content }
        } catch (err) {
          if (err instanceof Error && /blocked by/i.test(err.message)) {
            throw err
          }
          return { exists: false }
        }
      }

      case 'files.deleteFile': {
        const relPath = String(params.path ?? '')
        const wsReal = await resolveInsideReal(ws, '.')
        const abs = await resolveInsideReal(ws, relPath)
        const rel = relative(wsReal, abs).replace(/\\/g, '/') || relPath
        const decision = await evaluateFileWritePolicy(ws, rel)
        if (!decision.allowed) {
          throw new Error(decision.reason ?? `Deleting "${rel}" is blocked by project security policy.`)
        }
        await rm(abs, { force: true })
        invalidateWorkspaceFilesCache(ws)
        return { ok: true }
      }

      case 'files.loadInstructions':
        return loadProjectInstructions(ws)

      case 'policy.inspect':
        return inspectWorkspacePolicy(ws)

      case 'policy.save': {
        if (opts.allowPolicyWrites !== true) {
          throw new Error(
            'Blocked: remote policy.save RPC is disabled by default for security. Edit .atrium/policy.json directly on the host machine.',
          )
        }
        const scope = params.scope === 'local' ? 'local' : 'project'
        const cfg =
          params.config && typeof params.config === 'object' && !Array.isArray(params.config)
            ? (params.config as ProjectPolicyConfig)
            : {}
        return saveWorkspacePolicy(ws, scope, cfg)
      }

      case 'shell.run': {
        const command = String(params.command ?? '')
        const timeoutSeconds =
          typeof params.timeoutSeconds === 'number' && Number.isFinite(params.timeoutSeconds)
            ? params.timeoutSeconds
            : 120
        const policy = await inspectWorkspacePolicy(ws)
        const cmdDecision = await evaluateCommandPolicy(ws, command, policy)
        if (!cmdDecision.allowed) {
          return {
            output: cmdDecision.reason ?? 'Blocked by project command security policy.',
            isError: true,
            exitCode: null,
          }
        }
        const rawSandbox = typeof params.sandboxMode === 'string' ? params.sandboxMode : undefined
        const reqSandboxMode: SandboxMode | undefined =
          rawSandbox === 'off' || rawSandbox === 'workspace_write' || rawSandbox === 'read_only'
            ? rawSandbox
            : undefined
        const reqAllowNetwork = typeof params.allowNetwork === 'boolean' ? params.allowNetwork : undefined
        const effSandbox = resolveEffectiveSandbox(reqSandboxMode, reqAllowNetwork, policy)
        return runCommand(ws, command, timeoutSeconds, signal, undefined, {
          sandboxMode: effSandbox.sandboxMode,
          allowNetwork: effSandbox.allowNetwork,
          allowedDomains: effSandbox.allowedDomains,
        })
      }

      case 'git.repoStatus':
        return getGitRepoStatus(ws)

      case 'git.quickStatus':
        return getGitQuickStatus(ws)

      case 'git.changes':
        return getGitChanges(ws, typeof params.baseBranch === 'string' ? params.baseBranch : undefined)

      case 'git.branchChanges':
        return getGitBranchChanges(ws, typeof params.preferredBase === 'string' ? params.preferredBase : undefined)

      case 'git.branches':
        return listGitBranches(ws)

      case 'git.aheadBehind':
        return getGitAheadBehind(ws)

      case 'git.stage': {
        const paths = Array.isArray(params.paths) ? params.paths.map(String) : []
        await stageGitFiles(ws, paths, Boolean(params.stage))
        return { ok: true }
      }

      case 'git.stageHunk': {
        await stageGitHunk(ws, String(params.hunkPatch ?? ''), Boolean(params.stage))
        return { ok: true }
      }

      case 'git.revertHunk': {
        await revertGitHunk(ws, String(params.hunkPatch ?? ''))
        return { ok: true }
      }

      case 'git.commit':
        return commitGitChanges(ws, String(params.message ?? ''))

      case 'git.checkout':
        return checkoutGitBranch(ws, String(params.branch ?? ''), Boolean(params.createNew))

      case 'git.push':
        return pushGitBranch(ws)

      default:
        throw new Error(`Unknown remote workspace method: "${method}"`)
    }
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      if (!constantTimeBearerMatch(req.headers.authorization, token)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid or missing Bearer token.' })
        return
      }
      const urlPath = (req.url || '/').split('?')[0]
      if (urlPath === '/v1/health' && req.method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          workspace: rootWorkspace,
          platform: process.platform,
          hostname: hostname(),
          version,
        })
        return
      }
      if (urlPath === '/v1/rpc' && req.method === 'POST') {
        const reqAbort = new AbortController()
        res.on('close', () => {
          if (!res.writableEnded) reqAbort.abort()
        })
        try {
          const body = await readJsonBody(req)
          const method = typeof body.method === 'string' ? body.method.trim() : ''
          if (!method) {
            sendJson(res, 400, { ok: false, error: 'Missing "method" field.' })
            return
          }
          const params =
            body.params && typeof body.params === 'object' && !Array.isArray(body.params)
              ? (body.params as Record<string, unknown>)
              : {}
          const result = await dispatch(method, params, reqAbort.signal)
          sendJson(res, 200, { ok: true, result })
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
        }
        return
      }
      sendJson(res, 404, { ok: false, error: 'Not found' })
    })()
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(requestedPort, host, () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })

  const addr = server.address() as AddressInfo
  const actualPort = addr.port
  const displayHost = formatHostForUrl(host)
  const url = `http://${displayHost}:${actualPort}`
  const canonicalUri = `atrium-remote://${displayHost}:${actualPort}`
  const maskedToken = maskBearerToken(token)

  const handle: RunningRemoteDaemon = {
    host,
    port: actualPort,
    url,
    canonicalUri,
    token,
    maskedToken,
    workspace: rootWorkspace,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections?.()
        server.close(() => done())
      }),
  }

  Object.defineProperty(handle, Symbol.for('nodejs.util.inspect.custom'), {
    enumerable: false,
    value: () => ({
      host,
      port: actualPort,
      url,
      canonicalUri,
      token: maskedToken,
      workspace: rootWorkspace,
    }),
  })

  return handle
}
