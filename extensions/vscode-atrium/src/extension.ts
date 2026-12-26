import { createHash } from 'node:crypto'
import * as vscode from 'vscode'
import {
  AtriumCompanionClient,
  type CompanionDiagnosticPayload,
} from './client.ts'

/** Computes a deterministic hash across all workspace diagnostics so changes beyond index 0 always trigger sync. */
export function computeDiagnosticsHash(diagnostics: readonly CompanionDiagnosticPayload[]): string {
  if (diagnostics.length === 0) return ''
  const hash = createHash('sha256')
  for (const d of diagnostics) {
    hash.update(
      `${d.file}\0${d.line}:${d.column}-${d.endLine ?? ''}:${d.endColumn ?? ''}\0${d.severity}\0${d.code ?? ''}\0${d.source ?? ''}\0${d.message}\n`,
    )
  }
  return hash.digest('hex')
}

let client: AtriumCompanionClient | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let editorTimer: ReturnType<typeof setTimeout> | null = null
let diagTimer: ReturnType<typeof setTimeout> | null = null

function mapSeverity(sev: number): CompanionDiagnosticPayload['severity'] {
  // vscode.DiagnosticSeverity: 0 = Error, 1 = Warning, 2 = Information, 3 = Hint
  if (sev === 0) return 'error'
  if (sev === 1) return 'warning'
  if (sev === 2) return 'info'
  return 'hint'
}

function extractDiagCode(code: vscode.Diagnostic['code']): string | undefined {
  if (code === undefined || code === null) return undefined
  if (typeof code === 'string' || typeof code === 'number') return String(code)
  if (typeof code === 'object' && 'value' in code) return String(code.value)
  return undefined
}

function collectOpenTabs(): string[] {
  const seen = new Set<string>()
  const groups = vscode.window.tabGroups?.all ?? []
  for (const group of groups) {
    for (const tab of group.tabs) {
      const inp = tab.input as { uri?: vscode.Uri } | undefined
      if (inp?.uri?.scheme === 'file' && inp.uri.fsPath) {
        seen.add(inp.uri.fsPath)
      }
    }
  }
  return [...seen].slice(0, 40)
}

function collectWorkspaceDiagnostics(limit = 150): CompanionDiagnosticPayload[] {
  const raw = vscode.languages.getDiagnostics() as [vscode.Uri, vscode.Diagnostic[]][]
  const out: CompanionDiagnosticPayload[] = []
  for (const [uri, diags] of raw) {
    if (uri.scheme !== 'file' || !uri.fsPath || diags.length === 0) continue
    for (const d of diags) {
      // Only sync errors & warnings to keep payloads tiny and fast
      if (d.severity > 1) continue
      out.push({
        file: uri.fsPath,
        line: d.range.start.line + 1,
        column: d.range.start.character + 1,
        endLine: d.range.end.line + 1,
        endColumn: d.range.end.character + 1,
        severity: mapSeverity(d.severity),
        message: d.message,
        source: d.source,
        code: extractDiagCode(d.code),
      })
      if (out.length >= limit) return out
    }
  }
  return out
}

function detectIdeLabel(): string {
  const app = vscode.env.appName || 'VS Code'
  if (/antigravity/i.test(app)) return 'Antigravity'
  if (/cursor/i.test(app)) return 'Cursor'
  if (/kiro/i.test(app)) return 'Kiro'
  if (/windsurf/i.test(app)) return 'Windsurf'
  if (/trae/i.test(app)) return 'Trae'
  if (/insiders/i.test(app)) return 'VS Code Insiders'
  return 'VS Code'
}

