import type { DiffReviewComment } from '../../../shared/types.ts'

export interface ParsedDiffLine {
  index: number
  kind: 'file' | 'hunk' | 'add' | 'del' | 'ctx'
  text: string
  oldLine?: number
  newLine?: number
  side?: 'old' | 'new'
  line?: number
  /** 0-based hunk index when `kind === 'hunk'`. */
  hunkIndex?: number
}

const HUNK_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/

/** Parses unified diff output and attaches 1-based old/new file line coordinates and 0-based hunk indices. */
export function parseUnifiedDiff(diff: string): ParsedDiffLine[] {
  const raw = diff.split('\n')
  const out: ParsedDiffLine[] = []
  let oldPtr = 0
  let newPtr = 0
  let hunkCount = 0

  for (let i = 0; i < raw.length; i++) {
    const text = raw[i] ?? ''
    if (text.startsWith('---') || text.startsWith('+++')) {
      out.push({ index: i, kind: 'file', text })
      continue
    }
    const hunk = HUNK_RE.exec(text)
    if (hunk) {
      oldPtr = Number(hunk[1])
      newPtr = Number(hunk[2])
      out.push({ index: i, kind: 'hunk', text, hunkIndex: hunkCount++ })
      continue
    }
    if (text.startsWith('+')) {
      const line = newPtr++
      out.push({ index: i, kind: 'add', text, newLine: line, side: 'new', line })
      continue
    }
    if (text.startsWith('-')) {
      const line = oldPtr++
      out.push({ index: i, kind: 'del', text, oldLine: line, side: 'old', line })
      continue
    }
    const oLine = oldPtr > 0 ? oldPtr++ : undefined
    const nLine = newPtr > 0 ? newPtr++ : undefined
    out.push({
      index: i,
      kind: 'ctx',
      text,
      oldLine: oLine,
      newLine: nLine,
      ...(nLine !== undefined ? { side: 'new' as const, line: nLine } : {}),
    })
  }
  return out
}

export interface SplitDiffRow {
  index: number
  kind: 'file' | 'hunk' | 'pair'
  headerText?: string
  hunkIndex?: number
  left?: ParsedDiffLine
  right?: ParsedDiffLine
}

/** Pairs unified diff entries into side-by-side Split view rows preserving line alignment. */
export function buildSplitDiffRows(parsed: ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = []
  let i = 0
  let rowIdx = 0
  while (i < parsed.length) {
    const cur = parsed[i]!
    if (cur.kind === 'file' || cur.kind === 'hunk') {
      rows.push({
        index: rowIdx++,
        kind: cur.kind,
        headerText: cur.text,
        ...(cur.hunkIndex !== undefined ? { hunkIndex: cur.hunkIndex } : {}),
      })
      i++
      continue
    }
    if (cur.kind === 'ctx') {
      rows.push({ index: rowIdx++, kind: 'pair', left: cur, right: cur })
      i++
      continue
    }
    const dels: ParsedDiffLine[] = []
    const adds: ParsedDiffLine[] = []
    while (i < parsed.length && (parsed[i]!.kind === 'del' || parsed[i]!.kind === 'add')) {
      if (parsed[i]!.kind === 'del') dels.push(parsed[i]!)
      else adds.push(parsed[i]!)
      i++
    }
    const maxLen = Math.max(dels.length, adds.length)
    for (let k = 0; k < maxLen; k++) {
      rows.push({
        index: rowIdx++,
        kind: 'pair',
        left: dels[k],
        right: adds[k],
      })
    }
  }
  return rows
}

/** Extracts a standalone unified diff patch for a 0-based hunk index inside a file diff. */
export function extractHunkPatch(fileDiff: string, hunkIndex: number, fallbackPath?: string): string | null {
  if (!fileDiff.trim() || hunkIndex < 0) return null
  // Split on LF only: in a file stored with CRLF the "\r" ends every content line, and
  // `git apply` rejects a hunk whose lines lost it. Only header lines get a stray "\r" removed.
  const lines = fileDiff.split('\n')
  const headers: string[] = []
  const hunks: string[][] = []
  let currentHunk: string[] | null = null

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '')
    if (line.startsWith('@@ ')) {
      currentHunk = [line]
      hunks.push(currentHunk)
      continue
    }
    if (currentHunk) {
      currentHunk.push(rawLine)
    } else if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('new file mode') ||
      line.startsWith('deleted file mode')
    ) {
      headers.push(line)
    }
  }

  const target = hunks[hunkIndex]
  if (!target || target.length === 0) return null
  while (target.length > 1 && target[target.length - 1] === '') {
    target.pop()
  }

  const hasMinus = headers.some((h) => h.startsWith('--- '))
  const hasPlus = headers.some((h) => h.startsWith('+++ '))
  const finalHeaders = [...headers]
  if (!hasMinus || !hasPlus) {
    const cleanRel = (fallbackPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
    if (!cleanRel) return null
    if (!hasMinus) finalHeaders.push(`--- a/${cleanRel}`)
    if (!hasPlus) finalHeaders.push(`+++ b/${cleanRel}`)
  }
  return `${finalHeaders.join('\n')}\n${target.join('\n')}\n`
}

/** Formats pending inline diff comments into an actionable prompt for the agent. */
export function formatReviewPrompt(header: string, comments: DiffReviewComment[]): string {
  const blocks = comments.map((c, idx) => {
    const loc = `${c.path}:${c.line}${c.side === 'old' ? ' (removed line)' : ''}`
    const snippet = c.snippet.trim()
    return [
      `${idx + 1}. \`${loc}\``,
      ...(snippet ? [`   Code: \`${snippet.slice(0, 140)}\``] : []),
      `   Review note: ${c.body.trim()}`,
    ].join('\n')
  })
  return `${header}\n\n${blocks.join('\n\n')}`
}
