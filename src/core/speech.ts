// Speech-to-text transcription for Atrium Voice Dictation & Live voice control.
// 3-tier architecture:
//   1. Dedicated Whisper / ASR `/audio/transcriptions` endpoints (OpenAI, Groq, SiliconFlow, local whisper.cpp)
//   2. Cloud Multimodal Audio Chat Completions (`input_audio` WAV via Gemini Flash / GPT Audio / Qwen Omni)
//      with strict `has_audio` handshake, refusal guard, and negative caching
//   3. Hardened persistent offline Windows `System.Speech` worker with confidence gating & CJK cleanup
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type {
  ProviderConfig,
  SpeechEngineStatus,
  SpeechTranscribeRequest,
  SpeechTranscribeResult,
} from '../shared/types.ts'
import { netFetch } from './net.ts'
import { getSecret, secretKey, setSecret } from './secrets.ts'
import type { SettingsStore } from './settings.ts'

export interface SpeechTranscribeOptions {
  /** Optional scoped router (e.g. Atrium Cloud key-group switcher) for multimodal STT calls. */
  withModelRoute?: <T>(provider: ProviderConfig, model: string, fn: () => Promise<T>) => Promise<T>
}

export async function saveSpeechApiKey(apiKey: string | null): Promise<{ hasKey: boolean }> {
  const clean = apiKey?.trim() ?? ''
  await setSecret(secretKey('speech', 'default', 'apiKey'), clean || null)
  return { hasKey: Boolean(clean) }
}

export async function hasSpeechApiKey(): Promise<{ hasKey: boolean }> {
  const val = await getSecret(secretKey('speech', 'default', 'apiKey'))
  return { hasKey: Boolean(val?.trim()) }
}

// Negative cache for `(baseUrl, model)` pairs whose gateway rejects or strips `input_audio`.
const MULTIMODAL_NEGATIVE_TTL_MS = 10 * 60 * 1000
const failedMultimodalTargets = new Map<string, number>()

