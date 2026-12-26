// Language for text that core code shows to the user: error messages, toasts and the
// OAuth callback pages. It follows the `locale` setting. For 'system', the desktop core
// uses Electron's app.getLocale() (sent by the main process, the same source the window
// uses); the CLI and tests read LC_ALL / LC_MESSAGES / LANG, then the Intl default.
import type { AppSettings } from '../shared/types.ts'

export type MessageLang = 'zh' | 'en'

let readPreference: () => AppSettings['locale'] | undefined = () => undefined
let boundSystemLocale: string | undefined

/** Tie message language to a settings store. Call again to rebind; call with {} to reset. */
export function bindMessageLocale(opts: {
  preference?: () => AppSettings['locale'] | undefined
  systemLocale?: string
}): void {
  readPreference = opts.preference ?? (() => undefined)
  boundSystemLocale = opts.systemLocale?.trim() || undefined
}

/** The OS locale as a plain Node process sees it, POSIX variables first. */
export function environmentLocale(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const key of ['LC_ALL', 'LC_MESSAGES', 'LANG'] as const) {
    const value = env[key]?.trim()
    if (value) return value
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale
  } catch {
    return undefined
  }
}

export function resolveMessageLang(
  preference: AppSettings['locale'] | undefined,
  systemLocale: string | undefined,
): MessageLang {
  if (preference === 'zh' || preference === 'en') return preference
  return (systemLocale ?? '').trim().toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function messageLang(): MessageLang {
  let preference: AppSettings['locale'] | undefined
  try {
    preference = readPreference()
  } catch {
    preference = undefined
  }
  if (preference === 'zh' || preference === 'en') return preference
  return resolveMessageLang(undefined, boundSystemLocale ?? environmentLocale())
}

/** Pick the Chinese or the English copy of a user-facing message. */
export function tr(zh: string, en: string): string {
  return messageLang() === 'zh' ? zh : en
}
