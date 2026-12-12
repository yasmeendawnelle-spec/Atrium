// Lightweight fuzzy file-path matcher shared by Desktop Composer and CLI REPL.
// Prioritizes exact basename prefixes, basename substrings, full-path substrings,
// and finally ordered subsequence matches (e.g. `chatv` -> `src/views/ChatView.tsx`).

export function scoreFuzzyPath(filePath: string, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return 1
  const lower = filePath.toLowerCase()
  const slashIdx = Math.max(lower.lastIndexOf('/'), lower.lastIndexOf('\\'))
  const base = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower

  if (base === q) return 1000
  if (base.startsWith(q)) return 850 - Math.min(200, base.length - q.length)
  const baseSub = base.indexOf(q)
  if (baseSub >= 0) return 700 - Math.min(200, baseSub * 4 + (base.length - q.length))
  const pathSub = lower.indexOf(q)
  if (pathSub >= 0) return 500 - Math.min(200, pathSub + (lower.length - q.length) * 0.5)

  // Subsequence match on basename first, then full path.
  const subseq = (hay: string, bonus: number): number => {
    let qi = 0
    let streak = 0
    let score = bonus
    for (let i = 0; i < hay.length && qi < q.length; i++) {
      if (hay[i] === q[qi]) {
        qi++
        streak++
        const atBoundary = i === 0 || hay[i - 1] === '/' || hay[i - 1] === '_' || hay[i - 1] === '-' || hay[i - 1] === '.'
        score += streak * 6 + (atBoundary ? 10 : 0)
      } else {
        streak = 0
      }
    }
    if (qi < q.length) return 0
    return Math.max(1, score - Math.min(120, hay.length * 0.4))
  }

  return subseq(base, 260) || subseq(lower, 120)
}

export function rankFuzzyPaths(files: readonly string[], query: string, limit = 12): string[] {
  const q = query.trim()
  if (!q) return files.slice(0, limit)
  const scored: Array<{ file: string; score: number }> = []
  for (const file of files) {
    const score = scoreFuzzyPath(file, q)
    if (score > 0) scored.push({ file, score })
  }
  scored.sort((a, b) => b.score - a.score || a.file.length - b.file.length || a.file.localeCompare(b.file))
  return scored.slice(0, limit).map((s) => s.file)
}