function multimodalCacheKey(baseUrl: string, model: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '').toLowerCase()}::${model.trim().toLowerCase()}`
}

function isMultimodalBlacklisted(baseUrl: string, model: string): boolean {
  const key = multimodalCacheKey(baseUrl, model)
  const exp = failedMultimodalTargets.get(key)
  if (!exp) return false
  if (Date.now() > exp) {
    failedMultimodalTargets.delete(key)
    return false
  }
  return true
}

function markMultimodalFailed(baseUrl: string, model: string): void {
  failedMultimodalTargets.set(multimodalCacheKey(baseUrl, model), Date.now() + MULTIMODAL_NEGATIVE_TTL_MS)
}

/** Clears cached multimodal audio fallback state (useful in tests or after provider changes). */
export function clearSpeechCache(): void {
  failedMultimodalTargets.clear()
}

// ---- Windows Offline Speech Worker (Hardened Fallback) ----

const WIN_SPEECH_WORKER_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Speech

$script:engine = $null
$script:engineCulture = ''

$zhCommands = @(
  '往下滚','往下滚动','向下滚','向下滚动','往下滚一点','向下滚一点','向下翻页','往下翻页',
  '往上滚','往上滚动','向上滚','向上滚动','往上滚一点','向上滚一点','向上翻页','往上翻页',
  '往左滚','向左滚动','往右滚','向右滚动',
  '再来一点','再滚一点','继续滚',
  '回到顶部','回顶部','滚到底部','到底部',
  '下一个标签','下一个标签页','上一个标签','上一个标签页',
  '后退','返回上一页','前进','下一页',
  '刷新','刷新页面','放大','放大页面','缩小','缩小页面','重置缩放',
  '暂停','停下','停止操控',
  '清除标注','清掉标注','清空标注'
)

$enCommands = @(
  'scroll down','scroll down a bit','page down','scroll up','scroll up a bit','page up',
  'scroll left','scroll right','again','a little more',
  'scroll to top','go to top','scroll to bottom','go to bottom',
  'next tab','previous tab','go back','go forward',
  'refresh','reload','zoom in','zoom out','reset zoom',
  'pause','stop','hold on','clear annotations','clear highlights'
)

function Get-SpeechEngine([string]$langPref) {
  $recs = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
  if ($recs.Count -eq 0) {
    throw "NO_RECOGNIZER"
  }
  $chosen = $null
  if ($langPref -and $langPref -ne 'auto') {
    $chosen = $recs | Where-Object { $_.Culture.Name -ieq $langPref } | Select-Object -First 1
    if (-not $chosen) {
      $prefix = $langPref.Split('-')[0]
      $chosen = $recs | Where-Object { $_.Culture.TwoLetterISOLanguageName -ieq $prefix } | Select-Object -First 1
    }
  }
  if (-not $chosen) { $chosen = $recs[0] }
  $cultureName = $chosen.Culture.Name
  if ($null -ne $script:engine -and $script:engineCulture -eq $cultureName) {
    return $script:engine
  }
  if ($null -ne $script:engine) {
    try { $script:engine.Dispose() } catch { }
    $script:engine = $null
  }
  $eng = New-Object System.Speech.Recognition.SpeechRecognitionEngine($chosen.Culture)
  $dict = New-Object System.Speech.Recognition.DictationGrammar
  $dict.Name = 'dictation'
  $dict.Weight = 1.0
  $eng.LoadGrammar($dict)

  try {
    $cmdList = if ($chosen.Culture.TwoLetterISOLanguageName -ieq 'zh') { $zhCommands } elseif ($chosen.Culture.TwoLetterISOLanguageName -ieq 'en') { $enCommands } else { $null }
    if ($null -ne $cmdList -and $cmdList.Count -gt 0) {
      $choices = New-Object System.Speech.Recognition.Choices
      $choices.Add([string[]]$cmdList)
      $gb = New-Object System.Speech.Recognition.GrammarBuilder($choices)
      $gb.Culture = $chosen.Culture
      $cmdGrammar = New-Object System.Speech.Recognition.Grammar($gb)
      $cmdGrammar.Name = 'command'
      $cmdGrammar.Priority = 0
      $cmdGrammar.Weight = 0.25
      $eng.LoadGrammar($cmdGrammar)
    }
  } catch {
    # DictationGrammar alone still works if command grammar fails on an unusual culture pack.
  }

  $eng.InitialSilenceTimeout = [TimeSpan]::FromSeconds(2.5)
  $eng.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(450)
  $eng.BabbleTimeout = [TimeSpan]::FromSeconds(3.0)
  $script:engine = $eng
  $script:engineCulture = $cultureName
  return $eng
}

Write-Output '{"ready":true}'

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $reqId = $null
  try {
    $req = $line | ConvertFrom-Json
    $reqId = $req._id
    $wavPath = [string]$req.wavPath
    $langPref = [string]$req.language
    $eng = Get-SpeechEngine $langPref
    $segments = New-Object System.Collections.ArrayList
    $eng.SetInputToWaveFile($wavPath)
    try {
      while ($true) {
        try {
          $res = $eng.Recognize()
          if ($null -eq $res) { break }
          if ($res.Text) {
            $gName = if ($null -ne $res.Grammar -and $res.Grammar.Name) { [string]$res.Grammar.Name } else { 'dictation' }
            [void]$segments.Add(@{
              text = [string]$res.Text
              confidence = [Math]::Round([double]$res.Confidence, 4)
              grammar = $gName
            })
          }
        } catch [System.InvalidOperationException] {
          # System.Speech resets input to null upon reaching WAV EOF; stop loop cleanly.
          break
        }
      }
    } finally {
      try { $eng.SetInputToNull() } catch { }
    }
    Write-Output (@{ ok = $true; _id = $reqId; segments = @($segments); culture = $script:engineCulture } | ConvertTo-Json -Compress -Depth 4)
  } catch {
    $msg = $_.Exception.Message
    Write-Output (@{ ok = $false; _id = $reqId; error = $msg } | ConvertTo-Json -Compress)
  }
}

if ($null -ne $script:engine) {
  try { $script:engine.Dispose() } catch { }
}
`

export interface WindowsSpeechSegment {
  text: string
  confidence: number
  grammar?: string
}

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/

/**
 * Cleans and confidence-gates Windows SAPI 5.3 segments so background clicks/coughs never
 * trigger false command hits and Chinese segments join cleanly without awkward spaces.
 */
