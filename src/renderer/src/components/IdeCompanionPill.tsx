import { useMemo, useRef, useState } from 'react'
import { AlertCircle, Check, Code2, Download, ExternalLink, FileCode2, Sparkles } from 'lucide-react'
import type { IdeClientSession } from '@shared/types.ts'
import { call, errorMessage, shell } from '../lib/api.ts'
import { useAnchoredPopover, useDismissPopover } from '../lib/popover.ts'
import { setState, toast, useStore } from '../lib/store.ts'
import { useFeatureText } from '../locales/features.ts'

function isRemoteWs(ws: string | undefined): boolean {
  return Boolean(ws && /^(atrium-remotes?|ssh):\/\//i.test(ws.trim()))
}

function shortFile(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/')
  return norm.split('/').pop() || norm
}

function matchClient(clients: IdeClientSession[], workspace?: string): IdeClientSession | null {
  if (clients.length === 0) return null
  if (!workspace) return clients[0]!
  const target = workspace.replace(/[\\/]+$/, '').toLowerCase()
  const hit = clients.find((c) =>
    c.workspaceFolders.some((f) => {
      const clean = f.replace(/[\\/]+$/, '').toLowerCase()
      return clean === target || target.startsWith(`${clean}/`) || target.startsWith(`${clean}\\`)
    }),
  )
  return hit ?? clients[0]!
}

export function IdeCompanionPill({
  workspace,
  direction = 'up',
  onInsertPrompt,
}: {
  workspace?: string
  direction?: 'up' | 'down'
  onInsertPrompt: (snippet: string) => void
}) {
  const ft = useFeatureText()
  const workScene = useStore((s) => s.settings?.workScene ?? 'code')
  const ideStatus = useStore((s) => s.ideStatus)
  const autoInclude = useStore((s) => s.settings?.ideAutoIncludeContext === true)
  const [open, setOpen] = useState(false)
  const [installing, setInstalling] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const popRef = useRef<HTMLDivElement>(null)

  useDismissPopover(wrapRef, open, () => setOpen(false))
  const popStyle = useAnchoredPopover(wrapRef, popRef, open, {
    width: 344,
    direction,
    align: 'left',
    minHeight: 160,
    maxHeight: 420,
  })

  const clients = ideStatus?.clients ?? []
  const activeClient = useMemo(() => matchClient(clients, workspace), [clients, workspace])

  // Only show in Code scene when either an IDE is actively connected or a local workspace folder is selected
  if (!activeClient && (workScene !== 'code' || !workspace)) return null

  const canOpenLocalEditor = Boolean(workspace && !isRemoteWs(workspace))

  const errorCount = activeClient
    ? activeClient.diagnostics.filter((d) => d.severity === 'error').length
    : 0
  const warningCount = activeClient
    ? activeClient.diagnostics.filter((d) => d.severity === 'warning').length
    : 0

  const handleToggleAutoInclude = async () => {
    const next = !autoInclude
    try {
      const updatedIde = await call('ide.setAutoInclude', next)
      const settings = await call('settings.get')
      setState({ ideStatus: updatedIde, settings })
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const handleInsertSelection = () => {
    if (!activeClient?.selection?.text.trim()) return
    const sel = activeClient.selection
    const lang = activeClient.languageId || ''
    const formatted = [
      `Context from \`${sel.file.replace(/\\/g, '/')}:L${sel.startLine}-L${sel.endLine}\`:`,
      `\`\`\`${lang}`,
      sel.text.trim(),
      '```',
    ].join('\n')
    onInsertPrompt(formatted)
    setOpen(false)
  }

  const handleInsertDiagnostics = () => {
    if (!activeClient || activeClient.diagnostics.length === 0) return
    const important = activeClient.diagnostics
      .filter((d) => d.severity === 'error' || d.severity === 'warning')
      .slice(0, 20)
    const list = (important.length > 0 ? important : activeClient.diagnostics.slice(0, 20))
      .map(
        (d) =>
          `- [${d.severity.toUpperCase()}] ${d.file.replace(/\\/g, '/')}:${d.line}:${d.column}${d.source ? ` (${d.source}${d.code ? ` ${d.code}` : ''})` : ''}: ${d.message}`,
      )
      .join('\n')
    onInsertPrompt(`Please inspect and fix these IDE LSP diagnostics:\n\n${list}`)
    setOpen(false)
  }

  const handleInstallExtension = async () => {
    if (installing) return
    setInstalling(true)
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
      setInstalling(false)
    }
  }

  const handleOpenInEditor = async () => {
    if (!workspace) return
    try {
      await shell.openInEditor(workspace)
      setOpen(false)
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const labelText = activeClient
    ? activeClient.selection?.text.trim()
      ? `${activeClient.ideName} · ${shortFile(activeClient.selection.file)}:L${activeClient.selection.startLine}–${activeClient.selection.endLine}`
      : activeClient.activeFile
        ? `${activeClient.ideName} · ${shortFile(activeClient.activeFile)}`
        : ft('ide.badgeConnected', { ide: activeClient.ideName })
    : ft('ide.badgeOffline')

  return (
    <div className={`ide-pill-wrap${open ? ' open' : ''}`} ref={wrapRef}>
      <button
        type="button"
        className={`ide-pill-btn${activeClient ? ' is-connected' : ''}${errorCount > 0 ? ' has-errors' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={ft('ide.panelTitle')}
      >
        <span className={`ide-pill-dot${activeClient ? ' live' : ''}`} aria-hidden="true" />
        <Code2 size={12} />
        <span className="ide-pill-label">{labelText}</span>
        {errorCount > 0 && (
          <span className="ide-pill-err-badge">{ft('ide.errorsShort', { count: errorCount })}</span>
        )}
      </button>

      {open && (
        <div
          className="ide-popover"
          ref={popRef}
          style={{ ...popStyle, visibility: popStyle ? 'visible' : 'hidden' }}
          role="dialog"
          aria-label={ft('ide.panelTitle')}
        >
          <div className="ide-pop-head">
            <strong>{ft('ide.panelTitle')}</strong>
            {activeClient && <span className="artifact-kind-pill">{activeClient.ideName}</span>}
          </div>
          <p className="ide-pop-hint">{ft('ide.panelHint')}</p>

          {activeClient ? (
            <div className="ide-client-box">
              {activeClient.activeFile && (
                <div className="ide-client-row">
                  <FileCode2 size={13} />
                  <span className="mono truncate" title={activeClient.activeFile}>
                    {activeClient.selection?.text.trim()
                      ? ft('ide.activeSelection', {
                          file: shortFile(activeClient.selection.file),
                          start: activeClient.selection.startLine,
                          end: activeClient.selection.endLine,
                        })
                      : ft('ide.activeFile', { file: shortFile(activeClient.activeFile) })}
                  </span>
                </div>
              )}
              <div className="ide-client-row">
                <AlertCircle size={13} />
                <span>{ft('ide.diagnosticsCount', { errors: errorCount, warnings: warningCount })}</span>
              </div>

              <div className="ide-pop-actions">
                {Boolean(activeClient.selection?.text.trim()) && (
                  <button type="button" className="btn btn-small" onClick={handleInsertSelection}>
                    <Sparkles size={12} />
                    <span>{ft('ide.attachSelectionBtn')}</span>
                  </button>
                )}
                {activeClient.diagnostics.length > 0 && (
                  <button type="button" className="btn btn-small" onClick={handleInsertDiagnostics}>
                    <AlertCircle size={12} />
                    <span>{ft('ide.attachDiagnosticsBtn')}</span>
                  </button>
                )}
              </div>

              <label className="ide-auto-check">
                <input type="checkbox" checked={autoInclude} onChange={() => void handleToggleAutoInclude()} />
                <span>{ft('ide.autoIncludeLabel')}</span>
              </label>
            </div>
          ) : (
            <div className="ide-empty-note">{ft('ide.noClients')}</div>
          )}

          <div className="ide-pop-foot">
            {canOpenLocalEditor && (
              <button
                type="button"
                className="btn btn-small"
                style={{ width: '100%', justifyContent: 'center' }}
                onClick={() => void handleOpenInEditor()}
              >
                <ExternalLink size={13} />
                <span>{ft('ide.openEditorBtn')}</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-small btn-primary"
              style={{ width: '100%', justifyContent: 'center' }}
              disabled={installing}
              onClick={() => void handleInstallExtension()}
            >
              {installing ? <Check size={13} /> : <Download size={13} />}
              <span>{installing ? ft('ide.installing') : ft('ide.installBtn')}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
