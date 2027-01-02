/**
 * Pure HTTP download/Range/proxy/chunk-streaming helpers for the Atrium update feed Worker.
 * Kept runtime-agnostic (Web Fetch API + Web Streams) so Node tests verify the exact same logic.
 */

const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/
const MULTIPART_BOUNDARY = 'atrium-range-boundary-7f9e3c'
const CHANNEL_PATH_RE = /^\/(win|linux|mac|latest)\/(.+)$/
const INDEX_PATHS = new Set([
  '/',
  '/healthz',
  '/win',
  '/win/',
  '/linux',
  '/linux/',
  '/mac',
  '/mac/',
  '/latest',
  '/latest/',
])
const VERSIONED_ASSET_RE =
  /(?:^|[-_])(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)??)(?=\.(?:exe|dmg|zip|AppImage|deb|blockmap|yml|yaml)(?:\.blockmap)?$|-mac-|-linux-|-win-)/
const LATEST_MANIFEST_RE = /^latest(?:-[a-z0-9-]+)?\.ya?ml$/i
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
const RELEASES_CACHE_TTL_MS = 120_000
const RELEASES_STALE_TTL_S = 7 * 24 * 60 * 60
const CHANNELS = ['/win', '/linux', '/mac', '/latest']
const WORKER_USER_AGENT = 'atrium-updates-worker/2.0'
const encoder = new TextEncoder()

function parseSemver(raw) {
  if (typeof raw !== 'string') return null
  const core = raw.trim().replace(/^v/i, '').split('+')[0]
  const match = SEMVER_RE.exec(core)
  if (!match) return null
  return {
    normalized: core,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.') : [],
  }
}

/**
 * Compare two SemVer strings (with optional leading `v`).
 * Returns `1` if `a > b`, `-1` if `a < b`, `0` if equal.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa && !pb) return 0
  if (!pa) return -1
  if (!pb) return 1

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1

  if (pa.pre.length === 0 && pb.pre.length === 0) return 0
  if (pa.pre.length === 0) return 1
  if (pb.pre.length === 0) return -1

  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i += 1) {
    const ia = pa.pre[i]
    const ib = pb.pre[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    const na = /^\d+$/.test(ia)
    const nb = /^\d+$/.test(ib)
    if (na && nb) {
      const diff = Number(ia) - Number(ib)
      if (diff !== 0) return diff > 0 ? 1 : -1
    } else if (na !== nb) {
      return na ? -1 : 1
    } else if (ia !== ib) {
      return ia > ib ? 1 : -1
    }
  }
  return 0
}

function isLatestManifestFilename(filename) {
  return LATEST_MANIFEST_RE.test(filename)
}

/**
 * Inject GitHub Release markdown notes into an electron-builder YAML manifest when
 * `releaseNotes:` is absent so the desktop updater dialog displays real changelogs.
 */
export function injectReleaseNotesIntoYaml(ymlText, releaseBody) {
  if (typeof ymlText !== 'string' || !ymlText) return ymlText
  if (/^\s*releaseNotes\s*:/m.test(ymlText)) return ymlText
  if (typeof releaseBody !== 'string' || !releaseBody.trim()) return ymlText

  let cleaned = releaseBody.replace(/\r\n/g, '\n').replace(/<!--[\s\S]*?-->/g, '').trim()
  if (!cleaned) return ymlText

  const lines = cleaned.split('\n')
  if (lines.length > 40) {
    cleaned = `${lines.slice(0, 40).join('\n').trimEnd()}\n...`
  }
  if (cleaned.length > 2000) {
    cleaned = `${cleaned.slice(0, 1997).trimEnd()}...`
  }

  const base = ymlText.endsWith('\n') ? ymlText : `${ymlText}\n`
  const blockLines = cleaned.split('\n').map((line) => (line.length > 0 ? `  ${line}` : ''))
  return `${base}releaseNotes: |\n${blockLines.join('\n')}\n`
}

export function sanitizeAssetName(raw) {
  if (typeof raw !== 'string') return null
  let decoded
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return null
  }
  if (!SAFE_NAME_RE.test(decoded) || decoded.includes('..')) return null
  return decoded
}

/**
 * Extract the release tag (`vX.Y.Z`) from a versioned installer/blockmap filename,
 * or return `null` for unversioned manifests such as `latest.yml`.
 */