export function activate(context: vscode.ExtensionContext): void {
  const bridge = new AtriumCompanionClient()
  client = bridge

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 98)
  statusItem.command = 'atrium.openOrFocus'
  statusItem.text = '$(circle-outline) Atrium'
  statusItem.tooltip = 'Click to summon Atrium Desktop (Alt+Shift+A)'
  statusItem.show()
  context.subscriptions.push(statusItem)

  const ideName = detectIdeLabel()

  // Cache expensive workspace-wide diagnostics separately from fast cursor/selection changes!
  let cachedDiagnostics: CompanionDiagnosticPayload[] = collectWorkspaceDiagnostics()
  let cachedTabs: string[] = collectOpenTabs()
  let lastSentSignature = ''
  let lastSentAt = 0
  let syncInFlight = false
  let pendingResync = false

  const runSync = async (forceHeartbeat = false) => {
    if (syncInFlight) {
      pendingResync = true
      return
    }
    const cfg = vscode.workspace.getConfiguration('atrium')
    if (!cfg.get<boolean>('autoSync', true)) {
      statusItem.text = '$(circle-slash) Atrium (Paused)'
      return
    }

    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)
    const editor = vscode.window.activeTextEditor
    const activeFile = editor?.document.uri.scheme === 'file' ? editor.document.uri.fsPath : undefined
    const hasSelection = Boolean(editor && activeFile && !editor.selection.isEmpty)
    const selection =
      hasSelection && editor && activeFile
        ? {
            file: activeFile,
            startLine: editor.selection.start.line + 1,
            startColumn: editor.selection.start.character + 1,
            endLine: editor.selection.end.line + 1,
            endColumn: editor.selection.end.character + 1,
            text: editor.document.getText(editor.selection).slice(0, 16_000),
          }
        : undefined

    // Note: intentionally omit per-character cursor column from signature when there is no selection
    // so simple arrow-key movement inside the same file doesn't spam IPC updates!
    const sig = JSON.stringify({
      f: folders,
      a: activeFile ?? '',
      s: selection ? `${selection.startLine}:${selection.startColumn}-${selection.endLine}:${selection.endColumn}:${selection.text.length}` : '',
      d: cachedDiagnostics.length,
      dHash: computeDiagnosticsHash(cachedDiagnostics),
    })

    if (!forceHeartbeat && sig === lastSentSignature && Date.now() - lastSentAt < 20_000) {
      return
    }

    syncInFlight = true
    try {
      const cursor = editor
        ? {
            line: editor.selection.active.line + 1,
            column: editor.selection.active.character + 1,
          }
        : undefined

      const ok = await bridge.sync({
        ideName,
        ideVersion: vscode.version,
        workspaceFolders: folders,
        activeFile,
        languageId: editor?.document.languageId,
        cursor,
        selection,
        openTabs: cachedTabs,
        diagnostics: cachedDiagnostics,
      })

      if (ok) {
        lastSentSignature = sig
        lastSentAt = Date.now()
      } else {
        lastSentSignature = ''
      }

      statusItem.text = ok ? '$(sparkle) Atrium' : '$(circle-outline) Atrium'
      statusItem.tooltip = ok
        ? `Connected to Atrium Desktop (${ideName}) — Click to focus Atrium`
        : 'Atrium Desktop offline — Launch Atrium to connect automatically'
    } finally {
      syncInFlight = false
      if (pendingResync) {
        pendingResync = false
        scheduleEditorSync(180)
      }
    }
  }

  const scheduleEditorSync = (delayMs = 200) => {
    if (editorTimer) clearTimeout(editorTimer)
    editorTimer = setTimeout(() => {
      editorTimer = null
      void runSync(false)
    }, delayMs)
  }

  const scheduleDiagnosticsSync = () => {
    if (diagTimer) clearTimeout(diagTimer)
    diagTimer = setTimeout(() => {
      diagTimer = null
      cachedDiagnostics = collectWorkspaceDiagnostics()
      void runSync(false)
    }, 450)
  }

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => {
      cachedTabs = collectOpenTabs()
      scheduleEditorSync(120)
    }),
    vscode.window.onDidChangeTextEditorSelection((ev) => {
      // Fast sync when user highlights a range; gentle debounce when clearing selection
      const delay = ev.textEditor.selection.isEmpty ? 320 : 180
      scheduleEditorSync(delay)
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      cachedTabs = collectOpenTabs()
      cachedDiagnostics = collectWorkspaceDiagnostics()
      scheduleEditorSync(150)
    }),
    vscode.languages.onDidChangeDiagnostics(() => {
      scheduleDiagnosticsSync()
    }),
  )

  const currentWorkspacePath = (): string | undefined => {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('atrium.openOrFocus', async () => {
      try {
        await bridge.sendAction({
          ideName,
          action: 'focus_atrium',
          workspace: currentWorkspacePath(),
        })
      } catch (err) {
        void vscode.window.showWarningMessage(err instanceof Error ? err.message : String(err))
      }
    }),
    vscode.commands.registerCommand('atrium.newChat', async () => {
      try {
        await bridge.sendAction({
          ideName,
          action: 'new_chat',
          workspace: currentWorkspacePath(),
        })
      } catch (err) {
        void vscode.window.showWarningMessage(err instanceof Error ? err.message : String(err))
      }
    }),
    vscode.commands.registerCommand('atrium.sendSelection', async () => {
      const editor = vscode.window.activeTextEditor
      if (!editor) return
      const sel = editor.selection
      const text = sel.isEmpty ? '' : editor.document.getText(sel)
      try {
        await bridge.sendAction({
          ideName,
          action: 'send_selection',
          workspace: currentWorkspacePath(),
          file: editor.document.uri.fsPath,
          languageId: editor.document.languageId,
          startLine: sel.start.line + 1,
          endLine: sel.end.line + 1,
          selectionText: text,
          autoSend: false,
        })
      } catch (err) {
        void vscode.window.showWarningMessage(err instanceof Error ? err.message : String(err))
      }
    }),
    vscode.commands.registerCommand('atrium.explainSelection', async () => {
      const editor = vscode.window.activeTextEditor
      if (!editor || editor.selection.isEmpty) {
        void vscode.window.showInformationMessage('Select a code block first to explain it in Atrium.')
        return
      }
      const autoSend = vscode.workspace.getConfiguration('atrium').get<boolean>('autoSendQuickActions', true)
      const sel = editor.selection
      try {
        await bridge.sendAction({
          ideName,
          action: 'explain_selection',
          workspace: currentWorkspacePath(),
          file: editor.document.uri.fsPath,
          languageId: editor.document.languageId,
          startLine: sel.start.line + 1,
          endLine: sel.end.line + 1,
          selectionText: editor.document.getText(sel),
          autoSend,
        })
      } catch (err) {
        void vscode.window.showWarningMessage(err instanceof Error ? err.message : String(err))
      }
    }),
    vscode.commands.registerCommand('atrium.fixDiagnostics', async () => {
      const editor = vscode.window.activeTextEditor
      if (!editor) return
      const fileDiags = (vscode.languages.getDiagnostics(editor.document.uri) as vscode.Diagnostic[])
        .filter((d) => d.severity <= 1)
        .map((d) => ({
          file: editor.document.uri.fsPath,
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          endLine: d.range.end.line + 1,
          endColumn: d.range.end.character + 1,
          severity: mapSeverity(d.severity),
          message: d.message,
          source: d.source,
          code: extractDiagCode(d.code),
        }))
      if (fileDiags.length === 0) {
        void vscode.window.showInformationMessage('No LSP errors or warnings reported in the active file.')
        return
      }
      const autoSend = vscode.workspace.getConfiguration('atrium').get<boolean>('autoSendQuickActions', true)
      const sel = editor.selection
      try {
        await bridge.sendAction({
          ideName,
          action: 'fix_diagnostics',
          workspace: currentWorkspacePath(),
          file: editor.document.uri.fsPath,
          languageId: editor.document.languageId,
          startLine: sel.isEmpty ? undefined : sel.start.line + 1,
          endLine: sel.isEmpty ? undefined : sel.end.line + 1,
          selectionText: sel.isEmpty ? undefined : editor.document.getText(sel),
          diagnostics: fileDiags,
          autoSend,
        })
      } catch (err) {
        void vscode.window.showWarningMessage(err instanceof Error ? err.message : String(err))
      }
    }),
    vscode.commands.registerCommand('atrium.toggleAutoSync', async () => {
      const cfg = vscode.workspace.getConfiguration('atrium')
      const next = !cfg.get<boolean>('autoSync', true)
      await cfg.update('autoSync', next, true)
      void vscode.window.showInformationMessage(`Atrium live sync ${next ? 'enabled' : 'paused'}.`)
      lastSentSignature = ''
      void runSync(true)
    }),
  )

  void runSync(true)
  heartbeatTimer = setInterval(() => {
    void runSync(true)
  }, 25_000)
}

export async function deactivate(): Promise<void> {
  if (editorTimer) clearTimeout(editorTimer)
  if (diagTimer) clearTimeout(diagTimer)
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  editorTimer = null
  diagTimer = null
  heartbeatTimer = null
  if (client) {
    await client.disconnect()
    client = null
  }
}
