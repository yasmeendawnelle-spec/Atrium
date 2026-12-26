// Unified Live voice control hook supporting BOTH Push-to-Talk (press & hold, zero clipped start,
// instant transcribe on release) AND Hands-Free Continuous VAD (asymmetric adaptive noise floor,
// busy-state barge-in guard, serialized transcription queue, and dead/muted-mic detection).
import { useCallback, useEffect, useRef, useState } from 'react'
import { createVadStateMachine } from '@shared/skydive.ts'
import type { SpeechBackend, SpeechEngineStatus } from '@shared/types.ts'
import { call, errorMessage } from './api.ts'
import { encodeWavBase64, startMicCapture, type MicCaptureHandle } from './audioCapture.ts'
import { toast } from './store.ts'

export type LiveVoicePhase = 'off' | 'listening' | 'speaking' | 'ptt' | 'transcribing'
export type LiveVoiceCaptureMode = 'off' | 'vad' | 'ptt'

export interface LiveVoiceUtterance {
  text: string
  backend: SpeechBackend
  model?: string
  providerName?: string
  confidence?: number
  lowConfidence?: boolean
  fallbackNote?: string
  source: 'ptt' | 'vad'
}

export interface VadHeardNotice {
  text: string
  backend?: SpeechBackend
  model?: string
  empty?: boolean
  lowConfidence?: boolean
  at: number
}

