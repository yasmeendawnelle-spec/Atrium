// Reusable push-to-record / click-to-record microphone dictation hook producing
// 16kHz 16-bit mono PCM WAV for Whisper, Cloud Multimodal Audio, or Windows Offline STT.
import { useCallback, useEffect, useRef, useState } from 'react'
import { call, errorMessage } from './api.ts'
import { encodeWavBase64, startMicCapture, type MicCaptureHandle } from './audioCapture.ts'
import { toast } from './store.ts'

export { encodeWavBase64 }

export function useVoiceDictation(onTranscript: (text: string) => void) {
  const [recording, setRecording] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [seconds, setSeconds] = useState(0)
  const [level, setLevel] = useState(0)

  const captureRef = useRef<MicCaptureHandle | null>(null)
  const chunksRef = useRef<Float32Array[]>([])
  const sampleRateRef = useRef(16000)
  const maxPeakRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const recordingRef = useRef(false)
  const transcribingRef = useRef(false)
  const onTranscriptRef = useRef(onTranscript)
  onTranscriptRef.current = onTranscript

  const releaseAudio = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
    if (captureRef.current) {
      captureRef.current.stop()
      captureRef.current = null
    }
  }, [])

  useEffect(() => () => releaseAudio(), [releaseAudio])

  const stop = useCallback(
    async (cancel = false) => {
      if (!recordingRef.current && !captureRef.current) return
      const captured = [...chunksRef.current]
      const rate = sampleRateRef.current
      const hadSignal = maxPeakRef.current > 0.0005
      chunksRef.current = []
      maxPeakRef.current = 0
      recordingRef.current = false
      releaseAudio()
      setRecording(false)
      setLevel(0)
      if (cancel || captured.length === 0) return
      if (!hadSignal) {
        toast('No microphone audio signal detected. Check your default microphone or mute switch.', 'error')
        return
      }

      transcribingRef.current = true
      setTranscribing(true)
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null
      try {
        const wavBase64 = encodeWavBase64(captured, rate)
        const res = await Promise.race([
          call('speech.transcribe', { wavBase64 }),
          new Promise<never>((_resolve, reject) => {
            timeoutTimer = setTimeout(() => reject(new Error('Speech transcription timed out. Please try again.')), 35_000)
          }),
        ])
        if (res.text.trim()) {
          onTranscriptRef.current(res.text.trim())
        } else {
          toast('No speech detected in recording.', 'error')
        }
      } catch (err) {
        toast(errorMessage(err), 'error')
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer)
        transcribingRef.current = false
        setTranscribing(false)
      }
    },
    [releaseAudio],
  )

  const start = useCallback(async () => {
    if (recordingRef.current || transcribingRef.current) return
    try {
      chunksRef.current = []
      maxPeakRef.current = 0
      let lastLevelAt = 0
      const handle = await startMicCapture({
        onFrame: (frame) => {
          if (!recordingRef.current) return
          chunksRef.current.push(frame.samples)
          if (frame.peak > maxPeakRef.current) maxPeakRef.current = frame.peak
          const now = performance.now()
          if (now - lastLevelAt >= 65) {
            lastLevelAt = now
            setLevel(Math.min(1, Math.max(frame.rms * 14, frame.peak * 2.2)))
          }
        },
        onTrackEnded: () => {
          if (recordingRef.current) void stop(false)
        },
      })
      sampleRateRef.current = handle.sampleRate
      captureRef.current = handle
      recordingRef.current = true
      setSeconds(0)
      setRecording(true)
      timerRef.current = setInterval(() => {
        setSeconds((s) => {
          if (s + 1 >= 60) {
            void stop(false)
            return 60
          }
          return s + 1
        })
      }, 1000)
    } catch (err) {
      releaseAudio()
      recordingRef.current = false
      setRecording(false)
      toast(errorMessage(err), 'error')
    }
  }, [releaseAudio, stop])

  const toggle = useCallback(() => {
    if (recordingRef.current) void stop(false)
    else void start()
  }, [start, stop])

  const cancel = useCallback(() => {
    void stop(true)
  }, [stop])

  return { recording, transcribing, seconds, level, toggle, cancel }
}
