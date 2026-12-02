# Atrium Companion for VS Code & Cursor

Lightweight companion extension that connects **VS Code**, **Cursor**, and **Windsurf** to **Atrium Desktop** automatically via `~/.atrium/ide-bridge.json`.

## Features

- **Live Context Sync**: Streams active file, cursor position, selected code range, and open tabs to Atrium Desktop.
- **Real-Time LSP Diagnostics**: Exposes language server errors & warnings (`ts`, `eslint`, `pyright`, `rust-analyzer`, etc.) to Atrium's `get_ide_diagnostics` tool so agents can verify and fix errors without slow full-repo builds.
- **Keyboard Shortcuts**:
  - `Alt+Shift+A` (`Cmd+Shift+A` on macOS): Summon / Focus Atrium Desktop
  - `Ctrl+Shift+L` (`Cmd+Shift+L` on macOS): Send active selection & file range to Atrium Composer
  - `Ctrl+Shift+;` (`Cmd+Shift+;` on macOS): Fix active file LSP diagnostics in Atrium