export function extractReleaseTagFromFilename(filename) {
  if (typeof filename !== 'string' || !filename) return null
  const match = VERSIONED_ASSET_RE.exec(filename)
  if (!match?.[1]) return null
  return `v${match[1]}`
}

/**
 * Build candidate GitHub Release download URLs for an asset name.
 * Versioned artifacts try their exact tag first so historical `.blockmap` files resolve
 * even after newer releases ship, then fall back to `releases/latest/download`.
 */
export function buildGitHubAssetUrls(repo, filename) {
  const cleanRepo = String(repo).trim().replace(/^\/+|\/+$/g, '')
  const encoded = encodeURIComponent(filename)
  const tag = extractReleaseTagFromFilename(filename)
  if (tag) {
    return [
      `https://github.com/${cleanRepo}/releases/download/${encodeURIComponent(tag)}/${encoded}`,
      `https://github.com/${cleanRepo}/releases/latest/download/${encoded}`,
    ]
  }
  return [`https://github.com/${cleanRepo}/releases/latest/download/${encoded}`]
}

/**
 * Parse an HTTP `Range: bytes=...` header per RFC 9110.
 * Returns:
 * - `{ kind: 'none' }` when absent or non-bytes (ignore header -> 200 full body)
 * - `{ kind: 'unsatisfiable' }` when syntactically invalid bytes spec or outside `[0, size - 1]` -> 416
 * - `{ kind: 'ranges', ranges: Array<{ start: number, end: number }> }`
 */
export function parseRangeHeader(headerValue, totalSize) {
  if (!headerValue) return { kind: 'none' }
  if (!Number.isFinite(totalSize) || totalSize <= 0) {
    return { kind: 'unsatisfiable' }
  }
  const trimmed = headerValue.trim()
  if (!/^bytes=/i.test(trimmed)) return { kind: 'none' }
  const specList = trimmed.slice(6).split(',')
  const ranges = []
  for (const partRaw of specList) {
    const part = partRaw.trim()
    if (!part) return { kind: 'unsatisfiable' }
    const match = /^(\d*)-(\d*)$/.exec(part)
    if (!match) return { kind: 'unsatisfiable' }
    const [, startStr, endStr] = match
    if (!startStr && !endStr) return { kind: 'unsatisfiable' }
    if (!startStr) {
      // Suffix byte-range: last N bytes
      const suffix = Number(endStr)
      if (!Number.isFinite(suffix) || suffix <= 0) return { kind: 'unsatisfiable' }
      const start = Math.max(0, totalSize - suffix)
      ranges.push({ start, end: totalSize - 1 })
    } else if (!endStr) {
      const start = Number(startStr)
      if (!Number.isFinite(start) || start >= totalSize) return { kind: 'unsatisfiable' }
      ranges.push({ start, end: totalSize - 1 })
    } else {
      const start = Number(startStr)
      const end = Number(endStr)
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= totalSize) {
        return { kind: 'unsatisfiable' }
      }
      ranges.push({ start, end: Math.min(end, totalSize - 1) })
    }
  }
  if (ranges.length === 0) return { kind: 'unsatisfiable' }
  return { kind: 'ranges', ranges }
}

function isImmutableManifestOrDoc(name) {
  return name.endsWith('.yml') || name.endsWith('.yaml') || name.endsWith('.json')
}

function resolveContentType(name, fallbackType) {
  if (name.endsWith('.yml') || name.endsWith('.yaml')) return 'text/yaml; charset=utf-8'
  if (name.endsWith('.json')) return 'application/json; charset=utf-8'
  return fallbackType || 'application/octet-stream'
}

