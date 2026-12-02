declare module 'vscode' {
  export interface Disposable {
    dispose(): unknown
  }

  export interface Uri {
    readonly scheme: string
    readonly fsPath: string
    toString(): string
  }

  export interface Position {
    readonly line: number
    readonly character: number
  }

  export interface Range {
    readonly start: Position
    readonly end: Position
    readonly isEmpty: boolean
  }

  export interface Selection extends Range {
    readonly active: Position
    readonly anchor: Position
  }

  export interface TextDocument {
    readonly uri: Uri
    readonly fileName: string
    readonly languageId: string
    getText(range?: Range): string
  }

  export interface TextEditor {
    readonly document: TextDocument
    readonly selection: Selection
  }

  export interface WorkspaceFolder {
    readonly uri: Uri
    readonly name: string
  }

  export interface Diagnostic {
    readonly range: Range
    readonly message: string
    readonly severity: number
    readonly source?: string
    readonly code?: string | number | { value: string | number }
  }

  export interface StatusBarItem extends Disposable {
    text: string
    tooltip?: string
    command?: string
    show(): void
    hide(): void
  }

  export interface WorkspaceConfiguration {
    get<T>(section: string, defaultValue: T): T
    update(section: string, value: unknown, configurationTarget?: boolean): Thenable<void>
  }

  export interface ExtensionContext {
    readonly subscriptions: Disposable[]
  }

  export interface TabInputText {
    readonly uri: Uri
  }

  export interface Tab {
    readonly input?: unknown
  }

  export interface TabGroup {
    readonly tabs: readonly Tab[]
  }

  export const StatusBarAlignment: {
    readonly Left: 1
    readonly Right: 2
  }

  export const env: {
    readonly appName: string
  }

  export const version: string

  export const window: {
    readonly activeTextEditor: TextEditor | undefined
    readonly tabGroups?: { readonly all: readonly TabGroup[] }
    onDidChangeActiveTextEditor(listener: (e: TextEditor | undefined) => unknown): Disposable
    onDidChangeTextEditorSelection(listener: (e: { textEditor: TextEditor }) => unknown): Disposable
    createStatusBarItem(alignment?: number, priority?: number): StatusBarItem
    showInformationMessage(message: string): Thenable<string | undefined>
    showWarningMessage(message: string): Thenable<string | undefined>
  }

  export const workspace: {
    readonly workspaceFolders: readonly WorkspaceFolder[] | undefined
    onDidChangeWorkspaceFolders(listener: () => unknown): Disposable
    getConfiguration(section?: string): WorkspaceConfiguration
  }

  export const languages: {
    getDiagnostics(resource?: Uri): [Uri, Diagnostic[]][] | Diagnostic[]
    onDidChangeDiagnostics(listener: () => unknown): Disposable
  }

  export const commands: {
    registerCommand(command: string, callback: (...args: unknown[]) => unknown): Disposable
  }
}
