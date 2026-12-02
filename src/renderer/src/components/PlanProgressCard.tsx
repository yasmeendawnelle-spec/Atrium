// Codex-style live task plan checklist dock rendered above the chat composer while a turn is active.
import { memo, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Circle,
  CircleDot,
  ListChecks,
  Loader2,
  MinusCircle,
  X,
  XCircle,
} from 'lucide-react'
import type { ConversationPlan, PlanStepStatus } from '@shared/types.ts'
import { getPlanStats } from '@shared/plan.ts'
import type { LiveTurn } from '../lib/store.ts'
import { useFeatureText } from '../locales/features.ts'

function StepIcon({ status, busy }: { status: PlanStepStatus; busy: boolean }) {
  switch (status) {
    case 'done':
      return <CheckCircle2 size={14} className="plan-step-icon is-done" />
    case 'in_progress':
      return busy ? (
        <Loader2 size={14} className="plan-step-icon is-running plan-spin" />
      ) : (
        <CircleDot size={14} className="plan-step-icon is-paused" />
      )
    case 'failed':
      return <XCircle size={14} className="plan-step-icon is-failed" />
    case 'skipped':
      return <MinusCircle size={14} className="plan-step-icon is-skipped" />
    default:
      return <Circle size={14} className="plan-step-icon is-pending" />
  }
}