export function filterWindowsSpeechSegments(
  segments: readonly WindowsSpeechSegment[],
  culture?: string,
): { text: string; confidence?: number; lowConfidence: boolean } {
  const kept: Array<{ text: string; confidence: number; grammar: string }> = []
  for (const seg of segments) {
    const clean = (seg.text ?? '').trim()
    if (!clean) continue
    const conf = Number.isFinite(seg.confidence) ? Math.max(0, Math.min(1, seg.confidence)) : 0
    const grammar = (seg.grammar || 'dictation').toLowerCase()
    // Command grammar matches require >= 0.38 confidence (2-syllable Chinese words like "暂停" score ~0.44 on SAPI 5.3,
    // while clicks/noise score < 0.30).
    if (grammar === 'command') {
      if (conf < 0.38) continue
    } else {
      if (conf < 0.16) continue
      if (clean.length === 1 && conf < 0.55) continue
    }
    kept.push({ text: clean, confidence: conf, grammar })
  }

  if (kept.length === 0) {
    return { text: '', confidence: 0, lowConfidence: false }
  }

  const isCjkCulture = /^(?:zh|ja|ko)/i.test(culture ?? '')
  let joined = ''
  for (const item of kept) {
    if (!joined) {
      joined = item.text
      continue
    }
    const prevLast = joined[joined.length - 1] ?? ''
    const nextFirst = item.text[0] ?? ''
    const bothAsciiWord = /[a-zA-Z0-9]/.test(prevLast) && /[a-zA-Z0-9]/.test(nextFirst)
    if (bothAsciiWord || (!isCjkCulture && !CJK_RE.test(prevLast) && !CJK_RE.test(nextFirst))) {
      joined += ` ${item.text}`
    } else {
      joined += item.text
    }
  }
  const text = joined.trim()
  let weightSum = 0
  let confWeighted = 0
  for (const item of kept) {
    const w = Math.max(1, item.text.length)
    weightSum += w
    confWeighted += item.confidence * w
  }
  const avgConf = weightSum > 0 ? Math.round((confWeighted / weightSum) * 1000) / 1000 : 0
  const allHighConfCmd = kept.every((k) => k.grammar === 'command' && k.confidence >= 0.4)
  return {
    text,
    confidence: avgConf,
    lowConfidence: !allHighConfCmd && avgConf < 0.48,
  }
}

interface PendingSpeechRequest {
  id: number
  resolve: (val: { segments: WindowsSpeechSegment[]; culture?: string }) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

class WindowsSpeechWorker {
  private proc: ChildProcessWithoutNullStreams | null = null
  private starting: Promise<void> | null = null
  private queue: Promise<void> = Promise.resolve()
  private pending: PendingSpeechRequest | null = null
  private nextReqId = 1
  private disposed = false

  private failPending(reason: string): void {
    const cur = this.pending
    if (!cur) return
    this.pending = null
    clearTimeout(cur.timer)
    cur.reject(new Error(reason))
  }

  private detachAndKill(child: ChildProcessWithoutNullStreams): void {
    if (this.proc === child) this.proc = null
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }

  private async ensureStarted(): Promise<ChildProcessWithoutNullStreams> {
    if (process.platform !== 'win32') {
      throw new Error('Offline Windows speech recognition is only available on Windows.')
    }
    if (this.disposed) this.disposed = false
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc
    if (this.starting) {
      await this.starting
      if (!this.proc) throw new Error('Failed to start Windows speech worker.')
      return this.proc
    }

    this.starting = new Promise<void>((resolve, reject) => {
      const dir = tmpdir()
      mkdirSync(dir, { recursive: true })
      const scriptPath = join(dir, 'atrium-speech-worker.ps1')
      // UTF-8 BOM is required so Windows PowerShell 5.1 reads Chinese command phrases as UTF-8 instead of ANSI/GBK.
      const content = `\uFEFF${WIN_SPEECH_WORKER_SCRIPT}`
      let current = ''
      try {
        current = readFileSync(scriptPath, 'utf8')
      } catch {
        current = ''
      }
      if (current !== content) {
        writeFileSync(scriptPath, content, 'utf8')
      }
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      )
      this.proc = child
      let ready = false
      let settledBoot = false
      let stderrTail = ''
      const settleBootError = (err: Error) => {
        if (settledBoot) return
        settledBoot = true
        clearTimeout(bootTimer)
        reject(err)
      }
      const bootTimer = setTimeout(() => {
        if (!ready) {
          this.detachAndKill(child)
          settleBootError(
            new Error(`Windows speech worker timed out while starting.${stderrTail ? ` Details: ${stderrTail}` : ''}`),
          )
        }
      }, 15_000)

      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-600)
      })
      child.stdin.on('error', (err) => {
        if (this.proc !== child) return
        this.detachAndKill(child)
        this.failPending(`Windows speech worker pipe error: ${err.message}`)
      })
      child.on('error', (err) => {
        if (this.proc !== child) return
        this.detachAndKill(child)
        if (!ready) settleBootError(new Error(`Windows speech worker failed to spawn: ${err.message}`))
        this.failPending(`Windows speech worker error: ${err.message}`)
      })

