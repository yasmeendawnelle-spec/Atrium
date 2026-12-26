const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, x-atrium-version',
  'access-control-max-age': '86400',
}

/** First Atrium version that sends `X-Atrium-Version` and enforces client-side `minAppVersion` gates. */
const VERSION_HEADER_INTRODUCED_IN = '1.3.2'
const SEMVER_RE = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function normalizeAppVersion(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().replace(/^(?:>=|<=|==|[>^~=])\s*/, '').trim()
  if (!trimmed || trimmed.length > 40) return undefined
  const m = SEMVER_RE.exec(trimmed)
  if (!m) return undefined
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = m[3] !== undefined ? Number(m[3]) : 0
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined
  return `${major}.${minor}.${patch}${m[4] ? `-${m[4]}` : ''}`
}

function extractManifestAppVersionBounds(manifest) {
  if (!manifest || typeof manifest !== 'object') return {}
  let minAppVersion = normalizeAppVersion(manifest.minAppVersion ?? manifest.minAtriumVersion)
  let maxAppVersion = normalizeAppVersion(manifest.maxAppVersion ?? manifest.maxAtriumVersion)
  if (manifest.engines && typeof manifest.engines === 'object' && !Array.isArray(manifest.engines)) {
    const spec = manifest.engines.atrium
    if (typeof spec === 'string' && spec.trim()) {
      for (const tok of spec.trim().split(/[\s,]+/).filter(Boolean)) {
        if (tok.startsWith('<=') || tok.startsWith('<')) {
          if (!maxAppVersion) maxAppVersion = normalizeAppVersion(tok)
        } else if (!minAppVersion) {
          minAppVersion = normalizeAppVersion(tok)
        }
      }
    }
  }
  return {
    ...(minAppVersion ? { minAppVersion } : {}),
    ...(maxAppVersion ? { maxAppVersion } : {}),
  }
}

export function compareSemver(a, b) {
  const normA = normalizeAppVersion(a)
  const normB = normalizeAppVersion(b)
  if (!normA || !normB) return String(a).localeCompare(String(b))
  const ma = SEMVER_RE.exec(normA)
  const mb = SEMVER_RE.exec(normB)
  for (const idx of [1, 2, 3]) {
    const da = Number(ma[idx] ?? 0)
    const db = Number(mb[idx] ?? 0)
    if (da !== db) return da < db ? -1 : 1
  }
  const preA = ma[4]
  const preB = mb[4]
  if (!preA && !preB) return 0
  if (!preA) return 1
  if (!preB) return -1
  const idsA = preA.split('.')
  const idsB = preB.split('.')
  const len = Math.max(idsA.length, idsB.length)
  for (let i = 0; i < len; i++) {
    const ia = idsA[i]
    const ib = idsB[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    const numA = /^\d+$/.test(ia)
    const numB = /^\d+$/.test(ib)
    if (numA && numB) {
      const na = Number(ia)
      const nb = Number(ib)
      if (na !== nb) return na < nb ? -1 : 1
    } else if (numA !== numB) {
      return numA ? -1 : 1
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1
    }
  }
  return 0
}

function checkDownloadAppVersion(plugin, request, url) {
  const minVer = normalizeAppVersion(plugin?.minAppVersion)
  const maxVer = normalizeAppVersion(plugin?.maxAppVersion)
  if (!minVer && !maxVer) return null

  const rawClientVer = request.headers.get('x-atrium-version') || url.searchParams.get('appVersion') || ''
  const clientVer = normalizeAppVersion(rawClientVer)
  const label = plugin.displayName || plugin.name || plugin.id

  if (clientVer) {
    if (minVer && compareSemver(clientVer, minVer) < 0) {
      return jsonResponse(
        {
          error: `插件「${label}」需要 Atrium v${minVer} 及以上版本（当前为 v${clientVer}），请先更新 Atrium 客户端后再下载安装。`,
          code: 'APP_VERSION_INCOMPATIBLE',
          minAppVersion: minVer,
          ...(maxVer ? { maxAppVersion: maxVer } : {}),
          currentAppVersion: clientVer,
        },
        426,
      )
    }
    if (maxVer && compareSemver(clientVer, maxVer) > 0) {
      return jsonResponse(
        {
          error: `插件「${label}」最高仅兼容 Atrium v${maxVer}（当前为 v${clientVer}）。`,
          code: 'APP_VERSION_INCOMPATIBLE',
          ...(minVer ? { minAppVersion: minVer } : {}),
          maxAppVersion: maxVer,
          currentAppVersion: clientVer,
        },
        426,
      )
    }
    return null
  }

  // Legacy clients (<= 1.3.1) omit X-Atrium-Version and call GET /api/market/plugins/:id directly to install.
  // Block downloads for plugins requiring >= 1.3.2 when the client omits its version header.
  if (minVer && compareSemver(minVer, VERSION_HEADER_INTRODUCED_IN) >= 0) {
    return jsonResponse(
      {
        error: `插件「${label}」需要 Atrium v${minVer} 及以上版本，请先更新 Atrium 客户端后再下载安装。`,
        code: 'APP_VERSION_REQUIRED',
        minAppVersion: minVer,
        ...(maxVer ? { maxAppVersion: maxVer } : {}),
      },
      426,
    )
  }
  return null
}

const CATALOG_KEY = 'catalog:index'
const GITHUB_CONTRIBUTORS_CACHE_KEY = 'cache:github-contributors'
const CONTRIBUTORS_CACHE_TTL_MS = 10 * 60 * 1000
const REPO_PLUGINS_CACHE_KEY = 'cache:repo-official-plugins'
const REPO_PLUGINS_CACHE_TTL_MS = 30 * 60 * 1000
const INSTALL_COUNT_PREFIX = 'installs:'
const REPO_INSTALL_COUNT_PREFIX = 'repo-installs:'
const INSTALL_PING_RATE_PREFIX = 'ratelimit:install-ping:'
const DEFAULT_INSTALL_PING_WINDOW_MS = 60 * 1000
const DEFAULT_INSTALL_PING_MAX = 10
const MAX_BUNDLE_FILES = 100
const MAX_SINGLE_FILE_BYTES = 512 * 1024
const MAX_TOTAL_BUNDLE_BYTES = 2 * 1024 * 1024
const MAX_AVATAR_CHARS = 200_000
const PLUGIN_MANIFEST_SET = new Set([
  'plugin.json',
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
])
const MCP_FILE_SET = new Set(['.mcp.json', 'mcp.json', 'mcp_config.json'])

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  })
}

