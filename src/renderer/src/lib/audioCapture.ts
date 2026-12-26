// Shared low-latency microphone capture & 16kHz mono PCM WAV encoder for Atrium Voice Dictation & Live.
// Prefers AudioWorklet (dedicated audio render thread, ~42ms frames) with transparent fallback
// to ScriptProcessorNode when AudioWorklet is unavailable, plus silent/muted-mic detection.

export interface MicAudioFrame {
  samples: Float32Array
  rms: number
  peak: number
  chunkMs: number
}

export interface MicCaptureHandle {
  sampleRate: number
  engine: 'worklet' | 'script-processor'
  stop(): void
}

const WORKLET_PROCESSOR_NAME = 'atrium-mic-capture'

const WORKLET_SOURCE = `
class AtriumMicCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._bufSize = 2048;
    this._buf = new Float32Array(this._bufSize);
    this._offset = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch = input[0];
    let idx = 0;
    while (idx < ch.length) {
      const space = this._bufSize - this._offset;
      const take = Math.min(space, ch.length - idx);
      this._buf.set(ch.subarray(idx, idx + take), this._offset);
      this._offset += take;
      idx += take;
      if (this._offset >= this._bufSize) {
        const out = this._buf;
        this.port.postMessage(out, [out.buffer]);
        this._buf = new Float32Array(this._bufSize);
        this._offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('${WORKLET_PROCESSOR_NAME}', AtriumMicCaptureProcessor);
`

function measureFrame(samples: Float32Array): { rms: number; peak: number } {
  let sumSq = 0
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]!
    const av = v < 0 ? -v : v
    if (av > peak) peak = av
    sumSq += v * v
  }
  return { rms: Math.sqrt(sumSq / Math.max(1, samples.length)), peak }
}

/**
 * Downsamples mono float PCM to 16kHz 16-bit PCM with DC-offset removal, robust p99 gain
 * normalization (immune to single-sample mic pops), soft limiting, anti-aliased box decimation,
 * and 160ms leading/trailing digital silence padding for optimal ASR edge-word recognition.
 */
export function downsampleTo16kPcm(samples: Float32Array, sampleRate: number): Int16Array {
  if (samples.length === 0) return new Int16Array(0)

  let sum = 0
  for (let i = 0; i < samples.length; i++) sum += samples[i]!
  const dcOffset = sum / samples.length

  // Measure both RMS and robust 99th-percentile amplitude (sampled every 4 samples for speed)
  // so a single loud keyboard click doesn't suppress quiet human speech normalization.
  let sumSq = 0
  const stride = Math.max(1, Math.floor(samples.length / 4096))
  const mags: number[] = []
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]! - dcOffset
    sumSq += v * v
    if (i % stride === 0) mags.push(Math.abs(v))
  }
  const rms = Math.sqrt(sumSq / samples.length)
  mags.sort((a, b) => a - b)
  const p99 = mags.length > 0 ? mags[Math.min(mags.length - 1, Math.floor(mags.length * 0.99))]! : 0

  // Only boost when real audio energy exists (never amplify pure digital floor hiss 8x).
  const gain = rms >= 0.002 && p99 >= 0.01 && p99 < 0.6 ? Math.min(7.5, 0.72 / p99) : 1

  const softClampToInt16 = (val: number): number => {
    // Gentle soft-clip knee above 0.92 so boosted peaks never harsh-clip into distortion.
    let s = val
    if (s > 0.92) s = 0.92 + 0.08 * Math.tanh((s - 0.92) / 0.08)
    else if (s < -0.92) s = -0.92 + 0.08 * Math.tanh((s + 0.92) / 0.08)
    const clamped = Math.max(-1, Math.min(1, s))
    return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
  }

  const padSamples = 2560 // 160ms silence lead & tail at 16 kHz

  if (sampleRate === 16000) {
    const out = new Int16Array(padSamples + samples.length + padSamples)
    for (let i = 0; i < samples.length; i++) {
      out[padSamples + i] = softClampToInt16((samples[i]! - dcOffset) * gain)
    }
    return out
  }

  const ratio = sampleRate / 16000
  const bodyLen = Math.max(1, Math.round(samples.length / ratio))
  const out = new Int16Array(padSamples + bodyLen + padSamples)

  if (ratio > 1.05) {
    for (let i = 0; i < bodyLen; i++) {
      const start = Math.floor(i * ratio)
      const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * ratio)))
      let acc = 0
      for (let j = start; j < end; j++) acc += samples[j]! - dcOffset
      out[padSamples + i] = softClampToInt16((acc / (end - start)) * gain)
    }
    return out
  }

  for (let i = 0; i < bodyLen; i++) {
    const idx = i * ratio
    const low = Math.floor(idx)
    const high = Math.min(samples.length - 1, low + 1)
    const frac = idx - low
    const val = (samples[low]! * (1 - frac) + samples[high]! * frac - dcOffset) * gain
    out[padSamples + i] = softClampToInt16(val)
  }
  return out
}

export function encodeWavBase64(chunks: Float32Array[], sampleRate: number): string {
  const totalLen = chunks.reduce((sum, c) => sum + c.length, 0)
  const merged = new Float32Array(totalLen)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.length
  }
  const pcm = downsampleTo16kPcm(merged, sampleRate)
  const buffer = new ArrayBuffer(44 + pcm.byteLength)
  const view = new DataView(buffer)
  const writeStr = (pos: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(pos + i, str.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + pcm.byteLength, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 16000, true)
  view.setUint32(28, 32000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, 'data')
  view.setUint32(40, pcm.byteLength, true)
  new Uint8Array(buffer, 44).set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength))

  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

