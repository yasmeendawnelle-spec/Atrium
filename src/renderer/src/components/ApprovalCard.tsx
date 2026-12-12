import { useEffect, useRef, useState } from 'react'
import { MessageSquareReply } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ApprovalDecision, ApprovalRequest } from '@shared/types.ts'
import { call, errorMessage } from '../lib/api.ts'
import { setState, toast } from '../lib/store.ts'
import { useFeatureText } from '../locales/features.ts'
import { splitToolName } from './ToolRow.tsx'
import { Oculus } from './Oculus.tsx'

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return el.isContentEditable
}

export function ApprovalCard({ request, enableHotkeys = true }: { request: ApprovalRequest; enableHotkeys?: boolean }) {
  const { t } = useTranslation()
  const ft = useFeatureText()
  const [sent, setSent] = useState(false)
  const [showFeedback, setShowFeedback] = useState(false)
  const [feedback, setFeedback] = useState('')
  const feedbackInputRef = useRef<HTMLInputElement>(null)
  const title =
    request.kind === 'edit'
      ? t('chat.approval.edit')
      : request.kind === 'write'
        ? t('chat.approval.write')
        : request.kind === 'shell'
          ? t('chat.approval.shell')
          : request.kind === 'computer'
            ? t('chat.approval.computer')
            : t('chat.approval.mcp', { server: request.serverName ?? '' })

  const isDiff = Boolean(request.detail && (request.detail.startsWith('--- ') || request.detail.includes('\n@@ ')))

  const answer = async (decision: ApprovalDecision, denyFeedback?: string) => {
    if (sent) return
    setSent(true)
    try {
      await call('agent.approve', request.approvalId, decision, denyFeedback)
      if (decision === 'allow_always') {
        void call('settings.get').then((settings) => setState({ settings })).catch(() => undefined)
      }
    } catch (err) {
      setSent(false)
      toast(errorMessage(err), 'error')
    }
  }

  useEffect(() => {
    if (showFeedback) {
      requestAnimationFrame(() => feedbackInputRef.current?.focus())
    }
  }, [showFeedback])

  useEffect(() => {
    if (!enableHotkeys || sent) return
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
      if (isEditableTarget(e.target)) return
      if (document.querySelector('[role="dialog"], .palette-backdrop')) return
      const key = e.key.toLowerCase()
      if (key === 'y') {
        e.preventDefault()
        void answer('allow')
      } else if (key === 's') {
        e.preventDefault()
        void answer('allow_session')
      } else if (key === 'a') {
        e.preventDefault()
        void answer('allow_always')
      } else if (key === 'n') {
        e.preventDefault()
        void answer('deny')
      } else if (key === 'f') {
        e.preventDefault()
        setShowFeedback(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [enableHotkeys, sent, request.approvalId])

  const summary = request.kind === 'mcp' ? splitToolName(request.toolName).tool : request.summary
  return (
    <section className="approval" aria-live="assertive">
      <div className="approval-head">
        <h3>
          <Oculus state="approval" size={18} />
          {title}
        </h3>
        {enableHotkeys && <span className="approval-hotkey-hint">{ft('approval.hotkeyHint')}</span>}
      </div>
      <code className="approval-summary">{summary}</code>
      {request.detail &&
        (isDiff ? (
          <div className="approval-detail diff-view" role="region" aria-label="Diff">
            {request.detail.split('\n').map((line, idx) => {
              const cls =
                line.startsWith('---') || line.startsWith('+++')
                  ? 'diff-line diff-file'
                  : line.startsWith('@@')
                    ? 'diff-line diff-hunk'
                    : line.startsWith('+')
                      ? 'diff-line diff-add'
                      : line.startsWith('-')
                        ? 'diff-line diff-del'
                        : 'diff-line diff-ctx'
              return (
                <div key={idx} className={cls}>
                  {line || ' '}
                </div>
              )
            })}
          </div>
        ) : (
          <pre className="approval-detail">{request.detail}</pre>
        ))}
      {showFeedback && (
        <form
          className="approval-feedback-form"
          onSubmit={(e) => {
            e.preventDefault()
            void answer('deny', feedback)
          }}
        >
          <input
            ref={feedbackInputRef}
            className="approval-feedback-input"
            value={feedback}
            disabled={sent}
            placeholder={ft('approval.feedbackPlaceholder')}
            onChange={(e) => setFeedback(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setShowFeedback(false)
              }
            }}
          />
          <button type="submit" className="btn btn-small btn-primary" disabled={sent}>
            {ft('approval.sendFeedback')}
          </button>
          <button type="button" className="btn btn-small" disabled={sent} onClick={() => setShowFeedback(false)}>
            {t('common.cancel')}
          </button>
        </form>
      )}
      <div className="approval-actions">
        <button className="btn" disabled={sent} onClick={() => void answer('deny')}>
          {t('chat.approval.deny')}
          {enableHotkeys && <kbd className="approval-kbd">N</kbd>}
        </button>
        <button
          className="btn"
          disabled={sent}
          onClick={() => setShowFeedback((v) => !v)}
          title={ft('approval.denyWithFeedback')}
        >
          <MessageSquareReply size={13} />
          <span>{ft('approval.denyWithFeedback')}</span>
          {enableHotkeys && <kbd className="approval-kbd">F</kbd>}
        </button>
        <button className="btn" disabled={sent} onClick={() => void answer('allow_session')}>
          {t('chat.approval.allowSession')}
          {enableHotkeys && <kbd className="approval-kbd">S</kbd>}
        </button>
        <button
          className="btn"
          disabled={sent}
          title={
            request.alwaysRuleLabel
              ? t('chat.approval.allowAlwaysRule', { rule: request.alwaysRuleLabel })
              : t('chat.approval.allowAlways')
          }
          onClick={() => void answer('allow_always')}
        >
          {request.alwaysRuleLabel ? `${t('chat.approval.allowAlways')} · ${request.alwaysRuleLabel}` : t('chat.approval.allowAlways')}
          {enableHotkeys && <kbd className="approval-kbd">A</kbd>}
        </button>
        <button className="btn btn-approve" disabled={sent} onClick={() => void answer('allow')}>
          {t('chat.approval.allow')}
          {enableHotkeys && <kbd className="approval-kbd">Y</kbd>}
        </button>
      </div>
    </section>
  )
}
