// Atrium official account lifecycle, OAuth loopback login, and managed provider sync.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { join } from 'node:path'
import QRCode from 'qrcode'
import {
  CATEGORY_DEFAULT_KEY_GROUPS,
  classifyModelSubscriptionCategory,
  getCategoryPlan,
  getCategoryPlanById,
  getDefaultKeyGroupForModel,
  getNextMondayUtcIso,
  groupModelsByVendor,
  isStagingOrigin,
  isUnfilteredDeepseekModel,
  isValidAvatarValue,
  RELAYPULSE_DEFAULT_ORIGIN,
  RELAYPULSE_PROD_ORIGIN,
  selectDefaultAtriumCloudModels,
  UNFILTERED_DEEPSEEK_GROUP_ID,
  UNFILTERED_DEEPSEEK_MODELS,
  USER_SUBSCRIPTIONS_PAUSED,
} from '../shared/relaypulse.ts'
import type {
  CategorySubscriptionInfo,
  PluginFeatureId,
  RechargeCreateOrderRequest,
  RechargeOrderInfo,
  RechargeOrderStatusResult,
  RelayPulseAccountState,
  RelayPulseOAuthResult,
  RelayPulseSubscriptionInfo,
  SubscriptionCategory,
  SubscriptionTierLevel,
  TokenUsage,
} from '../shared/types.ts'
import { tr } from './locale.ts'
import { netFetch } from './net.ts'
import { renderAtriumOAuthPage } from './oauth_page.ts'
import { getSecret, secretKey, setSecret } from './secrets.ts'
import type { SettingsStore } from './settings.ts'
import { readJson, removeFile, writeJson } from './store.ts'

const SESSION_SECRET_NAME = 'sessionToken'
const API_KEY_SECRET_NAME = 'apiKey'
const ACCOUNT_ID = 'relaypulse'
const SUBSCRIPTION_CATEGORIES: readonly SubscriptionCategory[] = ['gpt', 'claude', 'gemini', 'deepseek', 'zhipu', 'kimi']
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000

interface PersistedAccount {
  origin: string
  stagingAgreementAccepted?: boolean
  stagingAgreementAcceptedAt?: number
  connected: boolean
  email?: string
  displayName?: string
  oauthProvider?: string | null
  hasPassword?: boolean
  avatar?: string | null
  avatarCustom?: boolean
  remoteAvatar?: string | null
  balanceCny?: number
  specialBalanceUsd?: number
  usedCny?: number
  todayUsedCny?: number
  todayCalls?: number
  keyGroup?: string
  unlockedGroups?: string[]
  subscription?: RelayPulseSubscriptionInfo | null
  subscriptions?: Partial<Record<SubscriptionCategory, CategorySubscriptionInfo>>
  sessionExpiresAt?: number
  sessionValid?: boolean
  providerId?: string
  availableModels?: string[]
  lastSyncedAt?: number
}

interface RawServerCategorySubscription extends Partial<CategorySubscriptionInfo> {
  plan_id?: string
  price_cny?: number
  remaining_percent?: number
  used_percent?: number
  days_remaining?: number | null
  cycle_reset_at?: string | number
  starts_at?: string | number
  expires_at?: string | number
  expires_at_formatted?: string | null
  preferred_key_group?: string
}

interface PortalUserPayload {
  email?: string
  display_name?: string
  oauth_provider?: string | null
  oauth_username?: string | null
  has_password?: boolean
  apiKey?: string
  avatar?: string | null
  balance_cny?: number
  special_balance_usd?: number
  used_cny?: number
  today_used_cny?: number
  today_calls?: number
  group?: string
  key_group?: string
  unlocked_groups?: string[]
  subscription?: {
    tier?: string
    name?: string
    status?: string
    active?: boolean
    remaining_percent?: number
    used_percent?: number
    days_remaining?: number | null
    expires_at_formatted?: string | null
  } | null
  subscriptions?: Partial<Record<SubscriptionCategory, RawServerCategorySubscription>>
}

function normalizeUnlockedGroups(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.trim().toLowerCase()
    if (clean && !out.includes(clean)) out.push(clean)
  }
  return out
}

function sanitizeUpstreamMessage(text: string): string {
  return text
    .replace(/https?:\/\/[a-z0-9.-]*rpulse\.top[^\s)"']*/gi, 'Atrium Cloud')
    .replace(/\b[a-z0-9.-]*rpulse\.top\b/gi, 'Atrium Cloud')
    .replace(/RelayPulse/gi, 'Atrium')
}

// Messages thrown from more than one place.
function notSignedInMessage(): string {
  return tr('尚未登录 Atrium 账号', 'You are not signed in to an Atrium account.')
}

function sessionExpiredForPasswordMessage(): string {
  return tr('会话已过期，请先重新验证登录再设置密码', 'Your session has expired. Sign in again before you set a password.')
}

function sessionExpiredForGroupMessage(): string {
  return tr('会话已过期，请重新登录账号后再切换分组', 'Your session has expired. Sign in again before you switch key groups.')
}

function signInBeforeTopUpMessage(): string {
  return tr('请先登录 Atrium 账号后再充值', 'Sign in to your Atrium account before you top up.')
}

function signInBeforeUnlockMessage(): string {
  return tr('请先登录 Atrium 账号后再解锁该官方插件。', 'Sign in to your Atrium account before you unlock this official plugin.')
}

function orderNumberRequiredMessage(): string {
  return tr('订单号不能为空', 'The order number is required.')
}

function normalizeOrigin(raw?: string): string {
  const clean = (raw || '').trim().replace(/\/+$/, '')
  if (!clean) return RELAYPULSE_DEFAULT_ORIGIN
  try {
    const u = new URL(clean)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return RELAYPULSE_DEFAULT_ORIGIN
    return u.origin
  } catch {
    return RELAYPULSE_DEFAULT_ORIGIN
  }
}

function mapSubscription(raw: PortalUserPayload['subscription']): RelayPulseSubscriptionInfo | null {
  if (!raw || !raw.active) return null
  return {
    tier: String(raw.tier || ''),
    name: String(raw.name || tr('月度订阅', 'Monthly plan')),
    status: String(raw.status || 'active'),
    active: Boolean(raw.active),
    remainingPercent: Number(raw.remaining_percent ?? 100),
    usedPercent: Number(raw.used_percent ?? 0),
    daysRemaining: raw.days_remaining ?? null,
    expiresAtFormatted: raw.expires_at_formatted ?? null,
  }
}

function formatDateYmd(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso.slice(0, 10)
  return new Date(ms).toISOString().slice(0, 10)
}

function toIsoTimestamp(raw: string | number | undefined, fallbackIso: string): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) return new Date(raw).toISOString()
  if (typeof raw === 'string' && raw.trim()) {
    if (/^\d+$/.test(raw.trim())) return new Date(Number(raw.trim())).toISOString()
    const ms = Date.parse(raw)
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
  }
  return fallbackIso
}

function normalizeCategorySubscription(
  raw: RawServerCategorySubscription | undefined,
  nowMs = Date.now(),
): CategorySubscriptionInfo | null {
  if (!raw) return null
  const rawPlanId = raw.planId || raw.plan_id
  const plan =
    (rawPlanId ? getCategoryPlanById(rawPlanId) : undefined) ||
    (raw.category && raw.level ? getCategoryPlan(raw.category, raw.level) : undefined)
  if (!plan) return null

  const startedAt = toIsoTimestamp(raw.startedAt ?? raw.starts_at, new Date(nowMs).toISOString())
  const expiresAt = toIsoTimestamp(raw.expiresAt ?? raw.expires_at, new Date(nowMs + THIRTY_DAYS_MS).toISOString())
  const expiresMs = Date.parse(expiresAt)
  const active = raw.status !== 'expired' && Number.isFinite(expiresMs) && expiresMs > nowMs

  let cycleResetAt = toIsoTimestamp(raw.cycleResetAt ?? raw.cycle_reset_at, getNextMondayUtcIso(nowMs))
  if (active && nowMs >= Date.parse(cycleResetAt)) {
    cycleResetAt = getNextMondayUtcIso(nowMs)
  }

  const rawRem = raw.remainingPercent ?? raw.remaining_percent
  const rawUsed = raw.usedPercent ?? raw.used_percent
  const remainingPercent = active
    ? (typeof rawRem === 'number' && Number.isFinite(rawRem)
        ? Math.max(0, Math.min(100, Math.round(rawRem)))
        : typeof rawUsed === 'number' && Number.isFinite(rawUsed)
          ? Math.max(0, Math.min(100, Math.round(100 - rawUsed)))
          : 100)
    : 0
  const usedPercent = Math.max(0, 100 - remainingPercent)
  const rawDays = raw.daysRemaining ?? raw.days_remaining
  const daysRemaining = active
    ? (typeof rawDays === 'number' && Number.isFinite(rawDays)
        ? Math.max(1, Math.round(rawDays))
        : Math.max(1, Math.ceil((expiresMs - nowMs) / 86_400_000)))
    : 0

  return {
    category: plan.category,
    level: plan.level,
    planId: plan.id,
    name: raw.name || plan.name,
    status: active ? 'active' : 'expired',
    active,
    priceCny: Number(raw.priceCny ?? raw.price_cny ?? plan.priceCny) || plan.priceCny,
    remainingPercent,
    usedPercent,
    daysRemaining,
    cycleResetAt,
    startedAt,
    expiresAt,
    expiresAtFormatted: raw.expiresAtFormatted || (raw.expires_at_formatted ? raw.expires_at_formatted.slice(0, 10) : formatDateYmd(expiresAt)),
    preferredKeyGroup: raw.preferredKeyGroup || raw.preferred_key_group || plan.preferredKeyGroup,
    source: raw.source === 'atrium' ? 'atrium' : 'remote',
  }
}