      const rl = createInterface({ input: child.stdout })
      rl.on('line', (line) => {
        if (this.proc !== child) return
        const trimmed = line.trim()
        if (!trimmed || !trimmed.startsWith('{')) return
        if (!ready) {
          try {
            const msg = JSON.parse(trimmed) as { ready?: boolean }
            if (msg.ready) {
              ready = true
              settledBoot = true
              clearTimeout(bootTimer)
              resolve()
              return
            }
          } catch {
            return
          }
          return
        }
        const cur = this.pending
        if (!cur) return
        let parsed: {
          _id?: number
          ok?: boolean
          text?: string
          segments?: WindowsSpeechSegment[] | WindowsSpeechSegment
          culture?: string
          error?: string
        }
        try {
          parsed = JSON.parse(trimmed) as typeof parsed
        } catch {
          // Ignore stray non-protocol output instead of desyncing subsequent requests.
          return
        }
        if (parsed._id !== undefined && Number(parsed._id) !== cur.id) {
          return
        }
        this.pending = null
        clearTimeout(cur.timer)
        if (parsed.ok === false) {
          const rawErr = parsed.error || 'Windows speech recognition failed.'
          if (rawErr.includes('NO_RECOGNIZER')) {
            cur.reject(
              new Error(
                'No Windows offline speech pack installed. Configure a Whisper API endpoint/key in Settings -> System or install a Windows Speech language pack.',
              ),
            )
          } else {
            cur.reject(new Error(`Windows speech dictation failed: ${rawErr}`))
          }
          return
        }
        const rawSegs = Array.isArray(parsed.segments)
          ? parsed.segments
          : parsed.segments
            ? [parsed.segments]
            : parsed.text
              ? [{ text: String(parsed.text), confidence: 0.5, grammar: 'dictation' }]
              : []
        cur.resolve({ segments: rawSegs, culture: parsed.culture })
      })