function stripOptionalYamlQuotes(raw) {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseLatestManifestSummary(ymlText) {
  const versionMatch = /^\s*version:\s*(.+?)\s*$/m.exec(ymlText)
  const dateMatch = /^\s*releaseDate:\s*(.+?)\s*$/m.exec(ymlText)
  const latest = versionMatch?.[1] ? stripOptionalYamlQuotes(versionMatch[1]) : null
  const updatedAt = dateMatch?.[1] ? stripOptionalYamlQuotes(dateMatch[1]) : null
  return { latest, updatedAt }
}

function baseHeadersFor(name, meta, source) {
  const headers = new Headers()
  headers.set('Content-Type', resolveContentType(name, meta.contentType))
  headers.set('Accept-Ranges', 'bytes')
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set(
    'Cache-Control',
    isImmutableManifestOrDoc(name) ? 'no-store, no-cache, must-revalidate' : 'public, max-age=31536000, immutable',
  )
  if (source) {
    headers.set('X-Atrium-Source', source)
  }
  if (meta.sha512) {
    headers.set('ETag', `"${meta.sha512}"`)
  }
  return headers
}

function resolveKvPlatform(channel, filename) {
  if (channel === 'win' || channel === 'linux' || channel === 'mac') return channel
  const lower = String(filename || '').toLowerCase()
  if (lower.includes('linux') || lower.endsWith('.appimage') || lower.endsWith('.deb')) return 'linux'
  if (lower.includes('mac') || lower.endsWith('.dmg') || lower.endsWith('.zip')) return 'mac'
  return 'win'
}

/**
 * Create a ReadableStream yielding `[start..end]` (inclusive) from either an inline blob stream
 * or sequential fixed-size chunk streams.
 */
export function createByteRangeStream(meta, filename, start, end, store, platform = 'win') {
  const chunkSize = meta.kind === 'chunked' ? meta.chunkSize : meta.size
  const firstChunk = Math.floor(start / chunkSize)
  const lastChunk = Math.floor(end / chunkSize)
  let currentChunk = firstChunk
  let reader = null
  let chunkBaseOffset = 0
  let chunkPos = 0

  async function openNextChunk() {
    if (reader) {
      try {
        await reader.cancel()
      } catch {
        // ignore cancel errors
      }
      reader = null
    }
    if (currentChunk > lastChunk) return false
    const key = meta.kind === 'chunked' ? `chunk:${platform}:${filename}:${currentChunk}` : `blob:${platform}:${filename}`
    const stream = await store.getStream(key)
    if (!stream) {
      throw new Error(`Missing release object key: ${key}`)
    }
    chunkBaseOffset = meta.kind === 'chunked' ? currentChunk * chunkSize : 0
    chunkPos = chunkBaseOffset
    currentChunk += 1
    reader = stream.getReader()
    return true
  }

  return new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          if (!reader) {
            const opened = await openNextChunk()
            if (!opened) {
              controller.close()
              return
            }
          }
          const { done, value } = await reader.read()
          if (done) {
            reader = null
            continue
          }
          const buf = value instanceof Uint8Array ? value : new Uint8Array(value)
          const bufStart = chunkPos
          const bufEnd = bufStart + buf.byteLength - 1
          chunkPos += buf.byteLength

          if (bufEnd < start) {
            continue
          }
          if (bufStart > end) {
            await reader.cancel().catch(() => undefined)
            reader = null
            controller.close()
            return
          }
          const sliceStart = Math.max(0, start - bufStart)
          const sliceEnd = Math.min(buf.byteLength, end - bufStart + 1)
          if (sliceEnd > sliceStart) {
            controller.enqueue(buf.subarray(sliceStart, sliceEnd))
            if (bufEnd >= end) {
              await reader.cancel().catch(() => undefined)
              reader = null
              controller.close()
              return
            }
            return
          }
        }
      } catch (err) {
        controller.error(err)
      }
    },
    async cancel() {
      if (reader) {
        await reader.cancel().catch(() => undefined)
        reader = null
      }
    },
  })
}

/**
 * Stream RFC-compliant `multipart/byteranges` response body for multiple byte ranges,
 * reusing the most recently loaded chunk buffer so differential updates only fetch touched chunks once.
 */
