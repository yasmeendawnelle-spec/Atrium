// Smart tool-output truncation: preserves BOTH head and tail (where compiler/test errors live)
// and spills the complete raw output to a readable log file inside `<dataDir>/tool-outputs/`.
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const DEFAULT_OUTPUT_LIMIT = 30_000
const DEFAULT_HEAD_CHARS = 12_000
const DEFAULT_TAIL_CHARS = 14_500
const MAX_SPILL_FILES = 150
const MAX_SPILL_AGE_MS = 7 * 24 * 60 * 60 * 1000
const PRUNE_INTERVAL_MS = 5 * 60 * 1000

let lastPruneAt = 0

export function toolSpillDir(dataDir: string): string {
  return join(dataDir, 'tool-outputs')
}

function snapHeadToNewline(text: string, maxChars: number): string {
  const raw = text.slice(0, maxChars)
  const nl = raw.lastIndexOf('\n')
  if (nl > maxChars - 500 && nl > 0) return raw.slice(0, nl)
  return raw
}

function snapTailToNewline(text: string, maxChars: number): string {
  const raw = text.slice(-maxChars)
  const nl = raw.indexOf('\n')
  if (nl >= 0 && nl < 500 && nl < raw.length - 1) return raw.slice(nl + 1)
  return raw
}

async function pruneOldSpills(dir: string): Promise<void> {
  const now = Date.now()
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return
  lastPruneAt = now
  try {
    const names = await readdir(dir)
    const entries: Array<{ path: string; mtimeMs: number }> = []
    for (const name of names) {
      if (!name.endsWith('.log')) continue
      const full = join(dir, name)
      try {
        const st = await stat(full)
        if (!st.isFile()) continue
        if (now - st.mtimeMs > MAX_SPILL_AGE_MS) {
          await unlink(full).catch(() => undefined)
        } else {
          entries.push({ path: full, mtimeMs: st.mtimeMs })
        }
      } catch {
        /* ignore disappearing file */
      }
    }
    if (entries.length > MAX_SPILL_FILES) {
      entries.sort((a, b) => b.mtimeMs - a.mtimeMs)
      for (const stale of entries.slice(MAX_SPILL_FILES)) {
        await unlink(stale.path).catch(() => undefined)
      }
    }
  } catch {
    /* ignore cleanup errors */
  }
}

export async function truncateOrSpillOutput(
  output: string,
  opts?: {
    dataDir?: string
    callId?: string
    toolName?: string
    limit?: number
  },
): Promise<{ text: string; spilledPath?: string; truncated: boolean }> {
  const limit = opts?.limit ?? DEFAULT_OUTPUT_LIMIT
  if (output.length <= limit) {
    return { text: output, truncated: false }
  }

  const headBudget = Math.min(DEFAULT_HEAD_CHARS, Math.floor(limit * 0.42))
  const tailBudget = Math.min(DEFAULT_TAIL_CHARS, Math.floor(limit * 0.48))
  const head = snapHeadToNewline(output, headBudget)
  const tail = snapTailToNewline(output, tailBudget)
  const totalLines = output.split('\n').length
  const headLines = head.split('\n').length
  const tailLines = tail.split('\n').length
  const omittedChars = Math.max(0, output.length - head.length - tail.length)
  const omittedLines = Math.max(0, totalLines - headLines - tailLines)

  let spilledPath: string | undefined
  if (opts?.dataDir) {
    try {
      const dir = toolSpillDir(opts.dataDir)
      await mkdir(dir, { recursive: true })
      const safeTool = (opts.toolName ?? 'tool').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32)
      const safeCall = (opts.callId ?? 'out').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32)
      const fileName = `${safeTool}_${safeCall}_${Date.now().toString(36)}.log`
      const fullPath = join(dir, fileName)
      await writeFile(fullPath, output, 'utf8')
      spilledPath = fullPath
      void pruneOldSpills(dir)
    } catch {
      spilledPath = undefined
    }
  }

  const marker = spilledPath
    ? `\n\n… [Atrium truncated ${omittedChars.toLocaleString()} chars (~${omittedLines.toLocaleString()} lines) of ${output.length.toLocaleString()} chars (${totalLines.toLocaleString()} lines). Full raw output saved to: ${spilledPath} — use \`read_file\` with \`path: ${JSON.stringify(spilledPath)}\`, \`offset\`, and \`limit\` to inspect omitted lines.] …\n\n`
    : `\n\n… [Atrium truncated ${omittedChars.toLocaleString()} chars (~${omittedLines.toLocaleString()} lines) of ${output.length.toLocaleString()} chars (${totalLines.toLocaleString()} lines); showing head and tail.] …\n\n`

  return {
    text: `${head}${marker}${tail}`,
    ...(spilledPath ? { spilledPath } : {}),
    truncated: true,
  }
}