      child.on('exit', (code) => {
        clearTimeout(bootTimer)
        rl.close()
        if (this.proc !== child) return
        this.proc = null
        if (!ready) {
          settleBootError(new Error(`Windows speech worker exited during startup (code ${code ?? 'null'}). ${stderrTail}`))
        }
        this.failPending(`Windows speech worker exited (code ${code ?? 'null'}).`)
      })
    }).finally(() => {
      this.starting = null
    })

    await this.starting
    if (!this.proc) throw new Error('Windows speech worker failed to stay active.')
    return this.proc
  }

  transcribeFile(wavPath: string, language?: string): Promise<{ segments: WindowsSpeechSegment[]; culture?: string }> {
    const run = this.queue.then(async () => {
      const child = await this.ensureStarted()
      const reqId = this.nextReqId++
      return new Promise<{ segments: WindowsSpeechSegment[]; culture?: string }>((resolve, reject) => {
        if (this.proc !== child || child.killed || child.exitCode !== null || !child.stdin.writable) {
          this.detachAndKill(child)
          reject(new Error('Windows speech worker stdin is not writable.'))
          return
        }
        const timer = setTimeout(() => {
          if (this.pending?.id === reqId) this.pending = null
          this.detachAndKill(child)
          reject(new Error('Windows speech transcription timed out.'))
        }, 20_000)
        this.pending = { id: reqId, resolve, reject, timer }
        try {
          child.stdin.write(`${JSON.stringify({ _id: reqId, wavPath, language: (language ?? '').trim() })}\n`, 'utf8')
        } catch (err) {
          clearTimeout(timer)
          if (this.pending?.id === reqId) this.pending = null
          this.detachAndKill(child)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    })
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  dispose(): void {
    this.disposed = true
    this.failPending('Windows speech worker disposed.')
    if (this.proc) {
      try {
        this.proc.kill()
      } catch {
        /* ignore */
      }
      this.proc = null
    }
    this.starting = null
  }
}

const sharedWinSpeechWorker = new WindowsSpeechWorker()

/** Cleanly shuts down the persistent Windows Speech worker on app exit or test cleanup. */
export function disposeSpeechWorker(): void {
  sharedWinSpeechWorker.dispose()
}

export async function transcribeWithWindowsSpeech(wavBuffer: Buffer, language?: string): Promise<SpeechTranscribeResult> {
  if (process.platform !== 'win32') {
    throw new Error('Offline Windows speech recognition is only available on Windows.')
  }
  const wavPath = join(tmpdir(), `atrium-voice-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.wav`)
  writeFileSync(wavPath, wavBuffer)
  try {
    const res = await sharedWinSpeechWorker.transcribeFile(wavPath, language)
    const filtered = filterWindowsSpeechSegments(res.segments, res.culture)
    return {
      text: filtered.text,
      backend: 'windows-speech',
      ...(filtered.confidence !== undefined ? { confidence: filtered.confidence } : {}),
      ...(filtered.lowConfidence ? { lowConfidence: true } : {}),
    }
  } finally {
    try {
      rmSync(wavPath, { force: true })
    } catch {
      /* ignore temp cleanup race */
    }
  }
}

// ---- Tier 1: Dedicated Whisper / ASR Endpoints ----

const WHISPER_MODEL_RE =
  /(?:^|\/)(?:whisper(?:-[\w.-]+)?|gpt-4o(?:-[\w.-]+)?-transcribe|sensevoice[\w.-]*|paraformer[\w.-]*|fun-asr[\w.-]*)$/i

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin.toLowerCase()
  } catch {
    return ''
  }
}

function isLoopbackUrl(url: string): boolean {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(url)
}

interface ResolvedWhisperConfig {
  url: string
  apiKey: string
  model: string
  providerName?: string
  explicit: boolean
}

async function resolveWhisperConfig(settings: SettingsStore): Promise<ResolvedWhisperConfig | null> {
  const s = settings.get()
  const customUrl = s.voiceEndpoint?.trim().replace(/\/+$/, '')
  const speechKey = (await getSecret(secretKey('speech', 'default', 'apiKey')))?.trim() || ''
  const model = s.voiceModel?.trim() || 'whisper-1'

  if (customUrl) {
    const url = /\/(?:transcriptions|inference)$/.test(customUrl)
      ? customUrl
      : `${customUrl}/audio/transcriptions`
    let resolvedKey = speechKey
    if (!resolvedKey && !isLoopbackUrl(customUrl)) {
      const targetOrigin = safeOrigin(customUrl)
      const matchingProvider = settings
        .listProviders()
        .find((p) => targetOrigin && safeOrigin(p.baseUrl) === targetOrigin)
      if (matchingProvider) {
        resolvedKey = (await settings.providerKey(matchingProvider.id)).trim()
      }
    }
    return {
      url,
      apiKey: resolvedKey,
      model,
      providerName: isLoopbackUrl(customUrl) ? 'Local Whisper' : 'Whisper API',
      explicit: true,
    }
  }

  if (speechKey) {
    return {
      url: 'https://api.openai.com/v1/audio/transcriptions',
      apiKey: speechKey,
      model,
      providerName: 'OpenAI Whisper',
      explicit: true,
    }
  }

  const providers = settings.listProviders()
  const active = settings.activeProvider()
  const ordered = active ? [active, ...providers.filter((p) => p.id !== active.id)] : providers

  for (const prov of ordered) {
    if (prov.protocol !== 'openai' && prov.protocol !== 'responses') continue
    const explicitAsrModel = [prov.model, ...(prov.models ?? [])].find((m) => WHISPER_MODEL_RE.test(m.trim()))
    const knownWhisperHost = /openai\.com|groq\.com|siliconflow/i.test(prov.baseUrl)
    if (!explicitAsrModel && !knownWhisperHost) continue
    const provKey = (await settings.providerKey(prov.id)).trim()
    if (!provKey && !isLoopbackUrl(prov.baseUrl)) continue
    const base = prov.baseUrl.replace(/\/+$/, '')
    return {
      url: `${base}/audio/transcriptions`,
      apiKey: provKey,
      model: explicitAsrModel || (/groq/i.test(base) ? 'whisper-large-v3' : model),
      providerName: prov.name,
      explicit: false,
    }
  }
  return null
}

async function transcribeWithWhisper(
  cfg: ResolvedWhisperConfig,
  audioBuf: Buffer,
  filename: string,
  mimeType: string,
  language?: string,
): Promise<SpeechTranscribeResult> {
  const boundary = `----AtriumVoiceBoundary${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  const parts: Buffer[] = []
  const pushField = (name: string, val: string) => {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${val}\r\n`,
        'utf8',
      ),
    )
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
      'utf8',
    ),
    audioBuf,
    Buffer.from('\r\n', 'utf8'),
  )
  pushField('model', cfg.model)
  if (language && language !== 'auto') {
    pushField('language', language.split('-')[0]!)
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'))
  const bodyBuf = Buffer.concat(parts)

  const headers: Record<string, string> = {
    'Content-Type': `multipart/form-data; boundary=${boundary}`,
  }
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`
  const res = await netFetch(cfg.url, {
    method: 'POST',
    headers,
    body: bodyBuf,
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`Whisper transcription HTTP ${res.status}: ${errText.slice(0, 240) || res.statusText}`)
  }
  const contentType = res.headers.get('content-type') || ''
  let text = ''
  if (contentType.includes('application/json')) {
    const data = (await res.json()) as { text?: string }
    text = (data.text ?? '').trim()
  } else {
    text = (await res.text()).trim()
  }
  return {
    text,
    backend: 'whisper',
    model: cfg.model,
    ...(cfg.providerName ? { providerName: cfg.providerName } : {}),
  }
}

// ---- Tier 2: Cloud Multimodal Audio Chat Completions (`input_audio`) ----

const MULTIMODAL_EXCLUDE_RE = /(?:embedding|imagen|veo|tts|whisper|transcribe|realtime|image-gen|moderation)/i

/**
 * Selects the fastest, most cost-effective native audio-capable multimodal model from a provider's model list.
 * Prefers Gemini Flash-Lite / Flash, GPT Audio, Qwen Omni/Audio, and falls back to Gemini Pro/Argon/Carbon.
 */
export function pickMultimodalAudioModel(models: readonly string[]): string | null {
  let bestModel: string | null = null
  let bestScore = -1
  for (const raw of models) {
    const m = raw.trim()
    if (!m || MULTIMODAL_EXCLUDE_RE.test(m)) continue
    const lower = m.toLowerCase()
    const base = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower
    let score = -1
    if (/^gemini-[\w.-]*flash-lite/.test(base)) score = 100
    else if (/^gemini-[\w.-]*flash/.test(base)) score = 90
    else if (/^(?:gpt-4o-mini-audio|gpt-audio-mini)/.test(base)) score = 85
    else if (/^(?:gpt-4o-audio|gpt-audio)/.test(base)) score = 80
    else if (/^qwen[\w.-]*(?:omni|audio)/.test(base)) score = 75
    else if (/^gemini-[\w.-]*(?:pro|argon|carbon)/.test(base)) score = 60
    if (score > bestScore) {
      bestScore = score
      bestModel = m
    }
  }
  return bestModel
}

const NO_AUDIO_REFUSAL_RE =
  /(?:no\s+audio|didn'?t\s+(?:receive|provide|include|attach).{0,24}audio|cannot\s+(?:hear|listen|process|access|transcribe).{0,24}audio|can'?t\s+(?:hear|listen|process|access|transcribe)|please\s+(?:provide|upload|attach|share|send).{0,24}audio|unable\s+to\s+(?:hear|listen|process|transcribe)|as\s+an\s+ai\b|没有(?:收到|检测到|附带|提供|上传).{0,12}(?:音频|语音|声音)|未(?:收到|检测到|提供).{0,12}(?:音频|语音)|无法(?:听|识别|处理|接收|读取).{0,12}(?:音频|语音)|请(?:提供|上传|发送).{0,12}(?:音频|语音)|作为.*人工智能)/i

const SILENCE_MARKER_RE =
  /^[\s[\](【（"'`*]*(?:silence|no\s+speech|inaudible|background\s+noise|music|blank[_\s]?audio|empty|none|n\/a|静音|无语音|无声|无人说话|没有说话|背景噪音|杂音|空白)[\s\]\)】）"'`*。.!！]*$/i

