import { useMemo, useState } from 'react'
import { AppWindow, Code2, Database, Download, ExternalLink, MessageSquare, Pin, PinOff, Search, Trash2 } from 'lucide-react'
import type { PinnedArtifactApp } from '@shared/types.ts'
import { call, errorMessage, shell } from '../lib/api.ts'
import { openChat } from '../lib/chats.ts'
import { setState, toast, useStore } from '../lib/store.ts'
import { useFeatureText } from '../locales/features.ts'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function AppsView() {
  const ft = useFeatureText()
  const apps = useStore((s) => s.pinnedApps)
  const ideStatus = useStore((s) => s.ideStatus)
  const [query, setQuery] = useState('')
  const [installingIde, setInstallingIde] = useState(false)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return apps
    return apps.filter(
      (a) =>
        a.title.toLowerCase().includes(q) ||
        a.kind.toLowerCase().includes(q) ||
        (a.workspace && a.workspace.toLowerCase().includes(q)),
    )
  }, [apps, query])

  const openAppWindow = async (app: PinnedArtifactApp) => {
    try {
      await call('artifactApps.update', app.id, { markOpened: true })
      await shell.openArtifactApp(app.id, { title: app.title, alwaysOnTop: app.alwaysOnTop })
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const toggleAlwaysOnTop = async (app: PinnedArtifactApp) => {
    const next = !app.alwaysOnTop
    try {
      await shell.setArtifactAppAlwaysOnTop(app.id, next)
      await call('artifactApps.update', app.id, { alwaysOnTop: next })
      setState({ pinnedApps: await call('artifactApps.list') })
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const clearAppStorage = async (app: PinnedArtifactApp) => {
    try {
      const res = await call('artifactApps.storageClear', `app:${app.id}`)
      setState({ pinnedApps: await call('artifactApps.list') })
      toast(ft('apps.clearedStorageToast', { count: res.clearedKeys }))
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const unpinApp = async (app: PinnedArtifactApp) => {
    try {
      await shell.closeArtifactApp(app.id)
      await call('artifactApps.remove', app.id, { deleteStorage: true })
      setState({ pinnedApps: await call('artifactApps.list') })
      toast(ft('apps.unpinnedToast', { title: app.title }))
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const handleInstallIde = async () => {
    if (installingIde) return
    setInstallingIde(true)
    try {
      const res = await call('ide.installExtension')
      if (res.installedTargets.length > 0) {
        toast(ft('ide.installedToast', { targets: res.installedTargets.join(', ') }))
      } else {
        toast(
          ft('ide.installFailedToast', {
            dir: res.extensionDir,
            error: res.errors.join('; ') || 'No target IDE folder',
          }),
          'error',
        )
      }
    } catch (err) {
      toast(errorMessage(err), 'error')
    } finally {
      setInstallingIde(false)
    }
  }

  const connectedClients = ideStatus?.clients ?? []

  return (
    <section className="page apps-page">
      <header className="page-head">
        <div>
          <h1 className="page-title">{ft('apps.title')}</h1>
          <p className="page-sub">{ft('apps.subtitle')}</p>
        </div>
      </header>

      <div className="apps-ide-banner">
        <div className="apps-ide-info">
          <div className="apps-ide-title-row">
            <Code2 size={16} />
            <strong>{ft('ide.panelTitle')}</strong>
            {connectedClients.map((c) => (
              <span key={c.clientId} className="artifact-stream-pill">
                {ft('ide.badgeConnected', { ide: c.ideName })}
              </span>
            ))}
          </div>
          <p>{ft('ide.panelHint')}</p>
        </div>
        <button
          type="button"
          className="btn btn-primary"
          disabled={installingIde}
          onClick={() => void handleInstallIde()}
        >
          <Download size={14} />
          <span>{installingIde ? ft('ide.installing') : ft('ide.installBtn')}</span>
        </button>
      </div>

      {apps.length > 0 && (
        <div className="apps-toolbar">
          <div className="apps-search">
            <Search size={14} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={ft('apps.searchPlaceholder')}
            />
          </div>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="apps-empty">
          <AppWindow size={32} strokeWidth={1.5} />
          <h3>{ft('apps.emptyTitle')}</h3>
          <p>{ft('apps.emptyHint')}</p>
        </div>
      ) : (
        <div className="apps-grid">
          {filtered.map((app) => (
            <article key={app.id} className="apps-card">
              <div className="apps-card-top">
                <div className="apps-card-badges">
                  <span className="artifact-kind-pill">{app.kind.toUpperCase()}</span>
                  {app.alwaysOnTop && <span className="artifact-stream-pill">{ft('apps.alwaysOnTop')}</span>}
                </div>
                <div className="apps-card-icons">
                  <button
                    type="button"
                    className={`icon-btn${app.alwaysOnTop ? ' active' : ''}`}
                    onClick={() => void toggleAlwaysOnTop(app)}
                    title={ft('apps.alwaysOnTop')}
                  >
                    {app.alwaysOnTop ? <Pin size={14} /> : <PinOff size={14} />}
                  </button>
                  {app.conversationId && (
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => void openChat(app.conversationId!)}
                      title={ft('apps.openOriginChat')}
                    >
                      <MessageSquare size={14} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => void unpinApp(app)}
                    title={ft('apps.unpin')}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>

              <h3 className="apps-card-title" title={app.title}>
                {app.title}
              </h3>

              <div className="apps-card-meta">
                <span className="apps-storage-chip">
                  <Database size={12} />
                  <span>
                    {app.storageKeysCount > 0
                      ? ft('apps.storageStat', { keys: app.storageKeysCount, size: formatBytes(app.storageBytes) })
                      : ft('apps.storageEmpty')}
                  </span>
                </span>
                {app.storageKeysCount > 0 && (
                  <button type="button" className="btn btn-small btn-ghost" onClick={() => void clearAppStorage(app)}>
                    {ft('apps.clearStorage')}
                  </button>
                )}
              </div>

              <div className="apps-card-foot">
                <button type="button" className="btn btn-primary" onClick={() => void openAppWindow(app)}>
                  <ExternalLink size={13} />
                  <span>{ft('apps.openAppBtn')}</span>
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  )
}
