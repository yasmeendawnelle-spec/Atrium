// Persistent CLI REPL prompt history stored safely under Atrium's data directory.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const MAX_CLI_HISTORY = 200
const MAX_ENTRY_LENGTH = 8_000

// `/plugin unlock <id> <password>` keeps the command but drops the password.
const PLUGIN_UNLOCK_RE = /^(\s*\/plugins?\s+unlock\s+\S+)\s+\S.*$/is
// `--password x`, `--api-key=x`, `--token "x y"` and similar flags keep the flag, not the value.
const SECRET_FLAG_RE = /(--(?:password|passwd|pass|api-?key|key|token|remote-token|secret)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi
// Well-known API key and token shapes pasted anywhere in the line (for example in a `!` shell command).
const SECRET_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g

/** Removes passwords, API keys and tokens from a history line; everything else stays as typed. */
export function redactHistoryEntry(entry: string): string {
  return entry
    .replace(PLUGIN_UNLOCK_RE, '$1')
    .replace(SECRET_FLAG_RE, '$1***')
    .replace(SECRET_TOKEN_RE, '***')
}

export function cliHistoryPath(dataDir: string): string {
  return join(dataDir, 'cli-history.json')
}

export async function loadCliHistory(dataDir: string): Promise<string[]> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(cliHistoryPath(dataDir), 'utf8')) as unknown
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: string[] = []
  let scrubbed = false
  for (const item of parsed) {
    if (typeof item === 'string' && item.trim() && item.length <= MAX_ENTRY_LENGTH) {
      const clean = redactHistoryEntry(item)
      if (clean !== item) scrubbed = true
      out.push(clean)
      if (out.length >= MAX_CLI_HISTORY) break
    }
  }
  // Older versions saved lines verbatim; rewrite the file once so no secret stays on disk.
  if (scrubbed) await saveCliHistory(dataDir, out)
  return out
}

export async function saveCliHistory(dataDir: string, entries: readonly string[]): Promise<void> {
  const file = cliHistoryPath(dataDir)
  const clean = entries
    .filter((x) => typeof x === 'string' && x.trim().length > 0)
    .map((x) => redactHistoryEntry(x.slice(0, MAX_ENTRY_LENGTH)))
    .slice(0, MAX_CLI_HISTORY)
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(clean, null, 2)}\n`, 'utf8')
  } catch {
    /* ignore non-critical history write errors */
  }
}
