// "Launch at login" on Linux. Electron's app.setLoginItemSettings only works on Windows and macOS,
// so Linux gets a freedesktop.org XDG autostart entry (~/.config/autostart/atrium.desktop) instead.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const LINUX_AUTOSTART_FILE = 'atrium.desktop'

export function linuxAutostartDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config')
  return join(base, 'autostart')
}

/** The program to start: the .AppImage file itself (its mount point changes every run), else the binary. */
export function linuxLaunchPath(env: NodeJS.ProcessEnv = process.env, execPath: string = process.execPath): string {
  return env.APPIMAGE?.trim() || execPath
}

// Desktop Entry spec, "The Exec key": these characters force an argument to be quoted.
const RESERVED_EXEC_CHARS = /[\s"'\\><~|&;$*?#`()]/

/** Quotes one Exec argument as the Desktop Entry spec requires. */
export function quoteDesktopExecArg(arg: string): string {
  if (arg.length > 0 && !RESERVED_EXEC_CHARS.test(arg)) return arg
  return `"${arg.replace(/["`$\\]/g, (c) => `\\${c}`)}"`
}

/** The full autostart entry. `%` is a field code in Exec, and backslashes are escaped once more because Exec is a key-file string. */
export function buildLinuxAutostartEntry(execPath: string, args: readonly string[]): string {
  const exec = [execPath, ...args].map(quoteDesktopExecArg).join(' ').replace(/%/g, '%%').replace(/\\/g, '\\\\')
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Atrium',
    'Comment=Start Atrium when you sign in',
    `Exec=${exec}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n')
}

/** Writes or removes the autostart entry. */
export function applyLinuxAutostart(opts: {
  enabled: boolean
  execPath: string
  args: readonly string[]
  dir?: string
}): void {
  const dir = opts.dir ?? linuxAutostartDir()
  const file = join(dir, LINUX_AUTOSTART_FILE)
  if (!opts.enabled) {
    if (existsSync(file)) rmSync(file, { force: true })
    return
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, buildLinuxAutostartEntry(opts.execPath, opts.args), 'utf8')
}
