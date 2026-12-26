// Minimal top-anchored always-on-top Live companion dialog bar (`#skydive`).
// Model selection, mode, TTS, SoM, and voice options are managed cleanly in Atrium Settings,
// keeping the top floating bar distraction-free: one sleek dialog bar that expands downward only
// when showing active voice status, replies, or high-risk confirmations.
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowUp,
  ChevronUp,
  Eraser,
  ExternalLink,
  Mic,
  MicOff,
  Plus,
  Square,
  X,
  Zap,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { createDoubleTapDetector, DOUBLE_ESC_WINDOW_MS, parseInstantLiveCommand } from '@shared/skydive.ts'
import { applyLocale } from '../i18n.ts'
import { call, errorMessage, shell } from '../lib/api.ts'
import { stopChat } from '../lib/chats.ts'
import { handleCoreEvent, liveFor, setState, toast, useChatStream, useStore } from '../lib/store.ts'
import { useContinuousVad } from '../lib/useContinuousVad.ts'
import { useFeatureText } from '../locales/features.ts'
import { ApprovalCard } from './ApprovalCard.tsx'
import { Markdown } from './Markdown.tsx'

function stripMarkdownForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*_~|-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260)
}

const LIVE_RELEVANT_CHANNELS = new Set(['agent', 'account', 'providers', 'settings', 'skydive', 'app'])
const FOCUS_SYNC_COOLDOWN_MS = 5_000
const STREAM_RESIZE_THROTTLE_MS = 90

interface SkydiveReplyPanelProps {
  effectiveChatId: string | null
  replyDismissed: boolean
  lastReply: string
  liveBusy: boolean
  liveError?: string
  activeLabel?: string
  onStartFreshSession: () => void
  onDismiss: () => void
  newSessionTitle: string
  openInAtriumTitle: string
  collapseReplyTitle: string
}

const SkydiveReplyPanel = memo(function SkydiveReplyPanel({
  effectiveChatId,
  replyDismissed,
  lastReply,
  liveBusy,
  liveError,
  activeLabel,
  onStartFreshSession,
  onDismiss,
  newSessionTitle,
  openInAtriumTitle,
  collapseReplyTitle,
}: SkydiveReplyPanelProps) {
  const stream = useChatStream(effectiveChatId)
  const answerText = stream.text || lastReply
  if (replyDismissed || (!answerText && !liveError)) return null

  return (
    <div className="skydive-reply skydive-reply-down">
      <div className="skydive-reply-bar">
        <span className="skydive-reply-meta">{liveBusy && activeLabel ? activeLabel : 'Live'}</span>
        <div className="skydive-reply-actions">
          {effectiveChatId && (
            <>
              <button
                type="button"
                className="skydive-ico-btn"
                disabled={liveBusy}
                onClick={onStartFreshSession}
                title={newSessionTitle}
                aria-label={newSessionTitle}
              >
                <Plus size={12} />
              </button>
              <button
                type="button"
                className="skydive-ico-btn"
                onClick={() => void shell.skydiveOpenChat(effectiveChatId)}
                title={openInAtriumTitle}
                aria-label={openInAtriumTitle}
              >
                <ExternalLink size={12} />
              </button>
            </>
          )}
          <button
            type="button"
            className="skydive-ico-btn"
            onClick={onDismiss}
            title={collapseReplyTitle}
            aria-label={collapseReplyTitle}
          >
            <ChevronUp size={13} />
          </button>
        </div>
      </div>
      {liveError ? (
        <p className="warn small">{liveError}</p>
      ) : (
        <div className="skydive-reply-md">
          <Markdown text={answerText} streaming={liveBusy} />
        </div>
      )}
    </div>
  )
})

