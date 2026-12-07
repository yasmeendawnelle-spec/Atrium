// Local HTTP/CONNECT network policy proxy for OS-sandboxed shell commands.
// Enforces either complete proxy denial (`denyAll: true`) or domain-level allowlists
// (exact domains like `github.com` and wildcard subdomains like `*.npmjs.org`).
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect as netConnect, type AddressInfo, type Socket } from 'node:net'

export interface RunningSandboxProxy {
  port: number
  proxyUrl: string
  blockedHosts: string[]
  close: () => Promise<void>
}

/** Normalizes a domain rule from `.atrium/policy.json` (`https://api.github.com/v1` -> `api.github.com`, `*.npmjs.org`). */
export function normalizeDomainPattern(raw: string): string | null {
  let clean = raw.trim().toLowerCase()
  if (!clean) return null
  clean = clean.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  const slashIdx = clean.indexOf('/')
  if (slashIdx >= 0) clean = clean.slice(0, slashIdx)
  // Strip optional :port (non-IPv6).
  if (!clean.startsWith('[')) {
    const colonIdx = clean.lastIndexOf(':')
    if (colonIdx > 0 && /^\d+$/.test(clean.slice(colonIdx + 1))) {
      clean = clean.slice(0, colonIdx)
    }
  }
  clean = clean.replace(/\.+$/, '')
  if (!clean) return null
  if (clean.startsWith('.')) clean = `*${clean}`
  if (clean.includes('..') || /[\s"'<>\\]/.test(clean)) return null
  return clean
}

function normalizeHostname(raw: string): string {
  let host = raw.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  return host.replace(/\.+$/, '')
}

/** Tests whether `hostname` is permitted by an `allowedDomains` pattern list. */
export function matchesAllowedDomain(hostname: string, allowedDomains: readonly string[]): boolean {
  const host = normalizeHostname(hostname)
  if (!host || allowedDomains.length === 0) return false
  for (const rawPat of allowedDomains) {
    const pat = normalizeDomainPattern(rawPat)
    if (!pat) continue
    if (pat === '*') return true
    if (pat.startsWith('*.')) {
      const base = pat.slice(2)
      if (base && (host === base || host.endsWith(`.${base}`))) return true
      continue
    }
    if (host === pat) return true
  }
  return false
}

function parseConnectTarget(rawTarget: string): { host: string; port: number } | null {
  const trimmed = rawTarget.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']')
    if (close < 0) return null
    const host = trimmed.slice(1, close)
    const rest = trimmed.slice(close + 1)
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : 443
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host, port }
  }
  const colon = trimmed.lastIndexOf(':')
  if (colon <= 0) return { host: trimmed, port: 443 }
  const host = trimmed.slice(0, colon)
  const port = Number(trimmed.slice(colon + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

/** Starts a per-command loopback HTTP/CONNECT proxy that enforces `denyAll` or `allowedDomains`. */
export async function startSandboxNetworkProxy(opts: {
  allowedDomains?: readonly string[]
  denyAll?: boolean
}): Promise<RunningSandboxProxy> {
  const denyAll = Boolean(opts.denyAll)
  const normalizedAllowlist = (opts.allowedDomains ?? [])
    .map(normalizeDomainPattern)
    .filter((d): d is string => Boolean(d))

  const blockedSet = new Set<string>()
  const blockedHosts: string[] = []
  const openSockets = new Set<Socket>()

  const recordBlocked = (host: string) => {
    const clean = normalizeHostname(host) || host
    if (!blockedSet.has(clean)) {
      blockedSet.add(clean)
      if (blockedHosts.length < 32) blockedHosts.push(clean)
    }
  }

  const isAllowed = (host: string): boolean => {
    if (denyAll) return false
    return matchesAllowedDomain(host, normalizedAllowlist)
  }

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const rawUrl = req.url ?? ''
    let targetUrl: URL
    try {
      targetUrl = rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
        ? new URL(rawUrl)
        : new URL(rawUrl, `http://${req.headers.host || 'invalid.local'}`)
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Bad proxy request URL.')
      return
    }

    const host = targetUrl.hostname
    if (!isAllowed(host)) {
      recordBlocked(host)
      const reason = denyAll
        ? `Blocked by Atrium Sandbox Network Policy: network access is disabled (${host}).`
        : `Blocked by Atrium Sandbox Network Policy: "${host}" is not in allowedDomains.`
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
      res.end(reason)
      return
    }

    const headers = { ...req.headers }
    delete headers['proxy-connection']
    delete headers['proxy-authorization']

    const upstream = httpRequest(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port ? Number(targetUrl.port) : 80,
        method: req.method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.pipe(res)
      },
    )
    upstream.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(`Sandbox proxy upstream error: ${err.message}`)
      } else {
        res.destroy()
      }
    })
    req.pipe(upstream)
  })

  server.on('connection', (sock: Socket) => {
    openSockets.add(sock)
    sock.on('close', () => openSockets.delete(sock))
  })

  server.on('connect', (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    openSockets.add(clientSocket)
    clientSocket.on('close', () => openSockets.delete(clientSocket))

    const target = parseConnectTarget(req.url ?? '')
    if (!target) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }

    if (!isAllowed(target.host)) {
      recordBlocked(target.host)
      const body = denyAll
        ? `Blocked by Atrium Sandbox Network Policy: network access is disabled (${target.host}).`
        : `Blocked by Atrium Sandbox Network Policy: "${target.host}" is not in allowedDomains.`
      clientSocket.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      )
      return
    }

    const upstream = netConnect(target.port, target.host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    openSockets.add(upstream)
    upstream.on('close', () => openSockets.delete(upstream))
    upstream.on('error', () => {
      try {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      } catch {
        /* ignore */
      }
      clientSocket.destroy()
    })
    clientSocket.on('error', () => upstream.destroy())
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })

  const addr = server.address() as AddressInfo
  const port = addr.port
  const proxyUrl = `http://127.0.0.1:${port}`

  let closed = false
  return {
    port,
    proxyUrl,
    blockedHosts,
    close: async () => {
      if (closed) return
      closed = true
      for (const sock of openSockets) {
        try {
          sock.destroy()
        } catch {
          /* ignore */
        }
      }
      openSockets.clear()
      await new Promise<void>((done) => {
        server.close(() => done())
      })
    },
  }
}

/** Builds environment variables routing standard CLI/Node/Python/Git/npm/Rust toolchains through the sandbox proxy. */
export function buildSandboxProxyEnv(proxyUrl: string, denyAll: boolean): Record<string, string> {
  const noProxy = denyAll ? '' : '127.0.0.1,localhost,::1'
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    NODE_USE_ENV_PROXY: '1',
    npm_config_proxy: proxyUrl,
    npm_config_https_proxy: proxyUrl,
    GIT_HTTP_PROXY: proxyUrl,
    PIP_PROXY: proxyUrl,
    UV_HTTP_PROXY: proxyUrl,
    UV_HTTPS_PROXY: proxyUrl,
    CARGO_HTTP_PROXY: proxyUrl,
    ATRIUM_SANDBOX_NETWORK: denyAll ? 'blocked' : 'allowlist',
  }
}
