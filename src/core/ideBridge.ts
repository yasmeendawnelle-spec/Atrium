// Local loopback HTTP bridge between Atrium Core and the VS Code / Cursor Companion Extension.
// Writes ~/.atrium/ide-bridge.json (0600) for zero-config discovery, receives live active file,
// selection, and LSP diagnostics, dispatches quick IDE actions, and installs the bundled extension.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  IdeBridgeStatus,
  IdeClientSession,
  IdeDiagnosticItem,
  IdeDiagnosticSeverity,
  IdeExtensionInstallResult,
  IdeSelectionInfo,
} from '../shared/types.ts'

const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_DIAGNOSTICS_PER_CLIENT = 250
const MAX_SELECTION_CHARS = 24_000
const MAX_OPEN_TABS = 50
const STALE_CLIENT_MS = 15 * 60 * 1000

export interface IdeActionRequest {
  clientId?: string
  ideName?: string
  action: 'send_selection' | 'explain_selection' | 'fix_diagnostics' | 'focus_atrium' | 'new_chat'
  workspace?: string
  file?: string
  languageId?: string
  startLine?: number
  endLine?: number
  selectionText?: string
  diagnostics?: IdeDiagnosticItem[]
  prompt?: string
  autoSend?: boolean
}

export interface IdeActionResult {
  ok: boolean
  conversationId?: string
  autoSent?: boolean
}

function defaultDiscoveryFile(): string {
  if (process.env.ATRIUM_IDE_BRIDGE_FILE?.trim()) {
    return resolve(process.env.ATRIUM_IDE_BRIDGE_FILE.trim())
  }
  return join(homedir(), '.atrium', 'ide-bridge.json')
}

function normPathForMatch(p: string): string {
  const clean = normalize(p).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? clean.toLowerCase() : clean
}

function pathMatchesWorkspace(candidateFolder: string, targetWorkspace: string): boolean {
  const a = normPathForMatch(candidateFolder)
  const b = normPathForMatch(targetWorkspace)
  if (!a || !b) return false
  if (a === b) return true
  const relAB = relative(a, b)
  if (relAB && !relAB.startsWith('..') && !isAbsolute(relAB)) return true
  const relBA = relative(b, a)
  if (relBA && !relBA.startsWith('..') && !isAbsolute(relBA)) return true
  return false
}

function verifyBearer(header: string | undefined, expectedToken: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false
  const actual = Buffer.from(header.slice(7).trim(), 'utf8')
  const expected = Buffer.from(expectedToken, 'utf8')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let bytes = 0
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        rejectBody(new Error('Request payload too large.'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        const parsed = raw ? JSON.parse(raw) : {}
        resolveBody(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {})
      } catch (err) {
        rejectBody(err)
      }
    })
    req.on('error', rejectBody)
  })
}

function sanitizeSeverity(raw: unknown): IdeDiagnosticSeverity {
  if (raw === 'error' || raw === 'warning' || raw === 'info' || raw === 'hint') return raw
  return 'error'
}

function sanitizeDiagnostics(raw: unknown): IdeDiagnosticItem[] {
  if (!Array.isArray(raw)) return []
  const list: IdeDiagnosticItem[] = []
  for (const item of raw.slice(0, MAX_DIAGNOSTICS_PER_CLIENT)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const file = typeof rec.file === 'string' ? rec.file.trim() : ''
    const message = typeof rec.message === 'string' ? rec.message.trim().slice(0, 1000) : ''
    if (!file || !message) continue
    list.push({
      file,
      line: typeof rec.line === 'number' && Number.isFinite(rec.line) ? Math.max(1, Math.round(rec.line)) : 1,
      column: typeof rec.column === 'number' && Number.isFinite(rec.column) ? Math.max(1, Math.round(rec.column)) : 1,
      ...(typeof rec.endLine === 'number' && Number.isFinite(rec.endLine)
        ? { endLine: Math.max(1, Math.round(rec.endLine)) }
        : {}),
      ...(typeof rec.endColumn === 'number' && Number.isFinite(rec.endColumn)
        ? { endColumn: Math.max(1, Math.round(rec.endColumn)) }
        : {}),
      severity: sanitizeSeverity(rec.severity),
      message,
      ...(typeof rec.source === 'string' && rec.source.trim() ? { source: rec.source.trim().slice(0, 80) } : {}),
      ...(rec.code !== undefined && rec.code !== null ? { code: String(rec.code).slice(0, 60) } : {}),
    })
  }
  return list
}