function safeDecodePathSegment(raw) {
  if (typeof raw !== 'string' || !raw) return null
  try {
    const decoded = decodeURIComponent(raw)
    return decoded || null
  } catch {
    return null
  }
}

export function serializePublicPlugin(plugin) {
  if (!plugin || typeof plugin !== 'object') return plugin
  const { reviewedBy: _reviewedBy, ...rest } = plugin
  if (rest.author && typeof rest.author === 'object') {
    const { email: _email, ...publicAuthor } = rest.author
    return { ...rest, author: publicAuthor }
  }
  return rest
}

function stripReviewerPii(plugin) {
  if (!plugin || typeof plugin !== 'object') return plugin
  const { reviewedBy: _reviewedBy, ...rest } = plugin
  return rest
}

function getClientIp(request) {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim()
  const raw = cfIp || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
  const clean = raw.replace(/[^a-zA-Z0-9.:_-]/g, '').slice(0, 64)
  return clean || 'unknown'
}

async function checkInstallPingRateLimit(store, ip, now, opts = {}) {
  const windowMs =
    typeof opts.installPingWindowMs === 'number' && opts.installPingWindowMs > 0
      ? opts.installPingWindowMs
      : DEFAULT_INSTALL_PING_WINDOW_MS
  const maxPerWindow =
    typeof opts.installPingLimit === 'number' && opts.installPingLimit > 0
      ? Math.floor(opts.installPingLimit)
      : DEFAULT_INSTALL_PING_MAX
  const key = `${INSTALL_PING_RATE_PREFIX}${ip}`
  const existing = await store.getJson(key).catch(() => null)
  if (
    existing &&
    typeof existing === 'object' &&
    typeof existing.windowStart === 'number' &&
    typeof existing.count === 'number' &&
    now - existing.windowStart < windowMs
  ) {
    if (existing.count >= maxPerWindow) {
      const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - (now - existing.windowStart)) / 1000))
      return { allowed: false, retryAfterSeconds }
    }
    await store.putJson(key, { windowStart: existing.windowStart, count: existing.count + 1 }).catch(() => undefined)
    return { allowed: true }
  }
  await store.putJson(key, { windowStart: now, count: 1 }).catch(() => undefined)
  return { allowed: true }
}

export function parseEmailSet(raw) {
  const out = new Set()
  if (!raw || typeof raw !== 'string') return out
  for (const part of raw.split(/[\s,;]+/)) {
    const clean = part.trim().toLowerCase()
    if (clean) out.add(clean)
  }
  return out
}

export function sanitizeBundlePath(rawPath) {
  if (typeof rawPath !== 'string') return null
  if (rawPath.includes('\0')) return null
  const normalized = rawPath.replace(/\\/g, '/').trim()
  if (!normalized || normalized.length > 240) return null
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return null
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length === 0) return null
  for (const seg of parts) {
    if (seg === '.' || seg === '..') return null
    if (seg === '.git' || seg === 'node_modules' || seg === '__pycache__' || seg === '.venv') return null
  }
  return parts.join('/')
}

export function validateAvatar(raw) {
  if (raw == null) return null
  if (typeof raw !== 'string') return null
  const clean = raw.trim()
  if (!clean || clean.length > MAX_AVATAR_CHARS) return null
  if (/^https?:\/\/[^\s"'<>]+$/i.test(clean)) {
    try {
      const parsed = new URL(clean)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return clean
    } catch {
      return null
    }
    return null
  }
  // Allow only raster base64 image data URLs; reject SVG (image/svg+xml) to prevent stored XSS.
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(clean)) {
    return clean
  }
  return null
}

function slugify(raw) {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return clean || 'plugin'
}

const KNOWN_PLUGIN_FEATURES = new Set(['usage-telemetry', 'deepseek-unfiltered', 'live', 'skydive-live'])
// Features that unlock password-gated, billed Atrium Cloud models: only official listings may declare them.
const OFFICIAL_ONLY_FEATURES = new Set(['deepseek-unfiltered'])

function sanitizePluginFeatures(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (typeof item === 'string' && KNOWN_PLUGIN_FEATURES.has(item) && !out.includes(item)) {
      out.push(item)
    }
  }
  return out
}

function sanitizeUnlockModels(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.trim().slice(0, 96)
    if (clean && !out.includes(clean)) {
      out.push(clean)
      if (out.length >= 16) break
    }
  }
  return out
}

export function summarizeBundleFiles(files) {
  const skillSet = new Set()
  const cmdSet = new Set()
  const ruleFiles = []
  const featureSet = new Set()
  const unlockModelSet = new Set()
  let mcpCount = 0
  let hasHooks = false
  let hasScripts = false
  let hasTheme = false
  let hasBootAnimation = false
  let requiresUnlock = false
  let minAppVersion
  let maxAppVersion
  let totalBytes = 0

  for (const file of files) {
    const p = file.path
    const lower = p.toLowerCase()
    totalBytes += Number(file.size) || 0

    if (lower === 'skill.md') {
      skillSet.add('default')
    } else {
      const mSkill = /^skills\/([^/]+)\/skill\.md$/i.exec(p)
      if (mSkill) skillSet.add(mSkill[1])
    }

    const mCmd = /^commands\/([^/]+)\.md$/i.exec(p)
    if (mCmd) cmdSet.add(slugify(mCmd[1]))

    if (/^rules\/.+\.md$/i.test(p)) ruleFiles.push(p)

    if (lower === 'hooks/hooks.json') hasHooks = true

    if (lower === 'theme/theme.css') hasTheme = true
    if (lower === 'theme/boot.json') {
      hasTheme = true
      hasBootAnimation = true
    }

    if (
      /^scripts\//i.test(p) ||
      /\.(?:sh|bash|ps1|py|js|mjs|cjs|ts)$/i.test(lower)
    ) {
      hasScripts = true
    }

    if (MCP_FILE_SET.has(lower) && file.encoding === 'utf8') {
      try {
        const parsed = JSON.parse(file.content)
        if (parsed && typeof parsed.mcpServers === 'object' && parsed.mcpServers) {
          mcpCount += Object.keys(parsed.mcpServers).length
        }
      } catch {
        /* ignore invalid json */
      }
    }

    if (PLUGIN_MANIFEST_SET.has(lower) && file.encoding === 'utf8') {
      try {
        const manifest = JSON.parse(file.content)
        if (manifest?.hooks) hasHooks = true
        if (manifest?.theme && typeof manifest.theme === 'object') {
          hasTheme = true
          if (manifest.theme.bootFile) hasBootAnimation = true
        }
        for (const feat of sanitizePluginFeatures(manifest?.features)) {
          featureSet.add(feat)
        }
        if (manifest?.requiresUnlock === true) {
          requiresUnlock = true
        }
        for (const modelId of sanitizeUnlockModels(manifest?.unlockModels)) {
          unlockModelSet.add(modelId)
        }
        const bounds = extractManifestAppVersionBounds(manifest)
        if (bounds.minAppVersion && (!minAppVersion || compareSemver(bounds.minAppVersion, minAppVersion) > 0)) {
          minAppVersion = bounds.minAppVersion
        }
        if (bounds.maxAppVersion && (!maxAppVersion || compareSemver(bounds.maxAppVersion, maxAppVersion) < 0)) {
          maxAppVersion = bounds.maxAppVersion
        }
        if (manifest?.mcpServers && typeof manifest.mcpServers === 'object') {
          mcpCount += Object.keys(manifest.mcpServers).length
        }
      } catch {
        /* ignore */
      }
    }
  }

  return {
    skillNames: Array.from(skillSet),
    commandNames: Array.from(cmdSet),
    ruleFiles,
    mcpCount,
    hasHooks,
    hasScripts,
    hasTheme,
    hasBootAnimation,
    features: Array.from(featureSet),
    requiresUnlock,
    unlockModels: Array.from(unlockModelSet),
    ...(minAppVersion ? { minAppVersion } : {}),
    ...(maxAppVersion ? { maxAppVersion } : {}),
    fileCount: files.length,
    totalBytes,
  }
}