export const PlanProgressCard = memo(function PlanProgressCard({
  chatId,
  plan,
  busy,
  endReason,
  isPlanMode = false,
  onDismiss,
}: {
  chatId: string | null
  plan: ConversationPlan
  busy: boolean
  endReason?: LiveTurn['endReason']
  isPlanMode?: boolean
  onDismiss?: () => void
}) {
  const ft = useFeatureText()
  const stats = getPlanStats(plan)

  // Key expand/collapse & dismiss state per distinct plan run (NOT bare chatId),
  // so collapsing or finishing one turn's plan never prevents the next turn's plan from expanding.
  const planIdentity = plan.id ?? `${plan.steps[0]?.title ?? 'plan'}:${plan.steps.length}`
  const planInstanceKey = `${chatId ?? '__default__'}:${planIdentity}`

  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>({})
  const [dismissedStampMap, setDismissedStampMap] = useState<Record<string, number>>({})
  const [autoHiddenStampMap, setAutoHiddenStampMap] = useState<Record<string, number>>({})
  const [exitingKey, setExitingKey] = useState<string | null>(null)

  const seenBusyKeysRef = useRef<Set<string>>(new Set())
  const stepsListRef = useRef<HTMLOListElement>(null)
  const activeStepRef = useRef<HTMLLIElement>(null)

  if (busy) {
    seenBusyKeysRef.current.add(planInstanceKey)
  }

  // Only keep the bottom dock pinned after a turn stops if execution was interrupted, failed, or in read-only Plan Mode.
  // Normal completed tasks settle into the inline conversation card and auto-clear from above the composer.
  const shouldPersistWhenIdle =
    !stats.isAllDone &&
    (stats.hasFailure || endReason === 'max_rounds' || endReason === 'truncated' || isPlanMode)

  const wasSeenBusy = seenBusyKeysRef.current.has(planInstanceKey)
  const isCompletingHold = !busy && !shouldPersistWhenIdle && wasSeenBusy

  useEffect(() => {
    if (busy || shouldPersistWhenIdle || !wasSeenBusy) {
      setExitingKey((prev) => (prev === planInstanceKey ? null : prev))
      return
    }
    if (autoHiddenStampMap[planInstanceKey] === plan.updatedAt) return

    const exitTimer = setTimeout(() => {
      setExitingKey(planInstanceKey)
    }, 1150)
    const hideTimer = setTimeout(() => {
      setExitingKey((prev) => (prev === planInstanceKey ? null : prev))
      setAutoHiddenStampMap((prev) => ({ ...prev, [planInstanceKey]: plan.updatedAt }))
    }, 1400)
    return () => {
      clearTimeout(exitTimer)
      clearTimeout(hideTimer)
    }
  }, [busy, shouldPersistWhenIdle, wasSeenBusy, planInstanceKey, plan.updatedAt, autoHiddenStampMap])

  const isManuallyDismissed = !busy && dismissedStampMap[planInstanceKey] === plan.updatedAt
  const isAutoHidden =
    !busy &&
    !shouldPersistWhenIdle &&
    (!wasSeenBusy || autoHiddenStampMap[planInstanceKey] === plan.updatedAt)

  const defaultCollapsed = isCompletingHold || (!busy && stats.isAllDone && !stats.hasFailure)
  const collapsed = isCompletingHold
    ? true
    : planInstanceKey in collapsedMap
      ? Boolean(collapsedMap[planInstanceKey])
      : defaultCollapsed
  const expanded = !collapsed

  const activeStepIdx = plan.steps.findIndex((s) => s.status === 'in_progress')

  // Keep the currently running step visible inside the scrollable checklist container without scrolling the outer page.
  useEffect(() => {
    if (!expanded || activeStepIdx < 0) return
    const listEl = stepsListRef.current
    const itemEl = activeStepRef.current
    if (!listEl || !itemEl) return
    const itemTop = itemEl.offsetTop
    const itemBottom = itemTop + itemEl.offsetHeight
    const viewTop = listEl.scrollTop
    const viewBottom = viewTop + listEl.clientHeight
    if (itemTop < viewTop + 4) {
      listEl.scrollTo({ top: Math.max(0, itemTop - 6), behavior: 'smooth' })
    } else if (itemBottom > viewBottom - 4) {
      listEl.scrollTo({ top: itemBottom - listEl.clientHeight + 6, behavior: 'smooth' })
    }
  }, [expanded, activeStepIdx, plan.updatedAt])

  if (stats.total === 0 || isManuallyDismissed || isAutoHidden) return null

  const showAsDone = stats.isAllDone || (isCompletingHold && !stats.hasFailure)
  const stateClass = stats.hasFailure
    ? 'is-failed'
    : showAsDone
      ? 'is-done'
      : busy
        ? 'is-running'
        : stats.inProgress > 0
          ? 'is-paused'
          : 'is-pending'

  const collapsedActiveHint =
    !expanded && busy && stats.activeStep
      ? stats.activeStep.title
      : undefined

  const headerTitle =
    collapsedActiveHint ??
    (showAsDone
      ? ft('plan.completed')
      : plan.focus ??
        stats.activeStep?.title ??
        (stats.hasFailure ? ft('plan.withIssues') : ft('plan.title')))

  const StatusLeadIcon = stats.hasFailure
    ? AlertCircle
    : showAsDone
      ? CheckCircle2
      : busy
        ? Loader2
        : stats.inProgress > 0
          ? CircleDot
          : ListChecks

  const spinLead = StatusLeadIcon === Loader2
  const isExiting = exitingKey === planInstanceKey

  return (
    <section
      className={`plan-dock ${stateClass}${expanded ? ' is-open' : ''}${isExiting ? ' is-exiting' : ''}`}
      aria-label={ft('plan.title')}
    >
      <div className="plan-dock-head">
        <button
          type="button"
          className="plan-dock-toggle"
          onClick={() => setCollapsedMap((prev) => ({ ...prev, [planInstanceKey]: expanded }))}
          aria-expanded={expanded}
          title={expanded ? ft('plan.collapse') : ft('plan.expand')}
        >
          <StatusLeadIcon size={15} className={`plan-dock-lead${spinLead ? ' plan-spin' : ''}`} />
          <span className="plan-dock-kicker">{ft('plan.title')}</span>
          <span className="plan-dock-title">{headerTitle}</span>
          <span className="plan-dock-count">
            <span>{ft('plan.stepsProgress', { done: showAsDone ? stats.total : stats.done, total: stats.total })}</span>
            <span className="plan-dock-pct">{showAsDone ? 100 : stats.percent}%</span>
          </span>
          {!isCompletingHold && <ChevronDown size={14} className={`plan-dock-chev${expanded ? ' open' : ''}`} />}
        </button>
        {!busy && (
          <button
            type="button"
            className="plan-dock-dismiss"
            onClick={() => {
              setDismissedStampMap((prev) => ({ ...prev, [planInstanceKey]: plan.updatedAt }))
              onDismiss?.()
            }}
            title={ft('plan.dismiss')}
            aria-label={ft('plan.dismiss')}
          >
            <X size={13} />
          </button>
        )}
      </div>

      <div
        className="plan-dock-rail"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={showAsDone ? 100 : stats.percent}
      >
        <div
          className={`plan-dock-fill${busy && !stats.isAllDone ? ' is-active' : ''}`}
          style={{ width: `${showAsDone ? 100 : stats.percent}%` }}
        />
      </div>

      <div className={`plan-dock-expand${expanded ? ' open' : ''}`} aria-hidden={!expanded}>
        <div className="plan-dock-expand-inner">
          {plan.explanation && (
            <div className="plan-dock-note">
              <span className="plan-dock-note-label">{ft('plan.note')}:</span>
              <span>{plan.explanation}</span>
            </div>
          )}
          <ol className="plan-steps" ref={stepsListRef}>
            {plan.steps.map((step, i) => {
              const isCurrentActive = i === activeStepIdx
              return (
                <li
                  key={`${i}-${step.title}`}
                  ref={isCurrentActive ? activeStepRef : undefined}
                  className={`plan-step is-${step.status}${step.status === 'in_progress' && !busy ? ' is-idle' : ''}`}
                >
                  <StepIcon status={step.status} busy={busy} />
                  <span className="plan-step-index">{String(i + 1).padStart(2, '0')}</span>
                  <span className="plan-step-title">{step.title}</span>
                  {(step.status === 'in_progress' || step.status === 'failed' || step.status === 'skipped') && (
                    <span className={`plan-step-badge is-${step.status === 'in_progress' && !busy ? 'paused' : step.status}`}>
                      {ft(step.status === 'in_progress' && !busy ? 'plan.status.paused' : `plan.status.${step.status}`)}
                    </span>
                  )}
                </li>
              )
            })}
          </ol>
        </div>
      </div>
    </section>
  )
})