function sanitizeSelection(raw: unknown, fallbackFile?: string): IdeSelectionInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  const text = typeof rec.text === 'string' ? rec.text.slice(0, MAX_SELECTION_CHARS) : ''
  const file = typeof rec.file === 'string' && rec.file.trim() ? rec.file.trim() : (fallbackFile ?? '')
  if (!file) return undefined
  return {
    file,
    startLine: typeof rec.startLine === 'number' ? Math.max(1, Math.round(rec.startLine)) : 1,
    startColumn: typeof rec.startColumn === 'number' ? Math.max(1, Math.round(rec.startColumn)) : 1,
    endLine: typeof rec.endLine === 'number' ? Math.max(1, Math.round(rec.endLine)) : 1,
    endColumn: typeof rec.endColumn === 'number' ? Math.max(1, Math.round(rec.endColumn)) : 1,
    text,
  }
}

function sessionFingerprint(s: IdeClientSession): string {
  return JSON.stringify({
    ide: s.ideName,
    ws: s.workspaceFolders,
    file: s.activeFile ?? '',
    sel: s.selection
      ? `${s.selection.file}:${s.selection.startLine}:${s.selection.startColumn}-${s.selection.endLine}:${s.selection.endColumn}:${s.selection.text.length}`
      : '',
    diagCount: s.diagnostics.length,
    diagTop: s.diagnostics.slice(0, 5).map((d) => `${d.severity}:${d.file}:${d.line}:${d.message}`),
  })
}

export function formatIdeActionPrompt(req: IdeActionRequest): string {
  if (req.prompt && req.prompt.trim()) return req.prompt.trim()
  const fileLabel = req.file ? req.file.replace(/\\/g, '/') : 'current file'
  const lineRange =
    req.startLine && req.endLine && req.endLine !== req.startLine
      ? `L${req.startLine}-L${req.endLine}`
      : req.startLine
        ? `L${req.startLine}`
        : ''
  const loc = lineRange ? `${fileLabel}:${lineRange}` : fileLabel
  const lang = req.languageId || ''

  if (req.action === 'fix_diagnostics') {
    const diags = sanitizeDiagnostics(req.diagnostics)
    const diagLines = diags
      .slice(0, 25)
      .map(
        (d) =>
          `- [${d.severity.toUpperCase()}] ${d.file.replace(/\\/g, '/')}:${d.line}:${d.column}${d.source ? ` (${d.source}${d.code ? ` ${d.code}` : ''})` : ''}: ${d.message}`,
      )
      .join('\n')
    return [
      `Please inspect and fix the following IDE / LSP diagnostics in \`${fileLabel}\`:`,
      '',
      diagLines || '(Check diagnostics in the file)',
      ...(req.selectionText?.trim()
        ? ['', `Relevant code (${loc}):`, `\`\`\`${lang}`, req.selectionText.trim(), '```']
        : []),
    ].join('\n')
  }

  if (req.action === 'explain_selection') {
    return [
      `Please explain how this code from \`${loc}\` works:`,
      '',
      `\`\`\`${lang}`,
      (req.selectionText ?? '').trim(),
      '```',
    ].join('\n')
  }

  if (req.action === 'send_selection') {
    if (req.selectionText?.trim()) {
      return [
        `Context from \`${loc}\`:`,
        `\`\`\`${lang}`,
        req.selectionText.trim(),
        '```',
      ].join('\n')
    }
    return `Focus file: \`${loc}\``
  }

  return ''
}