function hasRecognizablePluginContent(files) {
  return files.some((f) => {
    const lower = f.path.toLowerCase()
    return (
      PLUGIN_MANIFEST_SET.has(lower) ||
      MCP_FILE_SET.has(lower) ||
      lower === 'skill.md' ||
      /^skills\/[^/]+\/skill\.md$/i.test(f.path) ||
      /^commands\/[^/]+\.md$/i.test(f.path) ||
      /^rules\/.+\.md$/i.test(f.path) ||
      /^theme\/(?:theme\.css|boot\.json)$/i.test(f.path)
    )
  })
}

export function extractGithubLoginFromProfile(user) {
  if (!user || typeof user !== 'object') return null
  const oauthProvider = typeof user.oauth_provider === 'string' ? user.oauth_provider.trim().toLowerCase() : ''
  const oauthUsername = typeof user.oauth_username === 'string' ? user.oauth_username.trim().toLowerCase() : ''
  if (oauthProvider === 'github' && oauthUsername) return oauthUsername
  const explicit =
    typeof user.github_username === 'string'
      ? user.github_username.trim().toLowerCase()
      : typeof user.github_login === 'string'
        ? user.github_login.trim().toLowerCase()
        : ''
  if (explicit) return explicit
  const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : ''
  const noreplyMatch = /^(?:\d+\+)?([a-z0-9-]+)@users\.noreply\.github\.com$/i.exec(email)
  if (noreplyMatch) return noreplyMatch[1].toLowerCase()
  return null
}

async function loadGithubContributors(store, opts = {}) {
  const githubRepo = typeof opts.githubRepo === 'string' ? opts.githubRepo.trim() : ''
  const result = new Map()
  if (!githubRepo) return result

  const owner = githubRepo.split('/')[0]?.trim().toLowerCase()
  if (owner) result.set(owner, { login: owner, avatar: null })

  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const now = nowFn()
  let cached = null
  try {
    cached = await store.getJson(GITHUB_CONTRIBUTORS_CACHE_KEY)
  } catch {
    cached = null
  }

  if (
    cached &&
    cached.repo === githubRepo &&
    Array.isArray(cached.contributors) &&
    typeof cached.fetchedAt === 'number' &&
    now - cached.fetchedAt < CONTRIBUTORS_CACHE_TTL_MS
  ) {
    for (const c of cached.contributors) {
      if (c?.login) result.set(String(c.login).toLowerCase(), { login: c.login, avatar: c.avatar || null })
    }
    return result
  }

  const fetcher = opts.fetchImpl || fetch
  try {
    const headers = {
      accept: 'application/vnd.github+json',
      'user-agent': 'atrium-market',
    }
    if (opts.githubToken) {
      headers.authorization = `Bearer ${opts.githubToken}`
    }
    const res = await fetcher(`https://api.github.com/repos/${githubRepo}/contributors?per_page=100`, {
      method: 'GET',
      headers,
    })
    if (res.ok) {
      const list = await res.json().catch(() => null)
      if (Array.isArray(list)) {
        const normalized = []
        for (const entry of list) {
          const login = typeof entry?.login === 'string' ? entry.login.trim() : ''
          if (!login) continue
          const avatar = validateAvatar(entry?.avatar_url)
          normalized.push({ login, avatar })
          result.set(login.toLowerCase(), { login, avatar })
        }
        await store
          .putJson(GITHUB_CONTRIBUTORS_CACHE_KEY, {
            repo: githubRepo,
            fetchedAt: now,
            contributors: normalized,
          })
          .catch(() => undefined)
        return result
      }
    }
  } catch {
    /* fall through to stale cache + owner */
  }

  if (cached && cached.repo === githubRepo && Array.isArray(cached.contributors)) {
    for (const c of cached.contributors) {
      if (c?.login) result.set(String(c.login).toLowerCase(), { login: c.login, avatar: c.avatar || null })
    }
  }
  return result
}

async function verifyUser(request, store, opts) {
  const auth = request.headers.get('authorization') || ''
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
  if (!match) return null
  const token = match[1].trim()
  if (!token) return null

  const authOrigin = String(opts.authOrigin || 'https://api.rpulse.top').replace(/\/+$/, '')
  const fetcher = opts.fetchImpl || fetch
  try {
    const res = await fetcher(`${authOrigin}/api/user/profile`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
      },
    })
    if (!res.ok) return null
    const body = await res.json().catch(() => null)
    const user = body?.user ?? body
    const email = typeof user?.email === 'string' ? user.email.trim().toLowerCase() : ''
    if (!email) return null

    const coContributors = parseEmailSet(opts.coContributorEmails)
    const reviewers = parseEmailSet(opts.reviewerEmails)
    const extraLogins = parseEmailSet(opts.coContributorGithubLogins)
    const githubLogin = extractGithubLoginFromProfile(user)
    const ghContributors = githubLogin ? await loadGithubContributors(store, opts) : new Map()
    const matchedGh = githubLogin
      ? (ghContributors.get(githubLogin) ?? (extraLogins.has(githubLogin) ? { login: githubLogin, avatar: null } : null))
      : null

    const isCoContributor = coContributors.has(email) || Boolean(matchedGh)
    const isReviewer = isCoContributor || reviewers.has(email)
    const displayName = String(user.display_name || user.oauth_username || email).trim().slice(0, 64)
    const avatar = validateAvatar(user.avatar) ?? validateAvatar(matchedGh?.avatar) ?? null
    return { email, displayName, avatar, githubLogin, isCoContributor, isReviewer }
  } catch {
    return null
  }
}

