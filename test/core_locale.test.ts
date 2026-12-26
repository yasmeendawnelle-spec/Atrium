// Core messages (errors, toasts, OAuth pages) follow the `locale` setting instead of always being Chinese.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RelayPulseAccountManager } from '../src/core/account.ts'
import { bindMessageLocale, environmentLocale, messageLang, resolveMessageLang, tr } from '../src/core/locale.ts'
import { renderAtriumOAuthPage } from '../src/core/oauth_page.ts'
import { bindSecrets } from '../src/core/secrets.ts'
import { SettingsStore } from '../src/core/settings.ts'

const CJK = /[\u4e00-\u9fff]/

test('resolveMessageLang prefers the explicit setting, then the system locale', () => {
  assert.equal(resolveMessageLang('en', 'zh-CN'), 'en')
  assert.equal(resolveMessageLang('zh', 'en-US'), 'zh')
  assert.equal(resolveMessageLang('system', 'zh-TW'), 'zh')
  assert.equal(resolveMessageLang('system', 'zh_CN.UTF-8'), 'zh')
  assert.equal(resolveMessageLang('system', 'en-GB'), 'en')
  assert.equal(resolveMessageLang('system', 'C.UTF-8'), 'en')
  assert.equal(resolveMessageLang(undefined, undefined), 'en')
})

test('environmentLocale reads LC_ALL, LC_MESSAGES, LANG in that order', () => {
  assert.equal(environmentLocale({ LC_ALL: 'zh_CN.UTF-8', LANG: 'en_US.UTF-8' }), 'zh_CN.UTF-8')
  assert.equal(environmentLocale({ LC_MESSAGES: 'en_GB.UTF-8', LANG: 'zh_CN.UTF-8' }), 'en_GB.UTF-8')
  assert.equal(environmentLocale({ LC_ALL: ' ', LANG: 'zh_TW.UTF-8' }), 'zh_TW.UTF-8')
  // Nothing set: the Intl default (the OS locale) is used.
  assert.equal(environmentLocale({}), Intl.DateTimeFormat().resolvedOptions().locale)
})

test('tr follows the bound settings store live, and the system locale for "system"', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-locale-test-'))
  try {
    const settings = new SettingsStore(dir)
    await settings.load()
    bindMessageLocale({ preference: () => settings.get().locale, systemLocale: 'zh-CN' })

    await settings.update({ locale: 'en' })
    assert.equal(tr('中文', 'English'), 'English')
    await settings.update({ locale: 'zh' })
    assert.equal(tr('中文', 'English'), '中文')
    await settings.update({ locale: 'system' })
    assert.equal(messageLang(), 'zh')

    bindMessageLocale({ preference: () => settings.get().locale, systemLocale: 'en-US' })
    assert.equal(messageLang(), 'en')

    // A broken settings reader must not break error reporting.
    bindMessageLocale({
      preference: () => {
        throw new Error('settings not ready')
      },
      systemLocale: 'zh-HK',
    })
    assert.equal(tr('中文', 'English'), '中文')
  } finally {
    bindMessageLocale({})
    await rm(dir, { recursive: true, force: true })
  }
})

test('account and settings errors come out in English when the locale is English', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-locale-acct-'))
  const secretStore = new Map<string, string>()
  bindSecrets((async (method: string, ...args: unknown[]) => {
    if (method === 'secrets.get') return secretStore.get(String(args[0])) ?? null
    if (method === 'secrets.set') {
      const [k, v] = args as [string, string | null]
      if (v === null) secretStore.delete(k)
      else secretStore.set(k, v)
    }
    return undefined
  }) as never)
  try {
    const settings = new SettingsStore(dir)
    await settings.load()
    await settings.update({ locale: 'en' })
    bindMessageLocale({ preference: () => settings.get().locale, systemLocale: 'zh-CN' })
    const acct = new RelayPulseAccountManager({ dir, settings, openExternal: async () => undefined, onChange: () => undefined })
    await acct.load()

    const englishFailures: Array<[string, () => Promise<unknown>, RegExp]> = [
      ['updatePassword', () => acct.updatePassword({ newPassword: 'abcdef12' }), /^Sign in to your Atrium account before you set a password\.$/],
      ['resetPassword', () => acct.resetPassword({ email: '', code: '', newPassword: '' }), /^Enter your email address\.$/],
      ['redeem', () => acct.redeem('  '), /^Enter a top-up code\.$/],
      ['createRechargeOrder', () => acct.createRechargeOrder({ amountCny: 10, payChannel: 'wxpay' }), /before you top up/],
      ['checkRechargeOrder', () => acct.checkRechargeOrder(' '), /^The order number is required\.$/],
      ['unlockPlugin', () => acct.unlockPlugin('deepseek-unfiltered', 'x'), /before you unlock this official plugin/],
      ['setAvatar', () => acct.setAvatar(null), /^You are not signed in to an Atrium account\.$/],
      ['selectProviderModel', () => settings.selectProviderModel('missing-provider', 'gpt-x'), /^That model provider was not found\.$/],
    ]
    for (const [name, run, expected] of englishFailures) {
      await assert.rejects(run, (err: Error) => {
        assert.match(err.message, expected, name)
        assert.doesNotMatch(err.message, CJK, `${name} should not contain Chinese text`)
        return true
      })
    }

    // Switching the setting changes the next message without a restart.
    await settings.update({ locale: 'zh' })
    await assert.rejects(() => acct.updatePassword({ newPassword: 'abcdef12' }), /请先登录 Atrium 账号后再设置密码/)
  } finally {
    bindMessageLocale({})
    await rm(dir, { recursive: true, force: true })
  }
})

test('OAuth callback page is fully English for English users and keeps Chinese for Chinese users', () => {
  try {
    bindMessageLocale({ preference: () => 'en' })
    const en = renderAtriumOAuthPage({
      ok: true,
      title: 'Signed in',
      heading: 'Welcome to Atrium',
      message: 'You can close this page.',
      providerLabel: 'Google sign-in',
    })
    assert.ok(en.includes('<html lang="en">'))
    assert.ok(en.includes('Close this page'))
    assert.ok(en.includes('Authorization complete'))
    assert.doesNotMatch(en, CJK)

    bindMessageLocale({ preference: () => 'zh' })
    const zh = renderAtriumOAuthPage({ ok: false, title: '授权未完成', heading: '本次登录授权未完成', message: 'denied' })
    assert.ok(zh.includes('<html lang="zh-CN">'))
    assert.ok(zh.includes('关闭此页面'))
    assert.ok(zh.includes('授权未完成'))
  } finally {
    bindMessageLocale({})
  }
})