export class IdeBridgeManager {
  private readonly discoveryFile: string
  private readonly token: string
  private readonly getAutoInclude: () => boolean
  private readonly setAutoIncludePref: (enabled: boolean) => Promise<void>
  private readonly getDefaultWorkspace: () => string | undefined
  private readonly onChange?: (status: IdeBridgeStatus) => void
  private readonly onAction?: (req: IdeActionRequest, formattedPrompt: string) => Promise<IdeActionResult>

  private server: Server | null = null
  private port: number | undefined
  private readonly clients = new Map<string, IdeClientSession>()

  constructor(opts: {
    discoveryFile?: string
    getAutoInclude: () => boolean
    setAutoInclude: (enabled: boolean) => Promise<void>
    getDefaultWorkspace: () => string | undefined
    onChange?: (status: IdeBridgeStatus) => void
    onAction?: (req: IdeActionRequest, formattedPrompt: string) => Promise<IdeActionResult>
  }) {
    this.discoveryFile = opts.discoveryFile ?? defaultDiscoveryFile()
    this.token = randomBytes(24).toString('hex')
    this.getAutoInclude = opts.getAutoInclude
    this.setAutoIncludePref = opts.setAutoInclude
    this.getDefaultWorkspace = opts.getDefaultWorkspace
    this.onChange = opts.onChange
    this.onAction = opts.onAction
  }

  getAuthToken(): string {
    return this.token
  }

  private pruneStaleClients(): void {
    const cutoff = Date.now() - STALE_CLIENT_MS
    for (const [id, client] of this.clients.entries()) {
      if (client.updatedAt < cutoff) this.clients.delete(id)
    }
  }

  getStatus(): IdeBridgeStatus {
    this.pruneStaleClients()
    const clients = [...this.clients.values()].sort((a, b) => b.updatedAt - a.updatedAt)
    return {
      running: Boolean(this.server && this.port),
      ...(this.port ? { port: this.port } : {}),
      discoveryFile: this.discoveryFile,
      autoIncludeContext: this.getAutoInclude(),
      clients,
    }
  }

  async setAutoInclude(enabled: boolean): Promise<IdeBridgeStatus> {
    await this.setAutoIncludePref(Boolean(enabled))
    const status = this.getStatus()
    this.onChange?.(status)
    return status
  }

  clientForWorkspace(workspace?: string): IdeClientSession | null {
    this.pruneStaleClients()
    const list = [...this.clients.values()].sort((a, b) => b.updatedAt - a.updatedAt)
    if (list.length === 0) return null
    if (!workspace) return list[0]!
    const matched = list.find((c) => c.workspaceFolders.some((folder) => pathMatchesWorkspace(folder, workspace)))
    return matched ?? null
  }

  formatLiveContextPrompt(workspace?: string): string {
    const client = this.clientForWorkspace(workspace) ?? (!workspace ? this.getStatus().clients[0] : null)
    if (!client) return ''
    const lines: string[] = [`<ide_live_context ide="${client.ideName}">`]
    if (client.activeFile) {
      const cursorNote = client.cursor ? ` (cursor L${client.cursor.line}:${client.cursor.column})` : ''
      lines.push(`Active file: ${client.activeFile}${cursorNote}`)
    }
    if (client.selection && client.selection.text.trim()) {
      lines.push(
        `Selected code (${client.selection.file}:L${client.selection.startLine}-L${client.selection.endLine}):`,
        '```',
        client.selection.text.trim().slice(0, 6000),
        '```',
      )
    }
    const importantDiags = client.diagnostics
      .filter((d) => d.severity === 'error' || d.severity === 'warning')
      .slice(0, 15)
    if (importantDiags.length > 0) {
      lines.push('Live LSP Diagnostics:')
      for (const d of importantDiags) {
        lines.push(
          `- [${d.severity.toUpperCase()}] ${d.file}:${d.line}:${d.column}${d.source ? ` (${d.source}${d.code ? ` ${d.code}` : ''})` : ''}: ${d.message}`,
        )
      }
    }
    lines.push('</ide_live_context>')
    return lines.length > 2 ? lines.join('\n') : ''
  }

