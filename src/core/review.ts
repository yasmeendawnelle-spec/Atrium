// Built-in AI Code Review engine for uncommitted working-tree changes and branch diffs.
import { resolveConversationTarget } from '../shared/orchestrator.ts'
import type {
  CodeReviewFinding,
  CodeReviewResult,
  FileChangeEntry,
  ProviderConfig,
  ReviewScope,
  ReviewSeverity,
} from '../shared/types.ts'
import type { ChatStore } from './chats.ts'
import { chat, endpointFor } from './providers/index.ts'
import type { SettingsStore } from './settings.ts'
import { newId } from './store.ts'
import type { CheckpointStore } from './tools/changes.ts'
import { getGitBranchChanges, getGitChanges, getGitRepoStatus } from './tools/git.ts'

const MAX_TOTAL_DIFF_CHARS = 48_000
const MAX_FILE_DIFF_CHARS = 8_000

const SEVERITY_ORDER: Record<ReviewSeverity, number> = {
  critical: 0,
  warning: 1,
  suggestion: 2,
  nit: 3,
}

function normalizeSeverity(raw: unknown): ReviewSeverity {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (v === 'critical' || v === 'high' || v === 'blocker' || v === 'error' || v === 'p0' || v === 'p1') {
    return 'critical'
  }
  if (v === 'warning' || v === 'warn' || v === 'medium' || v === 'p2') {
    return 'warning'
  }
  if (v === 'nit' || v === 'nitpick' || v === 'minor' || v === 'trivial') {
    return 'nit'
  }
  return 'suggestion'
}

function normalizeVerdict(
  raw: unknown,
  findings: CodeReviewFinding[],
): CodeReviewResult['verdict'] {
  if (findings.some((f) => f.severity === 'critical')) return 'blocking'
  if (findings.some((f) => f.severity === 'warning')) return 'warning'
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (v === 'blocking' || v === 'changes_requested' || v === 'request_changes' || v === 'fail') return 'blocking'
  if (v === 'warning' || v === 'warn') return 'warning'
  if (findings.length > 0) return 'comment'
  if (v === 'comment') return 'comment'
  return 'clean'
}

/** Annotates unified diff lines with new-file line numbers (`L42 | +code`) so the model cites exact lines. */
export function annotateUnifiedDiffWithLineNumbers(diff: string, maxChars = MAX_FILE_DIFF_CHARS): string {
  if (!diff.trim()) return '(binary or empty diff)'
  const lines = diff.slice(0, maxChars * 2).split(/\r?\n/)
  const out: string[] = []
  let newLine = 0
  let inHunk = false
  let chars = 0

  for (const line of lines) {
    let formatted = line
    const hunkMatch = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line)
    if (hunkMatch) {
      newLine = Number(hunkMatch[1])
      inHunk = true
    } else if (inHunk) {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        formatted = `L${newLine} | ${line}`
        newLine++
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        formatted = `    | ${line}`
      } else if (line.startsWith(' ')) {
        formatted = `L${newLine} | ${line}`
        newLine++
      } else if (line.startsWith('diff --git ')) {
        inHunk = false
      }
    }
    if (chars + formatted.length + 1 > maxChars) {
      out.push('... (diff truncated for review budget)')
      break
    }
    out.push(formatted)
    chars += formatted.length + 1
  }
  return out.join('\n')
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced?.[1]?.trim() ?? trimmed
  try {
    const parsed = JSON.parse(candidate) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    /* try locating outermost {...} */
  }
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return null
    }
  }
  return null
}

/** Parses structured JSON (or fallback prose) returned by the AI Code Review prompt. */
export function parseCodeReviewResponse(rawText: string): {
  summary: string
  verdict: CodeReviewResult['verdict']
  findings: CodeReviewFinding[]
} {
  const obj = extractJsonObject(rawText)
  if (!obj) {
    const cleanText = rawText.trim()
    return {
      summary: cleanText.slice(0, 600) || 'Review completed with no structured findings.',
      verdict: 'clean',
      findings: [],
    }
  }

  const rawFindings = Array.isArray(obj.findings) ? obj.findings : []
  const findings: CodeReviewFinding[] = []

  for (const item of rawFindings) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const path = typeof rec.path === 'string' ? rec.path.trim().replace(/^\/+/, '').replace(/\\/g, '/') : ''
    const title = typeof rec.title === 'string' ? rec.title.trim() : ''
    const body = typeof rec.body === 'string' ? rec.body.trim() : typeof rec.description === 'string' ? rec.description.trim() : ''
    if (!path || (!title && !body)) continue

    const lineNum = typeof rec.line === 'number' && Number.isFinite(rec.line) && rec.line >= 1 ? Math.round(rec.line) : undefined
    const endLineNum =
      typeof rec.endLine === 'number' && Number.isFinite(rec.endLine) && rec.endLine >= (lineNum ?? 1)
        ? Math.round(rec.endLine)
        : undefined
    const suggestion = typeof rec.suggestion === 'string' && rec.suggestion.trim() ? rec.suggestion.trim() : undefined

    findings.push({
      id: newId('rev'),
      severity: normalizeSeverity(rec.severity),
      path,
      ...(lineNum !== undefined ? { line: lineNum } : {}),
      ...(endLineNum !== undefined ? { endLine: endLineNum } : {}),
      title: title || body.slice(0, 80),
      body: body || title,
      ...(suggestion ? { suggestion } : {}),
    })
  }

  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
  const summary =
    typeof obj.summary === 'string' && obj.summary.trim()
      ? obj.summary.trim()
      : findings.length === 0
        ? 'No bugs, regressions, or security risks detected in the reviewed changes.'
        : `Found ${findings.length} review item${findings.length === 1 ? '' : 's'} across the diff.`

  return {
    summary,
    verdict: normalizeVerdict(obj.verdict, findings),
    findings,
  }
}