function cleanTranscriptString(raw: string): string {
  let s = raw.trim()
  s = s.replace(/^(?:transcript|transcription|speech|转写结果?|转录结果?|识别结果?)\s*[:：]\s*/i, '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('“') && s.endsWith('”'))) {
    s = s.slice(1, -1).trim()
  }
  if (!s || SILENCE_MARKER_RE.test(s)) return ''
  return s
}

/**
 * Parses the structured JSON (or plain-text fallback) response from a multimodal audio transcription call.
 * Detects gateways that silently strip `input_audio` payloads (`has_audio: false` or model refusal text)
 * so Atrium never executes refusal text as a desktop command and immediately falls back instead.
 */
export function parseMultimodalTranscript(raw: string): { text: string; audioRejected: boolean } {
  const trimmed = raw.trim()
  if (!trimmed) return { text: '', audioRejected: false }

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const jsonCandidate = (fenceMatch ? fenceMatch[1]! : trimmed).trim()
  if (jsonCandidate.startsWith('{') && jsonCandidate.endsWith('}')) {
    try {
      const obj = JSON.parse(jsonCandidate) as { transcript?: unknown; text?: unknown; has_audio?: unknown }
      if (obj.has_audio === false) {
        return { text: '', audioRejected: true }
      }
      const rawText = typeof obj.transcript === 'string' ? obj.transcript : typeof obj.text === 'string' ? obj.text : ''
      if (rawText && NO_AUDIO_REFUSAL_RE.test(rawText)) {
        return { text: '', audioRejected: true }
      }
      return { text: cleanTranscriptString(rawText), audioRejected: false }
    } catch {
      /* fall through to plain text parsing */
    }
  }

  if (NO_AUDIO_REFUSAL_RE.test(trimmed)) {
    return { text: '', audioRejected: true }
  }
  return { text: cleanTranscriptString(trimmed), audioRejected: false }
}

interface ResolvedMultimodalCandidate {
  provider: ProviderConfig
  url: string
  apiKey: string
  model: string
  useDataUri: boolean
  useStream: boolean
}