  async start(): Promise<IdeBridgeStatus> {
    if (this.server) return this.getStatus()
    const srv = createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    await new Promise<void>((resolveListen, rejectListen) => {
      srv.once('error', rejectListen)
      srv.listen(0, '127.0.0.1', () => {
        srv.removeListener('error', rejectListen)
        resolveListen()
      })
    })
    const addr = srv.address()
    this.port = typeof addr === 'object' && addr ? addr.port : undefined
    this.server = srv

    if (this.port) {
      await mkdir(dirname(this.discoveryFile), { recursive: true })
      const payload = {
        port: this.port,
        token: this.token,
        pid: process.pid,
        updatedAt: Date.now(),
      }
      await writeFile(this.discoveryFile, JSON.stringify(payload, null, 2), { mode: 0o600 })
      if (process.platform !== 'win32') {
        await chmod(this.discoveryFile, 0o600).catch(() => undefined)
      }
    }
    const status = this.getStatus()
    this.onChange?.(status)
    return status
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(body))
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!verifyBearer(req.headers.authorization, this.token)) {
      this.sendJson(res, 401, { ok: false, error: 'Unauthorized IDE bridge token.' })
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')

    if (req.method === 'GET' && url.pathname === '/v1/ide/health') {
      this.sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        workspace: this.getDefaultWorkspace() ?? null,
        clientsCount: this.clients.size,
      })
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/ide/sync') {
      try {
        const body = await readJsonBody(req)
        const clientId =
          typeof body.clientId === 'string' && body.clientId.trim()
            ? body.clientId.trim().slice(0, 100)
            : 'vscode-default'
        const prev = this.clients.get(clientId)
        const now = Date.now()
        const activeFile = typeof body.activeFile === 'string' && body.activeFile.trim() ? body.activeFile.trim() : undefined
        const workspaceFolders = Array.isArray(body.workspaceFolders)
          ? body.workspaceFolders.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).slice(0, 16)
          : (prev?.workspaceFolders ?? [])
        const openTabs = Array.isArray(body.openTabs)
          ? body.openTabs.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).slice(0, MAX_OPEN_TABS)
          : (prev?.openTabs ?? [])
        const cursorRaw = body.cursor && typeof body.cursor === 'object' ? (body.cursor as Record<string, unknown>) : null
        const cursor =
          cursorRaw && typeof cursorRaw.line === 'number'
            ? {
                line: Math.max(1, Math.round(cursorRaw.line)),
                column: typeof cursorRaw.column === 'number' ? Math.max(1, Math.round(cursorRaw.column)) : 1,
              }
            : undefined

        const session: IdeClientSession = {
          clientId,
          ideName: typeof body.ideName === 'string' && body.ideName.trim() ? body.ideName.trim().slice(0, 40) : 'VS Code',
          ...(typeof body.ideVersion === 'string' && body.ideVersion.trim()
            ? { ideVersion: body.ideVersion.trim().slice(0, 32) }
            : {}),
          workspaceFolders,
          ...(activeFile ? { activeFile } : {}),
          ...(typeof body.languageId === 'string' && body.languageId.trim()
            ? { languageId: body.languageId.trim().slice(0, 40) }
            : {}),
          ...(cursor ? { cursor } : {}),
          selection: sanitizeSelection(body.selection, activeFile),
          openTabs,
          diagnostics: body.diagnostics !== undefined ? sanitizeDiagnostics(body.diagnostics) : (prev?.diagnostics ?? []),
          connectedAt: prev?.connectedAt ?? now,
          updatedAt: now,
        }
        const prevSig = prev ? sessionFingerprint(prev) : ''
        const nextSig = sessionFingerprint(session)
        this.clients.set(clientId, session)
        const status = this.getStatus()
        if (prevSig !== nextSig) {
          this.onChange?.(status)
        }
        this.sendJson(res, 200, { ok: true, clientsCount: status.clients.length })
      } catch (err) {
        this.sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/ide/disconnect') {
      try {
        const body = await readJsonBody(req)
        const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : ''
        if (clientId) this.clients.delete(clientId)
        const status = this.getStatus()
        this.onChange?.(status)
        this.sendJson(res, 200, { ok: true })
      } catch (err) {
        this.sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/ide/action') {
      try {
        const body = await readJsonBody(req)
        const rawAction = body.action
        const action: IdeActionRequest['action'] =
          rawAction === 'send_selection' ||
          rawAction === 'explain_selection' ||
          rawAction === 'fix_diagnostics' ||
          rawAction === 'new_chat'
            ? rawAction
            : 'focus_atrium'
        const actionReq: IdeActionRequest = {
          clientId: typeof body.clientId === 'string' ? body.clientId : undefined,
          ideName: typeof body.ideName === 'string' ? body.ideName : undefined,
          action,
          workspace: typeof body.workspace === 'string' && body.workspace.trim() ? body.workspace.trim() : undefined,
          file: typeof body.file === 'string' && body.file.trim() ? body.file.trim() : undefined,
          languageId: typeof body.languageId === 'string' ? body.languageId : undefined,
          startLine: typeof body.startLine === 'number' ? body.startLine : undefined,
          endLine: typeof body.endLine === 'number' ? body.endLine : undefined,
          selectionText: typeof body.selectionText === 'string' ? body.selectionText.slice(0, MAX_SELECTION_CHARS) : undefined,
          diagnostics: sanitizeDiagnostics(body.diagnostics),
          prompt: typeof body.prompt === 'string' ? body.prompt.slice(0, MAX_SELECTION_CHARS) : undefined,
          autoSend: Boolean(body.autoSend),
        }
        const formatted = formatIdeActionPrompt(actionReq)
        const outcome = this.onAction ? await this.onAction(actionReq, formatted) : { ok: true }
        this.sendJson(res, 200, outcome)
      } catch (err) {
        this.sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) })
      }
      return
    }

    this.sendJson(res, 404, { ok: false, error: 'Unknown IDE bridge endpoint.' })
  }

  async shutdown(): Promise<void> {
    const srv = this.server
    this.server = null
    this.port = undefined
    if (srv) {
      await new Promise<void>((r) => srv.close(() => r()))
    }
    try {
      const raw = JSON.parse(await readFile(this.discoveryFile, 'utf8')) as { token?: string }
      if (raw?.token === this.token) {
        await rm(this.discoveryFile, { force: true })
      }
    } catch {
      /* already removed or owned by another session */
    }
  }
}