// 2048 samples @ 48 kHz ≈ 42.7ms per frame. 6 pre-roll frames ≈ 256ms leading syllable cushion.
const PRE_ROLL_CHUNKS = 6
const TAIL_KEEP_CHUNKS = 3
const PTT_HOLD_THRESHOLD_MS = 230
const PTT_MIN_DURATION_MS = 220
const SILENT_MIC_WARN_MS = 2100
const TRANSCRIBE_TIMEOUT_MS = 35_000
const STATUS_COOLDOWN_MS = 300

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function useContinuousVad(
  onUtterance: (utterance: LiveVoiceUtterance) => void,
  opts?: { muted?: boolean; busy?: boolean; onLevel?: (level: number) => void },
) {
  const [active, setActive] = useState(false)
  const [captureMode, setCaptureMode] = useState<LiveVoiceCaptureMode>('off')
  const [phase, setPhase] = useState<LiveVoicePhase>('off')
  const [level, setLevel] = useState(0)
  const [speakingSec, setSpeakingSec] = useState(0)
  const [backend, setBackend] = useState<SpeechBackend | null>(null)
  const [engineStatus, setEngineStatus] = useState<SpeechEngineStatus | null>(null)
  const [micWarning, setMicWarning] = useState<'silent' | null>(null)
  const [lastHeard, setLastHeard] = useState<VadHeardNotice | null>(null)

  const captureRef = useRef<MicCaptureHandle | null>(null)
  const sampleRateRef = useRef(16000)
  const preRollRef = useRef<Float32Array[]>([])
  const utteranceChunksRef = useRef<Float32Array[]>([])
  const trailingSilentChunksRef = useRef(0)
  const utteranceMsRef = useRef(0)
  const pttChunksRef = useRef<Float32Array[]>([])
  const pttMsRef = useRef(0)
  const pttPeakRef = useRef(0)
  const listenedMsRef = useRef(0)
  const maxObservedPeakRef = useRef(0)

  const vadRef = useRef(
    createVadStateMachine({
      adaptive: true,
      speechThreshold: 0.014,
      sustainThreshold: 0.0085,
      silenceMs: 620,
      minSpeechMs: 220,
      maxUtteranceMs: 14_000,
    }),
  )

  const modeRef = useRef<'off' | 'arming' | 'vad' | 'ptt'>('off')
  const openingGenRef = useRef<number | null>(null)
  const pressStartAtRef = useRef(0)
  const pendingReleaseRef = useRef<'none' | 'tap' | 'ptt_release' | 'cancel'>('none')
  const wasVadOnDownRef = useRef(false)
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const heardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const statusInFlightRef = useRef(false)
  const lastStatusAtRef = useRef(0)
  const cancelGenRef = useRef(0)
  const transcribingCountRef = useRef(0)
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const mutedRef = useRef(Boolean(opts?.muted))
  const busyRef = useRef(Boolean(opts?.busy))
  const onUtteranceRef = useRef(onUtterance)
  const onLevelRef = useRef(opts?.onLevel)
  const lastLevelAtRef = useRef(0)
  const lastLevelValRef = useRef(0)
  const lastSecRef = useRef(-1)

  onUtteranceRef.current = onUtterance
  onLevelRef.current = opts?.onLevel
  mutedRef.current = Boolean(opts?.muted)
  busyRef.current = Boolean(opts?.busy)

  const emitLevel = useCallback((next: number) => {
    if (onLevelRef.current) onLevelRef.current(next)
    else setLevel(next)
  }, [])

  const refreshStatus = useCallback(() => {
    const now = Date.now()
    if (statusInFlightRef.current || now - lastStatusAtRef.current < STATUS_COOLDOWN_MS) return
    statusInFlightRef.current = true
    lastStatusAtRef.current = now
    void call('speech.status')
      .then((st) => {
        setEngineStatus(st)
        if (st.resolvedBackend !== 'none') {
          setBackend((cur) => cur ?? (st.resolvedBackend as SpeechBackend))
        }
      })
      .catch(() => undefined)
      .finally(() => {
        statusInFlightRef.current = false
      })
  }, [])

  useEffect(() => {
    refreshStatus()
  }, [refreshStatus])

  const pushHeardNotice = useCallback((notice: VadHeardNotice) => {
    setLastHeard(notice)
    if (heardTimerRef.current) clearTimeout(heardTimerRef.current)
    heardTimerRef.current = setTimeout(() => {
      setLastHeard((cur) => (cur?.at === notice.at ? null : cur))
    }, 5200)
  }, [])

  const clearHoldTimer = useCallback(() => {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
  }, [])

  const releaseCaptureOnly = useCallback(() => {
    clearHoldTimer()
    if (captureRef.current) {
      captureRef.current.stop()
      captureRef.current = null
    }
    preRollRef.current = []
    utteranceChunksRef.current = []
    trailingSilentChunksRef.current = 0
    utteranceMsRef.current = 0
    pttChunksRef.current = []
    pttMsRef.current = 0
    pttPeakRef.current = 0
    listenedMsRef.current = 0
    maxObservedPeakRef.current = 0
    lastLevelAtRef.current = 0
    lastLevelValRef.current = 0
    lastSecRef.current = -1
    vadRef.current.reset()
    emitLevel(0)
    setSpeakingSec(0)
    setMicWarning(null)
  }, [clearHoldTimer, emitLevel])

  const stop = useCallback(() => {
    cancelGenRef.current += 1
    openingGenRef.current = null
    transcribingCountRef.current = 0
    queueRef.current = Promise.resolve()
    pendingReleaseRef.current = 'cancel'
    wasVadOnDownRef.current = false
    modeRef.current = 'off'
    releaseCaptureOnly()
    setActive(false)
    setCaptureMode('off')
    setPhase('off')
  }, [releaseCaptureOnly])

  useEffect(() => {
    if (opts?.muted && modeRef.current === 'vad') {
      vadRef.current.reset()
      utteranceChunksRef.current = []
      trailingSilentChunksRef.current = 0
      utteranceMsRef.current = 0
      setSpeakingSec(0)
      if (transcribingCountRef.current === 0) {
        setPhase('listening')
      }
    }
  }, [opts?.muted])

  useEffect(() => {
    return () => {
      cancelGenRef.current += 1
      releaseCaptureOnly()
      if (heardTimerRef.current) clearTimeout(heardTimerRef.current)
    }
  }, [releaseCaptureOnly])

  const enqueueTranscription = useCallback(
    (chunks: Float32Array[], sampleRate: number, source: 'ptt' | 'vad') => {
      if (chunks.length === 0) return
      const gen = cancelGenRef.current
      transcribingCountRef.current += 1
      setPhase('transcribing')

      const run = queueRef.current.then(async () => {
        if (cancelGenRef.current !== gen) return
        try {
          const wavBase64 = encodeWavBase64(chunks, sampleRate)
          const res = await withTimeout(
            call('speech.transcribe', { wavBase64 }),
            TRANSCRIBE_TIMEOUT_MS,
            'Speech transcription timed out. Please try again.',
          )
          if (cancelGenRef.current !== gen) return
          if (res.backend) setBackend(res.backend)
          const clean = res.text.trim()
          if (clean) {
            pushHeardNotice({
              text: clean,
              backend: res.backend,
              model: res.model,
              lowConfidence: res.lowConfidence,
              at: Date.now(),
            })
            onUtteranceRef.current({
              text: clean,
              backend: res.backend,
              model: res.model,
              providerName: res.providerName,
              confidence: res.confidence,
              lowConfidence: res.lowConfidence,
              fallbackNote: res.fallbackNote,
              source,
            })
          } else {
            pushHeardNotice({ text: '', backend: res.backend, model: res.model, empty: true, at: Date.now() })
          }
          refreshStatus()
        } catch (err) {
          if (cancelGenRef.current === gen) {
            toast(errorMessage(err), 'error')
          }
        } finally {
          if (cancelGenRef.current !== gen) return
          transcribingCountRef.current = Math.max(0, transcribingCountRef.current - 1)
          if (transcribingCountRef.current === 0) {
            if (modeRef.current === 'vad') {
              setPhase(vadRef.current.isSpeaking() ? 'speaking' : 'listening')
            } else if (modeRef.current === 'ptt') {
              setPhase('ptt')
            } else {
              setPhase('off')
            }
          }
        }
      })

      queueRef.current = run.then(
        () => undefined,
        () => undefined,
      )
    },
    [pushHeardNotice, refreshStatus],
  )

  const openMicStream = useCallback(
    async (initialMode: 'vad' | 'arming') => {
      if (openingGenRef.current !== null || captureRef.current) return
      const openGen = cancelGenRef.current
      openingGenRef.current = openGen
      pendingReleaseRef.current = 'none'
      modeRef.current = initialMode

      vadRef.current = createVadStateMachine({
        adaptive: true,
        speechThreshold: 0.014,
        sustainThreshold: 0.0085,
        silenceMs: 620,
        minSpeechMs: 220,
        maxUtteranceMs: 14_000,
      })
      preRollRef.current = []
      utteranceChunksRef.current = []
      trailingSilentChunksRef.current = 0
      utteranceMsRef.current = 0
      pttChunksRef.current = []
      pttMsRef.current = 0
      pttPeakRef.current = 0
      listenedMsRef.current = 0
      maxObservedPeakRef.current = 0
      lastLevelAtRef.current = 0
      lastLevelValRef.current = 0
      lastSecRef.current = -1
      setMicWarning(null)

      try {
        const handle = await startMicCapture({
          onFrame: (frame) => {
            const curMode = modeRef.current
            if (curMode === 'off') return

            listenedMsRef.current += frame.chunkMs
            if (frame.peak > maxObservedPeakRef.current) {
              maxObservedPeakRef.current = frame.peak
              if (frame.peak > 0.0005) setMicWarning(null)
            } else if (listenedMsRef.current >= SILENT_MIC_WARN_MS && maxObservedPeakRef.current <= 0.0002) {
              setMicWarning('silent')
            }

            const now = performance.now()
            const visualLevel = Math.min(1, Math.max(frame.rms * 16, frame.peak * 2.4))
            if (now - lastLevelAtRef.current >= 60 && Math.abs(visualLevel - lastLevelValRef.current) >= 0.02) {
              lastLevelAtRef.current = now
              lastLevelValRef.current = visualLevel
              emitLevel(visualLevel)
            }

            if (curMode === 'arming' || curMode === 'ptt') {
              pttChunksRef.current.push(frame.samples)
              pttMsRef.current += frame.chunkMs
              if (frame.peak > pttPeakRef.current) pttPeakRef.current = frame.peak
              if (curMode === 'ptt') {
                const sec = Math.floor(pttMsRef.current / 100) / 10
                if (sec !== lastSecRef.current) {
                  lastSecRef.current = sec
                  setSpeakingSec(sec)
                }
                if (pttMsRef.current >= 25_000) {
                  // Auto-commit very long PTT hold at 25s
                  const captured = pttChunksRef.current
                  const rate = sampleRateRef.current
                  modeRef.current = 'off'
                  releaseCaptureOnly()
                  setActive(false)
                  setCaptureMode('off')
                  enqueueTranscription(captured, rate, 'ptt')
                }
              }
              return
            }

            // Hands-Free VAD mode
            if (mutedRef.current) {
              if (lastLevelValRef.current !== 0) {
                lastLevelValRef.current = 0
                emitLevel(0)
              }
              return
            }

            const thresholdScale = busyRef.current ? 1.45 : 1
            const transition = vadRef.current.process(frame.rms, frame.chunkMs, { thresholdScale })

            if (transition === 'idle') {
              preRollRef.current.push(frame.samples)
              if (preRollRef.current.length > PRE_ROLL_CHUNKS) preRollRef.current.shift()
            } else if (transition === 'speech_start') {
              utteranceChunksRef.current = [...preRollRef.current, frame.samples]
              preRollRef.current = []
              trailingSilentChunksRef.current = 0
              utteranceMsRef.current = frame.chunkMs
              lastSecRef.current = 0
              setSpeakingSec(0)
              setPhase('speaking')
            } else if (transition === 'speaking') {
              utteranceChunksRef.current.push(frame.samples)
              utteranceMsRef.current += frame.chunkMs
              const sec = Math.floor(utteranceMsRef.current / 100) / 10
              if (sec !== lastSecRef.current) {
                lastSecRef.current = sec
                setSpeakingSec(sec)
              }
              const sustain = vadRef.current.getSustainThreshold(thresholdScale)
              if (frame.rms < sustain) {
                trailingSilentChunksRef.current += 1
              } else {
                trailingSilentChunksRef.current = 0
              }
            } else if (transition === 'commit') {
              utteranceChunksRef.current.push(frame.samples)
              const trimCount = Math.max(0, trailingSilentChunksRef.current - TAIL_KEEP_CHUNKS)
              const captured =
                trimCount > 0 && utteranceChunksRef.current.length > trimCount + 2
                  ? utteranceChunksRef.current.slice(0, utteranceChunksRef.current.length - trimCount)
                  : utteranceChunksRef.current
              utteranceChunksRef.current = []
              trailingSilentChunksRef.current = 0
              utteranceMsRef.current = 0
              setSpeakingSec(0)
              enqueueTranscription(captured, sampleRateRef.current, 'vad')
            } else if (transition === 'discard') {
              utteranceChunksRef.current = []
              trailingSilentChunksRef.current = 0
              utteranceMsRef.current = 0
              setSpeakingSec(0)
              if (transcribingCountRef.current === 0) setPhase('listening')
            }
          },
          onTrackEnded: () => {
            if (modeRef.current !== 'off') {
              stop()
            }
          },
        })

        // If user cancelled, released PTT while still opening, or window hid during getUserMedia, close cleanly.
        const pendingAfterOpen = pendingReleaseRef.current as 'none' | 'tap' | 'ptt_release' | 'cancel'
        const modeAfterOpen = modeRef.current as 'off' | 'arming' | 'vad' | 'ptt'
        if (cancelGenRef.current !== openGen || pendingAfterOpen === 'cancel' || pendingAfterOpen === 'ptt_release') {
          handle.stop()
          if (cancelGenRef.current === openGen) {
            modeRef.current = 'off'
            setActive(false)
            setCaptureMode('off')
            setPhase(transcribingCountRef.current > 0 ? 'transcribing' : 'off')
          }
          return
        }

        sampleRateRef.current = handle.sampleRate
        captureRef.current = handle

        if (initialMode === 'vad' || pendingAfterOpen === 'tap') {
          // User tapped quickly while getUserMedia was opening -> enter Hands-Free VAD seamlessly.
          preRollRef.current = pttChunksRef.current.slice(-PRE_ROLL_CHUNKS)
          pttChunksRef.current = []
          pttMsRef.current = 0
          modeRef.current = 'vad'
          setActive(true)
          setCaptureMode('vad')
          setPhase(transcribingCountRef.current > 0 ? 'transcribing' : 'listening')
        } else if (modeAfterOpen === 'ptt') {
          // Hold timer fired while getUserMedia was opening and pointer is still held -> stay in PTT.
          setActive(true)
          setCaptureMode('ptt')
          setPhase('ptt')
        } else {
          // Still arming (pointer held down, waiting for PTT hold threshold)
          setActive(true)
          setCaptureMode('ptt')
          setPhase('ptt')
        }
      } catch (err) {
        if (cancelGenRef.current === openGen) {
          releaseCaptureOnly()
          modeRef.current = 'off'
          setActive(false)
          setCaptureMode('off')
          setPhase(transcribingCountRef.current > 0 ? 'transcribing' : 'off')
          toast(errorMessage(err), 'error')
        }
      } finally {
        if (openingGenRef.current === openGen) {
          openingGenRef.current = null
        }
      }
    },
    [enqueueTranscription, releaseCaptureOnly, stop],
  )

  const start = useCallback(async () => {
    if (modeRef.current !== 'off') return
    await openMicStream('vad')
  }, [openMicStream])

  const toggle = useCallback(() => {
    if (modeRef.current !== 'off') stop()
    else void start()
  }, [start, stop])

  /**
   * Pointer-down handler for the unified Live Mic button:
   * - If Hands-Free VAD is active, marks for clean stop on release.
   * - If idle, opens the mic immediately at t=0 so Push-to-Talk never clips opening syllables;
   *   releasing < 230ms promotes the open stream into Hands-Free VAD, holding >= 230ms stays
   *   in Push-to-Talk and transcribes immediately on release.
   */
  const beginMicPress = useCallback(() => {
    if (modeRef.current === 'vad') {
      wasVadOnDownRef.current = true
      return
    }
    // If a previous cold mic open or PTT press is still active, tapping cancels it cleanly instead of locking up.
    if (openingGenRef.current !== null || modeRef.current !== 'off') {
      stop()
      return
    }
    wasVadOnDownRef.current = false
    pressStartAtRef.current = Date.now()
    pendingReleaseRef.current = 'none'
    clearHoldTimer()
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null
      if (modeRef.current === 'arming' && pendingReleaseRef.current === 'none') {
        modeRef.current = 'ptt'
        setActive(true)
        setCaptureMode('ptt')
        setPhase('ptt')
      }
    }, PTT_HOLD_THRESHOLD_MS)
    void openMicStream('arming')
  }, [clearHoldTimer, openMicStream, stop])

  const endMicPress = useCallback(
    (cancel = false) => {
      clearHoldTimer()
      if (wasVadOnDownRef.current) {
        wasVadOnDownRef.current = false
        if (!cancel) stop()
        return
      }
      if (openingGenRef.current !== null) {
        if (!cancel && pendingReleaseRef.current !== 'none') return
        const heldMs = pressStartAtRef.current > 0 ? Date.now() - pressStartAtRef.current : 0
        if (cancel) {
          pendingReleaseRef.current = 'cancel'
          stop()
          return
        }
        // User held past PTT threshold and already released before cold WASAPI open finished:
        // abort cleanly instead of freezing red PTT UI or unexpectedly toggling Hands-Free VAD.
        if (heldMs >= PTT_HOLD_THRESHOLD_MS || modeRef.current === 'ptt') {
          pendingReleaseRef.current = 'ptt_release'
          stop()
          return
        }
        // Quick tap while cold mic open is in progress -> promote smoothly into Hands-Free VAD once open.
        pendingReleaseRef.current = 'tap'
        setActive(true)
        setCaptureMode('vad')
        setPhase(transcribingCountRef.current > 0 ? 'transcribing' : 'listening')
        return
      }
      const curMode = modeRef.current
      if (curMode === 'arming') {
        if (cancel) {
          stop()
          return
        }
        // Quick click (< 230ms): keep the already-open stream and switch into Hands-Free VAD.
        preRollRef.current = pttChunksRef.current.slice(-PRE_ROLL_CHUNKS)
        pttChunksRef.current = []
        pttMsRef.current = 0
        pttPeakRef.current = 0
        modeRef.current = 'vad'
        setActive(true)
        setCaptureMode('vad')
        setPhase(transcribingCountRef.current > 0 ? 'transcribing' : 'listening')
        return
      }
      if (curMode === 'ptt') {
        const captured = pttChunksRef.current
        const durMs = pttMsRef.current
        const peak = pttPeakRef.current
        const rate = sampleRateRef.current
        modeRef.current = 'off'
        releaseCaptureOnly()
        setActive(false)
        setCaptureMode('off')
        if (cancel || captured.length === 0 || durMs < PTT_MIN_DURATION_MS) {
          if (transcribingCountRef.current === 0) setPhase('off')
          return
        }
        if (peak <= 0.0005) {
          setMicWarning('silent')
          toast('No microphone audio signal detected. Check your default microphone or mute switch.', 'error')
          if (transcribingCountRef.current === 0) setPhase('off')
          return
        }
        enqueueTranscription(captured, rate, 'ptt')
      }
    },
    [clearHoldTimer, enqueueTranscription, releaseCaptureOnly, stop],
  )

  // If the Live bar loses window focus while the user is holding Push-to-Talk, finalize/cancel PTT
  // immediately (without disturbing Hands-Free VAD listening which stays active across apps).
  useEffect(() => {
    const onBlur = () => {
      if ((modeRef.current === 'arming' || modeRef.current === 'ptt') && pendingReleaseRef.current === 'none') {
        endMicPress(false)
      }
    }
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [endMicPress])

  const flushNow = useCallback(() => {
    if (modeRef.current !== 'vad' || utteranceChunksRef.current.length === 0) return
    const captured = utteranceChunksRef.current
    utteranceChunksRef.current = []
    trailingSilentChunksRef.current = 0
    utteranceMsRef.current = 0
    setSpeakingSec(0)
    vadRef.current.reset()
    enqueueTranscription(captured, sampleRateRef.current, 'vad')
  }, [enqueueTranscription])

  return {
    active,
    captureMode,
    phase,
    level,
    speakingSec,
    backend,
    engineStatus,
    micWarning,
    lastHeard,
    toggle,
    start,
    stop,
    beginMicPress,
    endMicPress,
    flushNow,
    refreshStatus,
  }
}
