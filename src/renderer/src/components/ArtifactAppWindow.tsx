// Standalone desktop window shell for a Pinned Artifact Micro-App (#app=<id>).
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Database, MessageSquare, Pin, PinOff, RotateCw, Sparkles, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { PinnedArtifactApp } from '@shared/types.ts'
import { applyLocale } from '../i18n.ts'
import { call, errorMessage, shell } from '../lib/api.ts'
import type { ParsedArtifact } from '../lib/artifacts.ts'
import { useFeatureText } from '../locales/features.ts'
import { ArtifactRuntimeStage, useIsDarkTheme } from './ArtifactPreview.tsx'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function ArtifactAppWindow({ appId }: { appId: string }) {
  const { t } = useTranslation()
  const ft = useFeatureText()
  const dark = useIsDarkTheme()
  const [app, setApp] = useState<PinnedArtifactApp | null>(null)
  const [themePref, setThemePref] = useState<'system' | 'light' | 'dark'>('system')
  const [loading, setLoading] = useState(true)
  const [reloadNonce, setReloadNonce] = useState(1)
  const [aiBusy, setAiBusy] = useState(false)
  const [statusNote, setStatusNote] = useState<string | null>(null)

  const flashNote = useCallback((text: string) => {
    setStatusNote(text)
    setTimeout(() => {
      setStatusNote((cur) => (cur === text ? null : cur))
    }, 2200)
  }, [])

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const applyTheme = () => {
      const isDark = themePref === 'dark' || (themePref === 'system' && media.matches)
      document.documentElement.dataset.theme = isDark ? 'dark' : 'light'
      shell.setTitleBarTheme(isDark)
    }
    applyTheme()
    media.addEventListener('change', applyTheme)
    return () => media.removeEventListener('change', applyTheme)
  }, [themePref])

  const loadApp = useCallback(async () => {
    try {
      const [settings, fetched] = await Promise.all([
        call('settings.get').catch(() => null),
        call('artifactApps.get', appId),
      ])
      if (settings) {
        setThemePref(settings.theme ?? 'system')
        applyLocale(settings.locale)
      }
      setApp(fetched)
      if (fetched) {
        document.title = `${fetched.title} — Atrium App`
      }
    } finally {
      setLoading(false)
    }
  }, [appId])

  useEffect(() => {
    void loadApp()
    const off = window.atrium.onEvent((ev) => {
      if (ev.channel === 'artifactApps') {
        const updated = ev.payload.find((x) => x.id === appId) ?? null
        setApp(updated)
        if (updated) document.title = `${updated.title} — Atrium App`
      } else if (ev.channel === 'artifactAppStorage' && ev.payload.appId === appId) {
        const { storageKeysCount, storageBytes } = ev.payload
        setApp((cur) =>
          cur
            ? {
                ...cur,
                storageKeysCount,
                storageBytes,
              }
            : cur,
        )
      } else if (ev.channel === 'settings') {
        setThemePref(ev.payload.theme ?? 'system')
        applyLocale(ev.payload.locale)
      } else if (ev.channel === 'core') {
        void loadApp()
      }
    })
    return off
  }, [appId, loadApp])

  const toggleAlwaysOnTop = async () => {
    if (!app) return
    const next = !app.alwaysOnTop
    try {
      await shell.setArtifactAppAlwaysOnTop(app.id, next)
      const updated = await call('artifactApps.update', app.id, { alwaysOnTop: next })
      setApp(updated)
    } catch (err) {
      flashNote(errorMessage(err))
    }
  }

  const clearData = async () => {
    if (!app) return
    try {
      const res = await call('artifactApps.storageClear', `app:${app.id}`)
      flashNote(ft('apps.clearedStorageToast', { count: res.clearedKeys }))
      setReloadNonce((n) => n + 1)
      const refreshed = await call('artifactApps.get', app.id)
      if (refreshed) setApp(refreshed)
    } catch (err) {
      flashNote(errorMessage(err))
    }
  }

  const openOriginChat = async () => {
    if (!app?.conversationId) return
    await shell.quickOpenChat(app.conversationId)
  }

  const parsedArtifact: ParsedArtifact | null = useMemo(() => {
    if (!app) return null
    return {
      uid: `app:${app.id}:${app.updatedAt}`,
      identifier: app.identifier,
      title: app.title,
      kind: app.kind,
      language: app.language,
      content: app.content,
      streaming: false,
      messageIndex: 0,
      version: reloadNonce,
    }
  }, [app, reloadNonce])

  const isMac = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac')

  return (
    <div className="microapp-shell">
      <header className={`microapp-titlebar${isMac ? ' is-mac' : ''}`}>
        <div className="microapp-title-group">
          <span className="artifact-kind-pill">{app ? app.kind.toUpperCase() : 'APP'}</span>
          <strong className="microapp-title">{app?.title ?? 'Atrium App'}</strong>
          {aiBusy && (
            <span className="artifact-stream-pill">
              <Sparkles size={11} style={{ marginRight: 3, verticalAlign: '-1px' }} />
              {ft('apps.aiBusy')}
            </span>
          )}
          {statusNote && <span className="microapp-note">{statusNote}</span>}
        </div>

        {app && (
          <div className="microapp-actions">
            <span className="microapp-storage-badge" title={ft('apps.storageStat', { keys: app.storageKeysCount, size: formatBytes(app.storageBytes) })}>
              <Database size={12} />
              <span>{app.storageKeysCount}</span>
            </span>

            {app.storageKeysCount > 0 && (
              <button
                type="button"
                className="icon-btn"
                onClick={() => void clearData()}
                title={ft('apps.clearStorage')}
                aria-label={ft('apps.clearStorage')}
              >
                <Trash2 size={13} />
              </button>
            )}

            <button
              type="button"
              className={`icon-btn${app.alwaysOnTop ? ' active' : ''}`}
              onClick={() => void toggleAlwaysOnTop()}
              title={ft('apps.alwaysOnTop')}
              aria-label={ft('apps.alwaysOnTop')}
            >
              {app.alwaysOnTop ? <Pin size={13} /> : <PinOff size={13} />}
            </button>

            <button
              type="button"
              className="icon-btn"
              onClick={() => setReloadNonce((n) => n + 1)}
              title={ft('apps.reload')}
              aria-label={ft('apps.reload')}
            >
              <RotateCw size={13} />
            </button>

            {app.conversationId && (
              <button
                type="button"
                className="icon-btn"
                onClick={() => void openOriginChat()}
                title={ft('apps.openOriginChat')}
                aria-label={ft('apps.openOriginChat')}
              >
                <MessageSquare size={13} />
              </button>
            )}
          </div>
        )}
      </header>

      <main className="microapp-stage">
        {loading ? (
          <div className="artifact-loading">{t('common.loading')}</div>
        ) : !parsedArtifact || !app ? (
          <div className="artifact-loading">{ft('apps.notFound')}</div>
        ) : (
          <ArtifactRuntimeStage
            artifact={parsedArtifact}
            dark={dark}
            scopeId={`app:${app.id}`}
            appId={app.id}
            pinned
            conversationId={app.conversationId}
            frameClassName="artifact-frame microapp-frame"
            onAiBusyChange={setAiBusy}
          />
        )}
      </main>
    </div>
  )
}