function createMultipartRangeResponse(meta, filename, ranges, store, headers, platform = 'win') {
  const boundary = MULTIPART_BOUNDARY
  const partHeaders = ranges.map((r, idx) => {
    const prefix = idx === 0 ? `--${boundary}\r\n` : `\r\n--${boundary}\r\n`
    return encoder.encode(
      `${prefix}Content-Type: ${meta.contentType || 'application/octet-stream'}\r\nContent-Range: bytes ${r.start}-${r.end}/${meta.size}\r\n\r\n`,
    )
  })
  const closing = encoder.encode(`\r\n--${boundary}--\r\n`)

  let totalLength = closing.byteLength
  for (let i = 0; i < ranges.length; i += 1) {
    totalLength += partHeaders[i].byteLength + (ranges[i].end - ranges[i].start + 1)
  }

  headers.set('Content-Type', `multipart/byteranges; boundary=${boundary}`)
  headers.set('Content-Length', String(totalLength))

  const chunkSize = meta.kind === 'chunked' ? meta.chunkSize : meta.size
  let partIdx = 0
  let phase = 'header' // 'header' | 'data' | 'done'
  let offsetInRange = 0
  let cachedChunkIdx = -1
  let cachedChunkBytes = null

  async function getChunkBytes(chunkIdx) {
    if (chunkIdx === cachedChunkIdx && cachedChunkBytes) return cachedChunkBytes
    const key = meta.kind === 'chunked' ? `chunk:${platform}:${filename}:${chunkIdx}` : `blob:${platform}:${filename}`
    const ab = await store.getArrayBuffer(key)
    if (!ab) throw new Error(`Missing release object key: ${key}`)
    cachedChunkIdx = chunkIdx
    cachedChunkBytes = new Uint8Array(ab)
    return cachedChunkBytes
  }

  const body = new ReadableStream({
    async pull(controller) {
      try {
        while (partIdx < ranges.length) {
          if (phase === 'header') {
            controller.enqueue(partHeaders[partIdx])
            phase = 'data'
            offsetInRange = 0
            return
          }
          const range = ranges[partIdx]
          const rangeLen = range.end - range.start + 1
          if (offsetInRange >= rangeLen) {
            partIdx += 1
            phase = 'header'
            continue
          }
          const absPos = range.start + offsetInRange
          const chunkIdx = Math.floor(absPos / chunkSize)
          const chunkBytes = await getChunkBytes(chunkIdx)
          const chunkBase = meta.kind === 'chunked' ? chunkIdx * chunkSize : 0
          const localStart = absPos - chunkBase
          const remainingInRange = rangeLen - offsetInRange
          const localEnd = Math.min(chunkBytes.byteLength, localStart + remainingInRange)
          const slice = chunkBytes.subarray(localStart, localEnd)
          offsetInRange += slice.byteLength
          controller.enqueue(slice)
          return
        }
        if (phase !== 'done') {
          phase = 'done'
          controller.enqueue(closing)
          controller.close()
        }
      } catch (err) {
        cachedChunkBytes = null
        controller.error(err)
      }
    },
    cancel() {
      cachedChunkBytes = null
    },
  })

  return new Response(body, { status: 206, headers })
}

async function serveFromKv(request, method, filename, meta, store, platform = 'win') {
  const headers = baseHeadersFor(filename, meta, 'kv')
  if (method === 'HEAD') {
    headers.set('Content-Length', String(meta.size))
    return new Response(null, { status: 200, headers })
  }

  const parsedRange = parseRangeHeader(request.headers.get('Range'), meta.size)
  if (parsedRange.kind === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${meta.size}`)
    headers.set('Content-Length', '0')
    return new Response(null, { status: 416, headers })
  }

  if (parsedRange.kind === 'ranges' && parsedRange.ranges.length === 1) {
    const { start, end } = parsedRange.ranges[0]
    const len = end - start + 1
    headers.set('Content-Range', `bytes ${start}-${end}/${meta.size}`)
    headers.set('Content-Length', String(len))
    const stream = createByteRangeStream(meta, filename, start, end, store, platform)
    return new Response(stream, { status: 206, headers })
  }

  if (parsedRange.kind === 'ranges' && parsedRange.ranges.length > 1) {
    return createMultipartRangeResponse(meta, filename, parsedRange.ranges, store, headers, platform)
  }

  headers.set('Content-Length', String(meta.size))
  if (meta.size === 0) {
    return new Response(new Uint8Array(0), { status: 200, headers })
  }
  const stream = createByteRangeStream(meta, filename, 0, meta.size - 1, store, platform)
  return new Response(stream, { status: 200, headers })
}

function buildSanitizedGitHubHeaders(filename, upstreamHeaders, noStore, extra = {}) {
  const headers = new Headers()
  headers.set('Content-Type', resolveContentType(filename, upstreamHeaders.get('content-type')))
  headers.set('Accept-Ranges', 'bytes')
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('X-Atrium-Source', 'github-releases')
  if (extra.releaseTag) {
    headers.set('X-Atrium-Release-Tag', extra.releaseTag)
  }
  headers.set(
    'Cache-Control',
    noStore ? 'no-store, no-cache, must-revalidate' : 'public, max-age=31536000, immutable',
  )
  for (const name of ['Content-Length', 'Content-Range', 'ETag', 'Last-Modified']) {
    const val = upstreamHeaders.get(name)
    if (val) headers.set(name, val)
  }
  return headers
}

function findHighestReleaseForManifest(releases, filename, cleanRepo) {
  for (const release of releases) {
    const assets = Array.isArray(release.assets) ? release.assets : []
    const asset = assets.find((item) => item && item.name === filename)
    if (asset) {
      return {
        tag: release.tag,
        version: release.version,
        publishedAt: release.publishedAt ?? null,
        body: release.body ?? '',
        downloadUrl:
          asset.url ||
          `https://github.com/${cleanRepo}/releases/download/${encodeURIComponent(release.tag)}/${encodeURIComponent(filename)}`,
      }
    }
  }
  return null
}

