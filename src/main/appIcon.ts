// Centralized icon loader for all Atrium desktop windows, system tray, and OS notifications.
// Prefers real unpacked on-disk icon files (extraResources / dev build/) and falls back to
// reading PNG bytes via Buffer so Electron on Windows never falls back to the default atom icon.
import { nativeImage, type BrowserWindow, type NativeImage } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Must match `appId` in electron-builder.yml so Windows taskbar grouping and icon binding match shortcuts. */
export const ATRIUM_APP_USER_MODEL_ID = 'dev.atrium.desktop'

export interface IconCandidateOptions {
  platform?: NodeJS.Platform
  resourcesPath?: string
  mainDir?: string
  cwd?: string
  kind?: 'window' | 'tray'
}

/** Returns ordered candidate icon paths, preferring real on-disk `.ico` on Windows and `.png` elsewhere. */
export function resolveAppIconCandidates(opts: IconCandidateOptions = {}): string[] {
  const platform = opts.platform ?? process.platform
  const mainDir = opts.mainDir ?? __dirname
  const resourcesPath = opts.resourcesPath ?? (process as { resourcesPath?: string }).resourcesPath
  const cwd = opts.cwd ?? process.cwd()

  const names = platform === 'win32' ? ['icon.ico', 'icon.png'] : ['icon.png', 'icon.ico']
  const dirs: string[] = []
  if (resourcesPath) {
    dirs.push(resourcesPath)
    dirs.push(join(resourcesPath, 'app.asar.unpacked', 'build'))
    dirs.push(join(resourcesPath, 'build'))
  }
  dirs.push(join(mainDir, '../../build'))
  dirs.push(join(cwd, 'build'))

  const out: string[] = []
  const seen = new Set<string>()
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = join(dir, name)
      const key = platform === 'win32' ? candidate.toLowerCase() : candidate
      if (seen.has(key)) continue
      seen.add(key)
      out.push(candidate)
    }
  }
  return out
}

function isInsideAsar(p: string): boolean {
  return /(?:^|[\\/])[^\\/]+\.asar(?:[\\/]|$)/i.test(p)
}

function loadNativeImageFromCandidate(filePath: string): NativeImage | null {
  if (!existsSync(filePath)) return null
  const lower = filePath.toLowerCase()
  try {
    // On Windows, nativeImage.createFromPath on a real (non-ASAR) .ico file preserves all
    // embedded multi-DPI frames (16, 24, 32, 48, 64, 128, 256) for crisp taskbar & tray rendering.
    if (lower.endsWith('.ico')) {
      if (isInsideAsar(filePath)) return null
      const img = nativeImage.createFromPath(filePath)
      return img.isEmpty() ? null : img
    }
    // For PNG, reading raw bytes via fs.readFileSync works identically for both real disk paths and ASAR.
    const buf = readFileSync(filePath)
    if (buf.byteLength === 0) return null
    const img = nativeImage.createFromBuffer(buf)
    return img.isEmpty() ? null : img
  } catch {
    return null
  }
}

let cachedWindowIcon: NativeImage | null | undefined
let cachedTrayIcon: NativeImage | null | undefined

export function loadAppWindowIcon(): NativeImage | undefined {
  if (cachedWindowIcon !== undefined) return cachedWindowIcon ?? undefined
  for (const candidate of resolveAppIconCandidates({ kind: 'window' })) {
    const img = loadNativeImageFromCandidate(candidate)
    if (img) {
      cachedWindowIcon = img
      return img
    }
  }
  cachedWindowIcon = null
  return undefined
}

export function loadAppTrayIcon(): NativeImage {
  if (cachedTrayIcon) return cachedTrayIcon
  if (process.platform === 'win32') {
    for (const candidate of resolveAppIconCandidates({ kind: 'tray' })) {
      const img = loadNativeImageFromCandidate(candidate)
      if (!img) continue
      const finalImg = candidate.toLowerCase().endsWith('.ico')
        ? img
        : img.resize({ width: 32, height: 32, quality: 'best' })
      cachedTrayIcon = finalImg
      return finalImg
    }
  } else {
    const base = loadAppWindowIcon()
    if (base) {
      const size = process.platform === 'darwin' ? 18 : 24
      const resized = base.resize({ width: size, height: size, quality: 'best' })
      cachedTrayIcon = resized
      return resized
    }
  }
  return nativeImage.createEmpty()
}

export function applyAppWindowIcon(win: BrowserWindow): void {
  if (process.platform === 'darwin' || win.isDestroyed()) return
  const icon = loadAppWindowIcon()
  if (!icon) return
  try {
    win.setIcon(icon)
  } catch {
    /* ignore unsupported WM icon update */
  }
}
