import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, Check, CheckCircle2, ChevronRight, Clock, Code2, Copy, GitBranch, Globe, KeyRound, Layers, ListChecks, Minimize2, Pencil, Play, RotateCcw, Sparkles, Undo2, UserCircle2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  hasEnabledPluginFeature,
  type DocumentAttachment,
  type FileAttachment,
  type ImageAttachment,
  type Message,
  type OrchestratorPhase,
} from '@shared/types.ts'
import { aggregateTurnUsage, formatCostUsd, type TurnUsageSummary } from '@shared/usage.ts'
import { resolveModelDisplay } from '@shared/relaypulse.ts'
import { parsePlanInput, UPDATE_PLAN_TOOL_NAME } from '@shared/plan.ts'
import { useFeatureText } from '../locales/features.ts'
import { splitMessageSegments, type ParsedArtifact } from '../lib/artifacts.ts'
import { useChatStream, useStore, type LiveTurn } from '../lib/store.ts'
import { Dialog } from './Dialog.tsx'
import { DocumentChip, DocumentPreviewModal } from './DocumentChip.tsx'
import { Markdown } from './Markdown.tsx'
import { Oculus } from './Oculus.tsx'
import { ToolRow } from './ToolRow.tsx'

type ToolMessage = Extract<Message, { role: 'tool' }>

const Reasoning = memo(function Reasoning({ text, open, active }: { text: string; open?: boolean; active?: boolean }) {
  const { t } = useTranslation()
  const [isOpen, setIsOpen] = useState(Boolean(open))

  useEffect(() => {
    if (open !== undefined) setIsOpen(open)
  }, [open])

  if (!text.trim()) return null
  return (
    <div className="reasoning">
      <button type="button" className="reasoning-summary" onClick={() => setIsOpen((v) => !v)} aria-expanded={isOpen}>
        <ChevronRight size={13} className={`chev${isOpen ? ' open' : ''}`} />
        <Oculus state={active ? 'thinking' : 'idle'} size={14} />
        <span>{t('chat.reasoning')}</span>
      </button>
      <div className={`reasoning-expand${isOpen ? ' open' : ''}`} aria-hidden={!isOpen}>
        <div className="reasoning-expand-inner">
          {isOpen && <div className="reasoning-text">{text}</div>}
        </div>
      </div>
    </div>
  )
})

function CompactSummary({ text }: { text: string }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const clean = text.replace(/^\[Compacted [^\]]+\]\s*/i, '').trim()

  return (
    <div className="summary-card">
      <button type="button" className="summary-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <ChevronRight size={13} className={`chev${open ? ' open' : ''}`} />
        <Layers size={13} />
        <span>{t('chat.compactedTitle')}</span>
      </button>
      {open && (
        <div className="summary-body">
          <Markdown text={clean} />
        </div>
      )}
    </div>
  )
}

function AssistantHead({
  modelName,
  providerId,
  isPlan,
  orchestratorPhase,
}: {
  modelName?: string
  providerId?: string
  isPlan?: boolean
  orchestratorPhase?: OrchestratorPhase
}) {
  const { t } = useTranslation()
  const ft = useFeatureText()
  const providers = useStore((s) => s.providers)
  const parsedModel = modelName ? resolveModelDisplay(modelName, providers, providerId) : null
  return (
    <div className="msg-head">
      <Oculus state="idle" size={16} />
      <span className="msg-author">Atrium</span>
      {parsedModel && (
        <span className="msg-model" title={parsedModel.id}>
          <span>{parsedModel.displayName}</span>
          {parsedModel.channelTag && <span className="model-channel-tag">{parsedModel.channelTag}</span>}
        </span>
      )}
      {orchestratorPhase && (
        <span className={`orch-phase-badge orch-phase-${orchestratorPhase}`}>
          {ft(`orchestrator.phase.${orchestratorPhase}`)}
        </span>
      )}
      {isPlan && <span className="plan-msg-badge">{t('mode.planBadge')}</span>}
    </div>
  )
}