function normalizeCategorySubscriptionsMap(
  raw: (Partial<Record<SubscriptionCategory, RawServerCategorySubscription>> & { domestic?: RawServerCategorySubscription }) | undefined,
  nowMs = Date.now(),
): Partial<Record<SubscriptionCategory, CategorySubscriptionInfo>> | undefined {
  if (!raw) return undefined
  const out: Partial<Record<SubscriptionCategory, CategorySubscriptionInfo>> = {}
  let count = 0
  for (const cat of SUBSCRIPTION_CATEGORIES) {
    const normalized = normalizeCategorySubscription(raw[cat], nowMs)
    if (normalized) {
      out[cat] = normalized
      count += 1
    }
  }
  // Migrate legacy combined 'domestic' entry to 'deepseek' smoothly if no explicit 'deepseek' exists.
  if (!out.deepseek && raw.domestic) {
    const legacyDomestic = raw.domestic
    const migratedPlanId = legacyDomestic.level === 'max' ? 'deepseek_max' : legacyDomestic.level === 'pro' ? 'deepseek_pro' : 'deepseek_standard'
    const normalized = normalizeCategorySubscription({ ...legacyDomestic, category: 'deepseek', planId: migratedPlanId }, nowMs)
    if (normalized) {
      out.deepseek = normalized
      count += 1
    }
  }
  return count > 0 ? out : undefined
}

function formatDisplayName(user: PortalUserPayload, fallbackEmail?: string): string | undefined {
  if (user.display_name) return user.display_name
  if (user.oauth_username) return user.oauth_username
  const email = user.email || fallbackEmail
  if (email && !email.endsWith('@oauth.rpulse.local')) return email
  return email ? tr('OAuth 用户', 'OAuth user') : undefined
}

function safeStateEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export class RelayPulseAccountManager {
  private dir: string
  private settings: SettingsStore
  private openExternal: (url: string) => Promise<void>
  private focusApp?: () => Promise<void>
  private onChange: (state: RelayPulseAccountState) => void
  private isFeatureEnabled?: (feature: PluginFeatureId) => boolean
  private state: PersistedAccount = { origin: RELAYPULSE_DEFAULT_ORIGIN, connected: false }
  private keyGroupLock: Promise<void> = Promise.resolve()

  private withKeyGroupLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.keyGroupLock
    let release!: () => void
    this.keyGroupLock = new Promise<void>((resolve) => {
      release = resolve
    })
    return prev
      .catch(() => undefined)
      .then(fn)
      .finally(() => {
        release()
      })
  }

  constructor(opts: {
    dir: string
    settings: SettingsStore
    openExternal: (url: string) => Promise<void>
    focusApp?: () => Promise<void>
    onChange: (state: RelayPulseAccountState) => void
    isFeatureEnabled?: (feature: PluginFeatureId) => boolean
  }) {
    this.dir = opts.dir
    this.settings = opts.settings
    this.openExternal = opts.openExternal
    this.focusApp = opts.focusApp
    this.onChange = opts.onChange
    this.isFeatureEnabled = opts.isFeatureEnabled
  }

  setFeatureChecker(fn: (feature: PluginFeatureId) => boolean): void {
    this.isFeatureEnabled = fn
  }

  private isUnfilteredDeepseekActive(): boolean {
    return Boolean(this.isFeatureEnabled?.('deepseek-unfiltered'))
  }

  private filePath(): string {
    return join(this.dir, 'relaypulse-account.json')
  }

  async load(): Promise<RelayPulseAccountState> {
    const saved = await readJson(this.filePath(), {} as Partial<PersistedAccount>)
    const connected = Boolean(saved.connected && saved.email)
    const stagingAgreementAccepted = Boolean(saved.stagingAgreementAccepted)
    let origin = normalizeOrigin(saved.origin)
    // Auto-migrate legacy disconnected staging configs back to Production
    // unless the user explicitly accepted the staging risk agreement.
    if (!connected && isStagingOrigin(origin) && !stagingAgreementAccepted) {
      origin = RELAYPULSE_DEFAULT_ORIGIN
    }
    const avatarCustom = Boolean(saved.avatarCustom)
    const remoteAvatar = saved.remoteAvatar ?? (!avatarCustom ? (saved.avatar ?? null) : null)
    this.state = {
      origin,
      stagingAgreementAccepted,
      stagingAgreementAcceptedAt: stagingAgreementAccepted ? saved.stagingAgreementAcceptedAt : undefined,
      connected,
      email: saved.email,
      displayName: saved.displayName,
      oauthProvider: saved.oauthProvider ?? null,
      hasPassword: saved.hasPassword,
      avatar: saved.avatar ?? null,
      avatarCustom,
      remoteAvatar,
      balanceCny: saved.balanceCny,
      specialBalanceUsd: saved.specialBalanceUsd,
      usedCny: saved.usedCny,
      todayUsedCny: saved.todayUsedCny,
      todayCalls: saved.todayCalls,
      keyGroup: saved.keyGroup,
      unlockedGroups: normalizeUnlockedGroups(saved.unlockedGroups),
      subscription: saved.subscription ?? null,
      subscriptions: normalizeCategorySubscriptionsMap(saved.subscriptions),
      sessionExpiresAt: saved.sessionExpiresAt,
      sessionValid: saved.sessionValid,
      providerId: saved.providerId,
      availableModels: saved.availableModels,
      lastSyncedAt: saved.lastSyncedAt,
    }
    return this.getState()
  }

  async getSessionToken(): Promise<string | null> {
    return getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
  }

  getState(): RelayPulseAccountState {
    const { remoteAvatar: _remoteAvatar, ...publicState } = this.state
    const subscriptions = normalizeCategorySubscriptionsMap(publicState.subscriptions)
    return {
      ...publicState,
      ...(subscriptions ? { subscriptions } : { subscriptions: undefined }),
    }
  }

  isConnected(): boolean {
    return Boolean(this.state.connected && this.state.email)
  }

  private async persist(): Promise<void> {
    await writeJson(this.filePath(), this.state)
    this.onChange(this.getState())
  }

  async setOrigin(
    rawOrigin: string,
    options?: { acceptStagingRisk?: boolean },
  ): Promise<RelayPulseAccountState> {
    const nextOrigin = normalizeOrigin(rawOrigin)
    if (isStagingOrigin(nextOrigin)) {
      if (!options?.acceptStagingRisk && !this.state.stagingAgreementAccepted) {
        throw new Error(
          tr(
            '切换到测试线路前，必须先阅读并同意《测试线路不稳定及费率风险协议》',
            'Read and accept the Staging Instability & Billing Risk Agreement before you switch to Staging.',
          ),
        )
      }
      this.state.stagingAgreementAccepted = true
      this.state.stagingAgreementAcceptedAt = Date.now()
    } else if (nextOrigin === RELAYPULSE_PROD_ORIGIN) {
      this.state.stagingAgreementAccepted = false
      this.state.stagingAgreementAcceptedAt = undefined
    }
    this.state.origin = nextOrigin
    await this.persist()
    return this.getState()
  }

  private async requestJson<T>(
    path: string,
    init: { method?: string; body?: unknown; token?: string | null; timeoutMs?: number } = {},
  ): Promise<{ status: number; data: T & { error?: string; message?: string } }> {
    const url = `${this.state.origin}${path}`
    const headers: Record<string, string> = {
      'x-atrium-client': 'atrium-desktop',
    }
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    if (init.token) headers['authorization'] = `Bearer ${init.token}`
    const timeoutMs = init.timeoutMs ?? 15_000
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new DOMException('Request timed out.', 'TimeoutError')), timeoutMs)
    timer.unref?.()
    try {
      const res = await netFetch(url, {
        method: init.method ?? 'GET',
        headers,
        signal: ac.signal,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      })
      const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string }
      return { status: res.status, data }
    } finally {
      clearTimeout(timer)
    }
  }

  async sendCode(email: string): Promise<{ ok: boolean; message: string }> {
    const clean = email.trim().toLowerCase()
    const { status, data } = await this.requestJson<{ success?: boolean; message?: string }>('/api/auth/send-code', {
      method: 'POST',
      body: { email: clean },
    })
    if (status >= 400) {
      throw new Error(
        sanitizeUpstreamMessage(
          data.error || data.message || tr(`发送验证码失败 (${status})`, `Could not send the code (${status})`),
        ),
      )
    }
    return {
      ok: true,
      message: sanitizeUpstreamMessage(data.message || tr('验证码已发送，请查收邮件', 'Code sent. Check your email.')),
    }
  }

  async loginEmail(req: {
    email: string
    code?: string
    password?: string
    newPassword?: string
  }): Promise<RelayPulseAccountState> {
    const clean = req.email.trim().toLowerCase()
    const payload: Record<string, string> = { email: clean }
    if (req.code?.trim()) {
      payload.code = req.code.trim()
      if (req.newPassword !== undefined) {
        const newPwd = req.newPassword.trim()
        if (newPwd) {
          if (newPwd.length < 6 || newPwd.length > 128) {
            throw new Error(tr('登录密码长度需为 6 至 128 位', 'The password must be 6 to 128 characters.'))
          }
          payload.new_password = newPwd
        }
      }
    }
    if (req.password) payload.password = req.password

    const endpoint = req.password && !req.code ? '/api/auth/password-login' : '/api/auth/login'
    const { status, data } = await this.requestJson<{
      success?: boolean
      user?: PortalUserPayload
      token?: string
      session_expires_at?: number
    }>(endpoint, { method: 'POST', body: payload })

    if (status >= 400 || !data.user || !data.token) {
      throw new Error(
        sanitizeUpstreamMessage(data.error || data.message || tr(`登录失败 (${status})`, `Sign-in failed (${status})`)),
      )
    }
    return this.applyLoginResult(data.user, data.token, data.session_expires_at, true)
  }

  async resetPassword(req: {
    email: string
    code: string
    newPassword: string
  }): Promise<{ ok: boolean; message: string; state: RelayPulseAccountState }> {
    const cleanEmail = req.email.trim().toLowerCase()
    const cleanCode = req.code.trim()
    const cleanPwd = req.newPassword.trim()
    if (!cleanEmail) throw new Error(tr('请输入邮箱地址', 'Enter your email address.'))
    if (!cleanCode) throw new Error(tr('请输入 6 位验证码', 'Enter the 6-digit code.'))
    if (cleanPwd.length < 6 || cleanPwd.length > 128) {
      throw new Error(tr('新密码长度需为 6 至 128 位', 'The new password must be 6 to 128 characters.'))
    }

    const { status, data } = await this.requestJson<{
      success?: boolean
      message?: string
      user?: PortalUserPayload
      token?: string
      session_expires_at?: number
    }>('/api/auth/reset-password', {
      method: 'POST',
      body: { email: cleanEmail, code: cleanCode, new_password: cleanPwd },
    })

    if (status >= 400 || !data.user || !data.token) {
      throw new Error(
        sanitizeUpstreamMessage(
          data.error || data.message || tr(`重置密码失败 (${status})`, `Could not reset the password (${status})`),
        ),
      )
    }
    const state = await this.applyLoginResult(data.user, data.token, data.session_expires_at, true)
    return {
      ok: true,
      message: sanitizeUpstreamMessage(data.message || tr('密码设置成功，已自动登录', 'Password set. You are signed in.')),
      state,
    }
  }

  async updatePassword(req: {
    oldPassword?: string
    newPassword: string
  }): Promise<{ ok: boolean; message: string; state: RelayPulseAccountState }> {
    if (!this.isConnected()) {
      throw new Error(tr('请先登录 Atrium 账号后再设置密码', 'Sign in to your Atrium account before you set a password.'))
    }
    const token = await getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
    if (!token) {
      this.state.sessionValid = false
      await this.persist()
      throw new Error(sessionExpiredForPasswordMessage())
    }
    const cleanPwd = req.newPassword.trim()
    if (cleanPwd.length < 6 || cleanPwd.length > 128) {
      throw new Error(tr('新密码长度需为 6 至 128 位', 'The new password must be 6 to 128 characters.'))
    }
    if (this.state.hasPassword && !req.oldPassword) {
      throw new Error(tr('请输入当前原密码', 'Enter your current password.'))
    }

    const { status, data } = await this.requestJson<{ success?: boolean; message?: string }>(
      '/api/user/password/update',
      {
        method: 'POST',
        body: {
          ...(req.oldPassword ? { old_password: req.oldPassword } : {}),
          new_password: cleanPwd,
        },
        token,
      },
    )

    if (status === 401) {
      this.state.sessionValid = false
      await this.persist()
      throw new Error(sessionExpiredForPasswordMessage())
    }
    if (status >= 400 || data.success === false) {
      throw new Error(
        sanitizeUpstreamMessage(
          data.error || data.message || tr(`保存密码失败 (${status})`, `Could not save the password (${status})`),
        ),
      )
    }

    this.state.hasPassword = true
    await this.persist()
    return {
      ok: true,
      message: sanitizeUpstreamMessage(data.message || tr('登录密码已保存', 'Password saved.')),
      state: this.getState(),
    }
  }

  async oauthStart(provider: 'google' | 'github', timeoutMs = 180_000): Promise<RelayPulseOAuthResult> {
    const expectedState = randomBytes(32).toString('hex')
    let resolveCb: (q: URLSearchParams) => void = () => undefined
    let rejectCb: (err: Error) => void = () => undefined
    const callbackPromise = new Promise<URLSearchParams>((resolve, reject) => {
      resolveCb = resolve
      rejectCb = reject
    })
    // Prevent spurious unhandledRejection if the callback rejects before openExternal resolves.
    callbackPromise.catch(() => undefined)

    const server = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (reqUrl.pathname !== '/oauth/callback') {
        res.writeHead(404)
        res.end('Not found')
        return
      }
      const providerName = provider === 'google' ? 'Google' : 'GitHub'
      const providerLabel = tr(`${providerName} 账号登录`, `${providerName} sign-in`)
      const returnedState = reqUrl.searchParams.get('state')
      if (!returnedState || !safeStateEqual(returnedState, expectedState)) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(
          renderAtriumOAuthPage({
            ok: false,
            title: tr('安全校验失败', 'Security check failed'),
            heading: tr('登录状态校验未通过', 'OAuth state verification failed'),
            message: tr(
              '回调缺少或包含无效的安全校验参数，请返回 Atrium 重新发起登录。',
              'Missing or invalid OAuth state parameter. Return to Atrium and start the sign-in again.',
            ),
            providerLabel,
          }),
        )
        rejectCb(new Error(tr('OAuth 状态校验失败', 'OAuth state mismatch.')))
        return
      }
      const errParam = reqUrl.searchParams.get('error')
      if (errParam) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(
          renderAtriumOAuthPage({
            ok: false,
            title: tr('授权未完成', 'Authorization not completed'),
            heading: tr('本次登录授权未完成', 'This sign-in was not authorized'),
            message: errParam,
            providerLabel,
          }),
        )
        rejectCb(new Error(errParam))
        return
      }
      if (reqUrl.searchParams.get('pending_token')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(
          renderAtriumOAuthPage({
            ok: true,
            title: tr('请返回 Atrium', 'Return to Atrium'),
            heading: tr('授权验证通过', 'Authorization verified'),
            message: tr('请回到 Atrium 完成最后一步确认。', 'Go back to Atrium to finish the last step.'),
            providerLabel,
          }),
        )
        resolveCb(reqUrl.searchParams)
        return
      }
      if (!reqUrl.searchParams.get('code')) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(
          renderAtriumOAuthPage({
            ok: false,
            title: tr('缺少授权码', 'Missing authorization code'),
            heading: tr('未能读取到授权凭证', 'No authorization code was received'),
            message: tr('请返回 Atrium 重新点击登录授权。', 'Go back to Atrium and start the sign-in again.'),
            providerLabel,
          }),
        )
        rejectCb(new Error(tr('未收到有效授权码', 'No valid authorization code was received.')))
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(
        renderAtriumOAuthPage({
          ok: true,
          title: tr('登录成功', 'Signed in'),
          heading: tr('欢迎来到 Atrium', 'Welcome to Atrium'),
          message: tr(
            `已通过 ${providerName} 完成登录与账号就绪，现在可以关闭此页面。`,
            `You are signed in with ${providerName} and your account is ready. You can close this page.`,
          ),
          providerLabel,
        }),
      )
      resolveCb(reqUrl.searchParams)
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })

    const timer = setTimeout(() => {
      rejectCb(new Error(tr('浏览器授权超时，请重试。', 'Browser authorization timed out. Try again.')))
    }, timeoutMs)

    try {
      const port = (server.address() as { port: number }).port
      const redirectUri = `http://127.0.0.1:${port}/oauth/callback`
      const startUrl = `${this.state.origin}/api/auth/oauth/${provider}?mode=desktop&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(expectedState)}`
      await this.openExternal(startUrl)

      const params = await callbackPromise
      const pendingToken = params.get('pending_token')
      if (pendingToken) {
        return {
          status: 'needs_email',
          pendingToken,
          provider,
          username: params.get('username') || undefined,
        }
      }

      const code = params.get('code')!
      const { status, data } = await this.requestJson<{
        success?: boolean
        user?: PortalUserPayload
        token?: string
        session_expires_at?: number
      }>('/api/auth/oauth/exchange', { method: 'POST', body: { code } })

      if (status >= 400 || !data.user || !data.token) {
        throw new Error(
          sanitizeUpstreamMessage(
            data.error ||
              data.message ||
              tr(`OAuth 换取会话失败 (${status})`, `Could not finish the OAuth sign-in (${status})`),
          ),
        )
      }
      const state = await this.applyLoginResult(data.user, data.token, data.session_expires_at, true)
      void this.focusApp?.().catch(() => undefined)
      return { status: 'signed_in', state }
    } finally {
      clearTimeout(timer)
      server.close()
    }
  }

  async oauthBindEmail(req: { pendingToken: string; email: string; code: string }): Promise<RelayPulseAccountState> {
    const { status, data } = await this.requestJson<{
      success?: boolean
      user?: PortalUserPayload
      token?: string
      session_expires_at?: number
    }>('/api/auth/oauth/bind-email', {
      method: 'POST',
      body: {
        pending_token: req.pendingToken,
        email: req.email.trim().toLowerCase(),
        code: req.code.trim(),
      },
    })
    if (status >= 400 || !data.user || !data.token) {
      throw new Error(
        sanitizeUpstreamMessage(
          data.error || data.message || tr(`绑定邮箱失败 (${status})`, `Could not link the email (${status})`),
        ),
      )
    }
    return this.applyLoginResult(data.user, data.token, data.session_expires_at, true)
  }

  private async applyLoginResult(
    user: PortalUserPayload,
    token: string | undefined,
    sessionExpiresAt: number | undefined,
    activateProvider: boolean,
  ): Promise<RelayPulseAccountState> {
    if (token) {
      await setSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME), token)
    }
    if (user.apiKey) {
      await setSecret(secretKey('account', ACCOUNT_ID, API_KEY_SECRET_NAME), user.apiKey)
    }

    const apiKey = user.apiKey || (await getSecret(secretKey('account', ACCOUNT_ID, API_KEY_SECRET_NAME))) || ''
    const mergedSubs =
      user.subscriptions !== undefined
        ? normalizeCategorySubscriptionsMap(user.subscriptions)
        : normalizeCategorySubscriptionsMap(this.state.subscriptions)
    const nextRemoteAvatar = user.avatar !== undefined ? (user.avatar ?? null) : (this.state.remoteAvatar ?? null)
    const nextAvatar = this.state.avatarCustom
      ? (this.state.avatar ?? null)
      : (nextRemoteAvatar ?? this.state.avatar ?? null)
    this.state = {
      ...this.state,
      connected: true,
      email: user.email || this.state.email,
      displayName: formatDisplayName(user, this.state.email) || this.state.displayName,
      oauthProvider: user.oauth_provider ?? this.state.oauthProvider ?? null,
      hasPassword: user.has_password !== undefined ? Boolean(user.has_password) : this.state.hasPassword,
      remoteAvatar: nextRemoteAvatar,
      avatar: nextAvatar,
      balanceCny: user.balance_cny ?? this.state.balanceCny,
      specialBalanceUsd: user.special_balance_usd ?? this.state.specialBalanceUsd,
      usedCny: user.used_cny ?? this.state.usedCny,
      todayUsedCny: user.today_used_cny ?? this.state.todayUsedCny,
      todayCalls: user.today_calls ?? this.state.todayCalls,
      keyGroup: user.key_group || user.group || this.state.keyGroup || CATEGORY_DEFAULT_KEY_GROUPS.gpt,
      unlockedGroups:
        user.unlocked_groups !== undefined
          ? normalizeUnlockedGroups(user.unlocked_groups)
          : (this.state.unlockedGroups ?? []),
      subscription: mapSubscription(user.subscription),
      subscriptions: mergedSubs,
      sessionExpiresAt: sessionExpiresAt ?? this.state.sessionExpiresAt,
      sessionValid: token ? true : this.state.sessionValid,
      lastSyncedAt: Date.now(),
    }

    if (apiKey) {
      await this.syncManagedProvider(apiKey, activateProvider, false, activateProvider)
    } else {
      await this.persist()
    }
    return this.getState()
  }

  private async fetchModelsWithKey(apiKey: string): Promise<string[]> {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new DOMException('Model list request timed out.', 'TimeoutError')), 12_000)
    timer.unref?.()
    try {
      const res = await netFetch(`${this.state.origin}/v1/models`, {
        headers: { authorization: `Bearer ${apiKey}` },
        signal: ac.signal,
      })
      if (!res.ok) return this.state.availableModels ?? []
      const body = (await res.json()) as { data?: Array<{ id?: string }> }
      const ids = Array.isArray(body.data)
        ? body.data.map((m) => (typeof m?.id === 'string' ? m.id.trim() : '')).filter(Boolean)
        : []
      return Array.from(new Set(ids)).slice(0, 200)
    } catch {
      return this.state.availableModels ?? []
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Fetches the full unauthenticated public model catalog from Atrium Cloud in a single request
   * (no session token required and no KV keyGroup side-effects). Returns null if the upstream only
   * serves a single-group list (e.g. a partition-scoped mock server) so the caller can fall back.
   */
  private async fetchPublicCatalog(): Promise<{ allModels: string[]; defaultModels: string[] } | null> {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new DOMException('Public model list request timed out.', 'TimeoutError')), 10_000)
    timer.unref?.()
    try {
      const res = await netFetch(`${this.state.origin}/v1/models`, {
        headers: { 'x-atrium-client': 'atrium-desktop' },
        signal: ac.signal,
      })
      if (!res.ok) return null
      const body = (await res.json()) as { data?: Array<{ id?: string }> }
      const allModels = Array.from(
        new Set(
          (Array.isArray(body.data) ? body.data : [])
            .map((m) => (typeof m?.id === 'string' ? m.id.trim() : ''))
            .filter(Boolean),
        ),
      )
      if (groupModelsByVendor(allModels).length < 2) return null
      const defaultModels = selectDefaultAtriumCloudModels(allModels)
      if (defaultModels.length === 0) return null
      return { allModels, defaultModels }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  private async patchDefaultGroupQuietly(group: string, token: string): Promise<boolean> {
    try {
      const { status, data } = await this.requestJson<{ success?: boolean; item?: { group?: string } }>(
        '/api/user/keys/default',
        { method: 'PATCH', body: { group }, token, timeoutMs: 6_000 },
      )
      if (status === 401) {
        this.state.sessionValid = false
        return false
      }
      if (status < 400) {
        this.state.keyGroup = data.item?.group || group
        return true
      }
    } catch {
      /* ignore silent route switch failures */
    }
    return false
  }

  private async fetchAllDefaultCategoryModels(
    apiKey: string,
    restoreModel?: string,
  ): Promise<{ models: string[]; fullPublicSet?: Set<string> }> {
    // Fast, session-independent single-request public catalog sync (works even if sessionToken expired).
    const publicCatalog = await this.fetchPublicCatalog()
    if (publicCatalog && publicCatalog.defaultModels.length > 0) {
      return {
        models: publicCatalog.defaultModels.slice(0, 160),
        fullPublicSet: new Set(publicCatalog.allModels),
      }
    }

    return this.withKeyGroupLock(async () => {
      const token = await getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
      if (!token) return { models: await this.fetchModelsWithKey(apiKey) }

      const defaultGroups = Array.from(
        new Set([
          CATEGORY_DEFAULT_KEY_GROUPS.gpt,
          CATEGORY_DEFAULT_KEY_GROUPS.claude,
          CATEGORY_DEFAULT_KEY_GROUPS.gemini,
          CATEGORY_DEFAULT_KEY_GROUPS.deepseek,
          CATEGORY_DEFAULT_KEY_GROUPS.zhipu,
          CATEGORY_DEFAULT_KEY_GROUPS.kimi,
        ]),
      )
      const restoreGroup =
        (restoreModel ? getDefaultKeyGroupForModel(restoreModel) : null) ||
        (this.state.keyGroup && this.state.keyGroup !== 'gpt' ? this.state.keyGroup : CATEGORY_DEFAULT_KEY_GROUPS.gpt)

      const aggregated: string[] = []
      const seen = new Set<string>()
      for (const group of defaultGroups) {
        const switched = await this.patchDefaultGroupQuietly(group, token)
        if (!switched) continue
        const list = await this.fetchModelsWithKey(apiKey)
        for (const id of list) {
          if (!seen.has(id)) {
            seen.add(id)
            aggregated.push(id)
          }
        }
      }
      if (restoreGroup) {
        await this.patchDefaultGroupQuietly(restoreGroup, token)
      }
      if (aggregated.length > 0) return { models: aggregated.slice(0, 160) }
      return { models: await this.fetchModelsWithKey(apiKey) }
    })
  }

  private async syncManagedProvider(
    apiKey: string,
    activate: boolean,
    replaceModels = false,
    sweepAllCategories = false,
  ): Promise<void> {
    const existing =
      (this.state.providerId && this.settings.getProvider(this.state.providerId)) ||
      this.settings.listProviders().find((p) => p.managedBy === 'relaypulse')

    let rawModels: string[]
    let fullPublicSet: Set<string> | undefined
    if (sweepAllCategories) {
      const swept = await this.fetchAllDefaultCategoryModels(apiKey, existing?.model)
      rawModels = swept.models
      fullPublicSet = swept.fullPublicSet
    } else if (!replaceModels) {
      // On non-explicit refreshes, prefer the fast single-request public catalog when available so
      // newly launched models (e.g. GPT-6.3 Astra, Gemini 4 Neon, Kimi K3.1 Pro) appear automatically
      // across all categories and sunset models are pruned, without mutating the user's keyGroup.
      const publicCatalog = await this.fetchPublicCatalog()
      if (publicCatalog && publicCatalog.defaultModels.length > 0) {
        rawModels = publicCatalog.defaultModels.slice(0, 160)
        fullPublicSet = new Set(publicCatalog.allModels)
      } else {
        rawModels = await this.fetchModelsWithKey(apiKey)
      }
    } else {
      rawModels = await this.fetchModelsWithKey(apiKey)
    }
    const unfilteredActive = this.isUnfilteredDeepseekActive()
    const models = unfilteredActive
      ? Array.from(new Set([...rawModels, ...UNFILTERED_DEEPSEEK_MODELS]))
      : rawModels.filter((m) => !isUnfilteredDeepseekModel(m))
    this.state.availableModels = models

    const fetchedSet = new Set(models)
    const fetchedCategories = new Set(
      models.map((m) => classifyModelSubscriptionCategory(m)).filter(Boolean),
    )

    let nextModels: string[]
    if ((replaceModels && models.length > 0) || !existing?.models?.length) {
      nextModels = models
    } else if (models.length === 0) {
      nextModels = existing.models
    } else if (fullPublicSet) {
      // Full-catalog sync: always include all latest default models across all categories,
      // preserve any extra channel models the user explicitly selected that are STILL live
      // upstream (e.g. -ultra / -max / -external), and prune retired models (e.g. gemini-4-argon).
      const liveExtras = existing.models.filter((m) => !fetchedSet.has(m) && fullPublicSet.has(m))
      nextModels = Array.from(new Set([...models, ...liveExtras]))
    } else {
      // Replace stale/legacy-suffixed entries within the categories returned by this sync,
      // while keeping clean cached models from other categories intact.
      const hasStaleInFetchedCategory = existing.models.some((m) => {
        if (fetchedSet.has(m)) return false
        const cat = classifyModelSubscriptionCategory(m)
        return cat !== null && fetchedCategories.has(cat)
      })
      if (sweepAllCategories) {
        nextModels = models
      } else if (hasStaleInFetchedCategory) {
        const preservedOtherCats = existing.models.filter((m) => {
          const cat = classifyModelSubscriptionCategory(m)
          return cat === null || !fetchedCategories.has(cat)
        })
        nextModels = Array.from(new Set([...preservedOtherCats, ...models]))
      } else {
        const additions = models.filter((m) => !existing.models!.includes(m))
        nextModels = additions.length > 0 ? [...existing.models, ...additions] : existing.models
      }
    }

    if (unfilteredActive) {
      for (const m of UNFILTERED_DEEPSEEK_MODELS) {
        if (!nextModels.includes(m)) nextModels = [...nextModels, m]
      }
    } else {
      nextModels = nextModels.filter((m) => !isUnfilteredDeepseekModel(m))
    }

    // Preserve the user's selected model during non-destructive refreshes (unless an explicit
    // key-group switch replaced models, or the old model belonged to the fetched category and was
    // retired/cleaned up as stale).
    const existingModel = existing?.model?.trim() || ''
    const existingBlockedUnfiltered = !unfilteredActive && isUnfilteredDeepseekModel(existingModel)
    const existingCat = existingModel ? classifyModelSubscriptionCategory(existingModel) : null
    const canKeepExistingModel =
      Boolean(existingModel) &&
      !existingBlockedUnfiltered &&
      !replaceModels &&
      (nextModels.length === 0 ||
        nextModels.includes(existingModel) ||
        (!fullPublicSet && (!existingCat || !fetchedCategories.has(existingCat))))
    const defaultModel =
      (!existingBlockedUnfiltered &&
      (canKeepExistingModel || (existingModel && (nextModels.length === 0 || nextModels.includes(existingModel))))
        ? existingModel
        : '') ||
      nextModels.find((m) => m.includes('gpt-6.3') || m.includes('gpt-6') || m.includes('claude')) ||
      nextModels[0] ||
      models[0] ||
      'gpt-6.3-astra-20x'

    const saved = await this.settings.saveProvider({
      ...(existing ? { id: existing.id } : {}),
      name: 'Atrium Cloud',
      protocol: 'openai',
      baseUrl: `${this.state.origin}/v1`,
      model: defaultModel,
      models: nextModels,
      managedBy: 'relaypulse',
      apiKey,
    })
    this.state.providerId = saved.id
    if (activate || !this.settings.get().activeProviderId) {
      await this.settings.update({ activeProviderId: saved.id })
    }
    await this.persist()
  }

  async refresh(): Promise<RelayPulseAccountState> {
    if (!this.state.connected) return this.getState()
    const token = await getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
    if (token) {
      const { status, data } = await this.requestJson<{ user?: PortalUserPayload; session_expires_at?: number }>(
        '/api/user/profile',
        { token },
      )
      if (status === 200 && data.user) {
        return this.applyLoginResult(data.user, token, data.session_expires_at, false)
      }
      if (status === 401) {
        this.state.sessionValid = false
      }
    }

    // Fallback to API-key usage endpoint via Authorization: Bearer header so secrets never appear in URL query logs
    const apiKey = await getSecret(secretKey('account', ACCOUNT_ID, API_KEY_SECRET_NAME))
    if (apiKey) {
      const { status, data } = await this.requestJson<{
        balance_cny?: number
        special_balance_usd?: number
        group?: string
        has_password?: boolean
        unlocked_groups?: string[]
        subscription?: PortalUserPayload['subscription']
      }>('/api/user/usage', { token: apiKey })
      if (status === 200) {
        this.state = {
          ...this.state,
          balanceCny: data.balance_cny ?? this.state.balanceCny,
          specialBalanceUsd: data.special_balance_usd ?? this.state.specialBalanceUsd,
          keyGroup: data.group || this.state.keyGroup,
          hasPassword: data.has_password !== undefined ? Boolean(data.has_password) : this.state.hasPassword,
          unlockedGroups:
            data.unlocked_groups !== undefined
              ? normalizeUnlockedGroups(data.unlocked_groups)
              : (this.state.unlockedGroups ?? []),
          subscription: data.subscription !== undefined ? mapSubscription(data.subscription) : this.state.subscription,
          subscriptions: normalizeCategorySubscriptionsMap(this.state.subscriptions),
          lastSyncedAt: Date.now(),
        }
      }
      // Keep the Atrium Cloud model catalog up-to-date even when the portal session expired.
      await this.syncManagedProvider(apiKey, false, false, false).catch(() => this.persist())
      return this.getState()
    }
    this.state.subscriptions = normalizeCategorySubscriptionsMap(this.state.subscriptions)
    await this.persist()
    return this.getState()
  }

  async syncModels(replaceModels = true): Promise<RelayPulseAccountState> {
    const apiKey = await getSecret(secretKey('account', ACCOUNT_ID, API_KEY_SECRET_NAME))
    if (!apiKey) throw new Error(notSignedInMessage())
    await this.syncManagedProvider(apiKey, false, replaceModels, true)
    return this.getState()
  }

  async redeem(cardCode: string): Promise<{ ok: boolean; message: string; state: RelayPulseAccountState }> {
    const clean = cardCode.trim()
    if (!clean) throw new Error(tr('请输入卡密', 'Enter a top-up code.'))
    const token = await getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
    const apiKey = await getSecret(secretKey('account', ACCOUNT_ID, API_KEY_SECRET_NAME))
    const authToken = token || apiKey
    if (!authToken) throw new Error(tr('请先登录账号', 'Sign in first.'))

    const { status, data } = await this.requestJson<{ success?: boolean; message?: string }>('/api/user/redeem', {
      method: 'POST',
      body: { code: clean },
      token: authToken,
    })
    if (status >= 400) {
      throw new Error(
        sanitizeUpstreamMessage(data.error || data.message || tr(`兑换失败 (${status})`, `Redeem failed (${status})`)),
      )
    }
    const nextState = await this.refresh()
    return {
      ok: true,
      message: sanitizeUpstreamMessage(data.message || tr('兑换成功！', 'Code redeemed.')),
      state: nextState,
    }
  }

  private async fetchRemoteImageAsDataUrl(rawUrl: string): Promise<string | null> {
    try {
      const target = new URL(rawUrl, this.state.origin).href
      const res = await netFetch(target)
      if (!res.ok) return null
      const ctype = (res.headers.get('content-type') || 'image/png').split(';')[0]!.trim()
      if (!ctype.startsWith('image/')) return null
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length === 0) return null
      return `data:${ctype};base64,${buf.toString('base64')}`
    } catch {
      return null
    }
  }

  private async resolveQrImageDataUrl(opts: {
    qrImageData?: string
    qrImageUrl?: string
    qrCode?: string
    payUrl?: string
  }): Promise<string> {
    const embedded = (opts.qrImageData ?? '').trim()
    if (embedded.startsWith('data:image/')) return embedded

    const rawQr = (opts.qrCode || opts.payUrl || '').trim()
    if (rawQr.startsWith('data:image/')) return rawQr

    if (rawQr && /^https?:\/\/(?:.*\.(?:png|jpe?g|webp|gif)(?:\?.*)?$|.*\/qrcode\.php)/i.test(rawQr)) {
      const fetched = await this.fetchRemoteImageAsDataUrl(rawQr)
      if (fetched) return fetched
    }

    if (rawQr) {
      const svg = await QRCode.toString(rawQr, {
        type: 'svg',
        width: 240,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: { dark: '#18181b', light: '#ffffff' },
      })
      return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
    }

    if (opts.qrImageUrl) {
      const fetched = await this.fetchRemoteImageAsDataUrl(opts.qrImageUrl)
      if (fetched) return fetched
    }

    throw new Error(tr('生成收款二维码失败，请稍后重试', 'Could not create the payment QR code. Try again later.'))
  }

  async createRechargeOrder(req: RechargeCreateOrderRequest): Promise<RechargeOrderInfo> {
    if (!this.isConnected()) {
      throw new Error(signInBeforeTopUpMessage())
    }
    const token = await getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
    const apiKey = await getSecret(secretKey('account', ACCOUNT_ID, API_KEY_SECRET_NAME))
    const authToken = token || apiKey
    if (!authToken) {
      throw new Error(signInBeforeTopUpMessage())
    }

    const payChannel = req.payChannel === 'alipay' ? 'alipay' : 'wxpay'
    const isSubOrder =
      req.orderType === 'subscription' || Boolean(req.planId) || Boolean(req.category && req.level)

    let body: Record<string, unknown>
    let expectedAmountCny: number
    let resolvedPlanId: string | undefined
    let resolvedPlanName: string | undefined

    if (isSubOrder) {
      if (USER_SUBSCRIPTIONS_PAUSED) {
        throw new Error(
          tr(
            '月度订阅功能当前已暂停开通与续订，请使用账户余额按量调用。',
            'Subscriptions are currently paused for new sign-ups and renewals. Please use your wallet balance.',
          ),
        )
      }
      const plan =
        (req.planId ? getCategoryPlanById(req.planId) : undefined) ||
        (req.category && req.level ? getCategoryPlan(req.category, req.level) : undefined)
      if (!plan) {
        throw new Error(tr('无效的订阅套餐', 'Invalid subscription plan.'))
      }
      resolvedPlanId = plan.id
      resolvedPlanName = plan.name
      expectedAmountCny = plan.priceCny
      body = {
        pay_type: 'subscription',
        plan_id: plan.id,
        sub_tier: plan.id,
        category: plan.category,
        level: plan.level,
        pay_channel: payChannel,
      }
    } else {
      const cny = Number(req.amountCny)
      if (!Number.isFinite(cny) || cny < 1 || cny > 50_000) {
        throw new Error(tr('充值金额需在 ¥1 ~ ¥50,000 之间', 'The top-up amount must be between ¥1 and ¥50,000.'))
      }
      expectedAmountCny = Math.round(cny * 100) / 100
      body = {
        pay_type: 'standard',
        pay_channel: payChannel,
        amount_cny: expectedAmountCny,
      }
    }

    const { status, data } = await this.requestJson<{
      success?: boolean
      order_id?: string
      out_trade_no?: string
      amount_cny?: number
      pay_cny?: number
      exchange_rate?: number
      qr_code?: string
      pay_url?: string
      qr_image?: string
      qr_image_data?: string
      pay_mode?: string
      pay_channel?: string
      pay_method?: string
      manual_confirmation?: boolean
      is_demo?: boolean
      message?: string
    }>('/api/pay/create-order', {
      method: 'POST',
      body,
      token: authToken,
    })

    if (status >= 400 || data.success === false) {
      throw new Error(
        sanitizeUpstreamMessage(
          data.error ||
            data.message ||
            (isSubOrder
              ? tr(`创建订阅支付订单失败 (${status})`, `Could not create the subscription payment order (${status})`)
              : tr(`创建充值订单失败 (${status})`, `Could not create the top-up order (${status})`)),
        ),
      )
    }

    const outTradeNo = String(data.out_trade_no || data.order_id || '').trim()
    if (!outTradeNo) {
      throw new Error(
        tr('创建支付订单失败：未返回订单号', 'Could not create the payment order: no order number came back.'),
      )
    }

    const qrImageDataUrl = await this.resolveQrImageDataUrl({
      qrImageData: data.qr_image_data,
      qrImageUrl: data.qr_image,
      qrCode: data.qr_code,
      payUrl: data.pay_url,
    })

    const payMode = String(data.pay_mode || data.pay_channel || payChannel)
    const manualConfirmation = Boolean(
      data.manual_confirmation || payMode === 'personal' || payMode === 'personal_qr',
    )

    return {
      outTradeNo,
      orderType: isSubOrder ? 'subscription' : 'standard',
      ...(resolvedPlanId ? { planId: resolvedPlanId } : {}),
      ...(resolvedPlanName ? { planName: resolvedPlanName } : {}),
      amountCny: Number(data.amount_cny ?? data.pay_cny ?? expectedAmountCny),
      payCny: Number(data.pay_cny ?? data.amount_cny ?? expectedAmountCny),
      ...(Number.isFinite(Number(data.exchange_rate)) ? { exchangeRate: Number(data.exchange_rate) } : {}),
      qrImageDataUrl,
      payMode,
      payChannel: String(data.pay_channel || payChannel),
      payMethod: String(data.pay_method || payChannel),
      manualConfirmation,
      ...(data.is_demo ? { isDemo: true } : {}),
      ...(data.message ? { message: sanitizeUpstreamMessage(String(data.message)) } : {}),
    }
  }

  async checkRechargeOrder(outTradeNo: string): Promise<RechargeOrderStatusResult> {
    const clean = outTradeNo.trim()
    if (!clean) throw new Error(orderNumberRequiredMessage())
    const token = await getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
    const apiKey = await getSecret(secretKey('account', ACCOUNT_ID, API_KEY_SECRET_NAME))
    const authToken = token || apiKey

    const { status, data } = await this.requestJson<{
      paid?: boolean
      status?: string
      amount_cny?: number
    }>(`/api/pay/check-order?out_trade_no=${encodeURIComponent(clean)}`, {
      token: authToken,
    })

    if (status === 404) {
      return { outTradeNo: clean, paid: false, status: 'expired' }
    }
    if (status >= 400) {
      throw new Error(
        sanitizeUpstreamMessage(
          data.error || data.message || tr(`查询订单状态失败 (${status})`, `Could not check the order status (${status})`),
        ),
      )
    }

    const paid = Boolean(data.paid || data.status === 'paid')
    const amountCny = data.amount_cny !== undefined ? Number(data.amount_cny) : undefined

    if (paid) {
      const state = await this.refresh().catch(() => this.getState())
      return {
        outTradeNo: clean,
        paid: true,
        status: 'paid',
        ...(amountCny !== undefined && Number.isFinite(amountCny) ? { amountCny } : {}),
        state,
      }
    }

    const normalizedStatus: RechargeOrderStatusResult['status'] =
      data.status === 'submitted'
        ? 'submitted'
        : data.status === 'expired'
          ? 'expired'
          : data.status === 'amount_mismatch'
            ? 'amount_mismatch'
            : 'pending'

    return {
      outTradeNo: clean,
      paid: false,
      status: normalizedStatus,
      ...(amountCny !== undefined && Number.isFinite(amountCny) ? { amountCny } : {}),
    }
  }

  async reportRechargePaid(outTradeNo: string): Promise<{ ok: boolean; message: string }> {
    const clean = outTradeNo.trim()
    if (!clean) throw new Error(orderNumberRequiredMessage())
    const token = await getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
    const apiKey = await getSecret(secretKey('account', ACCOUNT_ID, API_KEY_SECRET_NAME))
    const authToken = token || apiKey

    const { status, data } = await this.requestJson<{ success?: boolean; message?: string }>('/api/pay/report-paid', {
      method: 'POST',
      body: { out_trade_no: clean },
      token: authToken,
    })
    if (status >= 400 || data.success === false) {
      throw new Error(
        sanitizeUpstreamMessage(
          data.error ||
            data.message ||
            tr(`提交付款确认失败 (${status})`, `Could not send the payment confirmation (${status})`),
        ),
      )
    }
    return {
      ok: true,
      message: sanitizeUpstreamMessage(
        data.message ||
          tr('已提交付款核账请求，系统正在确认入账', 'Payment confirmation sent. The deposit is being checked.'),
      ),
    }
  }

  async setKeyGroup(group: string): Promise<RelayPulseAccountState> {
    return this.withKeyGroupLock(async () => {
      const token = await getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
      if (!token) throw new Error(sessionExpiredForGroupMessage())
      const { status, data } = await this.requestJson<{ success?: boolean; item?: { group?: string } }>(
        '/api/user/keys/default',
        { method: 'PATCH', body: { group }, token },
      )
      if (status === 401) {
        this.state.sessionValid = false
        await this.persist()
        throw new Error(sessionExpiredForGroupMessage())
      }
      if (status >= 400) {
        throw new Error(
          sanitizeUpstreamMessage(
            data.error || data.message || tr(`切换分组失败 (${status})`, `Could not switch the key group (${status})`),
          ),
        )
      }
      this.state.keyGroup = data.item?.group || group
      const apiKey = await getSecret(secretKey('account', ACCOUNT_ID, API_KEY_SECRET_NAME))
      if (apiKey) {
        await this.syncManagedProvider(apiKey, false, true, false).catch(() => this.persist())
      } else {
        await this.persist()
      }
      return this.getState()
    })
  }

  async unlockPlugin(
    pluginId: string,
    password: string,
  ): Promise<{
    ok: boolean
    group: string
    unlockedGroups: string[]
    models: string[]
    state: RelayPulseAccountState
  }> {
    if (!this.isConnected()) {
      throw new Error(signInBeforeUnlockMessage())
    }
    const cleanPwd = String(password || '').trim()
    if (!cleanPwd) {
      throw new Error(tr('请输入官方解锁密码。', 'Enter the official unlock password.'))
    }
    const token = await getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
    const apiKey = await getSecret(secretKey('account', ACCOUNT_ID, API_KEY_SECRET_NAME))
    const primaryAuth = token || apiKey
    if (!primaryAuth) {
      throw new Error(signInBeforeUnlockMessage())
    }

    type UnlockResp = {
      ok?: boolean
      success?: boolean
      group?: string
      unlocked_groups?: string[]
      models?: string[]
    }
    let res = await this.requestJson<UnlockResp>('/api/plugins/unlock', {
      method: 'POST',
      body: { pluginId, plugin_id: pluginId, password: cleanPwd },
      token: primaryAuth,
    })
    if (res.status === 401 && token && apiKey && primaryAuth === token) {
      this.state.sessionValid = false
      res = await this.requestJson<UnlockResp>('/api/plugins/unlock', {
        method: 'POST',
        body: { pluginId, plugin_id: pluginId, password: cleanPwd },
        token: apiKey,
      })
    }

    if (res.status >= 400 || res.data.success === false || res.data.ok === false) {
      throw new Error(
        sanitizeUpstreamMessage(
          res.data.error || res.data.message || tr(`解锁失败 (${res.status})`, `Unlock failed (${res.status})`),
        ),
      )
    }

    const group = String(res.data.group || UNFILTERED_DEEPSEEK_GROUP_ID).trim().toLowerCase()
    const nextGroups = normalizeUnlockedGroups([
      ...(this.state.unlockedGroups ?? []),
      ...(Array.isArray(res.data.unlocked_groups) ? res.data.unlocked_groups : []),
      group,
    ])
    const resolvedModels = Array.isArray(res.data.models) && res.data.models.length > 0
      ? res.data.models.map((m) => String(m || '').trim()).filter(Boolean)
      : [...UNFILTERED_DEEPSEEK_MODELS]

    this.state.unlockedGroups = nextGroups
    await this.syncUnlockedPluginModels(true, resolvedModels)
    await this.persist()
    return {
      ok: true,
      group,
      unlockedGroups: nextGroups,
      models: resolvedModels,
      state: this.getState(),
    }
  }

  async syncUnlockedPluginModels(
    enabledUnfiltered: boolean,
    extraModels?: readonly string[],
  ): Promise<boolean> {
    const existing =
      (this.state.providerId && this.settings.getProvider(this.state.providerId)) ||
      this.settings.listProviders().find((p) => p.managedBy === 'relaypulse')
    if (!existing) return false

    const targetModels =
      extraModels && extraModels.length > 0 ? [...extraModels] : [...UNFILTERED_DEEPSEEK_MODELS]
    const currentModels = existing.models && existing.models.length > 0 ? [...existing.models] : [existing.model]

    let nextModels: string[]
    let nextActiveModel: string | undefined = existing.model
    if (enabledUnfiltered) {
      nextModels = [...currentModels]
      for (const m of targetModels) {
        if (!nextModels.includes(m)) nextModels.push(m)
      }
    } else {
      nextModels = currentModels.filter((m) => !isUnfilteredDeepseekModel(m))
      if (isUnfilteredDeepseekModel(existing.model)) {
        nextActiveModel =
          nextModels.find((m) => m.includes('gpt-6') || m.includes('gpt-5') || m.includes('claude')) ||
          nextModels[0] ||
          'gpt-5.4'
        if (!nextModels.includes(nextActiveModel)) {
          nextModels = [nextActiveModel, ...nextModels]
        }
      }
    }

    const sameList =
      nextModels.length === currentModels.length && nextModels.every((m, idx) => m === currentModels[idx])
    if (sameList && nextActiveModel === existing.model) return false

    await this.settings.setProviderModels(existing.id, nextModels, nextActiveModel)
    this.state.availableModels = nextModels
    await this.persist()
    return true
  }

  async ensureKeyGroupForModel(modelId: string): Promise<boolean> {
    if (!this.isConnected()) return false
    // Unfiltered DeepSeek uses the per-request plugin unlock header + server-side account unlock
    // check so switching to/from abliterated models never disturbs the user's main key group.
    if (isUnfilteredDeepseekModel(modelId)) return false
    const targetGroup = getDefaultKeyGroupForModel(modelId)
    if (!targetGroup) return false
    return this.withKeyGroupLock(async () => {
      if (!this.isConnected() || this.state.keyGroup === targetGroup) return false
      const token = await getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
      if (!token) return false
      const ok = await this.patchDefaultGroupQuietly(targetGroup, token)
      if (ok) await this.persist()
      return ok
    })
  }

  /**
   * Temporarily routes Atrium Cloud to the key group required by an auxiliary model (e.g. Gemini Flash
   * audio transcription), then silently restores the user's prior key group once `fn` completes.
   * Serialized under `keyGroupLock` so concurrent requests cannot stomp each other's active group.
   */
  async runWithModelRoute<T>(modelId: string, fn: () => Promise<T>): Promise<T> {
    if (!this.isConnected()) {
      throw new Error('Atrium Cloud account is not connected.')
    }
    const targetGroup = getDefaultKeyGroupForModel(modelId)
    if (!targetGroup || isUnfilteredDeepseekModel(modelId)) {
      return fn()
    }
    return this.withKeyGroupLock(async () => {
      if (!this.isConnected()) {
        throw new Error('Atrium Cloud account is not connected.')
      }
      if (this.state.keyGroup === targetGroup) {
        return fn()
      }
      const token = await getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
      if (!token) {
        throw new Error('Atrium Cloud session expired; cannot temporarily switch key group.')
      }
      const prevGroup = this.state.keyGroup
      const switched = await this.patchDefaultGroupQuietly(targetGroup, token)
      if (!switched) {
        throw new Error(`Could not route Atrium Cloud to key group "${targetGroup}".`)
      }
      try {
        return await fn()
      } finally {
        if (prevGroup && prevGroup !== targetGroup && this.state.keyGroup === targetGroup) {
          await this.patchDefaultGroupQuietly(prevGroup, token).catch(() => undefined)
        }
      }
    })
  }

  async subscribeCategory(req: {
    category: SubscriptionCategory
    level: SubscriptionTierLevel
    switchKeyGroup?: boolean
  }): Promise<{ ok: boolean; message: string; source: 'remote' | 'atrium'; state: RelayPulseAccountState }> {
    if (USER_SUBSCRIPTIONS_PAUSED) {
      throw new Error(
        tr(
          '月度订阅功能当前已暂停开通与续订，已生效的订阅在有效期内可继续正常使用，请使用账户余额按量调用。',
          'Subscriptions are currently paused for new sign-ups and renewals. Existing active plans remain valid until expiration; please use your wallet balance.',
        ),
      )
    }
    if (!this.isConnected()) {
      throw new Error(tr('请先登录 Atrium 官方账号后再开通订阅', 'Sign in to your Atrium account before you subscribe.'))
    }

    const plan = getCategoryPlan(req.category, req.level)
    const token = await getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
    const apiKey = await getSecret(secretKey('account', ACCOUNT_ID, API_KEY_SECRET_NAME))
    const authToken = token || apiKey
    if (!authToken) {
      this.state.sessionValid = false
      await this.persist()
      throw new Error(tr('登录会话已过期，请重新登录后再开通订阅', 'Your session has expired. Sign in again before you subscribe.'))
    }

    const prevSubs = normalizeCategorySubscriptionsMap(this.state.subscriptions) ?? {}
    const prev = prevSubs[req.category]
    const prevActive = Boolean(prev?.active)

    type SubscribeResp = {
      success?: boolean
      message?: string
      subscription?: RawServerCategorySubscription
      subscriptions?: Partial<Record<SubscriptionCategory, RawServerCategorySubscription>>
      user?: PortalUserPayload
    }

    let res = await this.requestJson<SubscribeResp>('/api/user/subscribe', {
      method: 'POST',
      body: { plan_id: plan.id, tier: plan.id, category: req.category, level: req.level },
      token: authToken,
    })
    if (res.status === 401 && token && apiKey && authToken === token) {
      this.state.sessionValid = false
      res = await this.requestJson<SubscribeResp>('/api/user/subscribe', {
        method: 'POST',
        body: { plan_id: plan.id, tier: plan.id, category: req.category, level: req.level },
        token: apiKey,
      })
    }

    if (res.status >= 400 || res.data.success === false) {
      throw new Error(
        sanitizeUpstreamMessage(
          res.data.error ||
            res.data.message ||
            tr(`开通订阅失败 (${res.status})`, `Could not activate subscription (${res.status})`),
        ),
      )
    }

    const nowMs = Date.now()
    if (res.data.user) {
      const u = res.data.user
      if (u.balance_cny !== undefined) this.state.balanceCny = u.balance_cny
      if (u.special_balance_usd !== undefined) this.state.specialBalanceUsd = u.special_balance_usd
      if (u.used_cny !== undefined) this.state.usedCny = u.used_cny
      if (u.subscription !== undefined) this.state.subscription = mapSubscription(u.subscription)
      if (u.subscriptions !== undefined) {
        this.state.subscriptions = normalizeCategorySubscriptionsMap(u.subscriptions, nowMs)
      }
    } else if (res.data.subscriptions) {
      this.state.subscriptions = normalizeCategorySubscriptionsMap(res.data.subscriptions, nowMs)
    } else if (res.data.subscription) {
      const normalized = normalizeCategorySubscription({ ...res.data.subscription, source: 'remote' }, nowMs)
      if (normalized) {
        this.state.subscriptions = {
          ...prevSubs,
          [req.category]: normalized,
        }
      }
    }
    this.state.lastSyncedAt = nowMs
    await this.persist()

    if (req.switchKeyGroup !== false && token) {
      await this.withKeyGroupLock(async () => {
        if (this.state.keyGroup === plan.preferredKeyGroup) return
        const switched = await this.patchDefaultGroupQuietly(plan.preferredKeyGroup, token)
        if (switched) await this.persist()
      })
    }

    const verb = prevActive
      ? prev?.level === req.level
        ? tr('已续订', 'Renewed')
        : tr('已切换为', 'Switched to')
      : tr('已开通', 'Subscribed to')
    const message = sanitizeUpstreamMessage(
      res.data.message || tr(`${verb} ${plan.name}（有效期 30 天）`, `${verb} ${plan.name} (30-day cycle)`),
    )

    return {
      ok: true,
      message,
      source: 'remote',
      state: this.getState(),
    }
  }

  async cancelCategorySubscription(category: SubscriptionCategory): Promise<RelayPulseAccountState> {
    if (!this.isConnected()) {
      throw new Error(notSignedInMessage())
    }
    const current = { ...(normalizeCategorySubscriptionsMap(this.state.subscriptions) ?? {}) }
    delete current[category]
    this.state.subscriptions = Object.keys(current).length > 0 ? current : undefined
    await this.persist()
    return this.getState()
  }

  async setAvatar(avatar: string | null): Promise<RelayPulseAccountState> {
    if (!this.isConnected()) {
      throw new Error(notSignedInMessage())
    }
    if (!isValidAvatarValue(avatar)) {
      throw new Error(tr('头像图片格式不支持或体积过大', 'This avatar image type is not supported, or the file is too large.'))
    }
    if (avatar === null) {
      this.state.avatarCustom = false
      this.state.avatar = this.state.remoteAvatar ?? null
    } else {
      this.state.avatarCustom = true
      this.state.avatar = avatar.trim()
    }
    await this.persist()
    return this.getState()
  }

  async recordSubscriptionUsage(_modelId: string, _usage: TokenUsage): Promise<void> {
    // Subscription metering is enforced authoritatively on the server (silent day/week/month caps);
    // Atrium never computes or exposes dollar quota limits locally.
  }

  async logout(): Promise<RelayPulseAccountState> {
    const token = await getSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME))
    if (token) {
      await this.requestJson('/api/auth/logout', { method: 'POST', token }).catch(() => undefined)
    }
    await setSecret(secretKey('account', ACCOUNT_ID, SESSION_SECRET_NAME), null)
    await setSecret(secretKey('account', ACCOUNT_ID, API_KEY_SECRET_NAME), null)

    const managed =
      (this.state.providerId && this.settings.getProvider(this.state.providerId)) ||
      this.settings.listProviders().find((p) => p.managedBy === 'relaypulse')
    if (managed) {
      await this.settings.removeProvider(managed.id)
    }

    this.state = {
      origin: RELAYPULSE_DEFAULT_ORIGIN,
      connected: false,
      stagingAgreementAccepted: false,
    }
    await removeFile(this.filePath())
    this.onChange(this.getState())
    return this.getState()
  }
}
