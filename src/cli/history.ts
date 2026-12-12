// Persistent CLI REPL prompt history stored safely under Atrium's data directory.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const MAX_CLI_HISTORY = 200
const MAX_ENTRY_LENGTH = 8_000

export function cliHistoryPath(dataDir: string): string {
  return join(dataDir, 'cli-history.json')
}

export async function loadCliHistory(dataDir: string): Promise<string[]> {
  try {
    const raw = await readFile(cliHistoryPath(dataDir), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: string[] = []
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim() && item.length <= MAX_ENTRY_LENGTH) {
        out.push(item)
        if (out.length >= MAX_CLI_HISTORY) break
      }
    }
    return out
  } catch {
    return []
  }
}

export async function saveCliHistory(dataDir: string, entries: readonly string[]): Promise<void> {
  const file = cliHistoryPath(dataDir)
  const clean = entries
    .filter((x) => typeof x === 'string' && x.trim().length > 0)
    .map((x) => x.slice(0, MAX_ENTRY_LENGTH))
    .slice(0, MAX_CLI_HISTORY)
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(clean, null, 2)}\n`, 'utf8')
  } catch {
    /* ignore non-critical history write errors */
  }
}