function resolveBundledVscodeExtensionDir(): string {
  const here = (() => {
    try {
      return dirname(fileURLToPath(import.meta.url))
    } catch {
      return __dirname
    }
  })()
  const candidates = [
    join(here, '../../extensions/vscode-atrium'),
    join(here, '../extensions/vscode-atrium'),
    ...(process.resourcesPath ? [join(process.resourcesPath, 'extensions/vscode-atrium')] : []),
    resolve(process.cwd(), 'extensions/vscode-atrium'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'package.json'))) return dir
  }
  return candidates[0]!
}

export async function installIdeCompanionExtension(opts?: {
  targetHomes?: Array<{ name: string; extensionsRoot: string }>
}): Promise<IdeExtensionInstallResult> {
  const extensionDir = resolveBundledVscodeExtensionDir()
  const pkgPath = join(extensionDir, 'package.json')
  if (!existsSync(pkgPath)) {
    return {
      installedTargets: [],
      extensionDir,
      errors: [`Bundled extension manifest not found at ${pkgPath}`],
    }
  }

  const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as {
    publisher?: string
    name?: string
    version?: string
  }
  const publisher = pkg.publisher || 'atrium'
  const name = pkg.name || 'atrium-vscode'
  const version = pkg.version || '1.0.2'
  const folderName = `${publisher}.${name}-${version}`

  const home = homedir()
  const defaultTargets = [
    { name: 'VS Code', root: join(home, '.vscode'), extensionsRoot: join(home, '.vscode', 'extensions') },
    { name: 'Cursor', root: join(home, '.cursor'), extensionsRoot: join(home, '.cursor', 'extensions') },
    {
      name: 'Antigravity',
      root: join(home, '.antigravity-ide'),
      extensionsRoot: join(home, '.antigravity-ide', 'extensions'),
    },
    { name: 'Kiro', root: join(home, '.kiro'), extensionsRoot: join(home, '.kiro', 'extensions') },
    { name: 'Windsurf', root: join(home, '.windsurf'), extensionsRoot: join(home, '.windsurf', 'extensions') },
    { name: 'Trae', root: join(home, '.trae'), extensionsRoot: join(home, '.trae', 'extensions') },
    {
      name: 'VS Code Insiders',
      root: join(home, '.vscode-insiders'),
      extensionsRoot: join(home, '.vscode-insiders', 'extensions'),
    },
  ]

  const targetsToInstall = opts?.targetHomes
    ? opts.targetHomes.map((t) => ({ name: t.name, root: dirname(t.extensionsRoot), extensionsRoot: t.extensionsRoot }))
    : defaultTargets.filter((t) => existsSync(t.root) || existsSync(t.extensionsRoot))

  // If no IDE dot-folder exists yet, install into ~/.vscode/extensions so VS Code picks it up on launch
  if (targetsToInstall.length === 0) {
    targetsToInstall.push(defaultTargets[0]!)
  }

  const installedTargets: string[] = []
  const errors: string[] = []

  for (const target of targetsToInstall) {
    try {
      await mkdir(target.extensionsRoot, { recursive: true })
      const destDir = join(target.extensionsRoot, folderName)
      await rm(destDir, { recursive: true, force: true }).catch(() => undefined)
      await cp(extensionDir, destDir, {
        recursive: true,
        filter: (src) => !src.includes('node_modules'),
      })

      // Also upsert into extensions.json registry using canonical VS Code URI path format
      const registryPath = join(target.extensionsRoot, 'extensions.json')
      if (existsSync(registryPath)) {
        try {
          const rawReg = JSON.parse(await readFile(registryPath, 'utf8'))
          if (Array.isArray(rawReg)) {
            const extId = `${publisher}.${name}`.toLowerCase()
            const filtered = rawReg.filter(
              (entry: { identifier?: { id?: string } }) => entry?.identifier?.id?.toLowerCase() !== extId,
            )
            const posixPath = destDir
              .replace(/\\/g, '/')
              .replace(/^([A-Za-z]):/, (_m, drive: string) => `/${drive.toLowerCase()}:`)
            filtered.push({
              identifier: { id: extId },
              version,
              location: {
                $mid: 1,
                path: posixPath.startsWith('/') ? posixPath : `/${posixPath}`,
                scheme: 'file',
              },
              relativeLocation: folderName,
              metadata: {
                installedTimestamp: Date.now(),
                pinned: false,
                source: 'vsix',
                targetPlatform: 'universal',
                updated: false,
                private: false,
                isPreReleaseVersion: false,
                hasPreReleaseVersion: false,
              },
            })
            await writeFile(registryPath, JSON.stringify(filtered, null, 2), 'utf8')
          }
        } catch {
          /* ignore malformed user extensions.json */
        }
      }
      installedTargets.push(target.name)
    } catch (err) {
      errors.push(`${target.name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return { installedTargets, extensionDir, errors }
}