async function fetchPublishedReleases(repo, store, fetchImpl, githubToken) {
  const cleanRepo = String(repo).trim().replace(/^\/+|\/+$/g, '')
  const freshKey = `cache:github-releases:${cleanRepo}`
  const staleKey = `cache:github-releases-stale:${cleanRepo}`

  if (store?.getJson) {
    const cached = await store.getJson(freshKey).catch(() => null)
    if (
      cached &&
      typeof cached.fetchedAt === 'number' &&
      Date.now() - cached.fetchedAt < RELEASES_CACHE_TTL_MS &&
      Array.isArray(cached.releases)
    ) {
      return { ok: true, releases: cached.releases, cached: true }
    }
  }

  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': WORKER_USER_AGENT,
  }
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`
  }

  try {
    const res = await fetchImpl(
      `https://api.github.com/repos/${cleanRepo}/releases?per_page=25`,
      {
        method: 'GET',
        headers,
        redirect: 'follow',
      },
      { noStore: true },
    )
    if (res.ok) {
      const raw = await res.json().catch(() => null)
      if (Array.isArray(raw)) {
        const releases = raw
          .filter((r) => r && !r.draft && !r.prerelease)
          .map((r) => {
            const parsed = parseSemver(r.tag_name)
            if (!parsed) return null
            return {
              tag: String(r.tag_name),
              version: parsed.normalized,
              publishedAt: typeof r.published_at === 'string' ? r.published_at : typeof r.created_at === 'string' ? r.created_at : null,
              body: typeof r.body === 'string' ? r.body : '',
              assets: Array.isArray(r.assets)
                ? r.assets
                    .filter((a) => a && typeof a.name === 'string')
                    .map((a) => ({
                      name: a.name,
                      url: typeof a.browser_download_url === 'string' ? a.browser_download_url : null,
                    }))
                : [],
            }
          })
          .filter(Boolean)
          .sort((a, b) => {
            const semDiff = compareSemver(b.version, a.version)
            if (semDiff !== 0) return semDiff
            return String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? ''))
          })

        if (store?.putJson) {
          const record = { fetchedAt: Date.now(), releases }
          await Promise.all([
            store.putJson(freshKey, record, 120),
            store.putJson(staleKey, record, RELEASES_STALE_TTL_S),
          ]).catch(() => undefined)
        }
        return { ok: true, releases, cached: false }
      }
    } else {
      await res.body?.cancel().catch(() => undefined)
    }
  } catch {
    // Fall back to stale cached releases or direct asset lookup below.
  }

  if (store?.getJson) {
    const stale = await store.getJson(staleKey).catch(() => null)
    if (stale && Array.isArray(stale.releases) && stale.releases.length > 0) {
      return { ok: true, releases: stale.releases, stale: true }
    }
  }

  return { ok: false, releases: [] }
}

