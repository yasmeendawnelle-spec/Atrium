// Lightweight .atriumignore parser and matcher (gitignore-compatible subset) for context hygiene.
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

export const ATRIUM_IGNORE_FILE = '.atriumignore'
const MAX_IGNORE_BYTES = 64_000

interface IgnoreRule {
  negated: boolean
  dirOnly: boolean
  regex: RegExp
}

export interface AtriumIgnore {
  filePath: string
  ruleCount: number
  isIgnored(relPath: string, isDir?: boolean): boolean
}

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch
}

function globToRegexBody(pattern: string): string {
  let out = ''
  let i = 0
  while (i < pattern.length) {
    if (pattern.startsWith('**/', i)) {
      out += '(?:.*/)?'
      i += 3
      continue
    }
    if (pattern.slice(i) === '/**') {
      out += '/.*'
      i += 3
      continue
    }
    if (pattern.startsWith('**', i)) {
      out += '.*'
      i += 2
      continue
    }
    const ch = pattern[i]!
    if (ch === '*') {
      out += '[^/]*'
    } else if (ch === '?') {
      out += '[^/]'
    } else {
      out += escapeRegexChar(ch)
    }
    i += 1
  }
  return out
}

function stripTrailingSpaces(line: string): string {
  let end = line.length
  while (end > 0 && line[end - 1] === ' ') {
    if (end >= 2 && line[end - 2] === '\\') {
      return `${line.slice(0, end - 2)} `
    }
    end -= 1
  }
  return line.slice(0, end)
}

function compileRule(rawLine: string): IgnoreRule | null {
  const line = stripTrailingSpaces(rawLine.replace(/\r$/, ''))
  if (!line || line.startsWith('#')) return null

  let negated = false
  let pat = line
  if (pat.startsWith('!')) {
    negated = true
    pat = pat.slice(1)
  } else if (pat.startsWith('\\#') || pat.startsWith('\\!')) {
    pat = pat.slice(1)
  }
  if (!pat) return null

  let dirOnly = false
  if (pat.endsWith('/')) {
    dirOnly = true
    pat = pat.replace(/\/+$/, '')
  }
  if (!pat) return null

  let anchored = false
  if (pat.startsWith('/')) {
    anchored = true
    pat = pat.slice(1)
  }
  if (!pat) return null
  if (pat.includes('/')) anchored = true

  const body = globToRegexBody(pat)
  const regex = new RegExp(anchored ? `^${body}$` : `(?:^|/)${body}$`)
  return { negated, dirOnly, regex }
}

/** Parses `.atriumignore` contents into a fast path matcher using gitignore rule precedence. */
export function parseAtriumIgnore(content: string, filePath = ATRIUM_IGNORE_FILE): AtriumIgnore {
  const rules: IgnoreRule[] = []
  for (const rawLine of content.split('\n')) {
    const rule = compileRule(rawLine)
    if (rule) rules.push(rule)
  }

  const evalSingle = (cleanPath: string, isDir: boolean): boolean => {
    let ignored = false
    for (const rule of rules) {
      if (rule.dirOnly && !isDir) continue
      if (rule.regex.test(cleanPath)) {
        ignored = !rule.negated
      }
    }
    return ignored
  }

  return {
    filePath,
    ruleCount: rules.length,
    isIgnored(relPath: string, isDir = false): boolean {
      if (rules.length === 0) return false
      const clean = relPath
        .replace(/\\/g, '/')
        .replace(/^\.\/+/, '')
        .replace(/^\/+/, '')
        .replace(/\/+$/, '')
      if (!clean || clean === '.') return false

      const parts = clean.split('/')
      let prefix = ''
      for (let i = 0; i < parts.length - 1; i++) {
        prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]!
        if (evalSingle(prefix, true)) return true
      }
      return evalSingle(clean, isDir)
    },
  }
}

/** Loads `<wsReal>/.atriumignore` if present and non-empty. Returns null when absent. */
export async function loadAtriumIgnore(wsReal: string): Promise<AtriumIgnore | null> {
  const filePath = join(wsReal, ATRIUM_IGNORE_FILE)
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size === 0 || info.size > MAX_IGNORE_BYTES) return null
    const raw = await readFile(filePath, 'utf8')
    const parsed = parseAtriumIgnore(raw, filePath)
    return parsed.ruleCount > 0 ? parsed : null
  } catch {
    return null
  }
}