/** Formats AI review findings into an actionable prompt for the coding agent to fix. */
export function formatReviewFindingsPrompt(result: CodeReviewResult, findingIds?: string[]): string {
  const selected =
    findingIds && findingIds.length > 0
      ? result.findings.filter((f) => findingIds.includes(f.id))
      : result.findings
  if (selected.length === 0) {
    return 'Please review the current workspace changes and verify there are no remaining issues.'
  }
  const lines: string[] = [
    `Please fix the following ${selected.length === 1 ? 'issue' : `${selected.length} issues`} identified by AI Code Review:`,
    '',
  ]
  for (let i = 0; i < selected.length; i++) {
    const f = selected[i]!
    const loc = f.line ? `${f.path}:L${f.line}${f.endLine && f.endLine > f.line ? `-L${f.endLine}` : ''}` : f.path
    lines.push(`${i + 1}. [${f.severity.toUpperCase()}] \`${loc}\` — **${f.title}**`)
    lines.push(`   ${f.body}`)
    if (f.suggestion) {
      lines.push(`   Suggested fix: ${f.suggestion}`)
    }
    lines.push('')
  }
  lines.push('Inspect the relevant files, apply minimal and clean fixes, and verify with typecheck/tests if applicable.')
  return lines.join('\n')
}

export interface RunAiCodeReviewOptions {
  settings: SettingsStore
  chats?: ChatStore
  checkpoints?: CheckpointStore
  workspace?: string
  conversationId?: string
  scope?: ReviewScope
  baseBranch?: string
  onBeforeModelCall?: (provider: ProviderConfig, model: string) => Promise<void>
  signal?: AbortSignal
}

const REVIEW_SYSTEM_PROMPT = `You are a Principal Engineer conducting a high-signal code review on a unified diff.
Focus strictly on actionable issues introduced or exposed by the diff:
- Correctness bugs, logic errors, race conditions, state desync, or unhandled edge cases
- Security vulnerabilities, injection flaws, path traversal, secret leaks, or broken auth/permissions
- Type safety hazards, resource/listener leaks, broken backward compatibility, or severe performance regressions

Rules:
- Do NOT invent speculative issues in unchanged code outside the diff, and skip trivial style formatting unless it hides a bug.
- Diff lines are prefixed with \`L<number> |\` indicating 1-based line numbers in the new file. Cite accurate \`line\` numbers when possible.
- Respond ONLY with a single valid JSON object matching this exact schema (no markdown prose outside JSON):
{
  "verdict": "clean" | "comment" | "warning" | "blocking",
  "summary": "Concise 1-3 sentence executive summary in the same language as the user's locale or English.",
  "findings": [
    {
      "severity": "critical" | "warning" | "suggestion" | "nit",
      "path": "relative/path/to/file.ts",
      "line": 42,
      "endLine": 45,
      "title": "Concise issue title",
      "body": "Clear explanation of why this is a bug/risk and when it triggers.",
      "suggestion": "Concrete fix recommendation"
    }
  ]
}`