async function handleIndexRequest(method, store, githubRepo, fetchImpl, githubToken) {
  if (githubRepo) {
    const cleanRepo = String(githubRepo).trim().replace(/^\/+|\/+$/g, '')
    const releasesResult = await fetchPublishedReleases(cleanRepo, store, fetchImpl, githubToken)
    if (releasesResult.ok && releasesResult.releases.length > 0) {
      const win = findHighestReleaseForManifest(releasesResult.releases, 'latest.yml', cleanRepo)
      const linux = findHighestReleaseForManifest(releasesResult.releases, 'latest-linux.yml', cleanRepo)
      const mac = findHighestReleaseForManifest(releasesResult.releases, 'latest-mac.yml', cleanRepo)
      const latest = win?.version ?? releasesResult.releases[0]?.version ?? null
      const updatedAt = win?.publishedAt ?? releasesResult.releases[0]?.publishedAt ?? null
      const payload = JSON.stringify(
        {
          ok: true,
          service: 'atrium-updates',
          source: 'github-releases',
          repo: cleanRepo,
          channel: '/win',
          channels: CHANNELS,
          latest,
          updatedAt,
          platforms: {
            win: win?.version ?? null,
            linux: linux?.version ?? null,
            mac: mac?.version ?? null,
          },
        },
        null,
        2,
      )
      return new Response(method === 'HEAD' ? null : payload, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
      })
    }

    const manifestUrl = `https://github.com/${cleanRepo}/releases/latest/download/latest.yml`
    try {
      const res = await fetchImpl(
        manifestUrl,
        {
          method: 'GET',
          headers: { 'User-Agent': WORKER_USER_AGENT },
          redirect: 'follow',
        },
        { noStore: true },
      )
      if (res.ok) {
        const ymlText = await res.text()
        const { latest, updatedAt } = parseLatestManifestSummary(ymlText)
        if (latest) {
          const payload = JSON.stringify(
            {
              ok: true,
              service: 'atrium-updates',
              source: 'github-releases',
              repo: cleanRepo,
              channel: '/win',
              channels: CHANNELS,
              latest,
              updatedAt,
            },
            null,
            2,
          )
          return new Response(method === 'HEAD' ? null : payload, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store, no-cache, must-revalidate',
            },
          })
        }
      } else {
        await res.body?.cancel().catch(() => undefined)
      }
    } catch {
      // Fall back to KV index below if GitHub manifest lookup fails.
    }
  }

  const index = store ? await store.getJson('index:win') : null
  const payload = JSON.stringify(
    {
      ok: true,
      service: 'atrium-updates',
      source: 'kv',
      repo: githubRepo ? String(githubRepo).trim().replace(/^\/+|\/+$/g, '') : null,
      channel: '/win',
      channels: CHANNELS,
      latest: index?.latest ?? null,
      updatedAt: index?.updatedAt ?? null,
    },
    null,
    2,
  )
  return new Response(method === 'HEAD' ? null : payload, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    },
  })
}