export function SkydiveWindow() {
  const { t } = useTranslation()
  const ft = useFeatureText()
  const settings = useStore((s) => s.settings)
  const providersCount = useStore((s) => s.providers.length)
  const account = useStore((s) => s.account)
  const skydive = useStore((s) => s.skydive)
  const toastState = useStore((s) => s.toast)

  const [text, setText] = useState('')
  const [chatId, setChatId] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [escHint, setEscHint] = useState(false)
  const [ttsSpeaking, setTtsSpeaking] = useState(false)
  const [lastSteeredNote, setLastSteeredNote] = useState('')
  const [instantFeedback, setInstantFeedback] = useState<{ label: string; elapsedMs: number } | null>(null)
  const [voiceDraftNote, setVoiceDraftNote] = useState<string | null>(null)
  const [replyDismissed, setReplyDismissed] = useState(false)

  const inputRef = useRef<HTMLTextAreaElement>(null)
  const shellRef = useRef<HTMLDivElement>(null)
  const vadMeterRef = useRef<HTMLSpanElement>(null)
  const lastHeightRef = useRef(0)
  const lastResizeSentAtRef = useRef(0)
  const lastFocusSyncAtRef = useRef(0)
  const syncHeightRef = useRef<() => void>(() => undefined)
  const sendingRef = useRef(false)
  const sendGenRef = useRef(0)
  const escDetectorRef = useRef(createDoubleTapDetector(DOUBLE_ESC_WINDOW_MS))
  const escHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const instantTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const steeredTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const voiceDraftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastSpokenMsgRef = useRef('')

  const effectiveChatId = chatId ?? skydive.conversationId ?? null
  const hasConv = useStore((s) => Boolean(effectiveChatId && s.conversations[effectiveChatId]))
  const lastReply = useStore((s) => {
    const msgs = effectiveChatId ? s.conversations[effectiveChatId]?.messages : undefined
    if (!msgs) return ''
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]
      if (m?.role === 'assistant' && m.text.trim()) return m.text
    }
    return ''
  })
  const liveBusy = useStore((s) => liveFor(s, effectiveChatId).busy)
  const liveError = useStore((s) => liveFor(s, effectiveChatId).error)
  const liveApprovals = useStore((s) => liveFor(s, effectiveChatId).approvals)
  const liveBusyRef = useRef(liveBusy)
  liveBusyRef.current = liveBusy
  const isBusy = liveBusy || sending
  const ttsEnabled = Boolean(settings?.skydiveTtsEnabled)
  const somEnabled = settings?.skydiveSomOverlay !== false
  const voiceAutoSend = settings?.skydiveVoiceAutoSend !== false

  const bootstrapLive = useCallback(() => {
    void Promise.all([
      call('account.state').catch(() => null),
      call('settings.get').catch(() => null),
      call('providers.list').catch(() => null),
      shell.skydiveState().catch(() => null),
    ]).then(([nextAccount, nextSettings, nextProviders, nextSkydive]) => {
      setState((cur) => ({
        ...(nextAccount ? { account: nextAccount } : {}),
        ...(nextSettings ? { settings: nextSettings } : {}),
        ...(nextProviders ? { providers: nextProviders } : {}),
        ...(nextSkydive ? { skydive: { ...cur.skydive, ...nextSkydive } } : {}),
      }))
      if (nextSkydive?.conversationId) {
        setChatId((cur) => cur ?? nextSkydive.conversationId ?? null)
      }
    })
  }, [])

  const syncProvidersAndSettings = useCallback((force = false) => {
    const now = Date.now()
    if (!force && now - lastFocusSyncAtRef.current < FOCUS_SYNC_COOLDOWN_MS) return
    lastFocusSyncAtRef.current = now
    void Promise.all([
      call('account.state').catch(() => null),
      call('providers.list').catch(() => null),
      call('settings.get').catch(() => null),
    ]).then(([nextAccount, nextProviders, nextSettings]) => {
      if (nextAccount || nextProviders || nextSettings) {
        setState({
          ...(nextAccount ? { account: nextAccount } : {}),
          ...(nextProviders ? { providers: nextProviders } : {}),
          ...(nextSettings ? { settings: nextSettings } : {}),
        })
      }
    })
  }, [])

  const vadStopRef = useRef<() => void>(() => undefined)
  const vadRefreshRef = useRef<() => void>(() => undefined)

  const stopVoiceAndTts = useCallback(() => {
    vadStopRef.current()
    try {
      window.speechSynthesis?.cancel()
    } catch {
      /* ignore */
    }
    setTtsSpeaking(false)
  }, [])

  useEffect(() => {
    const off = window.atrium.onEvent((event) => {
      if (event.channel === 'core') {
        bootstrapLive()
        return
      }
      if (!LIVE_RELEVANT_CHANNELS.has(event.channel)) return
      handleCoreEvent(event)
      if (event.channel === 'app' && event.payload.action === 'focus_skydive_input') {
        lastHeightRef.current = 0
        syncHeightRef.current()
        syncProvidersAndSettings(true)
        vadRefreshRef.current()
        requestAnimationFrame(() => inputRef.current?.focus())
      } else if (event.channel === 'app' && event.payload.action === 'skydive_hidden') {
        lastHeightRef.current = 0
        stopVoiceAndTts()
      }
    })
    const onFocus = () => {
      syncProvidersAndSettings(false)
      vadRefreshRef.current()
    }
    const onVisibility = () => {
      if (document.hidden) stopVoiceAndTts()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    bootstrapLive()
    return () => {
      off()
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [bootstrapLive, stopVoiceAndTts, syncProvidersAndSettings])

  // Ensure the active Live conversation is loaded into the local store so replies persist after stream_end.
  useEffect(() => {
    if (!effectiveChatId || hasConv) return
    let cancelled = false
    void call('chats.get', effectiveChatId)
      .then((loaded) => {
        if (cancelled || !loaded) return
        setState((s) =>
          s.conversations[loaded.id]
            ? {}
            : { conversations: { ...s.conversations, [loaded.id]: loaded } },
        )
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [effectiveChatId, hasConv])

  useEffect(() => {
    const theme = settings?.theme
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      const dark = theme === 'dark' || ((theme ?? 'system') === 'system' && media.matches)
      document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    }
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [settings?.theme])

  useEffect(() => {
    if (settings) applyLocale(settings.locale)
  }, [settings?.locale])

  const sendCommand = useCallback(
    async (rawText: string) => {
      if (!account.connected || sendingRef.current) return
      const clean = rawText.trim()
      if (!clean) return
      const gen = ++sendGenRef.current
      sendingRef.current = true
      setSending(true)
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null
      try {
        setReplyDismissed(false)
        const res = await Promise.race([
          call('skydive.send', {
            conversationId: effectiveChatId,
            text: clean,
            mode: skydive.mode,
            autoCaptureScreen: true,
            som: somEnabled,
          }),
          new Promise<never>((_resolve, reject) => {
            timeoutTimer = setTimeout(() => reject(new Error(t('skydive.commandTimedOut'))), 20_000)
          }),
        ])
        if (sendGenRef.current !== gen) return
        if (res.conversationId) setChatId(res.conversationId)
        setText('')
        if (res.instant) {
          setInstantFeedback(res.instant)
          if (instantTimerRef.current) clearTimeout(instantTimerRef.current)
          instantTimerRef.current = setTimeout(() => setInstantFeedback(null), 2200)
        } else if (res.steered) {
          setLastSteeredNote(clean.slice(0, 60))
          if (steeredTimerRef.current) clearTimeout(steeredTimerRef.current)
          steeredTimerRef.current = setTimeout(() => setLastSteeredNote(''), 2400)
        }
      } catch (err) {
        if (sendGenRef.current === gen) {
          toast(errorMessage(err), 'error')
        }
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer)
        if (sendGenRef.current === gen) {
          sendingRef.current = false
          setSending(false)
        }
      }
    },
    [account.connected, effectiveChatId, skydive.mode, somEnabled, t],
  )

  const updateVadMeterDom = useCallback((lvl: number) => {
    const node = vadMeterRef.current
    if (!node) return
    node.style.transform = `scaleY(${Math.max(0.14, Math.min(1, lvl))})`
  }, [])

  const vad = useContinuousVad(
    (utterance) => {
      const spoken = utterance.text.trim()
      if (!spoken) return
      const isInstant = Boolean(parseInstantLiveCommand(spoken))
      const shouldReviewInInput = !isInstant && (!voiceAutoSend || Boolean(utterance.lowConfidence))
      if (shouldReviewInInput) {
        setText((prev) => (prev.trim() ? `${prev.trimEnd()} ${spoken}` : spoken))
        const note = utterance.lowConfidence
          ? ft('skydive.vadLowConfidenceDraft')
          : ft('skydive.vadDraftedNotice')
        setVoiceDraftNote(note)
        if (voiceDraftTimerRef.current) clearTimeout(voiceDraftTimerRef.current)
        voiceDraftTimerRef.current = setTimeout(() => setVoiceDraftNote(null), 4400)
        requestAnimationFrame(() => inputRef.current?.focus())
        return
      }
      setVoiceDraftNote(null)
      void sendCommand(spoken)
    },
    { muted: ttsSpeaking, busy: isBusy, onLevel: updateVadMeterDom },
  )
  vadStopRef.current = vad.stop
  vadRefreshRef.current = vad.refreshStatus

  // Immediately release the microphone and cancel TTS whenever the Live bar closes or disables.
  useEffect(() => {
    if (!skydive.open || !skydive.enabled) {
      stopVoiceAndTts()
    }
  }, [skydive.enabled, skydive.open, stopVoiceAndTts])

  useEffect(() => {
    vad.refreshStatus()
  }, [providersCount, settings?.voiceMode, settings?.voiceEndpoint, settings?.voiceModel, vad.refreshStatus])

  const handleEmergencyAbort = useCallback(async () => {
    sendGenRef.current += 1
    sendingRef.current = false
    setSending(false)
    setEscHint(false)
    escDetectorRef.current.reset()
    try {
      window.speechSynthesis?.cancel()
    } catch {
      /* ignore */
    }
    if (effectiveChatId) {
      await stopChat(effectiveChatId).catch(() => undefined)
    }
    await shell.skydiveAbort().catch(() => undefined)
    toast(ft('skydive.abortedToast'))
  }, [effectiveChatId, ft])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      if (isBusy) {
        if (escDetectorRef.current.tap()) {
          if (escHintTimerRef.current) clearTimeout(escHintTimerRef.current)
          void handleEmergencyAbort()
        } else {
          setEscHint(true)
          if (escHintTimerRef.current) clearTimeout(escHintTimerRef.current)
          escHintTimerRef.current = setTimeout(() => {
            setEscHint(false)
            escDetectorRef.current.reset()
          }, DOUBLE_ESC_WINDOW_MS)
        }
      } else {
        void shell.skydiveHide()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [handleEmergencyAbort, isBusy])

  useEffect(() => {
    return () => {
      if (escHintTimerRef.current) clearTimeout(escHintTimerRef.current)
      if (instantTimerRef.current) clearTimeout(instantTimerRef.current)
      if (steeredTimerRef.current) clearTimeout(steeredTimerRef.current)
      if (voiceDraftTimerRef.current) clearTimeout(voiceDraftTimerRef.current)
    }
  }, [])

  // Re-open reply panel automatically when a new stream starts or a fresh error arrives.
  useEffect(() => {
    if (liveBusy || liveError) setReplyDismissed(false)
  }, [liveBusy, liveError])

  // Optional concise Web Speech TTS spoken feedback once a turn finishes cleanly.
  useEffect(() => {
    if (!ttsEnabled || liveBusy || !lastReply.trim()) return
    if (lastSpokenMsgRef.current === lastReply) return
    lastSpokenMsgRef.current = lastReply
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return
    const spoken = stripMarkdownForSpeech(lastReply)
    if (!spoken) return
    try {
      window.speechSynthesis.cancel()
      const utter = new SpeechSynthesisUtterance(spoken)
      utter.rate = 1.08
      utter.onstart = () => setTtsSpeaking(true)
      utter.onend = () => setTtsSpeaking(false)
      utter.onerror = () => setTtsSpeaking(false)
      window.speechSynthesis.speak(utter)
    } catch {
      setTtsSpeaking(false)
    }
  }, [lastReply, liveBusy, ttsEnabled])

  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 22), 84)}px`
  }, [text])

  useEffect(() => {
    const el = shellRef.current
    if (!el) return
    let rafId = 0
    let throttleTimer: ReturnType<typeof setTimeout> | null = null
    const applyResize = () => {
      const node = shellRef.current
      if (!node) return
      const h = Math.ceil(Math.max(node.getBoundingClientRect().height, node.scrollHeight))
      if (h <= 0 || Math.abs(h - lastHeightRef.current) <= 1) return
      const now = performance.now()
      const isIncrementalStreamGrow =
        liveBusyRef.current && lastHeightRef.current > 64 && h > lastHeightRef.current
      if (isIncrementalStreamGrow && now - lastResizeSentAtRef.current < STREAM_RESIZE_THROTTLE_MS) {
        if (!throttleTimer) {
          throttleTimer = setTimeout(
            () => {
              throttleTimer = null
              applyResize()
            },
            Math.max(16, STREAM_RESIZE_THROTTLE_MS - (now - lastResizeSentAtRef.current)),
          )
        }
        return
      }
      if (throttleTimer) {
        clearTimeout(throttleTimer)
        throttleTimer = null
      }
      lastHeightRef.current = h
      lastResizeSentAtRef.current = now
      void shell.skydiveResize(h).catch(() => undefined)
    }
    const syncHeight = () => {
      rafId = 0
      applyResize()
    }
    const scheduleSync = () => {
      if (rafId) return
      rafId = requestAnimationFrame(syncHeight)
    }
    syncHeightRef.current = scheduleSync
    scheduleSync()
    const observer = new ResizeObserver(scheduleSync)
    observer.observe(el)
    return () => {
      syncHeightRef.current = () => undefined
      observer.disconnect()
      if (rafId) cancelAnimationFrame(rafId)
      if (throttleTimer) clearTimeout(throttleTimer)
    }
  }, [])

  const clearAnnotations = async () => {
    try {
      await call('skydive.clearAnnotations')
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }

  const startFreshSession = useCallback(() => {
    setChatId(null)
    setText('')
    setReplyDismissed(false)
    lastSpokenMsgRef.current = ''
    void call('skydive.clearAnnotations').catch(() => undefined)
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [])

  const dismissReply = useCallback(() => setReplyDismissed(true), [])

  const statusTone = isBusy ? 'busy' : vad.phase === 'speaking' || vad.phase === 'ptt' ? 'voice' : 'idle'

  const showVoiceStrip =
    vad.micWarning === 'silent' ||
    Boolean(voiceDraftNote) ||
    vad.active ||
    vad.phase === 'transcribing' ||
    Boolean(vad.lastHeard)

  return (
    <div className="skydive-shell skydive-top-shell" ref={shellRef}>
      <div className="skydive-top-bar">
        <div
          className="skydive-drag-pill drag"
          title={skydive.mode === 'guide' ? ft('skydive.modeGuide') : ft('skydive.modeCollaborate')}
        >
          <span className={`skydive-dot ${statusTone}`} />
          <span className="skydive-pill-label">Live</span>
        </div>

        <button
          type="button"
          className={`skydive-vad-btn no-drag${vad.active ? ` active phase-${vad.phase}` : vad.phase === 'transcribing' ? ' phase-transcribing' : ''}`}
          disabled={!account.connected}
          onPointerDown={(e) => {
            if (e.button !== 0 || !account.connected) return
            e.preventDefault()
            try {
              e.currentTarget.setPointerCapture(e.pointerId)
            } catch {
              /* ignore */
            }
            vad.beginMicPress()
          }}
          onPointerUp={(e) => {
            if (e.button !== 0) return
            e.preventDefault()
            try {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId)
              }
            } catch {
              /* ignore */
            }
            vad.endMicPress(false)
          }}
          onPointerCancel={() => vad.endMicPress(true)}
          onLostPointerCapture={() => vad.endMicPress(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              vad.toggle()
            }
          }}
          title={vad.active ? ft('skydive.vadStopHint') : ft('skydive.vadStartHint')}
          aria-label={vad.active ? ft('skydive.vadStopHint') : ft('skydive.vadStartHint')}
        >
          {vad.captureMode === 'vad' ? <MicOff size={13} /> : <Mic size={13} />}
          {vad.active && (
            <span
              ref={vadMeterRef}
              className="skydive-vad-meter"
              style={{ transform: 'scaleY(0.14)' }}
            />
          )}
        </button>

        {!account.connected ? (
          <p className="warn small skydive-auth-msg">{t('quick.authRequired')}</p>
        ) : (
          <textarea
            ref={inputRef}
            className="skydive-input no-drag"
            rows={1}
            autoFocus
            value={text}
            placeholder={
              isBusy
                ? skydive.activeLabel || ft('skydive.steerPlaceholder')
                : skydive.mode === 'guide'
                  ? ft('skydive.guidePlaceholder')
                  : ft('skydive.collaboratePlaceholder')
            }
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void sendCommand(text)
              }
            }}
          />
        )}

        <div className="skydive-composer-actions no-drag">
          {(skydive.annotationCount ?? 0) > 0 && (
            <button
              type="button"
              className="skydive-ico-btn active"
              onClick={() => void clearAnnotations()}
              title={ft('skydive.clearAnnotations')}
              aria-label={ft('skydive.clearAnnotations')}
            >
              <Eraser size={13} />
            </button>
          )}
          {isBusy && (
            <button
              type="button"
              className="skydive-stop-btn"
              onClick={() => void handleEmergencyAbort()}
              title={ft('skydive.abortShortcutTitle')}
              aria-label={ft('skydive.abortBtn')}
            >
              <Square size={10} />
            </button>
          )}
          <button
            type="button"
            className="skydive-send-btn"
            disabled={!account.connected || sending || !text.trim()}
            onClick={() => void sendCommand(text)}
            title={isBusy ? ft('skydive.steerBtnTitle') : ft('skydive.sendBtnTitle')}
            aria-label={isBusy ? ft('skydive.steerBtnTitle') : ft('skydive.sendBtnTitle')}
          >
            <ArrowUp size={13} />
          </button>
          <button
            type="button"
            className="skydive-ico-btn"
            onClick={() => void shell.skydiveHide()}
            title={t('common.close')}
            aria-label={t('common.close')}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {escHint && (
        <div className="skydive-hint-strip skydive-strip-top warn">{ft('skydive.doubleEscHint')}</div>
      )}

      {instantFeedback && (
        <div className="skydive-hint-strip skydive-strip-top instant">
          <Zap size={12} />
          <span>{ft('skydive.instantNote', { label: instantFeedback.label, ms: instantFeedback.elapsedMs })}</span>
        </div>
      )}

      {!instantFeedback && showVoiceStrip && (
        <div
          className={`skydive-hint-strip skydive-strip-top ${
            vad.micWarning === 'silent' || vad.lastHeard?.empty ? 'warn' : 'voice'
          }`}
        >
          {vad.micWarning === 'silent' ? <MicOff size={12} /> : <Mic size={12} />}
          <span className="skydive-hint-text">
            {vad.micWarning === 'silent'
              ? ft('skydive.vadSilentMicWarn')
              : vad.phase === 'ptt'
                ? ft('skydive.vadPttHolding', { sec: vad.speakingSec.toFixed(1) })
                : vad.phase === 'speaking'
                  ? ft('skydive.vadSpeakingSec', { sec: vad.speakingSec.toFixed(1) })
                  : vad.phase === 'transcribing'
                    ? ft('skydive.vadTranscribing')
                    : voiceDraftNote
                      ? voiceDraftNote
                      : vad.active
                        ? ft('skydive.vadListening')
                        : vad.lastHeard?.empty
                          ? ft('skydive.vadEmptyNotice')
                          : vad.lastHeard
                            ? ft('skydive.vadHeardText', { text: vad.lastHeard.text.slice(0, 72) })
                            : ''}
          </span>
          {vad.phase === 'speaking' && (
            <button type="button" className="skydive-vad-flush-btn no-drag" onClick={vad.flushNow}>
              {ft('skydive.vadSendNow')}
            </button>
          )}
        </div>
      )}

      {lastSteeredNote && (
        <div className="skydive-hint-strip skydive-strip-top ok">
          {ft('skydive.steeredToast', { text: lastSteeredNote })}
        </div>
      )}

      {liveApprovals.length > 0 && (
        <div className="skydive-approvals skydive-strip-top">
          {liveApprovals.map((a, idx) => (
            <ApprovalCard key={a.approvalId} request={a} enableHotkeys={idx === 0} />
          ))}
        </div>
      )}

      <SkydiveReplyPanel
        effectiveChatId={effectiveChatId}
        replyDismissed={replyDismissed}
        lastReply={lastReply}
        liveBusy={liveBusy}
        liveError={liveError}
        activeLabel={skydive.activeLabel}
        onStartFreshSession={startFreshSession}
        onDismiss={dismissReply}
        newSessionTitle={ft('skydive.newSession')}
        openInAtriumTitle={t('quick.openInAtrium')}
        collapseReplyTitle={ft('skydive.collapseReply')}
      />

      {toastState && (
        <div
          className={`skydive-hint-strip skydive-strip-top skydive-inline-toast ${
            toastState.tone === 'error' ? 'warn' : 'ok'
          }`}
          role="status"
        >
          <span className="skydive-hint-text">{toastState.text}</span>
        </div>
      )}
    </div>
  )
}