/** Runs an automated AI Code Review over uncommitted changes or branch diff against base branch. */
export async function runAiCodeReview(opts: RunAiCodeReviewOptions): Promise<CodeReviewResult> {
  const scope: ReviewScope = opts.scope === 'branch' ? 'branch' : 'uncommitted'
  const conv = opts.conversationId && opts.chats ? await opts.chats.get(opts.conversationId) : null
  const ws = opts.workspace ?? conv?.workspace ?? opts.settings.get().workspace
  if (!ws) {
    throw new Error('No workspace folder is selected for AI Code Review.')
  }

  const providers = typeof opts.settings.listProviders === 'function' ? opts.settings.listProviders() : []
  const activeId = opts.settings.get().activeProviderId
  const resolved =
    resolveConversationTarget(providers, activeId, conv) ??
    (() => {
      const p = opts.settings.activeProvider()
      return p ? { provider: p, model: p.model } : undefined
    })()

  if (!resolved || !resolved.model) {
    throw new Error('No active model is configured. Open Settings > Models to choose one.')
  }

  const { provider, model } = resolved
  const gitStatus = await getGitRepoStatus(ws)
  let items: FileChangeEntry[] = []
  let baseRef: string | undefined
  let headRef: string | undefined

  if (scope === 'branch' && gitStatus.isRepo) {
    const branchChanges = await getGitBranchChanges(ws, opts.baseBranch ?? conv?.worktreeBaseBranch)
    if (branchChanges) {
      baseRef = branchChanges.baseRef
      headRef = branchChanges.headRef
      items = branchChanges.items
    }
  }

  if (scope === 'uncommitted' || (!items.length && !gitStatus.isRepo)) {
    const [gitItems, cpItems] = await Promise.all([
      gitStatus.isRepo ? getGitChanges(ws, conv?.worktreeBaseBranch) : Promise.resolve([]),
      opts.conversationId && opts.checkpoints
        ? opts.checkpoints.entries(opts.conversationId, ws)
        : Promise.resolve([]),
    ])
    const merged = new Map(gitItems.map((i) => [i.path, i]))
    for (const cp of cpItems) {
      if (!merged.has(cp.path)) merged.set(cp.path, cp)
    }
    items = [...merged.values()]
    if (gitStatus.branch) headRef = gitStatus.branch
  }

  if (items.length === 0) {
    return {
      scope,
      ...(baseRef ? { baseRef } : {}),
      ...(headRef ? { headRef } : {}),
      model,
      reviewedAt: Date.now(),
      durationMs: 0,
      filesReviewed: 0,
      summary:
        scope === 'branch'
          ? 'No branch changes detected relative to the base branch.'
          : 'Working tree is clean — there are no uncommitted changes to review.',
      verdict: 'clean',
      findings: [],
    }
  }

  // Build bounded diff payload across changed files.
  const sections: string[] = []
  let totalChars = 0
  let filesIncluded = 0
  for (const item of items) {
    const header = `### File: ${item.path} (${item.status}, +${item.additions}/-${item.deletions})`
    const body = annotateUnifiedDiffWithLineNumbers(item.diff, MAX_FILE_DIFF_CHARS)
    const block = `${header}\n\`\`\`diff\n${body}\n\`\`\``
    if (totalChars + block.length > MAX_TOTAL_DIFF_CHARS && filesIncluded > 0) {
      sections.push(`\n... (${items.length - filesIncluded} additional file(s) omitted due to diff token budget)`)
      break
    }
    sections.push(block)
    totalChars += block.length
    filesIncluded++
  }

  const locale = opts.settings.get().locale
  const langHint =
    locale === 'zh'
      ? 'Write `summary`, `title`, `body`, and `suggestion` in clear Simplified Chinese (keep code identifiers and file paths exact).'
      : 'Write `summary`, `title`, `body`, and `suggestion` in clear, concise English.'

  await opts.onBeforeModelCall?.(provider, model)
  const apiKey = await opts.settings.providerKey(provider.id)
  const endpoint = endpointFor(provider, apiKey, { model })
  const startedAt = performance.now()

  const res = await chat(
    provider.protocol,
    endpoint,
    {
      model,
      system: `${REVIEW_SYSTEM_PROMPT}\n${langHint}`,
      messages: [
        {
          role: 'user',
          text: [
            `Review scope: ${scope}${baseRef ? ` (${baseRef}...${headRef ?? 'HEAD'})` : ''}`,
            `Changed files (${items.length} total, ${filesIncluded} shown below):`,
            '',
            sections.join('\n\n'),
          ].join('\n'),
        },
      ],
      tools: [],
      maxTokens: 3_200,
      signal: opts.signal ?? AbortSignal.timeout(90_000),
    },
    { onText: () => undefined },
  )

  const durationMs = res.telemetry?.durationMs ?? Math.max(1, Math.round(performance.now() - startedAt))
  const parsed = parseCodeReviewResponse(res.text)

  return {
    scope,
    ...(baseRef ? { baseRef } : {}),
    ...(headRef ? { headRef } : {}),
    model,
    reviewedAt: Date.now(),
    durationMs,
    filesReviewed: filesIncluded,
    summary: parsed.summary,
    verdict: parsed.verdict,
    findings: parsed.findings,
  }
}