export async function handleUpdateRequest(request, store, options = {}) {
  const url = new URL(request.url)
  const method = request.method.toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } })
  }

  const githubRepo = typeof options.githubRepo === 'string' && options.githubRepo.trim() ? options.githubRepo.trim() : undefined
  const githubToken = typeof options.githubToken === 'string' && options.githubToken.trim() ? options.githubToken.trim() : undefined
  const fetchImpl = options.fetchImpl ?? ((targetUrl, init) => fetch(targetUrl, init))

  if (INDEX_PATHS.has(url.pathname)) {
    return handleIndexRequest(method, store, githubRepo, fetchImpl, githubToken)
  }

  const pathMatch = CHANNEL_PATH_RE.exec(url.pathname)
  if (!pathMatch) {
    return new Response('Not Found', { status: 404 })
  }

  const channel = pathMatch[1]
  const rawName = pathMatch[2]
  const filename = sanitizeAssetName(rawName)
  if (!filename) {
    return new Response('Not Found', { status: 404 })
  }
  const platform = resolveKvPlatform(channel, filename)

  let upstreamErrored = false
  let knownHighestVersion = null

  if (githubRepo) {
    const cleanRepo = String(githubRepo).trim().replace(/^\/+|\/+$/g, '')
    const rangeHeader = method === 'GET' ? request.headers.get('Range') : null
    if (rangeHeader && rangeHeader.includes(',')) {
      const kvMeta = store ? await store.getJson(`meta:${platform}:${filename}`) : null
      if (kvMeta) {
        return serveFromKv(request, method, filename, kvMeta, store, platform)
      }
      return new Response('Multi-range requests are not supported on GitHub-backed assets', {
        status: 501,
        headers: {
          'Accept-Ranges': 'bytes',
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Atrium-Source': 'github-releases',
        },
      })
    }

    if (isLatestManifestFilename(filename)) {
      // KV is the release publisher's source of truth. Read its manifest metadata
      // before consulting GitHub so a freshly published KV release is not hidden
      // behind an older GitHub Release or the GitHub API cache.
      const kvMeta = store ? await store.getJson(`meta:${platform}:${filename}`) : null
      const releasesResult = await fetchPublishedReleases(cleanRepo, store, fetchImpl, githubToken)
      if (releasesResult.ok) {
        if (releasesResult.releases.length > 0) {
          knownHighestVersion = releasesResult.releases[0].version
        }
        const match = findHighestReleaseForManifest(releasesResult.releases, filename, cleanRepo)
        if (!match && releasesResult.releases.length > 0) {
          if (kvMeta) {
            return serveFromKv(request, method, filename, kvMeta, store, platform)
          }
          return new Response('Not Found', { status: 404 })
        }
        const kvVersion = typeof kvMeta?.version === 'string' ? kvMeta.version : null
        if (kvMeta && (!match || (kvVersion && compareSemver(kvVersion, match.version) >= 0))) {
          return serveFromKv(request, method, filename, kvMeta, store, platform)
        }
        if (match) {
          try {
            const res = await fetchImpl(
              match.downloadUrl,
              {
                method,
                headers: { 'User-Agent': WORKER_USER_AGENT },
                redirect: 'follow',
              },
              { noStore: true },
            )
            if (res.status === 200) {
              const headers = buildSanitizedGitHubHeaders(filename, res.headers, true, { releaseTag: match.tag })
              if (method === 'HEAD') {
                await res.body?.cancel().catch(() => undefined)
                return new Response(null, { status: 200, headers })
              }
              const rawYml = await res.text()
              const finalYml = injectReleaseNotesIntoYaml(rawYml, match.body)
              const encoded = encoder.encode(finalYml)
              headers.set('Content-Length', String(encoded.byteLength))
              return new Response(encoded, { status: 200, headers })
            }
            await res.body?.cancel().catch(() => undefined)
            return new Response('Bad Gateway', { status: 502 })
          } catch {
            return new Response('Bad Gateway', { status: 502 })
          }
        }
      }
    }

    const candidateUrls = buildGitHubAssetUrls(githubRepo, filename)
    const noStore = isImmutableManifestOrDoc(filename)

    for (const targetUrl of candidateUrls) {
      const upstreamHeaders = new Headers({ 'User-Agent': WORKER_USER_AGENT })
      if (rangeHeader) {
        upstreamHeaders.set('Range', rangeHeader)
      }
      try {
        const res = await fetchImpl(
          targetUrl,
          {
            method,
            headers: upstreamHeaders,
            redirect: 'follow',
          },
          { noStore },
        )
        if (res.status === 404) {
          await res.body?.cancel().catch(() => undefined)
          continue
        }
        if (res.status === 200 || res.status === 206 || res.status === 416) {
          const headers = buildSanitizedGitHubHeaders(filename, res.headers, noStore)
          if (method === 'HEAD') {
            await res.body?.cancel().catch(() => undefined)
            return new Response(null, { status: res.status, headers })
          }
          return new Response(res.body, { status: res.status, headers })
        }
        await res.body?.cancel().catch(() => undefined)
        upstreamErrored = true
        break
      } catch {
        upstreamErrored = true
        break
      }
    }
  }

  const kvMeta = store ? await store.getJson(`meta:${platform}:${filename}`) : null
  if (kvMeta) {
    if (isLatestManifestFilename(filename) && knownHighestVersion) {
      const index = store ? await store.getJson(`index:${platform}`).catch(() => null) : null
      const kvVersion = typeof kvMeta.version === 'string' ? kvMeta.version : typeof index?.latest === 'string' ? index.latest : null
      if (!kvVersion || compareSemver(kvVersion, knownHighestVersion) < 0) {
        return new Response('Bad Gateway', { status: 502 })
      }
    }
    return serveFromKv(request, method, filename, kvMeta, store, platform)
  }

  if (upstreamErrored) {
    return new Response('Bad Gateway', { status: 502 })
  }
  return new Response('Not Found', { status: 404 })
}