async function loadCatalog(store) {
  const raw = await store.getJson(CATALOG_KEY)
  return Array.isArray(raw) ? raw : []
}

async function saveCatalog(store, list) {
  await store.putJson(CATALOG_KEY, list)
}

function sortNewestFirst(items) {
  return [...items].sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
}

function matchesQuery(item, q) {
  if (!q) return true
  const hay = [
    item.name,
    item.displayName || '',
    item.description || '',
    item.author?.name || '',
    ...(Array.isArray(item.tags) ? item.tags : []),
    ...(Array.isArray(item.skillNames) ? item.skillNames : []),
    ...(Array.isArray(item.commandNames) ? item.commandNames : []),
  ]
    .join('\n')
    .toLowerCase()
  return hay.includes(q)
}

function isValidGithubUrl(raw) {
  if (typeof raw !== 'string') return false
  return /^https?:\/\/(?:www\.)?github\.com\/[^/\s]+\/[^/\s]+/i.test(raw.trim())
}

function sanitizeTags(rawTags) {
  if (!Array.isArray(rawTags)) return []
  const seen = new Set()
  const out = []
  for (const tag of rawTags) {
    if (typeof tag !== 'string') continue
    const clean = tag.trim().slice(0, 32)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= 8) break
  }
  return out
}

function isTextPluginFile(relPath) {
  return /\.(?:md|mdx|json|txt|css|html|htm|svg|xml|yaml|yml|toml|js|mjs|cjs|ts|tsx|jsx|py|sh|bash|ps1)$/i.test(
    relPath,
  ) || /^license$/i.test(relPath)
}

function githubApiHeaders(opts) {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'atrium-market',
  }
  if (opts?.githubToken) {
    headers.authorization = `Bearer ${opts.githubToken}`
  }
  return headers
}