async function resolveMultimodalAudioCandidates(
  settings: SettingsStore,
  ignoreBlacklist = false,
): Promise<ResolvedMultimodalCandidate[]> {
  const providers = settings.listProviders()
  const active = settings.activeProvider()
  const ordered = active ? [active, ...providers.filter((p) => p.id !== active.id)] : providers
  const out: ResolvedMultimodalCandidate[] = []

  for (const prov of ordered) {
    if (prov.protocol !== 'openai' && prov.protocol !== 'responses') continue
    const allModels = [prov.model, ...(prov.models ?? [])].filter(Boolean)
    const model = pickMultimodalAudioModel(allModels)
    if (!model) continue
    if (!ignoreBlacklist && isMultimodalBlacklisted(prov.baseUrl, model)) continue
    const apiKey = (await settings.providerKey(prov.id)).trim()
    if (!apiKey && !isLoopbackUrl(prov.baseUrl)) continue
    const base = prov.baseUrl.replace(/\/+$/, '')
    const isDashScope = /dashscope(?:-intl)?\.aliyuncs\.com/i.test(base)
    const isQwenOmni = /qwen[\w.-]*omni/i.test(model)
    out.push({
      provider: prov,
      url: `${base}/chat/completions`,
      apiKey,
      model,
      useDataUri: isDashScope,
      useStream: isDashScope && isQwenOmni,
    })
  }
  return out
}

async function readSseChatText(res: Response): Promise<string> {
  const text = await res.text()
  let acc = ''
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const parsed = JSON.parse(payload) as {
        choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>
      }
      const chunk = parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content ?? ''
      if (chunk) acc += chunk
    } catch {
      /* ignore non-JSON SSE keepalives */
    }
  }
  return acc
}

export class MultimodalAudioUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MultimodalAudioUnsupportedError'
  }
}

