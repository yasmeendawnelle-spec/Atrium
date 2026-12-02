import { useState } from 'react'
import { Monitor } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { errorMessage } from '../lib/api.ts'
import { toast, toggleDesktopControlEnabled, useStore } from '../lib/store.ts'

/**
 * One-click composer switch for Global OS Desktop Computer Use (`desktop_*` tools).
 * Enabling it automatically ensures `computerUseEnabled` is on as well so the model
 * immediately receives native desktop automation tools.
 */
export function DesktopControlToggle({ disabled }: { disabled?: boolean }) {
  const { t } = useTranslation()
  const enabled = useStore(
    (s) =>
      s.settings?.computerUseEnabled !== false &&
      (s.settings?.desktopControlEnabled === true || s.settings?.computerUseMode === 'desktop'),
  )
  const [busy, setBusy] = useState(false)

  const handleToggle = async () => {
    if (disabled || busy) return
    const next = !enabled
    setBusy(true)
    try {
      await toggleDesktopControlEnabled(next)
      toast(next ? t('chat.desktopEnabledToast') : t('chat.desktopDisabledToast'))
    } catch (err) {
      toast(errorMessage(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      disabled={disabled || busy}
      className={`desktop-cu-toggle${enabled ? ' is-on' : ''}`}
      onClick={() => void handleToggle()}
      title={enabled ? t('chat.desktopToggleOnHint') : t('chat.desktopToggleOffHint')}
      aria-label={t('chat.desktopToggleLabel')}
      data-desktop-cu-toggle
    >
      <span className={`desktop-cu-dot${enabled ? ' live' : ''}`} aria-hidden="true" />
      <Monitor size={12.5} strokeWidth={2} />
      <span className="desktop-cu-label">{t('chat.desktopToggleLabel')}</span>
      <span className="desktop-cu-track" aria-hidden="true">
        <span />
      </span>
    </button>
  )
}
