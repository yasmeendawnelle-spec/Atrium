// Read-only Agent tool exposing live VS Code / Cursor editor selection, open tabs,
// and LSP diagnostics (compiler/type/linter errors & warnings) to the Atrium AgentLoop.
import type { IdeBridgeManager } from '../ideBridge.ts'
import type { ToolDef } from '../providers/types.ts'

export const GET_IDE_DIAGNOSTICS_TOOL: ToolDef = {
  name: 'get_ide_diagnostics',
  description:
    'Read live LSP diagnostics (TypeScript, ESLint, Python, Rust, etc. errors and warnings), active file, and current editor selection from a connected VS Code or Cursor companion window.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Optional file path or filename substring filter.',
      },
      severity: {
        type: 'string',
        enum: ['all', 'error', 'warning'],
        description: 'Filter diagnostics by minimum severity (default: "all").',
      },
    },
  },
}

export function runIdeDiagnosticsTool(
  ideBridge: IdeBridgeManager | undefined,
  workspace: string | undefined,
  input: Record<string, unknown>,
): { output: string; isError: boolean } {
  if (!ideBridge) {
    return {
      output: 'IDE bridge is unavailable in headless CLI mode without a connected companion session.',
      isError: false,
    }
  }
  const status = ideBridge.getStatus()
  if (status.clients.length === 0) {
    return {
      output:
        'No VS Code or Cursor companion window is currently connected. Use `run_command` (e.g. typecheck/linter) to check diagnostics directly.',
      isError: false,
    }
  }

  const client = ideBridge.clientForWorkspace(workspace) ?? status.clients[0]!
  const pathFilter = typeof input.path === 'string' ? input.path.trim().replace(/\\/g, '/').toLowerCase() : ''
  const sevFilter = typeof input.severity === 'string' ? input.severity : 'all'

  const filtered = client.diagnostics.filter((d) => {
    if (pathFilter && !d.file.replace(/\\/g, '/').toLowerCase().includes(pathFilter)) return false
    if (sevFilter === 'error') return d.severity === 'error'
    if (sevFilter === 'warning') return d.severity === 'error' || d.severity === 'warning'
    return true
  })

  const lines: string[] = [
    `Connected IDE: ${client.ideName}${client.ideVersion ? ` (${client.ideVersion})` : ''}`,
    `Workspace(s): ${client.workspaceFolders.join(', ') || '(none)'}`,
  ]
  if (client.activeFile) {
    lines.push(
      `Active editor: ${client.activeFile}${client.cursor ? ` (L${client.cursor.line}:${client.cursor.column})` : ''}`,
    )
  }
  if (client.selection && client.selection.text.trim()) {
    lines.push(
      `Active selection (${client.selection.file}:L${client.selection.startLine}-L${client.selection.endLine}):`,
      '```',
      client.selection.text.trim().slice(0, 4000),
      '```',
    )
  }
  if (filtered.length === 0) {
    lines.push(
      pathFilter
        ? `Diagnostics matching "${pathFilter}": 0 issues.`
        : 'Diagnostics: 0 errors or warnings reported by IDE language servers.',
    )
  } else {
    lines.push(`Diagnostics (${filtered.length} item(s)):`)
    for (const d of filtered.slice(0, 100)) {
      lines.push(
        `- [${d.severity.toUpperCase()}] ${d.file}:${d.line}:${d.column}${d.source ? ` (${d.source}${d.code ? ` ${d.code}` : ''})` : ''}: ${d.message}`,
      )
    }
    if (filtered.length > 100) {
      lines.push(`... (${filtered.length - 100} more diagnostic(s) omitted)`)
    }
  }
  return { output: lines.join('\n'), isError: false }
}