async function transcribeWithMultimodalAudio(
  cfg: ResolvedMultimodalCandidate,
  wavBase64: string,
  language?: string,
  opts?: SpeechTranscribeOptions,
): Promise<SpeechTranscribeResult> {
  const langHint =
    language && language !== 'auto'
      ? `Primary expected language: ${language} (still preserve any mixed English/Chinese technical words verbatim).`
      : 'Preserve the exact spoken language (Chinese, English, or mixed Chinese+English) verbatim.'

  const instruction =
    `You are a strict speech-to-text transcription engine. ${langHint} ` +
    'Return ONLY a compact JSON object with exactly two keys: {"has_audio":true,"transcript":"..."}. ' +
    'If no audio attachment was delivered to you, return {"has_audio":false,"transcript":""}. ' +
    'If the audio contains only silence, breathing, mouse clicks, keyboard noise, or unintelligible sound, return {"has_audio":true,"transcript":""}. ' +
    'Never reply conversationally, never explain, never translate, and never invent speech.'

  const audioData = cfg.useDataUri ? `data:audio/wav;base64,${wavBase64}` : wavBase64
  const body = {
    model: cfg.model,
    temperature: 0,
    max_tokens: 256,
    stream: cfg.useStream,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: instruction },
          {
            type: 'input_audio',
            input_audio: {
              data: audioData,
              format: 'wav',
            },
          },
        ],
      },
    ],
  }

  const runRequest = async (): Promise<SpeechTranscribeResult> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`
    const res = await netFetch(cfg.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25_000),
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      const msg = `Multimodal audio HTTP ${res.status} (${cfg.model}): ${errText.slice(0, 220) || res.statusText}`
      // Only treat client capability/format rejections (400/404/415/422) as permanent model/gateway
      // incompatibility; transient 5xx/429/408/auth errors must NOT poison the negative cache.
      if (res.status === 400 || res.status === 404 || res.status === 415 || res.status === 422) {
        throw new MultimodalAudioUnsupportedError(msg)
      }
      throw new Error(msg)
    }

    let rawContent = ''
    if (cfg.useStream || (res.headers.get('content-type') || '').includes('text/event-stream')) {
      rawContent = await readSseChatText(res)
    } else {
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>
      }
      const content = data.choices?.[0]?.message?.content
      if (typeof content === 'string') {
        rawContent = content
      } else if (Array.isArray(content)) {
        rawContent = content
          .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
          .join('')
      }
    }

    const parsed = parseMultimodalTranscript(rawContent)
    if (parsed.audioRejected) {
      throw new MultimodalAudioUnsupportedError(
        `Gateway or model "${cfg.model}" did not accept inline audio input.`,
      )
    }
    return {
      text: parsed.text,
      backend: 'multimodal',
      model: cfg.model,
      providerName: cfg.provider.name,
    }
  }

  if (opts?.withModelRoute) {
    return opts.withModelRoute(cfg.provider, cfg.model, runRequest)
  }
  return runRequest()
}

// ---- Engine Status & Unified Entrypoint ----

export async function resolveSpeechStatus(settings: SettingsStore): Promise<SpeechEngineStatus> {
  const s = settings.get()
  const mode = s.voiceMode ?? 'auto'
  const fallbackBackend = process.platform === 'win32' ? 'windows-speech' : undefined

  if (mode === 'system') {
    return {
      mode,
      resolvedBackend: process.platform === 'win32' ? 'windows-speech' : 'none',
    }
  }

  if (mode === 'whisper' || mode === 'auto') {
    const whisper = await resolveWhisperConfig(settings)
    if (whisper) {
      return {
        mode,
        resolvedBackend: 'whisper',
        providerName: whisper.providerName,
        model: whisper.model,
        ...(mode === 'auto' && fallbackBackend ? { fallbackBackend } : {}),
      }
    }
    if (mode === 'whisper') {
      return { mode, resolvedBackend: 'none' }
    }
  }

  if (mode === 'multimodal' || mode === 'auto') {
    const candidates = await resolveMultimodalAudioCandidates(settings, mode === 'multimodal')
    const first = candidates[0]
    if (first) {
      return {
        mode,
        resolvedBackend: 'multimodal',
        providerName: first.provider.name,
        model: first.model,
        ...(mode === 'auto' && fallbackBackend ? { fallbackBackend } : {}),
      }
    }
    if (mode === 'multimodal') {
      return { mode, resolvedBackend: 'none' }
    }
  }

  return {
    mode,
    resolvedBackend: process.platform === 'win32' ? 'windows-speech' : 'none',
  }
}

export async function transcribeSpeech(
  settings: SettingsStore,
  req: SpeechTranscribeRequest,
  opts?: SpeechTranscribeOptions,
): Promise<SpeechTranscribeResult> {
  const s = settings.get()
  const mode = s.voiceMode ?? 'auto'
  const language = req.language ?? s.voiceLanguage ?? (s.locale === 'en' ? 'en-US' : 'zh-CN')

  const wavBuf = req.wavBase64 ? Buffer.from(req.wavBase64, 'base64') : null
  const audioBuf = wavBuf ?? (req.audioBase64 ? Buffer.from(req.audioBase64, 'base64') : null)
  if (!audioBuf || audioBuf.byteLength < 64) {
    throw new Error('Recorded audio is empty.')
  }

  if (mode === 'system') {
    if (process.platform === 'win32' && wavBuf) {
      return transcribeWithWindowsSpeech(wavBuf, language)
    }
    throw new Error('Offline Windows speech recognition is only available on Windows.')
  }

  let fallbackNote: string | undefined

  // Tier 1: Whisper `/audio/transcriptions`
  if (mode === 'whisper' || mode === 'auto') {
    const whisperCfg = await resolveWhisperConfig(settings)
    if (mode === 'whisper' && !whisperCfg) {
      throw new Error(
        'Whisper voice mode is selected, but no Whisper endpoint or API key is configured in Settings -> System.',
      )
    }
    if (whisperCfg) {
      const isWav = Boolean(wavBuf)
      try {
        return await transcribeWithWhisper(
          whisperCfg,
          audioBuf,
          isWav ? 'dictation.wav' : 'dictation.webm',
          isWav ? 'audio/wav' : req.mimeType || 'audio/webm',
          language,
        )
      } catch (err) {
        if (mode === 'whisper' || whisperCfg.explicit) {
          throw err
        }
        fallbackNote = err instanceof Error ? err.message : String(err)
      }
    }
  }

  // Tier 2: Cloud Multimodal Audio LLM (`input_audio` via Gemini Flash / GPT Audio / Qwen Omni)
  if ((mode === 'multimodal' || mode === 'auto') && req.wavBase64) {
    const candidates = await resolveMultimodalAudioCandidates(settings, mode === 'multimodal')
    if (mode === 'multimodal' && candidates.length === 0) {
      throw new Error(
        'Cloud multimodal audio mode is selected, but no configured provider lists an audio-capable model (e.g. gemini-*-flash, gpt-4o-audio, qwen-omni).',
      )
    }
    let lastErr: unknown = null
    for (const candidate of candidates) {
      try {
        return await transcribeWithMultimodalAudio(candidate, req.wavBase64, language, opts)
      } catch (err) {
        lastErr = err
        if (err instanceof MultimodalAudioUnsupportedError) {
          markMultimodalFailed(candidate.provider.baseUrl, candidate.model)
        }
      }
    }
    if (mode === 'multimodal') {
      throw lastErr instanceof Error
        ? lastErr
        : new Error('Cloud multimodal audio transcription failed on all configured providers.')
    }
    if (lastErr) {
      fallbackNote = lastErr instanceof Error ? lastErr.message : String(lastErr)
    }
  }

  // Tier 3: Offline Windows Speech fallback
  if (process.platform === 'win32' && wavBuf) {
    const res = await transcribeWithWindowsSpeech(wavBuf, language)
    return fallbackNote ? { ...res, fallbackNote } : res
  }

  throw new Error(
    'No local speech engine available on this platform. Configure a Whisper endpoint, a multimodal audio model (e.g. Gemini Flash), or local whisper.cpp in Settings -> System.',
  )
}