const MIC_OPEN_TIMEOUT_MS = 8_000
const AUDIO_RESUME_TIMEOUT_MS = 2_000
const WORKLET_LOAD_TIMEOUT_MS = 2_000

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

export async function startMicCapture(opts: {
  onFrame: (frame: MicAudioFrame) => void
  onTrackEnded?: () => void
}): Promise<MicCaptureHandle> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone capture is unavailable in this environment.')
  }

  let timedOut = false
  const streamPromise = navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  })
  const stream = await withTimeout(
    streamPromise,
    MIC_OPEN_TIMEOUT_MS,
    'Microphone access timed out. Check your system default microphone or privacy permissions.',
  ).catch((err) => {
    timedOut = true
    void streamPromise
      .then((lateStream) => {
        for (const track of lateStream.getTracks()) track.stop()
      })
      .catch(() => undefined)
    throw err
  })
  if (timedOut) {
    for (const track of stream.getTracks()) track.stop()
    throw new Error('Microphone access timed out.')
  }

  let stopped = false
  let ctx: AudioContext | null = null
  let source: MediaStreamAudioSourceNode | null = null
  let workletNode: AudioWorkletNode | null = null
  let scriptNode: ScriptProcessorNode | null = null
  let silentGain: GainNode | null = null
  let blobUrl: string | null = null

  const cleanup = () => {
    if (stopped) return
    stopped = true
    try {
      if (workletNode) workletNode.port.onmessage = null
      workletNode?.disconnect()
    } catch {
      /* ignore */
    }
    try {
      if (scriptNode) scriptNode.onaudioprocess = null
      scriptNode?.disconnect()
    } catch {
      /* ignore */
    }
    try {
      source?.disconnect()
    } catch {
      /* ignore */
    }
    try {
      silentGain?.disconnect()
    } catch {
      /* ignore */
    }
    if (blobUrl) {
      try {
        URL.revokeObjectURL(blobUrl)
      } catch {
        /* ignore */
      }
      blobUrl = null
    }
    if (ctx) {
      void ctx.close().catch(() => undefined)
      ctx = null
    }
    for (const track of stream.getTracks()) {
      track.onended = null
      track.stop()
    }
  }

  try {
    ctx = new AudioContext()
    if (ctx.state === 'suspended') {
      await withTimeout(ctx.resume(), AUDIO_RESUME_TIMEOUT_MS, 'AudioContext resume timed out.').catch(() => undefined)
    }
    const sampleRate = ctx.sampleRate || 16000
    source = ctx.createMediaStreamSource(stream)
    // Route through a muted GainNode(0) to keep Chromium's audio graph running with zero speaker feedback.
    silentGain = ctx.createGain()
    silentGain.gain.value = 0

    for (const track of stream.getTracks()) {
      track.onended = () => {
        if (!stopped) {
          cleanup()
          opts.onTrackEnded?.()
        }
      }
    }

    let engine: 'worklet' | 'script-processor' = 'script-processor'
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' })
        blobUrl = URL.createObjectURL(blob)
        await withTimeout(ctx.audioWorklet.addModule(blobUrl), WORKLET_LOAD_TIMEOUT_MS, 'AudioWorklet load timed out.')
        URL.revokeObjectURL(blobUrl)
        blobUrl = null
        if (stopped) return { sampleRate, engine: 'worklet', stop: cleanup }

        const node = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        })
        node.port.onmessage = (ev: MessageEvent<Float32Array>) => {
          if (stopped) return
          const samples = ev.data instanceof Float32Array ? ev.data : new Float32Array(ev.data)
          const { rms, peak } = measureFrame(samples)
          const chunkMs = (samples.length / Math.max(8000, sampleRate)) * 1000
          opts.onFrame({ samples, rms, peak, chunkMs })
        }
        source.connect(node)
        node.connect(silentGain)
        silentGain.connect(ctx.destination)
        workletNode = node
        engine = 'worklet'
      } catch {
        if (blobUrl) {
          try {
            URL.revokeObjectURL(blobUrl)
          } catch {
            /* ignore */
          }
          blobUrl = null
        }
        // Gracefully fall back to ScriptProcessorNode below.
      }
    }

    if (!workletNode) {
      const proc = ctx.createScriptProcessor(2048, 1, 1)
      proc.onaudioprocess = (ev) => {
        if (ev.outputBuffer.numberOfChannels > 0) {
          ev.outputBuffer.getChannelData(0).fill(0)
        }
        if (stopped) return
        const input = ev.inputBuffer.getChannelData(0)
        const samples = new Float32Array(input)
        const { rms, peak } = measureFrame(samples)
        const chunkMs = (samples.length / Math.max(8000, sampleRate)) * 1000
        opts.onFrame({ samples, rms, peak, chunkMs })
      }
      source.connect(proc)
      proc.connect(silentGain)
      silentGain.connect(ctx.destination)
      scriptNode = proc
      engine = 'script-processor'
    }

    return {
      sampleRate,
      engine,
      stop: cleanup,
    }
  } catch (err) {
    cleanup()
    throw err
  }
}