async function loadRepoOfficialPlugins(store, opts = {}, ghContributors = null) {
  const githubRepo = typeof opts.githubRepo === 'string' ? opts.githubRepo.trim() : ''
  if (!githubRepo) return []

  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const now = nowFn()
  let cached = null
  try {
    cached = await store.getJson(REPO_PLUGINS_CACHE_KEY)
  } catch {
    cached = null
  }

  if (
    cached &&
    cached.repo === githubRepo &&
    Array.isArray(cached.entries) &&
    typeof cached.fetchedAt === 'number' &&
    now - cached.fetchedAt < REPO_PLUGINS_CACHE_TTL_MS
  ) {
    return cached.entries
  }

  const fetcher = opts.fetchImpl || fetch
  const headers = githubApiHeaders(opts)
  try {
    const repoRes = await fetcher(`https://api.github.com/repos/${githubRepo}/git/trees/main?recursive=1`, {
      method: 'GET',
      headers,
    })
    if (!repoRes.ok) {
      return cached?.repo === githubRepo && Array.isArray(cached.entries) ? cached.entries : []
    }
    const treeJson = await repoRes.json().catch(() => null)
    const blobs = Array.isArray(treeJson?.tree) ? treeJson.tree : []

    const grouped = new Map()
    for (const item of blobs) {
      if (item?.type !== 'blob' || typeof item.path !== 'string') continue
      if (!item.path.startsWith('plugins/')) continue
      const rest = item.path.slice('plugins/'.length)
      const slashIdx = rest.indexOf('/')
      if (slashIdx <= 0) continue
      const slug = rest.slice(0, slashIdx)
      const rel = sanitizeBundlePath(rest.slice(slashIdx + 1))
      if (!rel || !isTextPluginFile(rel)) continue
      if (typeof item.size === 'number' && item.size > MAX_SINGLE_FILE_BYTES) continue
      let list = grouped.get(slug)
      if (!list) {
        list = []
        grouped.set(slug, list)
      }
      if (list.length < MAX_BUNDLE_FILES) {
        list.push({ repoPath: item.path, relPath: rel, expectedSize: Number(item.size) || 0 })
      }
    }

    const contribMap = ghContributors || (await loadGithubContributors(store, opts))
    const encoder = new TextEncoder()
    const entries = []

    for (const [slug, items] of grouped) {
      const files = []
      let totalSize = 0
      for (const item of items) {
        const encodedPath = item.repoPath.split('/').map(encodeURIComponent).join('/')
        const rawRes = await fetcher(`https://raw.githubusercontent.com/${githubRepo}/main/${encodedPath}`, {
          method: 'GET',
          headers: { 'user-agent': 'atrium-market' },
        })
        if (!rawRes.ok) continue
        const content = await rawRes.text()
        const byteSize = encoder.encode(content).byteLength
        if (byteSize > MAX_SINGLE_FILE_BYTES) continue
        if (totalSize + byteSize > MAX_TOTAL_BUNDLE_BYTES) continue
        totalSize += byteSize
        files.push({ path: item.relPath, content, encoding: 'utf8', size: byteSize })
      }

      if (!hasRecognizablePluginContent(files)) continue
      const summary = summarizeBundleFiles(files)
      const manifestFile = files.find((f) => PLUGIN_MANIFEST_SET.has(f.path.toLowerCase()))
      let manifest = {}
      if (manifestFile) {
        try {
          manifest = JSON.parse(manifestFile.content) || {}
        } catch {
          manifest = {}
        }
      }

      const id = slugify(manifest.id || slug)
      const name = typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim().slice(0, 80) : slug
      const displayName =
        typeof manifest.displayName === 'string' && manifest.displayName.trim()
          ? manifest.displayName.trim().slice(0, 80)
          : undefined
      const version =
        typeof manifest.version === 'string' && manifest.version.trim() ? manifest.version.trim().slice(0, 32) : '1.0.0'
      const manifestBounds = extractManifestAppVersionBounds(manifest)
      const minAppVersion = manifestBounds.minAppVersion || summary.minAppVersion
      const maxAppVersion = manifestBounds.maxAppVersion || summary.maxAppVersion
      const description =
        typeof manifest.description === 'string' && manifest.description.trim()
          ? manifest.description.trim().slice(0, 1200)
          : `Official Atrium plugin (${name}).`
      const rawAuthorObj =
        manifest.author && typeof manifest.author === 'object' ? manifest.author : null
      const manifestAuthorName =
        typeof manifest.author === 'string'
          ? manifest.author.trim()
          : typeof rawAuthorObj?.name === 'string'
            ? rawAuthorObj.name.trim()
            : ''

      let commitAvatar = null
      let commitAuthorLogin = ''
      let commitAuthorName = ''
      let commitTs = 0
      try {
        const commitsRes = await fetcher(
          `https://api.github.com/repos/${githubRepo}/commits?path=${encodeURIComponent(`plugins/${slug}`)}&per_page=1`,
          { method: 'GET', headers },
        )
        if (commitsRes.ok) {
          const commits = await commitsRes.json().catch(() => null)
          const latest = Array.isArray(commits) ? commits[0] : null
          commitAvatar = validateAvatar(latest?.author?.avatar_url)
          commitAuthorLogin = typeof latest?.author?.login === 'string' ? latest.author.login.trim() : ''
          commitAuthorName =
            typeof latest?.commit?.author?.name === 'string' ? latest.commit.author.name.trim() : ''
          const dateStr = latest?.commit?.committer?.date || latest?.commit?.author?.date
          const parsedTs = typeof dateStr === 'string' ? Date.parse(dateStr) : NaN
          if (Number.isFinite(parsedTs) && parsedTs > 0) commitTs = parsedTs
        }
      } catch {
        /* ignore commit metadata lookup failure */
      }

      const matchedContrib = commitAuthorLogin ? contribMap.get(commitAuthorLogin.toLowerCase()) : null
      const resolvedAvatar =
        validateAvatar(rawAuthorObj?.avatar) ?? commitAvatar ?? validateAvatar(matchedContrib?.avatar) ?? null
      const resolvedAuthorName =
        (manifestAuthorName || commitAuthorName || commitAuthorLogin || githubRepo.split('/')[0] || 'Atrium')
          .slice(0, 64)
      const tags = sanitizeTags(manifest.tags)
      const finalTags = tags.length > 0 ? tags : summary.hasTheme ? ['theme', 'official'] : ['official']
      const stamp = commitTs || now

      entries.push({
        plugin: {
          id,
          name,
          ...(displayName ? { displayName } : {}),
          version,
          ...(minAppVersion ? { minAppVersion } : {}),
          ...(maxAppVersion ? { maxAppVersion } : {}),
          description,
          ...(typeof manifest.category === 'string' && manifest.category.trim()
            ? { category: manifest.category.trim().slice(0, 32) }
            : summary.hasTheme
              ? { category: 'Theme' }
              : {}),
          tags: finalTags,
          section: 'official',
          status: 'approved',
          submissionKind: 'bundle',
          repoUrl: `https://github.com/${githubRepo}/tree/main/plugins/${encodeURIComponent(slug)}`,
          author: {
            name: resolvedAuthorName,
            email: typeof rawAuthorObj?.email === 'string' ? rawAuthorObj.email.trim().toLowerCase() : '',
            avatar: resolvedAvatar,
            role: 'co-contributor',
          },
          skillNames: summary.skillNames,
          commandNames: summary.commandNames,
          ruleFiles: summary.ruleFiles,
          mcpCount: summary.mcpCount,
          hasHooks: summary.hasHooks,
          hasScripts: summary.hasScripts,
          ...(summary.hasTheme ? { hasTheme: true } : {}),
          ...(summary.hasBootAnimation ? { hasBootAnimation: true } : {}),
          ...(summary.features.length > 0 ? { features: summary.features } : {}),
          ...(summary.requiresUnlock ? { requiresUnlock: true } : {}),
          ...(summary.unlockModels.length > 0 ? { unlockModels: summary.unlockModels } : {}),
          fileCount: summary.fileCount,
          totalBytes: summary.totalBytes,
          installCount: 0,
          createdAt: stamp,
          updatedAt: stamp,
        },
        files,
      })
    }

    if (entries.length > 0 || !cached?.entries?.length) {
      await store
        .putJson(REPO_PLUGINS_CACHE_KEY, {
          repo: githubRepo,
          fetchedAt: now,
          entries,
        })
        .catch(() => undefined)
    }
    return entries
  } catch {
    return cached?.repo === githubRepo && Array.isArray(cached.entries) ? cached.entries : []
  }
}

async function readShardedInstallCount(store, id) {
  const sharded = await store.getJson(`${INSTALL_COUNT_PREFIX}${id}`).catch(() => null)
  if (typeof sharded === 'number' && Number.isFinite(sharded) && sharded >= 0) {
    return Math.floor(sharded)
  }
  const legacyRepo = await store.getJson(`${REPO_INSTALL_COUNT_PREFIX}${id}`).catch(() => null)
  if (typeof legacyRepo === 'number' && Number.isFinite(legacyRepo) && legacyRepo >= 0) {
    return Math.floor(legacyRepo)
  }
  return null
}

async function hydrateInstallCount(store, plugin) {
  const base =
    typeof plugin?.installCount === 'number' && Number.isFinite(plugin.installCount) && plugin.installCount > 0
      ? Math.floor(plugin.installCount)
      : 0
  const sharded = await readShardedInstallCount(store, plugin.id)
  const merged = sharded !== null ? Math.max(base, sharded) : base
  if (merged === plugin.installCount) return plugin
  return { ...plugin, installCount: merged }
}

async function loadMergedCatalog(store, opts = {}, ghContributors = null) {
  const [manualItems, repoEntries] = await Promise.all([
    loadCatalog(store),
    loadRepoOfficialPlugins(store, opts, ghContributors),
  ])
  // Official plugins from the repository always take precedence over KV catalog entries with the same id.
  const repoPlugins = repoEntries.map((e) => e?.plugin).filter((p) => Boolean(p?.id))
  const repoIds = new Set(repoPlugins.map((p) => p.id))
  const nonShadowedManual = manualItems.filter((i) => i?.id && !repoIds.has(i.id))
  return Promise.all([...repoPlugins, ...nonShadowedManual].map((p) => hydrateInstallCount(store, p)))
}