function formatTokenCount(n: number): string {
  const clean = Math.max(0, Math.round(n))
  if (clean >= 1_000_000) {
    return `${(clean / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`
  }
  return clean >= 1000 ? `${(clean / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(clean)
}

function AssistantActions({
  text,
  onRegenerate,
  onFork,
  turnUsage,
}: {
  text: string
  onRegenerate?: () => void
  onFork?: () => void
  turnUsage?: TurnUsageSummary
}) {
  const { t } = useTranslation()
  const ft = useFeatureText()
  const [copied, setCopied] = useState(false)

  const copy = () => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    })
  }

  const hasTokens = Boolean(turnUsage && (turnUsage.inputTokens > 0 || turnUsage.outputTokens > 0))
  const totalCalls = turnUsage ? turnUsage.modelCalls + turnUsage.subagentCalls : 0
  const telemetry = turnUsage?.telemetry
  const costLabel = formatCostUsd(turnUsage?.estimatedCostUsd)

  let usageTooltip: string | undefined
  if (turnUsage && hasTokens) {
    const fmtInt = (n: number) => Math.max(0, Math.round(n)).toLocaleString()
    const lines: string[] = [
      turnUsage.subagentCalls > 0
        ? t('chat.usageTooltipHeaderSub', { calls: totalCalls, sub: turnUsage.subagentCalls })
        : t('chat.usageTooltipHeader', { calls: Math.max(1, totalCalls) }),
      t('chat.usageTooltipInput', {
        total: fmtInt(turnUsage.inputTokens),
        uncached: fmtInt(turnUsage.uncachedInputTokens),
        read: fmtInt(turnUsage.cacheReadTokens),
        pct: turnUsage.cacheHitRate,
        writePart:
          turnUsage.cacheWriteTokens > 0
            ? t('chat.usageTooltipWritePart', { write: fmtInt(turnUsage.cacheWriteTokens) })
            : '',
      }),
      t('chat.usageTooltipOutput', { total: fmtInt(turnUsage.outputTokens) }),
    ]
    if (costLabel) {
      lines.push(t('chat.usageTooltipCost', { cost: costLabel }))
    }
    if (turnUsage.subagentCalls > 0) {
      lines.push(
        t('chat.usageTooltipSubagent', {
          in: fmtInt(turnUsage.subagentInputTokens),
          out: fmtInt(turnUsage.subagentOutputTokens),
          cachePart:
            turnUsage.subagentCacheReadTokens > 0
              ? t('chat.usageTooltipSubCache', { read: fmtInt(turnUsage.subagentCacheReadTokens) })
              : '',
        }),
      )
    }
    usageTooltip = lines.join('\n')
  }

  return (
    <div className="msg-actions">
      {text.trim() && (
        <button type="button" className={`msg-action-btn${copied ? ' copied' : ''}`} onClick={copy} title={t('chat.copyReply')}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? t('common.copied') : t('chat.copyReply')}</span>
        </button>
      )}
      {onRegenerate && (
        <button type="button" className="msg-action-btn" onClick={onRegenerate} title={t('chat.regenerate')}>
          <RotateCcw size={13} />
          <span>{t('chat.regenerate')}</span>
        </button>
      )}
      {onFork && (
        <button type="button" className="msg-action-btn" onClick={onFork} title={t('chat.forkHint')}>
          <GitBranch size={13} />
          <span>{t('chat.fork')}</span>
        </button>
      )}
      {(hasTokens || telemetry) && (
        <span className="msg-usage" title={usageTooltip}>
          {telemetry?.tokensPerSec !== undefined && telemetry.tokensPerSec > 0 && (
            <span className="msg-telemetry-pill" title={ft('telemetry.tpsTitle')}>
              {telemetry.tokensPerSec.toFixed(1)} tok/s
            </span>
          )}
          {telemetry?.ttftMs !== undefined && telemetry.ttftMs > 0 && (
            <span className="msg-telemetry-pill" title={ft('telemetry.ttftTitle')}>
              TTFT {telemetry.ttftMs < 1000 ? `${telemetry.ttftMs}ms` : `${(telemetry.ttftMs / 1000).toFixed(2)}s`}
            </span>
          )}
          {telemetry?.durationMs !== undefined && telemetry.durationMs > 0 && (
            <span className="msg-telemetry-meta" title={ft('telemetry.durationTitle')}>
              {(telemetry.durationMs / 1000).toFixed(1)}s
            </span>
          )}
          {turnUsage && hasTokens && (
            <span>
              {telemetry?.durationMs ? ' · ' : ''}
              {formatTokenCount(turnUsage.inputTokens)} in · {formatTokenCount(turnUsage.outputTokens)} out
              {turnUsage.cacheHitRate > 0 ? ` · ${t('chat.cached', { pct: turnUsage.cacheHitRate })}` : ''}
              {turnUsage.cacheWriteTokens > 0
                ? ` · ${t('chat.cacheWriteShort', { count: formatTokenCount(turnUsage.cacheWriteTokens) })}`
                : ''}
              {totalCalls > 1 ? ` · ${t('chat.usageCalls', { count: totalCalls })}` : ''}
              {costLabel ? ` · ${costLabel}` : ''}
            </span>
          )}
        </span>
      )}
    </div>
  )
}

function ArtifactInlineCard({
  artifact,
  active,
  onOpen,
}: {
  artifact: Pick<ParsedArtifact, 'uid' | 'title' | 'kind' | 'language' | 'streaming'>
  active?: boolean
  onOpen?: (uid: string) => void
}) {
  const { t } = useTranslation()
  const Icon =
    artifact.kind === 'mermaid'
      ? GitBranch
      : artifact.kind === 'html'
        ? Globe
        : artifact.kind === 'svg'
          ? Sparkles
          : Code2

  return (
    <button
      type="button"
      className={`artifact-card${active ? ' active' : ''}`}
      onClick={() => onOpen?.(artifact.uid)}
    >
      <span className="artifact-card-icon">
        <Icon size={15} />
      </span>
      <span className="artifact-card-meta">
        <strong>{artifact.title}</strong>
        <span>
          {(artifact.language || artifact.kind).toUpperCase()}
          {' · '}
          {artifact.streaming ? t('studio.streaming') : t('studio.openCanvas')}
        </span>
      </span>
      <span className="artifact-card-pill">{t('studio.preview')}</span>
    </button>
  )
}

const EMPTY_ARTIFACTS: ParsedArtifact[] = []
const EMPTY_LIVE_TOOLS: LiveTurn['tools'] = {}

const RichAssistantContent = memo(function RichAssistantContent({
  text,
  msgKey,
  fencedArtifacts,
  activeArtifactUid,
  onOpenArtifact,
  streaming = false,
}: {
  text: string
  msgKey: string
  fencedArtifacts: ParsedArtifact[]
  activeArtifactUid?: string | null
  onOpenArtifact?: (uid: string) => void
  streaming?: boolean
}) {
  const segments = useMemo(() => splitMessageSegments(text, msgKey), [text, msgKey])
  return (
    <>
      {segments.map((seg, idx) =>
        seg.kind === 'markdown' ? (
          seg.text.trim() ? <Markdown key={idx} text={seg.text} streaming={streaming} /> : null
        ) : (
          <ArtifactInlineCard
            key={seg.artifact.uid}
            artifact={seg.artifact}
            active={seg.artifact.uid === activeArtifactUid}
            onOpen={onOpenArtifact}
          />
        ),
      )}
      {fencedArtifacts.length > 0 && (
        <div className="artifact-fenced-row">
          {fencedArtifacts.map((art) => (
            <button
              key={art.uid}
              type="button"
              className={`artifact-fenced-pill${art.uid === activeArtifactUid ? ' active' : ''}`}
              onClick={() => onOpenArtifact?.(art.uid)}
            >
              <Sparkles size={12} />
              <span>{art.title}</span>
            </button>
          ))}
        </div>
      )}
    </>
  )
})

type UserMsg = Extract<Message, { role: 'user' }>
type AssistantMsg = Extract<Message, { role: 'assistant' }>

const SavedUserRow = memo(function SavedUserRow({
  m,
  index,
  hit,
  activeHit,
  isEditing,
  onPreviewImage,
  onPreviewDoc,
  onOpenFile,
  onStartEdit,
  onCancelEdit,
  onCommitEdit,
  onFork,
  onRewind,
}: {
  m: UserMsg
  index: number
  hit: boolean
  activeHit: boolean
  isEditing: boolean
  onPreviewImage: (img: ImageAttachment) => void
  onPreviewDoc: (doc: DocumentAttachment) => void
  onOpenFile: (file: FileAttachment) => void
  onStartEdit?: (index: number, currentText: string) => void
  onCancelEdit: () => void
  onCommitEdit?: (index: number, nextText: string) => void
  onFork?: (index: number) => void
  onRewind?: (index: number) => void
}) {
  const { t } = useTranslation()
  const [editDraft, setEditDraft] = useState(m.text)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (isEditing) setEditDraft(m.text)
  }, [isEditing, m.text])

  if (m.isSummary) return <CompactSummary text={m.text} />

  return (
    <div
      data-msg-idx={index}
      className={`msg-user-wrap${hit ? ' search-hit' : ''}${activeHit ? ' search-hit-active' : ''}`}
    >
      <div className="msg msg-user">
        {Boolean(m.images?.length) && (
          <div className="msg-user-images">
            {m.images!.map((img) => (
              <button key={img.id} type="button" className="msg-user-img-btn" onClick={() => onPreviewImage(img)} title={img.name}>
                <img src={img.dataUrl} alt={img.name} />
              </button>
            ))}
          </div>
        )}
        {Boolean(m.documents?.length) && (
          <div className="msg-user-docs">
            {m.documents!.map((doc) => (
              <DocumentChip key={doc.id} doc={doc} onPreview={() => onPreviewDoc(doc)} />
            ))}
          </div>
        )}
        {Boolean(m.files?.length) && (
          <div className="msg-user-docs">
            {m.files!.map((file) => (
              <DocumentChip key={file.id} doc={file} onOpenOriginal={() => onOpenFile(file)} />
            ))}
          </div>
        )}
        {isEditing ? (
          <div className="msg-user-editor">
            <textarea
              autoFocus
              rows={Math.min(8, Math.max(2, editDraft.split('\n').length))}
              value={editDraft}
              onChange={(e) => setEditDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  onCancelEdit()
                  return
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  const trimmed = editDraft.trim()
                  if (!trimmed && !m.images?.length && !m.documents?.length && !m.files?.length) return
                  onCommitEdit?.(index, trimmed)
                }
              }}
            />
            <div className="msg-user-editor-acts">
              <button type="button" className="btn btn-small" onClick={onCancelEdit}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-small btn-primary"
                disabled={!editDraft.trim() && !m.images?.length && !m.documents?.length && !m.files?.length}
                onClick={() => onCommitEdit?.(index, editDraft.trim())}
              >
                {t('chat.saveAndResend')}
              </button>
            </div>
          </div>
        ) : (
          m.text && <span>{m.text}</span>
        )}
      </div>
      {!isEditing && (
        <div className="msg-user-actions">
          {m.text && (
            <button
              type="button"
              className={`msg-rewind-btn${copied ? ' copied' : ''}`}
              onClick={() => {
                void navigator.clipboard.writeText(m.text).then(() => {
                  setCopied(true)
                  setTimeout(() => setCopied(false), 1600)
                })
              }}
              title={t('chat.copyPrompt')}
              aria-label={t('chat.copyPrompt')}
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              <span>{copied ? t('common.copied') : t('chat.copyPrompt')}</span>
            </button>
          )}
          {onStartEdit && (
            <button
              type="button"
              className="msg-rewind-btn"
              onClick={() => onStartEdit(index, m.text)}
              title={t('chat.editPrompt')}
              aria-label={t('chat.editPrompt')}
            >
              <Pencil size={12} />
              <span>{t('chat.editPrompt')}</span>
            </button>
          )}
          {onFork && (
            <button
              type="button"
              className="msg-rewind-btn"
              onClick={() => onFork(index)}
              title={t('chat.forkHint')}
              aria-label={t('chat.fork')}
            >
              <GitBranch size={12} />
              <span>{t('chat.fork')}</span>
            </button>
          )}
          {onRewind && (
            <button
              type="button"
              className="msg-rewind-btn"
              onClick={() => onRewind(index)}
              title={t('chat.rewindHint')}
              aria-label={t('chat.rewind')}
            >
              <Undo2 size={12} />
              <span>{t('chat.rewind')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
})

const SavedAssistantRow = memo(function SavedAssistantRow({
  m,
  index,
  turnStart,
  endOfTurn,
  canAct,
  showFork,
  hit,
  activeHit,
  modelName,
  defaultReasoningOpen,
  defaultToolsOpen,
  results,
  liveTools,
  latestPlanCallIds,
  turnBusy,
  turnUsage,
  fencedArtifacts,
  activeArtifactUid,
  onOpenArtifact,
  onPreviewImage,
  onRegenerate,
  onFork,
  onApprovePlan,
}: {
  m: AssistantMsg
  index: number
  turnStart: boolean
  endOfTurn: boolean
  canAct: boolean
  showFork: boolean
  hit: boolean
  activeHit: boolean
  modelName?: string
  defaultReasoningOpen: boolean
  defaultToolsOpen: boolean
  results: Map<string, ToolMessage>
  liveTools: LiveTurn['tools']
  latestPlanCallIds: Set<string>
  turnBusy: boolean
  turnUsage?: TurnUsageSummary
  fencedArtifacts: ParsedArtifact[]
  activeArtifactUid?: string | null
  onOpenArtifact?: (uid: string) => void
  onPreviewImage: (img: ImageAttachment) => void
  onRegenerate?: () => void
  onFork?: (index: number) => void
  onApprovePlan?: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      data-msg-idx={index}
      className={`msg msg-assistant${hit ? ' search-hit' : ''}${activeHit ? ' search-hit-active' : ''}`}
    >
      {turnStart && (
        <AssistantHead
          modelName={m.model ?? modelName}
          providerId={m.providerId}
          isPlan={m.mode === 'plan'}
          orchestratorPhase={m.orchestratorPhase}
        />
      )}
      {m.reasoning && <Reasoning text={m.reasoning} open={defaultReasoningOpen} />}
      {m.text.trim() && (
        <RichAssistantContent
          text={m.text}
          msgKey={`m${index}`}
          fencedArtifacts={fencedArtifacts}
          activeArtifactUid={activeArtifactUid}
          onOpenArtifact={onOpenArtifact}
        />
      )}
      {m.toolCalls.map((call) => {
        const result = results.get(call.id)
        const liveStatus = liveTools[call.id]
        const status = result ? (result.isError ? (liveStatus?.status === 'denied' ? 'denied' : 'error') : 'done') : (liveStatus?.status ?? 'running')
        return (
          <ToolRow
            key={call.id}
            call={call}
            status={status}
            output={result?.output ?? liveStatus?.output}
            images={result?.images ?? liveStatus?.images}
            onPreviewImage={onPreviewImage}
            defaultOpen={defaultToolsOpen}
            isLatestPlanInTurn={call.name === UPDATE_PLAN_TOOL_NAME && latestPlanCallIds.has(call.id)}
            turnBusy={turnBusy}
          />
        )
      })}
      {m.mode === 'plan' && endOfTurn && canAct && !m.incomplete && m.toolCalls.length === 0 && onApprovePlan && (
        <div className="plan-approve-bar">
          <div className="plan-approve-info">
            <ListChecks size={15} />
            <span>{t('mode.planReady')}</span>
          </div>
          <button type="button" className="btn btn-small btn-primary" onClick={onApprovePlan}>
            <Play size={12} />
            <span>{t('mode.approveImplement')}</span>
          </button>
        </div>
      )}
      {endOfTurn && (canAct || showFork || Boolean(turnUsage)) && (
        <AssistantActions
          text={m.text}
          onRegenerate={canAct ? onRegenerate : undefined}
          onFork={showFork ? () => onFork?.(index) : undefined}
          turnUsage={turnUsage}
        />
      )}
    </div>
  )
})

const StreamingTurn = memo(function StreamingTurn({
  chatId,
  messageIndex,
  needStreamingHead,
  modelName,
  orchestratorPhase,
  defaultReasoningOpen,
  fencedArtifacts,
  activeArtifactUid,
  onOpenArtifact,
}: {
  chatId: string | null
  messageIndex: number
  needStreamingHead: boolean
  modelName?: string
  orchestratorPhase?: OrchestratorPhase
  defaultReasoningOpen: boolean
  fencedArtifacts: ParsedArtifact[]
  activeArtifactUid?: string | null
  onOpenArtifact?: (uid: string) => void
}) {
  const stream = useChatStream(chatId)
  if (!stream.text && !stream.reasoning) return null
  return (
    <div className="msg msg-assistant streaming">
      {needStreamingHead && <AssistantHead modelName={modelName} orchestratorPhase={orchestratorPhase} />}
      {stream.reasoning && <Reasoning text={stream.reasoning} open={!stream.text || defaultReasoningOpen} active={!stream.text} />}
      {stream.text && (
        <RichAssistantContent
          text={stream.text}
          msgKey={`m${messageIndex}`}
          fencedArtifacts={fencedArtifacts}
          activeArtifactUid={activeArtifactUid}
          onOpenArtifact={onOpenArtifact}
          streaming
        />
      )}
    </div>
  )
})

const EXPLORE_TOOLS = new Set([
  'read_file',
  'list_dir',
  'search',
  'web_search',
  'web_fetch',
  'load_skill',
  'mcp_search_tools',
])

const INITIAL_VISIBLE_MESSAGES = 60
const LOAD_MORE_STEP = 60

function isExploreOnlyAssistant(
  m: Message,
  liveTools: LiveTurn['tools'],
): m is Extract<Message, { role: 'assistant' }> {
  if (m.role !== 'assistant') return false
  if (m.text.trim()) return false
  if (m.toolCalls.length === 0) return false
  return m.toolCalls.every((tc) => {
    if (!EXPLORE_TOOLS.has(tc.name)) return false
    const st = liveTools[tc.id]?.status
    return st !== 'awaiting_approval'
  })
}

const ExplorationGroup = memo(function ExplorationGroup({
  rows,
  results,
  liveTools,
  turnStart,
  modelName,
  onPreviewImage,
}: {
  rows: Array<{ msg: AssistantMsg; index: number }>
  results: Map<string, ToolMessage>
  liveTools: LiveTurn['tools']
  turnStart: boolean
  modelName?: string
  onPreviewImage: (img: ImageAttachment) => void
}) {
  const ft = useFeatureText()
  const [open, setOpen] = useState(false)
  let reads = 0
  let searches = 0
  let lists = 0
  let webs = 0
  let others = 0
  let anyRunning = false
  let anyError = false
  const allCalls: Array<{ call: AssistantMsg['toolCalls'][number]; msgIdx: number }> = []
  for (const { msg, index } of rows) {
    for (const tc of msg.toolCalls) {
      allCalls.push({ call: tc, msgIdx: index })
      if (tc.name === 'read_file') reads++
      else if (tc.name === 'search') searches++
      else if (tc.name === 'list_dir') lists++
      else if (tc.name === 'web_search' || tc.name === 'web_fetch') webs++
      else others++
      const res = results.get(tc.id)
      const st = res ? (res.isError ? 'error' : 'done') : (liveTools[tc.id]?.status ?? 'running')
      if (st === 'running') anyRunning = true
      if (st === 'error') anyError = true
    }
  }
  const parts: string[] = []
  if (reads) parts.push(ft('tools.readCount', { count: reads }))
  if (searches) parts.push(ft('tools.searchCount', { count: searches }))
  if (lists) parts.push(ft('tools.listCount', { count: lists }))
  if (webs) parts.push(ft('tools.webCount', { count: webs }))
  if (others) parts.push(ft('tools.otherCount', { count: others }))
  const firstMsg = rows[0]!.msg

  return (
    <div data-msg-idx={rows[0]!.index} className="msg msg-assistant explore-group-msg">
      {turnStart && (
        <AssistantHead
          modelName={firstMsg.model ?? modelName}
          providerId={firstMsg.providerId}
          isPlan={firstMsg.mode === 'plan'}
          orchestratorPhase={firstMsg.orchestratorPhase}
        />
      )}
      <div className={`explore-group${open ? ' open' : ''}${anyRunning ? ' is-running' : ''}${anyError ? ' is-error' : ''}`}>
        <button
          type="button"
          className="explore-group-head"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          <ChevronRight size={13} className={`chev${open ? ' open' : ''}`} />
          {anyRunning ? (
            <Oculus state="tool" size={14} />
          ) : anyError ? (
            <AlertCircle size={14} className="explore-group-icon is-error" />
          ) : (
            <CheckCircle2 size={14} className="explore-group-icon is-done" />
          )}
          <span className="explore-group-title">{ft('tools.exploredSummary', { parts: parts.join(' · ') })}</span>
          <span className="explore-group-count">{ft('tools.stepsCount', { count: allCalls.length })}</span>
        </button>
        {open && (
          <div className="explore-group-body">
            {rows.map(({ msg, index }) => (
              <div key={index} className="explore-group-step">
                {msg.reasoning && <Reasoning text={msg.reasoning} open={false} />}
                {msg.toolCalls.map((call) => {
                  const result = results.get(call.id)
                  const liveStatus = liveTools[call.id]
                  const status = result
                    ? result.isError
                      ? liveStatus?.status === 'denied'
                        ? 'denied'
                        : 'error'
                      : 'done'
                    : (liveStatus?.status ?? 'running')
                  return (
                    <ToolRow
                      key={call.id}
                      call={call}
                      status={status}
                      output={result?.output ?? liveStatus?.output}
                      images={result?.images ?? liveStatus?.images}
                      onPreviewImage={onPreviewImage}
                      defaultOpen={false}
                    />
                  )
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
})

function RetryWaitBanner({ retryWait }: { retryWait: NonNullable<LiveTurn['retryWait']> }) {
  const ft = useFeatureText()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [retryWait.startedAt, retryWait.attempt])
  const remainingSec = Math.max(1, Math.ceil((retryWait.startedAt + retryWait.delayMs - now) / 1000))
  return (
    <div className="msg-note-row retry-wait-banner" role="status">
      <Clock size={14} className="retry-wait-icon" />
      <span>
        {ft('retry.waiting', {
          reason: retryWait.reason,
          seconds: remainingSec,
          attempt: retryWait.attempt,
          max: retryWait.maxAttempts,
        })}
      </span>
    </div>
  )
}

export const MessageList = memo(function MessageList({
  chatId = null,
  messages,
  live,
  modelName,
  artifacts = EMPTY_ARTIFACTS,
  activeArtifactUid,
  searchQuery,
  activeSearchMatchIndex,
  onOpenArtifact,
  onOpenFile,
  onRegenerate,
  onContinue,
  onApprovePlan,
  onEditUser,
  onRewind,
  onFork,
  onOpenModelSettings,
  onOpenAccount,
  onCompactAndRetry,
}: {
  chatId?: string | null
  messages: Message[]
  live: LiveTurn
  modelName?: string
  artifacts?: ParsedArtifact[]
  activeArtifactUid?: string | null
  searchQuery?: string
  activeSearchMatchIndex?: number | null
  onOpenArtifact?: (uid: string) => void
  onOpenFile?: (file: FileAttachment) => void
  onRegenerate?: () => void
  onContinue?: () => void
  onApprovePlan?: () => void
  onEditUser?: (messageIndex: number, nextText: string) => void | Promise<void>
  onRewind?: (messageIndex: number) => void
  onFork?: (messageIndex: number) => void
  onOpenModelSettings?: () => void
  onOpenAccount?: () => void
  onCompactAndRetry?: () => void
}) {
  const { t } = useTranslation()
  const ft = useFeatureText()
  const defaultView = useStore((s) => s.settings?.defaultTranscriptView ?? 'normal')
  const defaultReasoningOpen = defaultView === 'thinking' || defaultView === 'verbose'
  const defaultToolsOpen = defaultView === 'verbose'
  const [previewImg, setPreviewImg] = useState<ImageAttachment | null>(null)
  const [previewDoc, setPreviewDoc] = useState<DocumentAttachment | null>(null)
  const [editingIdx, setEditingIdx] = useState<number | null>(null)
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_MESSAGES)
  const needle = searchQuery?.trim().toLowerCase() ?? ''

  useEffect(() => {
    setVisibleLimit(INITIAL_VISIBLE_MESSAGES)
  }, [chatId])

  useEffect(() => {
    if (activeSearchMatchIndex !== null && activeSearchMatchIndex !== undefined) {
      const needed = messages.length - activeSearchMatchIndex + 4
      if (needed > visibleLimit) setVisibleLimit(needed)
    }
  }, [activeSearchMatchIndex, messages.length, visibleLimit])

  const cbRef = useRef({ onOpenArtifact, onOpenFile, onRegenerate, onApprovePlan, onEditUser, onRewind, onFork })
  cbRef.current = { onOpenArtifact, onOpenFile, onRegenerate, onApprovePlan, onEditUser, onRewind, onFork }

  const stableOpenArtifact = useCallback((uid: string) => cbRef.current.onOpenArtifact?.(uid), [])
  const stableOpenFile = useCallback((file: FileAttachment) => cbRef.current.onOpenFile?.(file), [])
  const stableRegenerate = useCallback(() => cbRef.current.onRegenerate?.(), [])
  const stableApprovePlan = useCallback(() => cbRef.current.onApprovePlan?.(), [])
  const stableFork = useCallback((idx: number) => cbRef.current.onFork?.(idx), [])
  const stableRewind = useCallback((idx: number) => cbRef.current.onRewind?.(idx), [])
  const stableStartEdit = useCallback((idx: number) => setEditingIdx(idx), [])
  const stableCancelEdit = useCallback(() => setEditingIdx(null), [])
  const stableCommitEdit = useCallback((idx: number, nextText: string) => {
    setEditingIdx(null)
    void cbRef.current.onEditUser?.(idx, nextText)
  }, [])

  const results = useMemo(() => {
    const map = new Map<string, ToolMessage>()
    for (const m of messages) if (m.role === 'tool') map.set(m.toolCallId, m)
    return map
  }, [messages])

  const { latestPlanCallIds, lastUserIdx } = useMemo(() => {
    const ids = new Set<string>()
    let currentTurnLatest: string | null = null
    let latestUser = -1
    for (let idx = 0; idx < messages.length; idx++) {
      const msg = messages[idx]!
      if (msg.role === 'user' && !msg.isSummary) {
        if (currentTurnLatest) ids.add(currentTurnLatest)
        currentTurnLatest = null
        latestUser = idx
        continue
      }
      if (msg.role !== 'assistant') continue
      for (const tc of msg.toolCalls) {
        if (tc.name !== UPDATE_PLAN_TOOL_NAME) continue
        if (results.get(tc.id)?.isError) continue
        const parsed = parsePlanInput(tc.input ?? {}, 0)
        if (!parsed.ok) continue
        currentTurnLatest = parsed.plan && parsed.plan.steps.length > 0 ? tc.id : null
      }
    }
    if (currentTurnLatest) ids.add(currentTurnLatest)
    return { latestPlanCallIds: ids, lastUserIdx: latestUser }
  }, [messages, results])

  const showUsageTelemetry = useStore((s) => hasEnabledPluginFeature(s.plugins, 'usage-telemetry'))

  const turnUsageByEndIdx = useMemo(() => {
    const map = new Map<number, TurnUsageSummary>()
    if (!showUsageTelemetry) return map
    for (let idx = 0; idx < messages.length; idx++) {
      const cur = messages[idx]
      if (!cur || cur.role !== 'assistant') continue
      const next = messages[idx + 1]
      if (!next || next.role === 'user') {
        const agg = aggregateTurnUsage(messages, idx, modelName)
        if (agg) map.set(idx, agg)
      }
    }
    return map
  }, [messages, modelName, showUsageTelemetry])

  const fencedByMsg = useMemo(() => {
    const map = new Map<number, ParsedArtifact[]>()
    for (const art of artifacts) {
      if (!art.uid.includes(':fence:')) continue
      const arr = map.get(art.messageIndex) ?? []
      arr.push(art)
      map.set(art.messageIndex, arr)
    }
    return map
  }, [artifacts])

  const lastSaved = messages[messages.length - 1]
  let lastSavedAssistant: AssistantMsg | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role === 'user') break
    if (m.role === 'assistant') {
      lastSavedAssistant = m
      break
    }
  }
  const needStreamingHead =
    !lastSaved ||
    lastSaved.role === 'user' ||
    Boolean(
      live.orchestrator &&
        lastSavedAssistant &&
        (lastSavedAssistant.orchestratorPhase !== live.orchestrator.phase ||
          lastSavedAssistant.model !== live.orchestrator.model),
    )

  const startIndex = useMemo(() => {
    if (needle || messages.length <= visibleLimit + 15) return 0
    let idx = Math.max(0, messages.length - visibleLimit)
    while (idx > 0 && messages[idx]?.role !== 'user') idx--
    return idx
  }, [messages, visibleLimit, needle])

  const renderedEntries = useMemo(() => {
    const out: Array<
      | { kind: 'message'; index: number }
      | { kind: 'explore_group'; rows: Array<{ msg: AssistantMsg; index: number }>; turnStart: boolean }
    > = []
    let i = startIndex
    while (i < messages.length) {
      const m = messages[i]!
      if (m.role === 'tool') {
        i++
        continue
      }
      if (!defaultToolsOpen && !needle && isExploreOnlyAssistant(m, live.tools)) {
        const groupRows: Array<{ msg: AssistantMsg; index: number }> = []
        let totalCalls = 0
        const firstIdx = i
        let j = i
        while (j < messages.length) {
          const cur = messages[j]!
          if (cur.role === 'tool') {
            j++
            continue
          }
          if (isExploreOnlyAssistant(cur, live.tools)) {
            groupRows.push({ msg: cur, index: j })
            totalCalls += cur.toolCalls.length
            j++
            continue
          }
          break
        }
        if (totalCalls >= 3) {
          const prev = messages[firstIdx - 1]
          const turnStart = !prev || prev.role === 'user'
          out.push({ kind: 'explore_group', rows: groupRows, turnStart })
          i = j
          continue
        }
      }
      out.push({ kind: 'message', index: i })
      i++
    }
    return out
  }, [messages, startIndex, defaultToolsOpen, needle, live.tools])

  return (
    <div className="messages">
      {startIndex > 0 && (
        <div className="msg-window-banner">
          <button
            type="button"
            className="btn btn-small"
            onClick={() => setVisibleLimit((v) => v + LOAD_MORE_STEP)}
          >
            {ft('chat.loadEarlier', { count: startIndex })}
          </button>
          <span className="msg-window-hint">
            {ft('chat.showingLatest', { shown: messages.length - startIndex, total: messages.length })}
          </span>
        </div>
      )}
      {renderedEntries.map((entry) => {
        if (entry.kind === 'explore_group') {
          return (
            <ExplorationGroup
              key={`eg-${entry.rows[0]!.index}`}
              rows={entry.rows}
              results={results}
              liveTools={live.tools}
              turnStart={entry.turnStart}
              modelName={modelName}
              onPreviewImage={setPreviewImg}
            />
          )
        }
        const i = entry.index
        const m = messages[i]!
        if (m.role === 'user') {
          const hit = Boolean(needle && m.text.toLowerCase().includes(needle))
          return (
            <SavedUserRow
              key={i}
              m={m}
              index={i}
              hit={hit}
              activeHit={activeSearchMatchIndex === i}
              isEditing={editingIdx === i}
              onPreviewImage={setPreviewImg}
              onPreviewDoc={setPreviewDoc}
              onOpenFile={stableOpenFile}
              onStartEdit={onEditUser ? stableStartEdit : undefined}
              onCancelEdit={stableCancelEdit}
              onCommitEdit={onEditUser ? stableCommitEdit : undefined}
              onFork={onFork ? stableFork : undefined}
              onRewind={onRewind ? stableRewind : undefined}
            />
          )
        }
        if (m.role === 'tool') return null
        const prev = messages[i - 1]
        const next = messages[i + 1]
        const turnStart = !prev || prev.role === 'user'
        let prevAssistant: AssistantMsg | undefined
        for (let k = i - 1; k >= 0; k--) {
          const cand = messages[k]!
          if (cand.role === 'user') break
          if (cand.role === 'assistant') {
            prevAssistant = cand
            break
          }
        }
        const phaseChanged = Boolean(
          m.orchestratorPhase &&
            prevAssistant &&
            (prevAssistant.orchestratorPhase !== m.orchestratorPhase || prevAssistant.model !== m.model),
        )
        const endOfTurn = !next || next.role === 'user'
        const isLastMsg = i === messages.length - 1
        const canAct = Boolean(m.text.trim()) && isLastMsg && !live.busy
        const showFork = Boolean(onFork && endOfTurn && !live.busy && m.text.trim())
        const hasPendingTool = !results.has(m.toolCalls[0]?.id ?? '') && m.toolCalls.some((c) => !results.has(c.id))
        const hit = Boolean(
          needle &&
            (m.text.toLowerCase().includes(needle) ||
              (m.reasoning ?? '').toLowerCase().includes(needle) ||
              m.toolCalls.some((tc) => {
                const res = results.get(tc.id)
                return (
                  tc.name.toLowerCase().includes(needle) ||
                  (res?.output ?? '').toLowerCase().includes(needle)
                )
              })),
        )
        return (
          <SavedAssistantRow
            key={i}
            m={m}
            index={i}
            turnStart={turnStart || phaseChanged}
            endOfTurn={endOfTurn}
            canAct={canAct}
            showFork={showFork}
            hit={hit}
            activeHit={activeSearchMatchIndex === i}
            modelName={modelName}
            defaultReasoningOpen={defaultReasoningOpen}
            defaultToolsOpen={defaultToolsOpen}
            results={results}
            liveTools={hasPendingTool ? live.tools : EMPTY_LIVE_TOOLS}
            latestPlanCallIds={latestPlanCallIds}
            turnBusy={live.busy && i > lastUserIdx}
            turnUsage={endOfTurn ? turnUsageByEndIdx.get(i) : undefined}
            fencedArtifacts={fencedByMsg.get(i) ?? EMPTY_ARTIFACTS}
            activeArtifactUid={activeArtifactUid}
            onOpenArtifact={stableOpenArtifact}
            onPreviewImage={setPreviewImg}
            onRegenerate={onRegenerate ? stableRegenerate : undefined}
            onFork={onFork ? stableFork : undefined}
            onApprovePlan={onApprovePlan ? stableApprovePlan : undefined}
          />
        )
      })}
      <StreamingTurn
        chatId={chatId}
        messageIndex={messages.length}
        needStreamingHead={needStreamingHead}
        modelName={live.orchestrator?.model ?? modelName}
        orchestratorPhase={live.orchestrator?.phase}
        defaultReasoningOpen={defaultReasoningOpen}
        fencedArtifacts={fencedByMsg.get(messages.length) ?? EMPTY_ARTIFACTS}
        activeArtifactUid={activeArtifactUid}
        onOpenArtifact={stableOpenArtifact}
      />
      {live.retryWait && live.busy && <RetryWaitBanner retryWait={live.retryWait} />}
      {live.compacting?.active && (
        <div className="msg-note-row compacting-banner">
          <Layers size={14} className="spin-slow" />
          <span>{live.compacting.auto ? t('chat.autoCompacting') : t('chat.compacting')}</span>
        </div>
      )}
      {live.error && (
        <div className="msg-error-row">
          <span>{live.error}</span>
          {!live.busy && (
            <div className="msg-row-actions">
              {live.errorKind === 'context_overflow' && onCompactAndRetry && (
                <button type="button" className="btn btn-small btn-primary" onClick={onCompactAndRetry}>
                  <Minimize2 size={12} />
                  <span>{ft('error.compactRetry')}</span>
                </button>
              )}
              {(live.errorKind === 'auth' || live.errorKind === 'not_found') && onOpenModelSettings && (
                <button type="button" className="btn btn-small btn-primary" onClick={onOpenModelSettings}>
                  <KeyRound size={12} />
                  <span>{ft('error.openModelSettings')}</span>
                </button>
              )}
              {(live.errorKind === 'quota' || live.errorKind === 'rate_limit') && onOpenAccount && (
                <button type="button" className="btn btn-small" onClick={onOpenAccount}>
                  <UserCircle2 size={12} />
                  <span>{ft('error.openAccount')}</span>
                </button>
              )}
              {(live.errorKind === 'quota' || live.errorKind === 'rate_limit') && onOpenModelSettings && (
                <button type="button" className="btn btn-small" onClick={onOpenModelSettings}>
                  <KeyRound size={12} />
                  <span>{ft('error.openModelSettings')}</span>
                </button>
              )}
              {onContinue && lastSaved?.role === 'assistant' && (
                <button type="button" className="btn btn-small btn-primary" onClick={onContinue}>
                  <Play size={12} />
                  <span>{t('chat.continue')}</span>
                </button>
              )}
              {onRegenerate && (
                <button type="button" className="btn btn-small" onClick={onRegenerate}>
                  <RotateCcw size={12} />
                  <span>{t('common.retry')}</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {live.endReason === 'aborted' && (
        <div className="msg-note-row">
          <span className="msg-note">{t('chat.stopped')}</span>
          {onContinue && !live.busy && lastSaved?.role === 'assistant' && (
            <button type="button" className="btn btn-small" onClick={onContinue}>
              <Play size={12} />
              <span>{t('chat.continue')}</span>
            </button>
          )}
        </div>
      )}
      {(() => {
        const persisted =
          !live.busy && !live.endReason && !live.error && lastSaved?.role === 'assistant' ? lastSaved.incomplete : undefined
        const truncatedKind =
          live.endReason === 'truncated'
            ? (live.truncation ?? 'stream_interrupted')
            : persisted === 'token_limit' || persisted === 'stream_interrupted'
              ? persisted
              : undefined
        if (!truncatedKind) return null
        return (
          <div className="msg-note-row">
            <span>{truncatedKind === 'token_limit' ? t('chat.truncatedTokenLimit') : t('chat.truncatedStream')}</span>
            {!live.busy && (
              <div className="msg-row-actions">
                {onContinue && (
                  <button type="button" className="btn btn-small btn-primary" onClick={onContinue}>
                    <Play size={12} />
                    <span>{t('chat.continue')}</span>
                  </button>
                )}
                {onRegenerate && truncatedKind === 'stream_interrupted' && (
                  <button type="button" className="btn btn-small" onClick={onRegenerate}>
                    <RotateCcw size={12} />
                    <span>{t('common.retry')}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )
      })()}
      {live.endReason === 'max_rounds' && (
        <div className="msg-note-row">
          <span>{t('chat.maxRounds')}</span>
          {onContinue && !live.busy && (
            <button type="button" className="btn btn-small btn-primary" onClick={onContinue}>
              <Play size={12} />
              <span>{t('chat.continue')}</span>
            </button>
          )}
        </div>
      )}

      {previewImg && (
        <Dialog title={previewImg.name} onClose={() => setPreviewImg(null)} wide>
          <div className="img-lightbox">
            <img src={previewImg.dataUrl} alt={previewImg.name} />
          </div>
        </Dialog>
      )}

      <DocumentPreviewModal doc={previewDoc} onClose={() => setPreviewDoc(null)} />
    </div>
  )
})
