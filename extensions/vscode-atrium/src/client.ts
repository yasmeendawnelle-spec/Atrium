// Zero-dependency HTTP client used by the Atrium IDE Companion Extension.
// Discovers ~/.atrium/ide-bridge.json with mtime caching + live PID check so closed
// ports on Windows never trigger 2-second TCP SYN loopback stalls, and reuses keep-alive sockets.
import { randomBytes } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface BridgeDiscoveryInfo {
  port: number
  token: string
  pid?: number
}

export interface CompanionDiagnosticPayload {
  file: string
  line: number
  column: number
  endLine?: number
  endColumn?: number
  severity: 'error' | 'warning' | 'info' | 'hint'
  message: string
  source?: string
  code?: string
}

export interface CompanionSyncPayload {
  clientId: string
  ideName: string
  ideVersion?: string
  workspaceFolders: string[]
  activeFile?: string
  languageId?: string
  cursor?: { line: number; column: number }
  selection?: {
    file: string
    startLine: number
    startColumn: number
    endLine: number
    endColumn: number
    text: string
  }
  openTabs: string[]
  diagnostics: CompanionDiagnosticPayload[]
}

export interface CompanionActionPayload {
  clientId: string
  ideName: string
  action: 'send_selection' | 'explain_selection' | 'fix_diagnostics' | 'focus_atrium' | 'new_chat'
  workspace?: string
  file?: string
  languageId?: string
  startLine?: number
  endLine?: number
  selectionText?: string
  diagnostics?: CompanionDiagnosticPayload[]
  prompt?: string
  autoSend?: boolean
}

function isProcessAlive(pid: number | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    // EPERM means the process exists under another privilege level; ESRCH means dead.
    return code === 'EPERM'
  }
}

export class AtriumCompanionClient {
  readonly clientId: string
  private readonly discoveryFile: string
  private readonly agent = new HttpAgent({ keepAlive: true, maxSockets: 2, keepAliveMsecs: 15_000 })
  private cachedMtimeMs = -1
  private cachedInfo: BridgeDiscoveryInfo | null = null
  private deadPortBackoffUntil = 0
  private deadPortNumber = 0

  constructor(opts?: { discoveryFile?: string; clientId?: string }) {
    this.clientId = opts?.clientId ?? `ide_${randomBytes(6).toString('hex')}`
    this.discoveryFile =
      opts?.discoveryFile ??
      process.env.ATRIUM_IDE_BRIDGE_FILE?.trim() ??
      join(homedir(), '.atrium', 'ide-bridge.json')
  }

  async readDiscovery(): Promise<BridgeDiscoveryInfo | null> {
    try {
      const st = await stat(this.discoveryFile)
      if (st.mtimeMs === this.cachedMtimeMs && this.cachedInfo) {
        if (!isProcessAlive(this.cachedInfo.pid)) {
          this.cachedInfo = null
          return null
        }
        if (this.cachedInfo.port === this.deadPortNumber && Date.now() < this.deadPortBackoffUntil) {
          return null
        }
        return this.cachedInfo
      }
      const raw = JSON.parse(await readFile(this.discoveryFile, 'utf8')) as {
        port?: unknown
        token?: unknown
        pid?: unknown
      }
      if (typeof raw?.port === 'number' && raw.port > 0 && typeof raw?.token === 'string' && raw.token) {
        const pid = typeof raw.pid === 'number' ? raw.pid : undefined
        if (!isProcessAlive(pid)) {
          this.cachedMtimeMs = st.mtimeMs
          this.cachedInfo = null
          return null
        }
        const info: BridgeDiscoveryInfo = {
          port: raw.port,
          token: raw.token,
          ...(pid !== undefined ? { pid } : {}),
        }
        this.cachedMtimeMs = st.mtimeMs
        this.cachedInfo = info
        if (this.deadPortNumber !== info.port) {
          this.deadPortNumber = 0
          this.deadPortBackoffUntil = 0
        }
        return info
      }
      return null
    } catch {
      this.cachedMtimeMs = -1
      this.cachedInfo = null
      return null
    }
  }

  private postJson<T>(
    info: BridgeDiscoveryInfo,
    pathname: string,
    body: unknown,
    method: 'GET' | 'POST' = 'POST',
  ): Promise<T> {
    return new Promise((resolveReq, rejectReq) => {
      const payload = method === 'POST' ? Buffer.from(JSON.stringify(body ?? {}), 'utf8') : undefined
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: info.port,
          path: pathname,
          method,
          agent: this.agent,
          headers: {
            Authorization: `Bearer ${info.token}`,
            ...(payload
              ? {
                  'Content-Type': 'application/json',
                  'Content-Length': String(payload.byteLength),
                }
              : {}),
          },
          timeout: 1500,
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8')
            if ((res.statusCode ?? 500) >= 400) {
              if (res.statusCode === 401) {
                this.cachedMtimeMs = -1
                this.cachedInfo = null
              }
              rejectReq(new Error(`Atrium bridge HTTP ${res.statusCode}: ${raw}`))
              return
            }
            try {
              resolveReq((raw ? JSON.parse(raw) : {}) as T)
            } catch (err) {
              rejectReq(err)
            }
          })
        },
      )
      req.on('timeout', () => {
        this.deadPortNumber = info.port
        this.deadPortBackoffUntil = Date.now() + 8_000
        req.destroy(new Error('Atrium bridge request timed out'))
      })
      req.on('error', (err) => {
        this.deadPortNumber = info.port
        this.deadPortBackoffUntil = Date.now() + 8_000
        rejectReq(err)
      })
      if (payload) req.write(payload)
      req.end()
    })
  }

  async ping(): Promise<boolean> {
    const info = await this.readDiscovery()
    if (!info) return false
    try {
      const res = await this.postJson<{ ok?: boolean }>(info, '/v1/ide/health', null, 'GET')
      return Boolean(res?.ok)
    } catch {
      return false
    }
  }

  async sync(payload: Omit<CompanionSyncPayload, 'clientId'>): Promise<boolean> {
    const info = await this.readDiscovery()
    if (!info) return false
    try {
      const res = await this.postJson<{ ok?: boolean }>(info, '/v1/ide/sync', {
        ...payload,
        clientId: this.clientId,
      })
      return Boolean(res?.ok)
    } catch {
      return false
    }
  }

  async sendAction(
    payload: Omit<CompanionActionPayload, 'clientId'>,
  ): Promise<{ ok: boolean; conversationId?: string; autoSent?: boolean }> {
    // Force fresh stat check on explicit user command
    this.deadPortBackoffUntil = 0
    this.cachedMtimeMs = -1
    const info = await this.readDiscovery()
    if (!info) {
      throw new Error('Atrium Desktop is not running. Launch Atrium first to connect.')
    }
    return this.postJson(info, '/v1/ide/action', {
      ...payload,
      clientId: this.clientId,
    })
  }

  async disconnect(): Promise<void> {
    const info = await this.readDiscovery()
    if (info) {
      await this.postJson(info, '/v1/ide/disconnect', { clientId: this.clientId }).catch(() => undefined)
    }
    this.agent.destroy()
  }
}