export async function handleMarketRequest(request, store, opts = {}) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS })
  }
  if (!store) {
    return jsonResponse({ error: 'Marketplace KV storage is not configured.' }, 503)
  }

  const url = new URL(request.url)
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now()

  if (request.method === 'GET' && path === '/healthz') {
    const ghContributors = await loadGithubContributors(store, opts)
    const items = await loadMergedCatalog(store, opts, ghContributors)
    return jsonResponse({
      ok: true,
      githubRepo: typeof opts.githubRepo === 'string' && opts.githubRepo.trim() ? opts.githubRepo.trim() : null,
      contributorCount: ghContributors.size,
      officialCount: items.filter((i) => i.status === 'approved' && i.section === 'official').length,
      communityCount: items.filter((i) => i.status === 'approved' && i.section !== 'official').length,
      pendingCount: items.filter((i) => i.status === 'pending').length,
    })
  }

  if (request.method === 'GET' && path === '/api/market/me') {
    const user = await verifyUser(request, store, opts)
    if (!user) {
      return jsonResponse({
        authenticated: false,
        isCoContributor: false,
        isReviewer: false,
        pendingCount: 0,
      })
    }
    let pendingCount = 0
    if (user.isReviewer) {
      const items = await loadCatalog(store)
      pendingCount = items.filter((i) => i.status === 'pending').length
    }
    return jsonResponse({
      authenticated: true,
      email: user.email,
      displayName: user.displayName,
      avatar: user.avatar,
      ...(user.githubLogin ? { githubLogin: user.githubLogin } : {}),
      isCoContributor: user.isCoContributor,
      isReviewer: user.isReviewer,
      pendingCount,
    })
  }

  if (request.method === 'GET' && path === '/api/market/catalog') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase()
    const section = (url.searchParams.get('section') || '').trim().toLowerCase()
    const approved = sortNewestFirst((await loadMergedCatalog(store, opts)).filter((i) => i.status === 'approved'))
    const official =
      !section || section === 'official'
        ? approved.filter((i) => i.section === 'official' && matchesQuery(i, q)).map(serializePublicPlugin)
        : []
    const community =
      !section || section === 'community'
        ? approved.filter((i) => i.section !== 'official' && matchesQuery(i, q)).map(serializePublicPlugin)
        : []
    return jsonResponse({ official, community })
  }

  if (request.method === 'GET' && path === '/api/market/my-submissions') {
    const user = await verifyUser(request, store, opts)
    if (!user) return jsonResponse({ error: 'Authentication required.' }, 401)
    const mine = sortNewestFirst(
      (await loadCatalog(store)).filter((i) => i.author?.email?.toLowerCase() === user.email),
    )
    const items = await Promise.all(mine.map((item) => hydrateInstallCount(store, item).then(stripReviewerPii)))
    return jsonResponse({ items })
  }

  if (request.method === 'GET' && path === '/api/market/review/queue') {
    const user = await verifyUser(request, store, opts)
    if (!user) return jsonResponse({ error: 'Authentication required.' }, 401)
    if (!user.isReviewer) return jsonResponse({ error: 'Reviewer permission required.' }, 403)
    const all = await Promise.all(sortNewestFirst(await loadCatalog(store)).map((item) => hydrateInstallCount(store, item)))
    return jsonResponse({
      pending: all.filter((i) => i.status === 'pending'),
      approved: all.filter((i) => i.status === 'approved'),
      rejected: all.filter((i) => i.status === 'rejected'),
    })
  }

  const pingMatch = /^\/api\/market\/plugins\/([^/]+)\/install-ping$/.exec(path)
  if (request.method === 'POST' && pingMatch) {
    const id = safeDecodePathSegment(pingMatch[1])
    if (!id || id.length > 96) {
      return jsonResponse({ error: 'Invalid URL-encoded plugin identifier.' }, 400)
    }

    const repoEntries = await loadRepoOfficialPlugins(store, opts)
    const repoMatch = repoEntries.find((e) => e?.plugin?.id === id)
    let targetPlugin = repoMatch?.plugin ?? null

    if (!targetPlugin) {
      const items = await loadCatalog(store)
      const catalogMatch = items.find((i) => i.id === id)
      if (!catalogMatch) return jsonResponse({ error: 'Plugin not found.' }, 404)
      if (catalogMatch.status !== 'approved') return jsonResponse({ error: 'Plugin is not published.' }, 403)
      targetPlugin = catalogMatch
    }

    const rate = await checkInstallPingRateLimit(store, getClientIp(request), nowFn(), opts)
    if (!rate.allowed) {
      return jsonResponse(
        { error: 'Too many install pings. Please try again later.' },
        429,
        { 'retry-after': String(rate.retryAfterSeconds) },
      )
    }

    const baseCount =
      typeof targetPlugin.installCount === 'number' && Number.isFinite(targetPlugin.installCount) && targetPlugin.installCount > 0
        ? Math.floor(targetPlugin.installCount)
        : 0
    const existingSharded = await readShardedInstallCount(store, id)
    const prevCount = existingSharded !== null ? Math.max(baseCount, existingSharded) : baseCount
    const nextCount = prevCount + 1
    // Store install counts in per-plugin sharded KV keys so unauthenticated pings never clobber catalog:index.
    await store.putJson(`${INSTALL_COUNT_PREFIX}${id}`, nextCount)
    return jsonResponse({ ok: true, installCount: nextCount })
  }

  const pluginMatch = /^\/api\/market\/plugins\/([^/]+)$/.exec(path)
  if (request.method === 'GET' && pluginMatch) {
    const id = safeDecodePathSegment(pluginMatch[1])
    if (!id) return jsonResponse({ error: 'Invalid URL-encoded plugin identifier.' }, 400)
    // An official plugin from the repository always wins over a catalog entry with the same id.
    const officialEntry = (await loadRepoOfficialPlugins(store, opts)).find((e) => e?.plugin?.id === id)
    if (officialEntry) {
      const versionBlock = checkDownloadAppVersion(officialEntry.plugin, request, url)
      if (versionBlock) return versionBlock
      return jsonResponse({
        plugin: serializePublicPlugin(await hydrateInstallCount(store, officialEntry.plugin)),
        files: officialEntry.files,
      })
    }
    const items = await loadCatalog(store)
    const plugin = items.find((i) => i.id === id)
    if (plugin) {
      let verifiedUser = null
      if (plugin.status !== 'approved') {
        verifiedUser = await verifyUser(request, store, opts)
        if (!verifiedUser) return jsonResponse({ error: 'Authentication required.' }, 401)
        const isAuthor = plugin.author?.email?.toLowerCase() === verifiedUser.email
        if (!isAuthor && !verifiedUser.isReviewer) {
          return jsonResponse({ error: 'Not authorized to inspect unapproved plugin.' }, 403)
        }
      }
      if (plugin.status === 'approved' || url.searchParams.get('intent') === 'install') {
        const versionBlock = checkDownloadAppVersion(plugin, request, url)
        if (versionBlock) return versionBlock
      }
      const hydrated = await hydrateInstallCount(store, plugin)
      const serialized =
        plugin.status === 'approved'
          ? serializePublicPlugin(hydrated)
          : verifiedUser?.isReviewer
            ? hydrated
            : stripReviewerPii(hydrated)
      const bundle = plugin.submissionKind === 'bundle' ? await store.getJson(`bundle:${plugin.id}`) : null
      return jsonResponse({
        plugin: serialized,
        ...(Array.isArray(bundle?.files) ? { files: bundle.files } : {}),
      })
    }
    return jsonResponse({ error: 'Plugin not found.' }, 404)
  }

  if (request.method === 'POST' && path === '/api/market/plugins') {
    const user = await verifyUser(request, store, opts)
    if (!user) return jsonResponse({ error: 'Authentication required.' }, 401)

    let body
    try {
      body = await request.json()
    } catch {
      return jsonResponse({ error: 'Invalid JSON request body.' }, 400)
    }

    const name = typeof body.name === 'string' ? body.name.trim() : ''
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim().slice(0, 80) : undefined
    const version = typeof body.version === 'string' && body.version.trim() ? body.version.trim().slice(0, 32) : '1.0.0'
    const rawMinAppVersion = typeof body.minAppVersion === 'string' ? body.minAppVersion.trim() : ''
    const rawMaxAppVersion = typeof body.maxAppVersion === 'string' ? body.maxAppVersion.trim() : ''
    const bodyMinAppVersion = rawMinAppVersion ? normalizeAppVersion(rawMinAppVersion) : undefined
    const bodyMaxAppVersion = rawMaxAppVersion ? normalizeAppVersion(rawMaxAppVersion) : undefined
    if (rawMinAppVersion && !bodyMinAppVersion) {
      return jsonResponse({ error: 'Invalid minAppVersion format (expected semver like 1.3.1).' }, 400)
    }
    if (rawMaxAppVersion && !bodyMaxAppVersion) {
      return jsonResponse({ error: 'Invalid maxAppVersion format (expected semver like 2.0.0).' }, 400)
    }
    const description = typeof body.description === 'string' ? body.description.trim() : ''
    const submissionKind = body.submissionKind === 'github' ? 'github' : body.submissionKind === 'bundle' ? 'bundle' : null

    if (name.length < 2 || name.length > 80) {
      return jsonResponse({ error: 'Plugin name must be between 2 and 80 characters.' }, 400)
    }
    if (!description || description.length > 1200) {
      return jsonResponse({ error: 'Description is required and must be <= 1200 characters.' }, 400)
    }
    if (!submissionKind) {
      return jsonResponse({ error: 'submissionKind must be "bundle" or "github".' }, 400)
    }

    const targetSection = body.targetSection === 'official' ? 'official' : 'community'
    if (targetSection === 'official' && !user.isCoContributor) {
      return jsonResponse({ error: 'Only verified Co-contributors can publish directly to Official Plugins.' }, 403)
    }

    let sanitizedFiles = []
    let summary = {
      skillNames: Array.isArray(body.skillNames) ? body.skillNames.filter((s) => typeof s === 'string').slice(0, 40) : [],
      commandNames: Array.isArray(body.commandNames) ? body.commandNames.filter((s) => typeof s === 'string').slice(0, 40) : [],
      ruleFiles: Array.isArray(body.ruleFiles) ? body.ruleFiles.filter((s) => typeof s === 'string').slice(0, 40) : [],
      mcpCount: Number.isFinite(Number(body.mcpCount)) ? Math.max(0, Math.floor(Number(body.mcpCount))) : 0,
      hasHooks: Boolean(body.hasHooks),
      hasScripts: false,
      hasTheme: Boolean(body.hasTheme),
      hasBootAnimation: Boolean(body.hasBootAnimation),
      features: sanitizePluginFeatures(body.features),
      requiresUnlock: Boolean(body.requiresUnlock),
      unlockModels: sanitizeUnlockModels(body.unlockModels),
      fileCount: 0,
      totalBytes: 0,
    }
    let repoUrl

    if (submissionKind === 'github') {
      if (!isValidGithubUrl(body.repoUrl)) {
        return jsonResponse({ error: 'Valid GitHub repository URL is required.' }, 400)
      }
      repoUrl = body.repoUrl.trim()
    } else {
      if (!Array.isArray(body.files) || body.files.length === 0) {
        return jsonResponse({ error: 'Bundle submission requires at least one file.' }, 400)
      }
      if (body.files.length > MAX_BUNDLE_FILES) {
        return jsonResponse({ error: `Bundle exceeds maximum of ${MAX_BUNDLE_FILES} files.` }, 400)
      }
      let totalSize = 0
      const seenPaths = new Set()
      for (const rawFile of body.files) {
        const cleanPath = sanitizeBundlePath(rawFile?.path)
        if (!cleanPath) {
          return jsonResponse({ error: `Invalid or forbidden bundle path: ${String(rawFile?.path || '')}` }, 400)
        }
        if (seenPaths.has(cleanPath)) continue
        seenPaths.add(cleanPath)

        const encoding = rawFile?.encoding === 'base64' ? 'base64' : 'utf8'
        const content = typeof rawFile?.content === 'string' ? rawFile.content : ''
        const approxSize = encoding === 'base64' ? Math.floor((content.length * 3) / 4) : content.length
        if (approxSize > MAX_SINGLE_FILE_BYTES) {
          return jsonResponse({ error: `File "${cleanPath}" exceeds 512KB limit.` }, 400)
        }
        totalSize += approxSize
        if (totalSize > MAX_TOTAL_BUNDLE_BYTES) {
          return jsonResponse({ error: 'Total plugin bundle size exceeds 2MB limit.' }, 400)
        }
        sanitizedFiles.push({ path: cleanPath, content, encoding, size: approxSize })
      }
      if (!hasRecognizablePluginContent(sanitizedFiles)) {
        return jsonResponse({ error: 'Plugin bundle must include plugin.json, SKILL.md, commands, rules, or MCP config.' }, 400)
      }
      summary = summarizeBundleFiles(sanitizedFiles)
    }

    if (targetSection !== 'official') {
      summary = {
        ...summary,
        features: summary.features.filter((f) => !OFFICIAL_ONLY_FEATURES.has(f)),
        requiresUnlock: false,
        unlockModels: [],
      }
    }

    let minAppVersion = bodyMinAppVersion
    if (summary.minAppVersion && (!minAppVersion || compareSemver(summary.minAppVersion, minAppVersion) > 0)) {
      minAppVersion = summary.minAppVersion
    }
    let maxAppVersion = bodyMaxAppVersion
    if (summary.maxAppVersion && (!maxAppVersion || compareSemver(summary.maxAppVersion, maxAppVersion) < 0)) {
      maxAppVersion = summary.maxAppVersion
    }
    if (minAppVersion && maxAppVersion && compareSemver(minAppVersion, maxAppVersion) > 0) {
      return jsonResponse({ error: 'minAppVersion cannot be greater than maxAppVersion.' }, 400)
    }

    const now = nowFn()
    const items = await loadCatalog(store)
    // Ids of official plugins published from the repository are reserved, so a submission can never
    // take (and shadow) one of them.
    const repoIds = new Set((await loadRepoOfficialPlugins(store, opts)).map((e) => e?.plugin?.id).filter(Boolean))
    const baseId = slugify(name)
    let id = baseId
    let suffix = 2
    while (items.some((i) => i.id === id) || repoIds.has(id)) {
      id = `${baseId}-${suffix++}`
    }

    const authorNameRaw = typeof body.authorDisplayName === 'string' ? body.authorDisplayName.trim().slice(0, 64) : ''
    const authorAvatar = validateAvatar(body.authorAvatar) ?? user.avatar ?? null
    const isOfficial = targetSection === 'official'

    const listing = {
      id,
      name,
      ...(displayName ? { displayName } : {}),
      version,
      ...(minAppVersion ? { minAppVersion } : {}),
      ...(maxAppVersion ? { maxAppVersion } : {}),
      description,
      ...(typeof body.category === 'string' && body.category.trim() ? { category: body.category.trim().slice(0, 32) } : {}),
      tags: sanitizeTags(body.tags),
      section: targetSection,
      status: isOfficial ? 'approved' : 'pending',
      submissionKind,
      ...(repoUrl ? { repoUrl } : {}),
      ...(typeof body.homepage === 'string' && /^https?:\/\//i.test(body.homepage.trim()) ? { homepage: body.homepage.trim() } : {}),
      author: {
        name: authorNameRaw || user.displayName || user.email,
        email: user.email,
        avatar: authorAvatar,
        role: user.isCoContributor ? 'co-contributor' : 'community',
      },
      skillNames: summary.skillNames,
      commandNames: summary.commandNames,
      ruleFiles: summary.ruleFiles,
      mcpCount: summary.mcpCount,
      hasHooks: summary.hasHooks,
      hasScripts: summary.hasScripts,
      ...(summary.hasTheme ? { hasTheme: true } : {}),
      ...(summary.hasBootAnimation ? { hasBootAnimation: true } : {}),
      ...(summary.features.length > 0 ? { features: summary.features } : {}),
      ...(summary.requiresUnlock ? { requiresUnlock: true } : {}),
      ...(summary.unlockModels?.length > 0 ? { unlockModels: summary.unlockModels } : {}),
      fileCount: summary.fileCount,
      totalBytes: summary.totalBytes,
      installCount: 0,
      createdAt: now,
      updatedAt: now,
      ...(isOfficial ? { reviewedBy: user.email, reviewedAt: now } : {}),
    }

    if (submissionKind === 'bundle') {
      await store.putJson(`bundle:${id}`, { files: sanitizedFiles })
    }
    await saveCatalog(store, [listing, ...items])
    return jsonResponse({ plugin: listing }, 201)
  }

  const reviewMatch = /^\/api\/market\/review\/([^/]+)$/.exec(path)
  if (request.method === 'POST' && reviewMatch) {
    const user = await verifyUser(request, store, opts)
    if (!user) return jsonResponse({ error: 'Authentication required.' }, 401)
    if (!user.isReviewer) return jsonResponse({ error: 'Reviewer permission required.' }, 403)

    const id = safeDecodePathSegment(reviewMatch[1])
    if (!id) return jsonResponse({ error: 'Invalid URL-encoded plugin identifier.' }, 400)
    let body
    try {
      body = await request.json()
    } catch {
      return jsonResponse({ error: 'Invalid JSON request body.' }, 400)
    }

    const decision = body.decision === 'approve' ? 'approve' : body.decision === 'reject' ? 'reject' : null
    if (!decision) return jsonResponse({ error: 'decision must be "approve" or "reject".' }, 400)

    const items = await loadCatalog(store)
    const idx = items.findIndex((i) => i.id === id)
    if (idx === -1) return jsonResponse({ error: 'Plugin not found.' }, 404)

    const existing = items[idx]
    const now = nowFn()
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : ''
    let nextSection = existing.section || 'community'
    if (decision === 'approve' && body.section === 'official' && user.isCoContributor) {
      nextSection = 'official'
    } else if (decision === 'approve' && body.section === 'community') {
      nextSection = 'community'
    }

    const updated = {
      ...existing,
      section: nextSection,
      status: decision === 'approve' ? 'approved' : 'rejected',
      reviewedBy: user.email,
      reviewedAt: now,
      updatedAt: now,
      ...(note ? { reviewNote: note } : { reviewNote: undefined }),
    }
    if (!note) delete updated.reviewNote

    items[idx] = updated
    await saveCatalog(store, items)
    return jsonResponse({ plugin: updated })
  }

  if (request.method === 'DELETE' && pluginMatch) {
    const user = await verifyUser(request, store, opts)
    if (!user) return jsonResponse({ error: 'Authentication required.' }, 401)

    const id = safeDecodePathSegment(pluginMatch[1])
    if (!id) return jsonResponse({ error: 'Invalid URL-encoded plugin identifier.' }, 400)
    const items = await loadCatalog(store)
    const target = items.find((i) => i.id === id)
    if (!target) return jsonResponse({ error: 'Plugin not found.' }, 404)

    const isAuthor = target.author?.email?.toLowerCase() === user.email
    if (!isAuthor && !user.isReviewer) {
      return jsonResponse({ error: 'Only the author or an official reviewer can delete this submission.' }, 403)
    }

    if (target.submissionKind === 'bundle') {
      await store.delete(`bundle:${id}`)
    }
    await store.delete(`${INSTALL_COUNT_PREFIX}${id}`).catch(() => undefined)
    await saveCatalog(store, items.filter((i) => i.id !== id))
    return jsonResponse({ ok: true })
  }

  return jsonResponse({ error: 'Not found.' }, 404)
}
