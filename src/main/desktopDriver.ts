// Cross-platform OS desktop automation driver:
// - Windows: persistent DPI-aware C# SendInput + EnumWindows worker over PowerShell
// - macOS: CoreGraphics / ApplicationServices via `osascript -l JavaScript` (JXA)
// - Linux: X11 / XWayland automation via `xdotool` (and optional `wmctrl` for window states)
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import type { DesktopMouseAction, DesktopWindowInfo } from '../shared/types.ts'

const execFileAsync = promisify(execFile)

export interface VirtualKeySpec {
  vk: number
  extended: boolean
  name: string
}

export interface MacKeySpec {
  keyCode?: number
  modifier?: 'cmd' | 'ctrl' | 'alt' | 'shift'
  name: string
}

const MAC_LETTER_KEYCODES: Record<string, number> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9,
  b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, o: 31, u: 32,
  i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46,
}

const MAC_DIGIT_KEYCODES: Record<string, number> = {
  '0': 29, '1': 18, '2': 19, '3': 20, '4': 21,
  '5': 23, '6': 22, '7': 26, '8': 28, '9': 25,
}

const MAC_FUNCTION_KEYCODES: readonly number[] = [
  122, 120, 99, 118, 96, 97, 98, 100, 101, 109,
  103, 111, 105, 107, 113, 106, 64, 79, 80, 90,
]

const MAC_NAMED_KEYS: Record<string, { keyCode?: number; modifier?: 'cmd' | 'ctrl' | 'alt' | 'shift' }> = {
  cmd: { keyCode: 55, modifier: 'cmd' },
  command: { keyCode: 55, modifier: 'cmd' },
  meta: { keyCode: 55, modifier: 'cmd' },
  super: { keyCode: 55, modifier: 'cmd' },
  win: { keyCode: 55, modifier: 'cmd' },
  lwin: { keyCode: 55, modifier: 'cmd' },
  rwin: { keyCode: 54, modifier: 'cmd' },
  ctrl: { keyCode: 59, modifier: 'ctrl' },
  control: { keyCode: 59, modifier: 'ctrl' },
  lctrl: { keyCode: 59, modifier: 'ctrl' },
  rctrl: { keyCode: 62, modifier: 'ctrl' },
  alt: { keyCode: 58, modifier: 'alt' },
  option: { keyCode: 58, modifier: 'alt' },
  menu: { keyCode: 58, modifier: 'alt' },
  shift: { keyCode: 56, modifier: 'shift' },
  enter: { keyCode: 36 },
  return: { keyCode: 36 },
  tab: { keyCode: 48 },
  space: { keyCode: 49 },
  spacebar: { keyCode: 49 },
  esc: { keyCode: 53 },
  escape: { keyCode: 53 },
  backspace: { keyCode: 51 },
  bs: { keyCode: 51 },
  delete: { keyCode: 117 },
  del: { keyCode: 117 },
  insert: { keyCode: 114 },
  ins: { keyCode: 114 },
  home: { keyCode: 115 },
  end: { keyCode: 119 },
  pageup: { keyCode: 116 },
  pgup: { keyCode: 116 },
  prior: { keyCode: 116 },
  pagedown: { keyCode: 121 },
  pgdn: { keyCode: 121 },
  next: { keyCode: 121 },
  up: { keyCode: 126 },
  arrowup: { keyCode: 126 },
  down: { keyCode: 125 },
  arrowdown: { keyCode: 125 },
  left: { keyCode: 123 },
  arrowleft: { keyCode: 123 },
  right: { keyCode: 124 },
  arrowright: { keyCode: 124 },
  capslock: { keyCode: 57 },
  '-': { keyCode: 27 },
  minus: { keyCode: 27 },
  '=': { keyCode: 24 },
  equal: { keyCode: 24 },
  plus: { keyCode: 24 },
  '[': { keyCode: 33 },
  ']': { keyCode: 30 },
  '\\': { keyCode: 42 },
  ';': { keyCode: 41 },
  "'": { keyCode: 39 },
  ',': { keyCode: 43 },
  '.': { keyCode: 47 },
  '/': { keyCode: 44 },
  '`': { keyCode: 50 },
  backquote: { keyCode: 50 },
}

/** Maps a human-friendly key token to its macOS ANSI virtual keycode and/or modifier flag. */
export function resolveMacKeySpec(raw: string): MacKeySpec | null {
  const token = raw.trim()
  if (!token) return null
  const lower = token.toLowerCase()
  if (lower === ' ') return { keyCode: 49, name: 'space' }
  const named = MAC_NAMED_KEYS[lower]
  if (named) return { ...named, name: lower }
  const fMatch = /^f([1-9]|1[0-9]|20)$/.exec(lower)
  if (fMatch) {
    const code = MAC_FUNCTION_KEYCODES[Number(fMatch[1]) - 1]
    if (code !== undefined) return { keyCode: code, name: lower }
  }
  const letterCode = MAC_LETTER_KEYCODES[lower]
  if (letterCode !== undefined) return { keyCode: letterCode, name: lower }
  const digitCode = MAC_DIGIT_KEYCODES[lower]
  if (digitCode !== undefined) return { keyCode: digitCode, name: lower }
  return null
}

/** Resolves a key name or hotkey chord (e.g. `["cmd", "shift", "p"]`) for macOS. */
export function resolveMacKeyChord(keys: string[]): MacKeySpec[] {
  const out: MacKeySpec[] = []
  for (const raw of keys) {
    const parts = raw.includes('+') && raw.length > 1 ? raw.split('+') : [raw]
    for (const part of parts) {
      const spec = resolveMacKeySpec(part)
      if (!spec) throw new Error(`Unsupported macOS key "${part}".`)
      out.push(spec)
    }
  }
  if (out.length === 0) throw new Error('At least one key is required.')
  return out
}

const LINUX_KEYSYMS: Record<string, string> = {
  ctrl: 'Control_L',
  control: 'Control_L',
  lctrl: 'Control_L',
  rctrl: 'Control_R',
  alt: 'Alt_L',
  option: 'Alt_L',
  menu: 'Menu',
  shift: 'Shift_L',
  cmd: 'Super_L',
  command: 'Super_L',
  meta: 'Super_L',
  super: 'Super_L',
  win: 'Super_L',
  lwin: 'Super_L',
  rwin: 'Super_R',
  enter: 'Return',
  return: 'Return',
  tab: 'Tab',
  esc: 'Escape',
  escape: 'Escape',
  space: 'space',
  spacebar: 'space',
  backspace: 'BackSpace',
  bs: 'BackSpace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  ins: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'Prior',
  pgup: 'Prior',
  prior: 'Prior',
  pagedown: 'Next',
  pgdn: 'Next',
  next: 'Next',
  up: 'Up',
  arrowup: 'Up',
  down: 'Down',
  arrowdown: 'Down',
  left: 'Left',
  arrowleft: 'Left',
  right: 'Right',
  arrowright: 'Right',
  capslock: 'Caps_Lock',
  numlock: 'Num_Lock',
  scrolllock: 'Scroll_Lock',
  printscreen: 'Print',
  prtsc: 'Print',
  snapshot: 'Print',
  pause: 'Pause',
  '-': 'minus',
  minus: 'minus',
  '=': 'equal',
  equal: 'equal',
  plus: 'plus',
  '[': 'bracketleft',
  ']': 'bracketright',
  '\\': 'backslash',
  ';': 'semicolon',
  "'": 'apostrophe',
  ',': 'comma',
  '.': 'period',
  '/': 'slash',
  '`': 'grave',
  backquote: 'grave',
}

/** Maps a human-friendly key token to its X11 `xdotool` keysym string. */
export function resolveLinuxKeySym(raw: string): string | null {
  const token = raw.trim()
  if (!token) return null
  const lower = token.toLowerCase()
  if (lower === ' ') return 'space'
  const named = LINUX_KEYSYMS[lower]
  if (named) return named
  const fMatch = /^f([1-9]|1[0-9]|2[0-4])$/.exec(lower)
  if (fMatch) return `F${fMatch[1]}`
  if (/^[a-z0-9]$/.test(lower)) return lower
  return null
}

/** Resolves a key name or hotkey array (e.g. `["ctrl", "shift", "s"]`) to an xdotool combo string. */
export function resolveLinuxKeyCombo(keys: string[]): string {
  const out: string[] = []
  for (const raw of keys) {
    const parts = raw.includes('+') && raw.length > 1 ? raw.split('+') : [raw]
    for (const part of parts) {
      const sym = resolveLinuxKeySym(part)
      if (!sym) throw new Error(`Unsupported Linux keysym "${part}".`)
      out.push(sym)
    }
  }
  if (out.length === 0) throw new Error('At least one key is required.')
  return out.join('+')
}

const NAMED_VKS: Record<string, { vk: number; extended?: boolean }> = {
  ctrl: { vk: 0x11 },
  control: { vk: 0x11 },
  lctrl: { vk: 0x11 },
  rctrl: { vk: 0xa3, extended: true },
  alt: { vk: 0x12 },
  menu: { vk: 0x12 },
  option: { vk: 0x12 },
  shift: { vk: 0x10 },
  win: { vk: 0x5b, extended: true },
  lwin: { vk: 0x5b, extended: true },
  rwin: { vk: 0x5c, extended: true },
  meta: { vk: 0x5b, extended: true },
  super: { vk: 0x5b, extended: true },
  cmd: { vk: 0x5b, extended: true },
  command: { vk: 0x5b, extended: true },
  enter: { vk: 0x0d },
  return: { vk: 0x0d },
  tab: { vk: 0x09 },
  esc: { vk: 0x1b },
  escape: { vk: 0x1b },
  space: { vk: 0x20 },
  spacebar: { vk: 0x20 },
  backspace: { vk: 0x08 },
  bs: { vk: 0x08 },
  delete: { vk: 0x2e, extended: true },
  del: { vk: 0x2e, extended: true },
  insert: { vk: 0x2d, extended: true },
  ins: { vk: 0x2d, extended: true },
  home: { vk: 0x24, extended: true },
  end: { vk: 0x23, extended: true },
  pageup: { vk: 0x21, extended: true },
  pgup: { vk: 0x21, extended: true },
  prior: { vk: 0x21, extended: true },
  pagedown: { vk: 0x22, extended: true },
  pgdn: { vk: 0x22, extended: true },
  next: { vk: 0x22, extended: true },
  up: { vk: 0x26, extended: true },
  arrowup: { vk: 0x26, extended: true },
  down: { vk: 0x28, extended: true },
  arrowdown: { vk: 0x28, extended: true },
  left: { vk: 0x25, extended: true },
  arrowleft: { vk: 0x25, extended: true },
  right: { vk: 0x27, extended: true },
  arrowright: { vk: 0x27, extended: true },
  capslock: { vk: 0x14 },
  numlock: { vk: 0x90, extended: true },
  scrolllock: { vk: 0x91 },
  printscreen: { vk: 0x2c, extended: true },
  prtsc: { vk: 0x2c, extended: true },
  snapshot: { vk: 0x2c, extended: true },
  pause: { vk: 0x13 },
  '-': { vk: 0xbd },
  minus: { vk: 0xbd },
  '=': { vk: 0xbb },
  equal: { vk: 0xbb },
  plus: { vk: 0xbb },
  '[': { vk: 0xdb },
  ']': { vk: 0xdd },
  '\\': { vk: 0xdc },
  ';': { vk: 0xba },
  "'": { vk: 0xde },
  ',': { vk: 0xbc },
  '.': { vk: 0xbe },
  '/': { vk: 0xbf },
  '`': { vk: 0xc0 },
  backquote: { vk: 0xc0 },
}

/** Maps a human-friendly key token to its Win32 Virtual-Key code and extended-key flag. */
export function resolveVirtualKey(raw: string): VirtualKeySpec | null {
  const token = raw.trim()
  if (!token) return null
  const lower = token.toLowerCase()
  if (lower === ' ') return { vk: 0x20, extended: false, name: 'space' }
  const named = NAMED_VKS[lower]
  if (named) return { vk: named.vk, extended: Boolean(named.extended), name: lower }
  const fMatch = /^f([1-9]|1[0-9]|2[0-4])$/.exec(lower)
  if (fMatch) {
    return { vk: 0x6f + Number(fMatch[1]), extended: false, name: lower }
  }
  if (/^[a-z]$/.test(lower)) {
    return { vk: lower.toUpperCase().charCodeAt(0), extended: false, name: lower }
  }
  if (/^[0-9]$/.test(lower)) {
    return { vk: lower.charCodeAt(0), extended: false, name: lower }
  }
  return null
}

/** Resolves a key name or hotkey array (e.g. `["ctrl", "shift", "s"]`). */
export function resolveKeyChord(keys: string[]): VirtualKeySpec[] {
  const out: VirtualKeySpec[] = []
  for (const raw of keys) {
    const parts = raw.includes('+') && raw.length > 1 ? raw.split('+') : [raw]
    for (const part of parts) {
      const spec = resolveVirtualKey(part)
      if (!spec) throw new Error(`Unsupported key "${part}".`)
      out.push(spec)
    }
  }
  if (out.length === 0) throw new Error('At least one key is required.')
  return out
}

const PS_WORKER_SCRIPT = `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$cs = @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public class AtriumWinInfo {
  public string hwnd;
  public string title;
  public string processName;
  public int pid;
  public int x;
  public int y;
  public int width;
  public int height;
  public bool minimized;
  public bool maximized;
  public bool foreground;
}

public class AtriumElementInfo {
  public string role;
  public string name;
  public int x;
  public int y;
  public int width;
  public int height;
  public string windowTitle;
}

public static class AtriumDesktopHost {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT {
    public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT {
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT {
    public uint uMsg; public ushort wParamL; public ushort wParamH;
  }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT {
    public uint type;
    public InputUnion u;
  }

  const uint INPUT_MOUSE = 0;
  const uint INPUT_KEYBOARD = 1;
  const uint MOUSEEVENTF_MOVE = 0x0001;
  const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  const uint MOUSEEVENTF_LEFTUP = 0x0004;
  const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  const uint MOUSEEVENTF_WHEEL = 0x0800;
  const uint MOUSEEVENTF_HWHEEL = 0x01000;
  const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
  const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
  const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  const uint KEYEVENTF_KEYUP = 0x0002;
  const uint KEYEVENTF_UNICODE = 0x0004;

  const uint WM_SETCURSOR = 0x0020;
  const uint WM_MOUSEACTIVATE = 0x0021;
  const uint WM_NCHITTEST = 0x0084;
  const uint WM_SYSCOMMAND = 0x0112;
  const uint WM_NCLBUTTONDOWN = 0x00A1;
  const uint WM_NCLBUTTONUP = 0x00A2;
  const uint WM_MOUSEMOVE = 0x0200;
  const uint WM_LBUTTONDOWN = 0x0201;
  const uint WM_LBUTTONUP = 0x0202;
  const uint WM_LBUTTONDBLCLK = 0x0203;
  const uint WM_RBUTTONDOWN = 0x0204;
  const uint WM_RBUTTONUP = 0x0205;
  const uint WM_MBUTTONDOWN = 0x0207;
  const uint WM_MBUTTONUP = 0x0208;
  const uint WM_MOUSEWHEEL = 0x020A;
  const uint WM_MOUSEHWHEEL = 0x020E;

  const int MK_LBUTTON = 0x0001;
  const int MK_RBUTTON = 0x0002;
  const int MK_MBUTTON = 0x0010;

  const int HTTRANSPARENT = -1;
  const int HTNOWHERE = 0;
  const int HTCLIENT = 1;
  const int HTCAPTION = 2;
  const int HTMINBUTTON = 8;
  const int HTMAXBUTTON = 9;
  const int HTCLOSE = 20;
  const int SC_CLOSE = 0xF060;

  const int GWL_EXSTYLE = -20;
  const int WS_EX_TRANSPARENT = 0x00000020;
  const int WS_EX_TOOLWINDOW = 0x00000080;
  const int DWMWA_CLOAKED = 14;

  const uint CWP_SKIPINVISIBLE = 0x0001;
  const uint CWP_SKIPDISABLED = 0x0002;
  const uint CWP_SKIPTRANSPARENT = 0x0004;
  const uint GA_ROOT = 2;
  const uint SMTO_ABORTIFHUNG = 0x0002;
  const uint SWP_NOSIZE = 0x0001;
  const uint SWP_NOZORDER = 0x0004;
  const uint SWP_NOACTIVATE = 0x0010;
  const int GCL_STYLE = -26;
  const int CS_DBLCLKS = 0x0008;

  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT Point);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr hwndParent, POINT pt, uint uFlags);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
  [DllImport("user32.dll", SetLastError = true)] static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll", EntryPoint = "GetClassLong")] static extern uint GetClassLong32(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", EntryPoint = "GetClassLongPtr")] static extern IntPtr GetClassLongPtr64(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out int lpdwProcessId);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

  static bool dpiInitialized = false;

  public static void Init() {
    if (dpiInitialized) return;
    dpiInitialized = true;
    try {
      if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware();
    } catch {
      try { SetProcessDPIAware(); } catch { }
    }
  }

  static void DispatchInput(INPUT[] inp) {
    uint sent = SendInput((uint)inp.Length, inp, Marshal.SizeOf(typeof(INPUT)));
    if (sent == 0) {
      int err = Marshal.GetLastWin32Error();
      throw new InvalidOperationException("Windows blocked desktop input (SendInput Win32 error " + err + "). Elevated admin or locked-screen windows cannot be driven without matching privilege.");
    }
  }

  static IntPtr MakeLParam(int lo, int hi) {
    return new IntPtr(((hi & 0xFFFF) << 16) | (lo & 0xFFFF));
  }

  static IntPtr MakeWheelWParam(int delta, int keyFlags) {
    int hi = ((short)delta) & 0xFFFF;
    return new IntPtr((hi << 16) | (keyFlags & 0xFFFF));
  }

  static bool HasDoubleClickStyle(IntPtr hWnd) {
    try {
      long style = IntPtr.Size == 8
        ? GetClassLongPtr64(hWnd, GCL_STYLE).ToInt64()
        : (long)GetClassLong32(hWnd, GCL_STYLE);
      return (style & CS_DBLCLKS) != 0;
    } catch {
      return false;
    }
  }

  static string GetWindowTitleText(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return "";
    try {
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return "";
      StringBuilder sb = new StringBuilder(len + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      return sb.ToString().Trim();
    } catch {
      return "";
    }
  }

  static bool IsAtriumOverlayWindow(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return false;
    string title = GetWindowTitleText(hWnd);
    if (string.Equals(title, "Atrium Virtual Cursor", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(title, "Atrium HUD", StringComparison.OrdinalIgnoreCase)) {
      return true;
    }
    IntPtr root = GetAncestor(hWnd, GA_ROOT);
    if (root != IntPtr.Zero && root != hWnd) {
      string rootTitle = GetWindowTitleText(root);
      if (string.Equals(rootTitle, "Atrium Virtual Cursor", StringComparison.OrdinalIgnoreCase) ||
          string.Equals(rootTitle, "Atrium HUD", StringComparison.OrdinalIgnoreCase)) {
        return true;
      }
    }
    return false;
  }

  static bool IsClickableTopLevel(IntPtr hWnd) {
    if (!IsWindowVisible(hWnd) || IsIconic(hWnd) || !IsWindowEnabled(hWnd)) return false;
    int cloaked = 0;
    if (DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) return false;
    int exStyle = GetWindowLong(hWnd, GWL_EXSTYLE);
    if ((exStyle & WS_EX_TRANSPARENT) != 0) return false;
    if (IsAtriumOverlayWindow(hWnd)) return false;
    return true;
  }

  static IntPtr DescendChildWindow(IntPtr cur, POINT screenPt) {
    for (int depth = 0; depth < 16; depth++) {
      POINT clientPt = screenPt;
      if (!ScreenToClient(cur, ref clientPt)) break;
      IntPtr child = ChildWindowFromPointEx(cur, clientPt, CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT);
      if (child == IntPtr.Zero || child == cur) break;
      if (IsAtriumOverlayWindow(child)) break;
      cur = child;
    }
    return cur;
  }

  // Walk top-level windows in Z-order and explicitly skip Atrium virtual cursor/HUD and
  // click-through/cloaked overlays before descending into child HWNDs.
  static IntPtr ResolveTargetWindow(POINT screenPt) {
    IntPtr screenLParam = MakeLParam(screenPt.X, screenPt.Y);
    IntPtr matchedTop = IntPtr.Zero;
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (!IsClickableTopLevel(hWnd)) return true;
      RECT r;
      if (!GetWindowRect(hWnd, out r)) return true;
      if (screenPt.X < r.Left || screenPt.X >= r.Right || screenPt.Y < r.Top || screenPt.Y >= r.Bottom) return true;
      IntPtr hitRes;
      IntPtr hitOk = SendMessageTimeout(hWnd, WM_NCHITTEST, IntPtr.Zero, screenLParam, SMTO_ABORTIFHUNG, 60, out hitRes);
      if (hitOk != IntPtr.Zero) {
        int hit = hitRes.ToInt32();
        if (hit == HTTRANSPARENT || hit == HTNOWHERE) return true;
      }
      matchedTop = hWnd;
      return false;
    }, IntPtr.Zero);

    if (matchedTop != IntPtr.Zero) {
      return DescendChildWindow(matchedTop, screenPt);
    }

    IntPtr cur = WindowFromPoint(screenPt);
    if (cur == IntPtr.Zero || IsAtriumOverlayWindow(cur)) return IntPtr.Zero;
    return DescendChildWindow(cur, screenPt);
  }

  public static string[] ResolvePointInfo(int x, int y) {
    Init();
    POINT pt;
    pt.X = x;
    pt.Y = y;
    IntPtr target = ResolveTargetWindow(pt);
    if (target == IntPtr.Zero) return new string[] { "0", "" };
    IntPtr root = GetAncestor(target, GA_ROOT);
    if (root == IntPtr.Zero) root = target;
    return new string[] { target.ToInt64().ToString(), GetWindowTitleText(root) };
  }

  static bool TryInvokeUiaElement(AutomationElement cur) {
    if (cur == null) return false;
    ControlType ct = cur.Current.ControlType;
    if (ct == ControlType.Edit) {
      try { cur.SetFocus(); } catch { }
      return false; // Let PostMessage place the text caret at the exact clicked offset.
    }
    object pat;
    bool isButtonLike = ct == ControlType.Button || ct == ControlType.MenuItem || ct == ControlType.Hyperlink ||
                        ct == ControlType.SplitButton || ct == ControlType.ListItem || ct == ControlType.TreeItem ||
                        ct == ControlType.TabItem || ct == ControlType.DataItem;
    if (isButtonLike && cur.TryGetCurrentPattern(InvokePattern.Pattern, out pat)) {
      ((InvokePattern)pat).Invoke();
      return true;
    }
    if ((ct == ControlType.CheckBox || ct == ControlType.Button || ct == ControlType.MenuItem || ct == ControlType.RadioButton) &&
        cur.TryGetCurrentPattern(TogglePattern.Pattern, out pat)) {
      ((TogglePattern)pat).Toggle();
      return true;
    }
    if ((ct == ControlType.TabItem || ct == ControlType.RadioButton || ct == ControlType.ListItem || ct == ControlType.TreeItem || ct == ControlType.MenuItem) &&
        cur.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat)) {
      ((SelectionItemPattern)pat).Select();
      return true;
    }
    if ((ct == ControlType.ComboBox || ct == ControlType.SplitButton || ct == ControlType.MenuItem || ct == ControlType.TreeItem) &&
        cur.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat)) {
      ExpandCollapsePattern ec = (ExpandCollapsePattern)pat;
      if (ec.Current.ExpandCollapseState == ExpandCollapseState.Collapsed) ec.Expand();
      else if (ec.Current.ExpandCollapseState == ExpandCollapseState.Expanded) ec.Collapse();
      return true;
    }
    return false;
  }

  static AutomationElement FindInteractiveUiaInWindow(IntPtr targetTopHwnd, int x, int y) {
    if (targetTopHwnd == IntPtr.Zero) return null;
    AutomationElement root = AutomationElement.FromHandle(targetTopHwnd);
    if (root == null) return null;
    Condition interactiveCond = new OrCondition(
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Hyperlink),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.CheckBox),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.RadioButton),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TreeItem),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ComboBox),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.SplitButton),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.DataItem),
      new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit)
    );
    AutomationElementCollection all = root.FindAll(TreeScope.Descendants, interactiveCond);
    AutomationElement best = null;
    double bestArea = double.MaxValue;
    int maxScan = Math.Min(all.Count, 240);
    for (int i = 0; i < maxScan; i++) {
      AutomationElement item = all[i];
      if (item == null) continue;
      if (!item.Current.IsEnabled || item.Current.IsOffscreen) continue;
      System.Windows.Rect r = item.Current.BoundingRectangle;
      if (r.IsEmpty || r.Width <= 0 || r.Height <= 0) continue;
      if (x >= r.Left - 2 && x <= r.Right + 2 && y >= r.Top - 2 && y <= r.Bottom + 2) {
        double area = r.Width * r.Height;
        if (area < bestArea) {
          bestArea = area;
          best = item;
        }
      }
    }
    return best;
  }

  // Cursorless Windows UI Automation activation for modern frameworks (WPF, WinUI3, UWP,
  // Taskbar, Settings, Explorer, accessible Electron/Chromium controls) where posted WM_LBUTTONDOWN
  // is ignored while the physical OS mouse cursor stays elsewhere.
  static bool TryUiaCursorlessClick(int x, int y, IntPtr targetTopHwnd) {
    try {
      int targetPid = 0;
      if (targetTopHwnd != IntPtr.Zero) GetWindowThreadProcessId(targetTopHwnd, out targetPid);
      AutomationElement el = AutomationElement.FromPoint(new System.Windows.Point(x, y));
      bool fromPointMatchedTarget = false;
      if (el != null) {
        TreeWalker walker = TreeWalker.ControlViewWalker;
        AutomationElement cur = el;
        for (int depth = 0; depth < 4 && cur != null; depth++) {
          int nativeHandle = cur.Current.NativeWindowHandle;
          if (nativeHandle != 0 && IsAtriumOverlayWindow(new IntPtr(nativeHandle))) break;
          if (targetPid != 0 && cur.Current.ProcessId != 0 && cur.Current.ProcessId != targetPid) break;
          fromPointMatchedTarget = true;
          if (!cur.Current.IsEnabled || cur.Current.IsOffscreen) return false;
          System.Windows.Rect rect = cur.Current.BoundingRectangle;
          if (rect.IsEmpty || x < rect.Left - 2 || x > rect.Right + 2 || y < rect.Top - 2 || y > rect.Bottom + 2) {
            return false;
          }
          ControlType ct = cur.Current.ControlType;
          if (ct == ControlType.Window || ct == ControlType.Pane || ct == ControlType.Document || ct == ControlType.Group || ct == ControlType.Custom) {
            break;
          }
          if (TryInvokeUiaElement(cur)) return true;
          if (ct == ControlType.Edit) return false;
          cur = walker.GetParent(cur);
        }
      }
      if (!fromPointMatchedTarget && targetTopHwnd != IntPtr.Zero) {
        AutomationElement fallback = FindInteractiveUiaInWindow(targetTopHwnd, x, y);
        if (fallback != null && TryInvokeUiaElement(fallback)) return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  static void PrimeWindowForMouse(IntPtr target, IntPtr topHwnd, uint downMsg) {
    IntPtr tmp;
    SendMessageTimeout(target, WM_MOUSEACTIVATE, topHwnd, MakeLParam(HTCLIENT, (int)downMsg), SMTO_ABORTIFHUNG, 60, out tmp);
    SendMessageTimeout(target, WM_SETCURSOR, target, MakeLParam(HTCLIENT, (int)WM_MOUSEMOVE), SMTO_ABORTIFHUNG, 60, out tmp);
  }

  static uint DownMsg(string button) {
    if (button == "right") return WM_RBUTTONDOWN;
    if (button == "middle") return WM_MBUTTONDOWN;
    return WM_LBUTTONDOWN;
  }

  static uint UpMsg(string button) {
    if (button == "right") return WM_RBUTTONUP;
    if (button == "middle") return WM_MBUTTONUP;
    return WM_LBUTTONUP;
  }

  static int ButtonMk(string button) {
    if (button == "right") return MK_RBUTTON;
    if (button == "middle") return MK_MBUTTON;
    return MK_LBUTTON;
  }

  public static int[] Cursor() {
    Init();
    POINT p;
    GetCursorPos(out p);
    return new int[] { p.X, p.Y };
  }

  // Cursorless Win32 virtual pointer dispatch: targets the exact HWND under (x, y) via
  // WindowFromPoint + ChildWindowFromPointEx + PostMessage without calling SetCursorPos or hijacking physical mouse.
  public static void Mouse(string action, int x, int y, int endX, int endY, int deltaX, int deltaY, string button) {
    Init();
    string btn = string.IsNullOrEmpty(button) ? "left" : button;
    POINT pt;
    pt.X = x;
    pt.Y = y;
    IntPtr target = ResolveTargetWindow(pt);
    if (target == IntPtr.Zero) return;

    IntPtr topHwnd = GetAncestor(target, GA_ROOT);
    if (topHwnd == IntPtr.Zero) topHwnd = target;

    if (action != "move" && action != "scroll" && action != "up" && topHwnd != IntPtr.Zero) {
      if (GetForegroundWindow() != topHwnd) {
        FocusWindow(topHwnd.ToInt64());
        Thread.Sleep(15);
      }
    }

    IntPtr hitRes;
    IntPtr screenLParam = MakeLParam(x, y);
    IntPtr hitOk = SendMessageTimeout(target, WM_NCHITTEST, IntPtr.Zero, screenLParam, SMTO_ABORTIFHUNG, 120, out hitRes);
    int hit = hitOk != IntPtr.Zero ? hitRes.ToInt32() : HTCLIENT;

    if (hit != HTCLIENT && hit > 0 && action != "move" && action != "scroll") {
      if (action == "click") {
        if (hit == HTCLOSE) {
          PostMessage(topHwnd, WM_SYSCOMMAND, new IntPtr(SC_CLOSE), screenLParam);
          return;
        }
        if (hit == HTMINBUTTON) {
          ShowWindow(topHwnd, 6);
          return;
        }
        if (hit == HTMAXBUTTON) {
          ShowWindow(topHwnd, IsZoomed(topHwnd) ? 9 : 3);
          return;
        }
        PostMessage(target, WM_NCLBUTTONDOWN, new IntPtr(hit), screenLParam);
        Thread.Sleep(16);
        PostMessage(target, WM_NCLBUTTONUP, new IntPtr(hit), screenLParam);
        return;
      }
      if (action == "double_click" && hit == HTCAPTION) {
        ShowWindow(topHwnd, IsZoomed(topHwnd) ? 9 : 3);
        return;
      }
      if (action == "drag" && hit == HTCAPTION) {
        RECT winRect;
        if (GetWindowRect(topHwnd, out winRect)) {
          int steps = 8;
          for (int i = 1; i <= steps; i++) {
            int nx = winRect.Left + (int)Math.Round((endX - x) * (double)i / steps);
            int ny = winRect.Top + (int)Math.Round((endY - y) * (double)i / steps);
            SetWindowPos(topHwnd, IntPtr.Zero, nx, ny, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
            Thread.Sleep(14);
          }
          return;
        }
      }
    }

    POINT cpt = pt;
    ScreenToClient(target, ref cpt);
    IntPtr lParam = MakeLParam(cpt.X, cpt.Y);

    if (action == "move") {
      PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, lParam);
      return;
    }
    if (action == "click") {
      if (btn == "left" && TryUiaCursorlessClick(x, y, topHwnd)) {
        return;
      }
      PrimeWindowForMouse(target, topHwnd, DownMsg(btn));
      PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, lParam);
      Thread.Sleep(12);
      PostMessage(target, DownMsg(btn), new IntPtr(ButtonMk(btn)), lParam);
      Thread.Sleep(18);
      PostMessage(target, UpMsg(btn), IntPtr.Zero, lParam);
      return;
    }
    if (action == "double_click") {
      PrimeWindowForMouse(target, topHwnd, WM_LBUTTONDOWN);
      PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, lParam);
      Thread.Sleep(10);
      PostMessage(target, WM_LBUTTONDOWN, new IntPtr(MK_LBUTTON), lParam);
      PostMessage(target, WM_LBUTTONUP, IntPtr.Zero, lParam);
      Thread.Sleep(28);
      uint secondDown = HasDoubleClickStyle(target) ? WM_LBUTTONDBLCLK : WM_LBUTTONDOWN;
      PostMessage(target, secondDown, new IntPtr(MK_LBUTTON), lParam);
      Thread.Sleep(14);
      PostMessage(target, WM_LBUTTONUP, IntPtr.Zero, lParam);
      return;
    }
    if (action == "right_click") {
      PrimeWindowForMouse(target, topHwnd, WM_RBUTTONDOWN);
      PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, lParam);
      Thread.Sleep(12);
      PostMessage(target, WM_RBUTTONDOWN, new IntPtr(MK_RBUTTON), lParam);
      Thread.Sleep(18);
      PostMessage(target, WM_RBUTTONUP, IntPtr.Zero, lParam);
      return;
    }
    if (action == "middle_click") {
      PrimeWindowForMouse(target, topHwnd, WM_MBUTTONDOWN);
      PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, lParam);
      Thread.Sleep(12);
      PostMessage(target, WM_MBUTTONDOWN, new IntPtr(MK_MBUTTON), lParam);
      Thread.Sleep(18);
      PostMessage(target, WM_MBUTTONUP, IntPtr.Zero, lParam);
      return;
    }
    if (action == "down") {
      PrimeWindowForMouse(target, topHwnd, DownMsg(btn));
      PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, lParam);
      Thread.Sleep(8);
      PostMessage(target, DownMsg(btn), new IntPtr(ButtonMk(btn)), lParam);
      return;
    }
    if (action == "up") {
      PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, lParam);
      Thread.Sleep(8);
      PostMessage(target, UpMsg(btn), IntPtr.Zero, lParam);
      return;
    }
    if (action == "drag") {
      int btnMk = ButtonMk(btn);
      PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, lParam);
      Thread.Sleep(16);
      PostMessage(target, DownMsg(btn), new IntPtr(btnMk), lParam);
      int steps = 10;
      for (int i = 1; i <= steps; i++) {
        POINT spt;
        spt.X = x + (int)Math.Round((endX - x) * (double)i / steps);
        spt.Y = y + (int)Math.Round((endY - y) * (double)i / steps);
        ScreenToClient(target, ref spt);
        PostMessage(target, WM_MOUSEMOVE, new IntPtr(btnMk), MakeLParam(spt.X, spt.Y));
        Thread.Sleep(14);
      }
      POINT endPt;
      endPt.X = endX;
      endPt.Y = endY;
      ScreenToClient(target, ref endPt);
      PostMessage(target, UpMsg(btn), IntPtr.Zero, MakeLParam(endPt.X, endPt.Y));
      return;
    }
    if (action == "scroll") {
      PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, lParam);
      if (deltaY != 0) PostMessage(target, WM_MOUSEWHEEL, MakeWheelWParam(-deltaY, 0), screenLParam);
      if (deltaX != 0) PostMessage(target, WM_MOUSEHWHEEL, MakeWheelWParam(deltaX, 0), screenLParam);
      return;
    }
  }

  static void SendVk(ushort vk, bool ext, bool up) {
    INPUT[] inp = new INPUT[1];
    inp[0].type = INPUT_KEYBOARD;
    inp[0].u.ki.wVk = vk;
    uint flags = 0;
    if (ext) flags |= KEYEVENTF_EXTENDEDKEY;
    if (up) flags |= KEYEVENTF_KEYUP;
    inp[0].u.ki.dwFlags = flags;
    DispatchInput(inp);
  }

  public static void TypeText(string text) {
    Init();
    if (string.IsNullOrEmpty(text)) return;
    List<INPUT> batch = new List<INPUT>();
    for (int i = 0; i < text.Length; i++) {
      char c = text[i];
      if (c == '\\r') {
        if (i + 1 < text.Length && text[i + 1] == '\\n') i++;
        FlushBatch(batch);
        SendVk(0x0D, false, false);
        SendVk(0x0D, false, true);
        continue;
      }
      if (c == '\\n') {
        FlushBatch(batch);
        SendVk(0x0D, false, false);
        SendVk(0x0D, false, true);
        continue;
      }
      if (c == '\\t') {
        FlushBatch(batch);
        SendVk(0x09, false, false);
        SendVk(0x09, false, true);
        continue;
      }
      INPUT down = new INPUT();
      down.type = INPUT_KEYBOARD;
      down.u.ki.wScan = (ushort)c;
      down.u.ki.dwFlags = KEYEVENTF_UNICODE;
      batch.Add(down);

      INPUT up = new INPUT();
      up.type = INPUT_KEYBOARD;
      up.u.ki.wScan = (ushort)c;
      up.u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
      batch.Add(up);

      if (batch.Count >= 32) {
        FlushBatch(batch);
        Thread.Sleep(2);
      }
    }
    FlushBatch(batch);
  }

  static void FlushBatch(List<INPUT> batch) {
    if (batch.Count == 0) return;
    DispatchInput(batch.ToArray());
    batch.Clear();
  }

  public static void KeyChord(int[] vks, bool[] exts) {
    Init();
    if (vks == null || vks.Length == 0) return;
    for (int i = 0; i < vks.Length; i++) {
      bool ext = (exts != null && i < exts.Length) ? exts[i] : false;
      SendVk((ushort)vks[i], ext, false);
    }
    Thread.Sleep(20);
    for (int i = vks.Length - 1; i >= 0; i--) {
      bool ext = (exts != null && i < exts.Length) ? exts[i] : false;
      SendVk((ushort)vks[i], ext, true);
    }
  }

  public static AtriumWinInfo[] ListWindows() {
    Init();
    List<AtriumWinInfo> list = new List<AtriumWinInfo>();
    IntPtr fg = GetForegroundWindow();
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (!IsWindowVisible(hWnd)) return true;
      int exStyle = GetWindowLong(hWnd, -20);
      if ((exStyle & 0x00000080) != 0) return true;
      int cloaked = 0;
      if (DwmGetWindowAttribute(hWnd, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return true;
      StringBuilder sb = new StringBuilder(len + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      string title = sb.ToString().Trim();
      if (string.IsNullOrEmpty(title)) return true;
      if (string.Equals(title, "Atrium Virtual Cursor", StringComparison.OrdinalIgnoreCase) ||
          string.Equals(title, "Atrium HUD", StringComparison.OrdinalIgnoreCase)) return true;
      RECT r;
      if (DwmGetWindowAttribute(hWnd, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) {
        if (!GetWindowRect(hWnd, out r)) return true;
      }
      int w = r.Right - r.Left;
      int h = r.Bottom - r.Top;
      if (w < 40 || h < 30) return true;
      int pid = 0;
      GetWindowThreadProcessId(hWnd, out pid);
      string procName = "";
      try { procName = Process.GetProcessById(pid).ProcessName; } catch { }
      AtriumWinInfo info = new AtriumWinInfo();
      info.hwnd = hWnd.ToInt64().ToString();
      info.title = title;
      info.processName = procName;
      info.pid = pid;
      info.x = r.Left;
      info.y = r.Top;
      info.width = w;
      info.height = h;
      info.minimized = IsIconic(hWnd);
      info.maximized = IsZoomed(hWnd);
      info.foreground = (hWnd == fg);
      list.Add(info);
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }

  public static AtriumElementInfo[] ListElements(long targetHwnd, int maxCount) {
    Init();
    List<AtriumElementInfo> outList = new List<AtriumElementInfo>();
    if (maxCount <= 0) maxCount = 50;
    try {
      IntPtr hwnd = targetHwnd != 0 ? new IntPtr(targetHwnd) : IntPtr.Zero;
      if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || IsAtriumOverlayWindow(hwnd)) {
        hwnd = GetForegroundWindow();
      }
      if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || IsAtriumOverlayWindow(hwnd)) {
        EnumWindows(delegate(IntPtr h, IntPtr lp) {
          if (!IsClickableTopLevel(h)) return true;
          int ex = GetWindowLong(h, GWL_EXSTYLE);
          if ((ex & WS_EX_TOOLWINDOW) != 0) return true;
          if (string.IsNullOrEmpty(GetWindowTitleText(h))) return true;
          hwnd = h;
          return false;
        }, IntPtr.Zero);
      }
      if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return outList.ToArray();

      string winTitle = GetWindowTitleText(hwnd);
      AutomationElement root = AutomationElement.FromHandle(hwnd);
      if (root == null) return outList.ToArray();

      Condition interactiveCond = new OrCondition(
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem),
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Hyperlink),
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.CheckBox),
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.RadioButton),
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem),
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem),
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TreeItem),
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ComboBox),
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.SplitButton),
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit)
      );

      Stopwatch sw = Stopwatch.StartNew();
      AutomationElementCollection all = root.FindAll(TreeScope.Descendants, interactiveCond);
      HashSet<string> seen = new HashSet<string>();
      int scanLimit = Math.Min(all.Count, 260);
      for (int i = 0; i < scanLimit && outList.Count < maxCount; i++) {
        if (sw.ElapsedMilliseconds > 350) break;
        AutomationElement el = all[i];
        if (el == null) continue;
        try {
          if (!el.Current.IsEnabled || el.Current.IsOffscreen) continue;
          System.Windows.Rect r = el.Current.BoundingRectangle;
          if (r.IsEmpty || r.Width < 6 || r.Height < 6 || r.Width > 3200 || r.Height > 2000) continue;
          ControlType ct = el.Current.ControlType;
          string role = ct != null ? ct.ProgrammaticName.Replace("ControlType.", "") : "Control";
          string name = (el.Current.Name ?? "").Trim();
          if (string.IsNullOrEmpty(name)) name = (el.Current.AutomationId ?? "").Trim();
          if (string.IsNullOrEmpty(name) && ct != ControlType.Edit) continue;
          if (name.Length > 72) name = name.Substring(0, 69) + "...";
          int exX = (int)Math.Round(r.Left);
          int exY = (int)Math.Round(r.Top);
          int exW = (int)Math.Round(r.Width);
          int exH = (int)Math.Round(r.Height);
          string dedupKey = role + ":" + name + ":" + (exX / 8) + ":" + (exY / 8);
          if (!seen.Add(dedupKey)) continue;
          AtriumElementInfo info = new AtriumElementInfo();
          info.role = role;
          info.name = name;
          info.x = exX;
          info.y = exY;
          info.width = exW;
          info.height = exH;
          info.windowTitle = winTitle;
          outList.Add(info);
        } catch {
          /* skip transient UIA elements */
        }
      }
      outList.Sort(delegate(AtriumElementInfo a, AtriumElementInfo b) {
        int rowCmp = (a.y / 14).CompareTo(b.y / 14);
        return rowCmp != 0 ? rowCmp : a.x.CompareTo(b.x);
      });
    } catch {
      /* graceful fallback when UIA is unavailable */
    }
    return outList.ToArray();
  }

  public static bool FocusWindow(long rawHwnd) {
    Init();
    IntPtr hWnd = new IntPtr(rawHwnd);
    if (!IsWindow(hWnd)) return false;
    if (IsIconic(hWnd)) ShowWindow(hWnd, 9);
    IntPtr fg = GetForegroundWindow();
    uint curTid = GetCurrentThreadId();
    int fgPid = 0;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    bool attached = false;
    if (fgTid != 0 && fgTid != curTid) {
      attached = AttachThreadInput(fgTid, curTid, true);
    }
    try {
      BringWindowToTop(hWnd);
      return SetForegroundWindow(hWnd);
    } finally {
      if (attached) AttachThreadInput(fgTid, curTid, false);
    }
  }

  public static bool SetWindowState(long rawHwnd, string state) {
    Init();
    IntPtr hWnd = new IntPtr(rawHwnd);
    if (!IsWindow(hWnd)) return false;
    int cmd = state == "minimize" ? 6 : (state == "maximize" ? 3 : 9);
    return ShowWindow(hWnd, cmd);
  }
}
"@

Add-Type -TypeDefinition $cs -Language CSharp -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, WindowsBase
[AtriumDesktopHost]::Init()
Write-Output '{"ready":true}'

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  try {
    $req = $line | ConvertFrom-Json
    $op = [string]$req.op
    $res = $null
    if ($op -eq 'cursor') {
      $c = [AtriumDesktopHost]::Cursor()
      $res = @{ ok = $true; x = [int]$c[0]; y = [int]$c[1] }
    } elseif ($op -eq 'resolvePoint') {
      $rp = [AtriumDesktopHost]::ResolvePointInfo([int]$req.x, [int]$req.y)
      $res = @{ ok = $true; hwnd = [string]$rp[0]; title = [string]$rp[1] }
    } elseif ($op -eq 'windows') {
      $w = [AtriumDesktopHost]::ListWindows()
      $res = @{ ok = $true; windows = @($w) }
    } elseif ($op -eq 'elements') {
      $els = [AtriumDesktopHost]::ListElements([long]$req.hwnd, [int]$req.maxCount)
      $res = @{ ok = $true; elements = @($els) }
    } elseif ($op -eq 'mouse') {
      [AtriumDesktopHost]::Mouse([string]$req.action, [int]$req.x, [int]$req.y, [int]$req.endX, [int]$req.endY, [int]$req.deltaX, [int]$req.deltaY, [string]$req.button)
      $res = @{ ok = $true }
    } elseif ($op -eq 'type') {
      [AtriumDesktopHost]::TypeText([string]$req.text)
      $res = @{ ok = $true }
    } elseif ($op -eq 'chord') {
      $vks = [int[]]@($req.vks)
      $exts = [bool[]]@($req.exts)
      [AtriumDesktopHost]::KeyChord($vks, $exts)
      $res = @{ ok = $true }
    } elseif ($op -eq 'focus') {
      $ok = [AtriumDesktopHost]::FocusWindow([long]$req.hwnd)
      $res = @{ ok = $ok }
    } elseif ($op -eq 'windowState') {
      $ok = [AtriumDesktopHost]::SetWindowState([long]$req.hwnd, [string]$req.state)
      $res = @{ ok = $ok }
    } else {
      $res = @{ ok = $false; error = "Unknown op: $op" }
    }
    Write-Output ($res | ConvertTo-Json -Depth 5 -Compress)
  } catch {
    $errMsg = $_.Exception.Message
    Write-Output (@{ ok = $false; error = $errMsg } | ConvertTo-Json -Compress)
  }
}
`

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const MAC_JXA_DRIVER_SCRIPT = `
ObjC.import('CoreGraphics');
ObjC.import('ApplicationServices');
ObjC.import('AppKit');
ObjC.import('Foundation');

function modMask(mods) {
  var mask = 0;
  for (var i = 0; i < mods.length; i++) {
    if (mods[i] === 'cmd') mask |= $.kCGEventFlagMaskCommand;
    else if (mods[i] === 'ctrl') mask |= $.kCGEventFlagMaskControl;
    else if (mods[i] === 'alt') mask |= $.kCGEventFlagMaskAlternate;
    else if (mods[i] === 'shift') mask |= $.kCGEventFlagMaskShift;
  }
  return mask;
}

function findWindowPidAt(x, y) {
  var listRef = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID);
  var items = ObjC.deepUnwrap(listRef) || [];
  for (var i = 0; i < items.length; i++) {
    var w = items[i];
    if (!w || Number(w.kCGWindowLayer || 0) !== 0) continue;
    var wName = String(w.kCGWindowName || '');
    if (wName === 'Atrium Virtual Cursor' || wName === 'Atrium HUD') continue;
    var b = w.kCGWindowBounds || {};
    var wx = Number(b.X || 0);
    var wy = Number(b.Y || 0);
    var ww = Number(b.Width || 0);
    var wh = Number(b.Height || 0);
    if (ww < 20 || wh < 20) continue;
    if (x >= wx && x <= wx + ww && y >= wy && y <= wy + wh) {
      return Number(w.kCGWindowOwnerPID || 0);
    }
  }
  return 0;
}

function sendMouse(pid, type, x, y, btn) {
  var pt = $.CGPointMake(x, y);
  var ev = $.CGEventCreateMouseEvent(null, type, pt, btn);
  if (ev && pid > 0) {
    $.CGEventPostToPid(pid, ev);
  }
}

function run() {
  var raw = $.NSProcessInfo.processInfo.environment.objectForKey('ATRIUM_MAC_OP');
  var req = JSON.parse(ObjC.unwrap(raw));
  var op = req.op;

  if (op === 'cursor') {
    var ev = $.CGEventCreate(null);
    var pt = $.CGEventGetLocation(ev);
    return JSON.stringify({ ok: true, x: Math.round(pt.x), y: Math.round(pt.y) });
  }

  if (op === 'windows') {
    var frontApp = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    var frontPid = frontApp ? Number(frontApp.processIdentifier) : -1;
    var listRef = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID);
    var items = ObjC.deepUnwrap(listRef) || [];
    var out = [];
    for (var i = 0; i < items.length; i++) {
      var w = items[i];
      if (!w || Number(w.kCGWindowLayer || 0) !== 0) continue;
      var b = w.kCGWindowBounds || {};
      var width = Math.round(Number(b.Width || 0));
      var height = Math.round(Number(b.Height || 0));
      if (width < 40 || height < 40) continue;
      var owner = String(w.kCGWindowOwnerName || '');
      var title = String(w.kCGWindowName || owner || '');
      if (!title) continue;
      var pid = Number(w.kCGWindowOwnerPID || 0);
      out.push({
        hwnd: String(w.kCGWindowNumber || pid || 0),
        title: title,
        processName: owner,
        pid: pid,
        x: Math.round(Number(b.X || 0)),
        y: Math.round(Number(b.Y || 0)),
        width: width,
        height: height,
        minimized: false,
        maximized: false,
        foreground: pid === frontPid
      });
    }
    return JSON.stringify({ ok: true, windows: out });
  }

  if (!$.AXIsProcessTrusted()) {
    return JSON.stringify({
      ok: false,
      error: 'macOS Accessibility permission is required for OS desktop control. Enable Atrium in System Settings -> Privacy & Security -> Accessibility.'
    });
  }

  if (op === 'mouse') {
    var act = String(req.action || 'move');
    var x = Number(req.x || 0);
    var y = Number(req.y || 0);
    var button = String(req.button || 'left');
    var cgBtn = button === 'right' ? $.kCGMouseButtonRight : button === 'middle' ? $.kCGMouseButtonCenter : $.kCGMouseButtonLeft;
    var downType = button === 'right' ? $.kCGEventRightMouseDown : button === 'middle' ? $.kCGEventOtherMouseDown : $.kCGEventLeftMouseDown;
    var upType = button === 'right' ? $.kCGEventRightMouseUp : button === 'middle' ? $.kCGEventOtherMouseUp : $.kCGEventLeftMouseUp;
    var targetPid = findWindowPidAt(x, y);
    if (!targetPid) {
      var front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
      targetPid = front ? Number(front.processIdentifier) : 0;
    }
    if (targetPid > 0 && act !== 'move' && act !== 'scroll' && act !== 'up') {
      var appRef = $.NSRunningApplication.runningApplicationWithProcessIdentifier(targetPid);
      if (appRef) appRef.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
    }

    sendMouse(targetPid, $.kCGEventMouseMoved, x, y, $.kCGMouseButtonLeft);
    delay(0.012);
    if (act === 'move') {
      return JSON.stringify({ ok: true });
    }
    if (act === 'click' || act === 'right_click' || act === 'middle_click') {
      var b = act === 'right_click' ? $.kCGMouseButtonRight : act === 'middle_click' ? $.kCGMouseButtonCenter : cgBtn;
      var dt = act === 'right_click' ? $.kCGEventRightMouseDown : act === 'middle_click' ? $.kCGEventOtherMouseDown : downType;
      var ut = act === 'right_click' ? $.kCGEventRightMouseUp : act === 'middle_click' ? $.kCGEventOtherMouseUp : upType;
      sendMouse(targetPid, dt, x, y, b);
      delay(0.015);
      sendMouse(targetPid, ut, x, y, b);
      return JSON.stringify({ ok: true });
    }
    if (act === 'double_click') {
      var pt = $.CGPointMake(x, y);
      for (var c = 1; c <= 2; c++) {
        var dEv = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, pt, $.kCGMouseButtonLeft);
        $.CGEventSetIntegerValueField(dEv, $.kCGMouseEventClickState, c);
        if (targetPid > 0) $.CGEventPostToPid(targetPid, dEv);
        var uEv = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, pt, $.kCGMouseButtonLeft);
        $.CGEventSetIntegerValueField(uEv, $.kCGMouseEventClickState, c);
        if (targetPid > 0) $.CGEventPostToPid(targetPid, uEv);
        delay(0.018);
      }
      return JSON.stringify({ ok: true });
    }
    if (act === 'down') {
      sendMouse(targetPid, downType, x, y, cgBtn);
      return JSON.stringify({ ok: true });
    }
    if (act === 'up') {
      sendMouse(targetPid, upType, x, y, cgBtn);
      return JSON.stringify({ ok: true });
    }
    if (act === 'drag') {
      var ex = Number(req.endX || x);
      var ey = Number(req.endY || y);
      sendMouse(targetPid, $.kCGEventLeftMouseDown, x, y, $.kCGMouseButtonLeft);
      delay(0.025);
      var steps = 10;
      for (var s = 1; s <= steps; s++) {
        var cx = x + ((ex - x) * s) / steps;
        var cy = y + ((ey - y) * s) / steps;
        sendMouse(targetPid, $.kCGEventLeftMouseDragged, cx, cy, $.kCGMouseButtonLeft);
        delay(0.01);
      }
      sendMouse(targetPid, $.kCGEventLeftMouseUp, ex, ey, $.kCGMouseButtonLeft);
      return JSON.stringify({ ok: true });
    }
    if (act === 'scroll') {
      var dy = Math.round(Number(req.deltaY || 0) / 12);
      var dx = Math.round(Number(req.deltaX || 0) / 12);
      var sEv = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, -dy, -dx);
      if (targetPid > 0) $.CGEventPostToPid(targetPid, sEv);
      return JSON.stringify({ ok: true });
    }
    return JSON.stringify({ ok: false, error: 'Unsupported macOS mouse action: ' + act });
  }

  if (op === 'type') {
    var text = String(req.text || '');
    for (var i = 0; i < text.length; i++) {
      var code = text.charCodeAt(i);
      var buf = Ref('uint16');
      buf[0] = code;
      var kDown = $.CGEventCreateKeyboardEvent(null, 0, true);
      $.CGEventKeyboardSetUnicodeString(kDown, 1, buf);
      $.CGEventPost($.kCGHIDEventTap, kDown);
      var kUp = $.CGEventCreateKeyboardEvent(null, 0, false);
      $.CGEventKeyboardSetUnicodeString(kUp, 1, buf);
      $.CGEventPost($.kCGHIDEventTap, kUp);
      delay(0.004);
    }
    return JSON.stringify({ ok: true });
  }

  if (op === 'chord') {
    var specs = req.specs || [];
    var mods = [];
    var keys = [];
    for (var i = 0; i < specs.length; i++) {
      if (specs[i].modifier) mods.push(specs[i].modifier);
      else if (typeof specs[i].keyCode === 'number') keys.push(specs[i].keyCode);
    }
    var flags = modMask(mods);
    if (keys.length === 0 && mods.length > 0 && typeof specs[0].keyCode === 'number') {
      keys.push(specs[0].keyCode);
    }
    for (var i = 0; i < keys.length; i++) {
      var kd = $.CGEventCreateKeyboardEvent(null, keys[i], true);
      if (flags) $.CGEventSetFlags(kd, flags);
      $.CGEventPost($.kCGHIDEventTap, kd);
      delay(0.01);
    }
    for (var i = keys.length - 1; i >= 0; i--) {
      var ku = $.CGEventCreateKeyboardEvent(null, keys[i], false);
      if (flags) $.CGEventSetFlags(ku, flags);
      $.CGEventPost($.kCGHIDEventTap, ku);
      delay(0.01);
    }
    return JSON.stringify({ ok: true });
  }

  if (op === 'focus' || op === 'windowState') {
    var targetId = String(req.hwnd || '');
    var listRef2 = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID);
    var items2 = ObjC.deepUnwrap(listRef2) || [];
    var targetPid = 0;
    var ownerName = '';
    for (var i = 0; i < items2.length; i++) {
      var w2 = items2[i];
      if (String(w2.kCGWindowNumber || '') === targetId) {
        targetPid = Number(w2.kCGWindowOwnerPID || 0);
        ownerName = String(w2.kCGWindowOwnerName || '');
        break;
      }
    }
    if (!targetPid && Number(targetId) > 0) targetPid = Number(targetId);
    if (!targetPid) return JSON.stringify({ ok: false });
    var running = $.NSRunningApplication.runningApplicationWithProcessIdentifier(targetPid);
    if (running) running.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
    if (op === 'windowState' && ownerName) {
      var se = Application('System Events');
      var proc = se.processes.byName(ownerName);
      if (proc && proc.windows.length > 0) {
        var win = proc.windows[0];
        if (req.state === 'minimize') win.attributes.byName('AXMinimized').value = true;
        else if (req.state === 'restore') win.attributes.byName('AXMinimized').value = false;
        else if (req.state === 'maximize') {
          try { win.attributes.byName('AXFullScreen').value = true; } catch (e) {}
        }
      }
    }
    return JSON.stringify({ ok: true });
  }

  return JSON.stringify({ ok: false, error: 'Unknown op: ' + op });
}
run();
`

async function runMacDesktopOp(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', MAC_JXA_DRIVER_SCRIPT], {
    env: { ...process.env, ATRIUM_MAC_OP: JSON.stringify(payload) },
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  const line = stdout.trim().split(/\r?\n/).pop()?.trim() || '{}'
  const parsed = JSON.parse(line) as Record<string, unknown>
  if (parsed.ok === false && typeof parsed.error === 'string' && parsed.error) {
    throw new Error(parsed.error)
  }
  return parsed
}

async function execXdotool(args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('xdotool', args, { timeout: 12_000, maxBuffer: 2 * 1024 * 1024 })
    return stdout
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new Error('Linux desktop automation requires "xdotool" on X11/XWayland (e.g. "sudo apt install xdotool").')
    }
    throw err
  }
}

export class DesktopWorker {
  private proc: ChildProcessWithoutNullStreams | null = null
  private starting: Promise<void> | null = null
  private queue: Promise<void> = Promise.resolve()
  private pending: PendingRequest | null = null
  private disposed = false
  private readonly scriptDir: string

  constructor(scriptDir?: string) {
    this.scriptDir = scriptDir || tmpdir()
  }

  /** Pre-starts the persistent Windows desktop driver in the background to remove first-action lag. */
  async prewarm(): Promise<void> {
    if (process.platform !== 'win32' || this.disposed) return
    await this.ensureStarted()
  }

  /** Resolves the clickable target window underneath (x, y) while skipping Atrium overlays. */
  async resolvePoint(x: number, y: number): Promise<{ hwnd: string; title: string }> {
    if (process.platform !== 'win32') return { hwnd: '0', title: '' }
    const res = await this.request({ op: 'resolvePoint', x: Math.round(x), y: Math.round(y) })
    return { hwnd: String(res.hwnd ?? '0'), title: String(res.title ?? '') }
  }

  async cursor(): Promise<{ x: number; y: number }> {
    if (process.platform === 'darwin') {
      const res = await runMacDesktopOp({ op: 'cursor' })
      return { x: Number(res.x ?? 0), y: Number(res.y ?? 0) }
    }
    if (process.platform === 'linux') {
      const out = await execXdotool(['getmouselocation', '--shell'])
      const xMatch = /^X=(-?\d+)/m.exec(out)
      const yMatch = /^Y=(-?\d+)/m.exec(out)
      return { x: Number(xMatch?.[1] ?? 0), y: Number(yMatch?.[1] ?? 0) }
    }
    const res = await this.request({ op: 'cursor' })
    return { x: Number(res.x ?? 0), y: Number(res.y ?? 0) }
  }

  /** Lists interactive UI Automation controls in the active (or specified) desktop window. */
  async listElements(opts?: {
    hwnd?: string
    maxCount?: number
  }): Promise<Array<{ role: string; name: string; x: number; y: number; width: number; height: number; windowTitle?: string }>> {
    if (process.platform !== 'win32') return []
    const res = await this.request({
      op: 'elements',
      hwnd: Number(opts?.hwnd ?? 0) || 0,
      maxCount: opts?.maxCount ?? 50,
    })
    const raw = Array.isArray(res.elements) ? res.elements : []
    return raw.map((e: Record<string, unknown>) => ({
      role: String(e.role ?? 'Control'),
      name: String(e.name ?? ''),
      x: Number(e.x ?? 0),
      y: Number(e.y ?? 0),
      width: Number(e.width ?? 0),
      height: Number(e.height ?? 0),
      ...(typeof e.windowTitle === 'string' && e.windowTitle ? { windowTitle: e.windowTitle } : {}),
    }))
  }

  async listWindows(): Promise<DesktopWindowInfo[]> {
    if (process.platform === 'darwin') {
      const res = await runMacDesktopOp({ op: 'windows' })
      return this.mapWindowRows(res.windows)
    }
    if (process.platform === 'linux') {
      return this.listLinuxWindows()
    }
    const res = await this.request({ op: 'windows' })
    return this.mapWindowRows(res.windows)
  }

  private mapWindowRows(rawInput: unknown): DesktopWindowInfo[] {
    const raw = Array.isArray(rawInput) ? rawInput : []
    return raw.map((w: Record<string, unknown>) => ({
      hwnd: String(w.hwnd ?? ''),
      title: String(w.title ?? ''),
      processName: String(w.processName ?? ''),
      pid: Number(w.pid ?? 0),
      x: Number(w.x ?? 0),
      y: Number(w.y ?? 0),
      width: Number(w.width ?? 0),
      height: Number(w.height ?? 0),
      minimized: Boolean(w.minimized),
      maximized: Boolean(w.maximized),
      foreground: Boolean(w.foreground),
    }))
  }

  private async listLinuxWindows(): Promise<DesktopWindowInfo[]> {
    let activeId = ''
    try {
      activeId = (await execXdotool(['getactivewindow'])).trim()
    } catch {
      activeId = ''
    }
    let idsRaw = ''
    try {
      idsRaw = await execXdotool(['search', '--onlyvisible', '--name', '.'])
    } catch {
      return []
    }
    const ids = idsRaw.trim().split(/\s+/).filter(Boolean).slice(0, 40)
    const out: DesktopWindowInfo[] = []
    for (const id of ids) {
      try {
        const [geom, name, pidStr] = await Promise.all([
          execXdotool(['getwindowgeometry', '--shell', id]),
          execXdotool(['getwindowname', id]).catch(() => ''),
          execXdotool(['getwindowpid', id]).catch(() => '0'),
        ])
        const title = name.trim()
        if (!title) continue
        const x = Number(/^X=(-?\d+)/m.exec(geom)?.[1] ?? 0)
        const y = Number(/^Y=(-?\d+)/m.exec(geom)?.[1] ?? 0)
        const width = Number(/^WIDTH=(\d+)/m.exec(geom)?.[1] ?? 0)
        const height = Number(/^HEIGHT=(\d+)/m.exec(geom)?.[1] ?? 0)
        if (width < 40 || height < 40) continue
        out.push({
          hwnd: id,
          title,
          processName: '',
          pid: Number(pidStr.trim()) || 0,
          x,
          y,
          width,
          height,
          minimized: false,
          maximized: false,
          foreground: id === activeId,
        })
      } catch {
        /* window closed while enumerating */
      }
    }
    return out
  }

  async mouse(opts: {
    action: DesktopMouseAction
    x: number
    y: number
    endX?: number
    endY?: number
    deltaX?: number
    deltaY?: number
    button?: 'left' | 'right' | 'middle'
  }): Promise<void> {
    if (process.platform === 'darwin') {
      await runMacDesktopOp({
        op: 'mouse',
        action: opts.action,
        x: Math.round(opts.x),
        y: Math.round(opts.y),
        endX: Math.round(opts.endX ?? opts.x),
        endY: Math.round(opts.endY ?? opts.y),
        deltaX: Math.round(opts.deltaX ?? 0),
        deltaY: Math.round(opts.deltaY ?? 0),
        button: opts.button ?? 'left',
      })
      return
    }
    if (process.platform === 'linux') {
      await this.runLinuxMouse(opts)
      return
    }
    await this.request({
      op: 'mouse',
      action: opts.action,
      x: Math.round(opts.x),
      y: Math.round(opts.y),
      endX: Math.round(opts.endX ?? opts.x),
      endY: Math.round(opts.endY ?? opts.y),
      deltaX: Math.round(opts.deltaX ?? 0),
      deltaY: Math.round(opts.deltaY ?? 0),
      button: opts.button ?? 'left',
    })
  }

  private async runLinuxMouse(opts: {
    action: DesktopMouseAction
    x: number
    y: number
    endX?: number
    endY?: number
    deltaX?: number
    deltaY?: number
    button?: 'left' | 'right' | 'middle'
  }): Promise<void> {
    if (opts.action === 'move') {
      return
    }
    const rx = Math.round(opts.x)
    const ry = Math.round(opts.y)
    const windows = await this.listLinuxWindows().catch(() => [] as DesktopWindowInfo[])
    const targetWin = windows.find((w) => rx >= w.x && rx <= w.x + w.width && ry >= w.y && ry <= w.y + w.height)
    const widArgs = targetWin ? ['--window', targetWin.hwnd] : []
    const btnNum = opts.button === 'right' ? '3' : opts.button === 'middle' ? '2' : '1'
    switch (opts.action) {
      case 'click':
        await execXdotool(['click', ...widArgs, btnNum])
        return
      case 'double_click':
        await execXdotool(['click', ...widArgs, '--repeat', '2', '--delay', '40', '1'])
        return
      case 'right_click':
        await execXdotool(['click', ...widArgs, '3'])
        return
      case 'middle_click':
        await execXdotool(['click', ...widArgs, '2'])
        return
      case 'down':
        await execXdotool(['mousedown', ...widArgs, btnNum])
        return
      case 'up':
        await execXdotool(['mouseup', ...widArgs, btnNum])
        return
      case 'drag':
        await execXdotool(['mousedown', ...widArgs, '1'])
        await execXdotool(['mouseup', ...widArgs, '1'])
        return
      case 'scroll': {
        const dy = Math.round(opts.deltaY ?? 0)
        const dx = Math.round(opts.deltaX ?? 0)
        if (dy !== 0) {
          const clicks = Math.max(1, Math.min(12, Math.round(Math.abs(dy) / 100)))
          await execXdotool(['click', ...widArgs, '--repeat', String(clicks), dy > 0 ? '5' : '4'])
        }
        if (dx !== 0) {
          const clicks = Math.max(1, Math.min(12, Math.round(Math.abs(dx) / 100)))
          await execXdotool(['click', ...widArgs, '--repeat', String(clicks), dx > 0 ? '7' : '6'])
        }
        return
      }
    }
  }

  async typeText(text: string): Promise<void> {
    if (process.platform === 'darwin') {
      await runMacDesktopOp({ op: 'type', text })
      return
    }
    if (process.platform === 'linux') {
      await execXdotool(['type', '--clearmodifiers', '--delay', '4', '--', text])
      return
    }
    await this.request({ op: 'type', text })
  }

  async keyChord(specs: VirtualKeySpec[]): Promise<void> {
    await this.request({
      op: 'chord',
      vks: specs.map((s) => s.vk),
      exts: specs.map((s) => s.extended),
    })
  }

  async keyChordTokens(keys: string[]): Promise<void> {
    if (process.platform === 'darwin') {
      const specs = resolveMacKeyChord(keys)
      await runMacDesktopOp({ op: 'chord', specs })
      return
    }
    if (process.platform === 'linux') {
      const combo = resolveLinuxKeyCombo(keys)
      await execXdotool(['key', '--clearmodifiers', combo])
      return
    }
    const specs = resolveKeyChord(keys)
    await this.keyChord(specs)
  }

  async focusWindow(hwnd: string): Promise<boolean> {
    if (process.platform === 'darwin') {
      const res = await runMacDesktopOp({ op: 'focus', hwnd })
      return Boolean(res.ok)
    }
    if (process.platform === 'linux') {
      await execXdotool(['windowactivate', '--sync', hwnd])
      return true
    }
    const res = await this.request({ op: 'focus', hwnd: Number(hwnd) || 0 })
    return Boolean(res.ok)
  }

  async setWindowState(hwnd: string, state: 'minimize' | 'maximize' | 'restore'): Promise<boolean> {
    if (process.platform === 'darwin') {
      const res = await runMacDesktopOp({ op: 'windowState', hwnd, state })
      return Boolean(res.ok)
    }
    if (process.platform === 'linux') {
      if (state === 'minimize') {
        await execXdotool(['windowminimize', hwnd])
        return true
      }
      const action = state === 'maximize' ? 'add,maximized_vert,maximized_horz' : 'remove,maximized_vert,maximized_horz'
      try {
        await execFileAsync('wmctrl', ['-i', '-r', hwnd, '-b', action], { timeout: 6000 })
      } catch {
        /* wmctrl is optional; still ensure window activation on restore */
      }
      if (state === 'restore') {
        await execXdotool(['windowactivate', '--sync', hwnd])
      }
      return true
    }
    const res = await this.request({ op: 'windowState', hwnd: Number(hwnd) || 0, state })
    return Boolean(res.ok)
  }

  dispose(): void {
    this.disposed = true
    this.failPending('Desktop worker disposed.')
    if (this.proc) {
      try {
        this.proc.kill()
      } catch {
        /* ignore */
      }
      this.proc = null
    }
    this.starting = null
  }

  private failPending(reason: string): void {
    const cur = this.pending
    if (!cur) return
    this.pending = null
    clearTimeout(cur.timer)
    cur.reject(new Error(reason))
  }

  private async ensureStarted(): Promise<ChildProcessWithoutNullStreams> {
    if (process.platform !== 'win32') {
      throw new Error(`Windows PowerShell desktop worker was invoked on unsupported platform (${process.platform}).`)
    }
    if (this.disposed) throw new Error('Desktop worker has been disposed.')
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc
    if (this.starting) {
      await this.starting
      if (!this.proc) throw new Error('Failed to start Windows desktop worker.')
      return this.proc
    }

    this.starting = new Promise<void>((resolve, reject) => {
      mkdirSync(this.scriptDir, { recursive: true })
      const scriptPath = join(this.scriptDir, 'atrium-desktop-worker.ps1')
      const content = `\uFEFF${PS_WORKER_SCRIPT}`
      let current = ''
      try {
        current = readFileSync(scriptPath, 'utf8')
      } catch {
        current = ''
      }
      if (current !== content) {
        writeFileSync(scriptPath, content, 'utf8')
      }
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      )
      this.proc = child
      let ready = false
      let stderrTail = ''
      const bootTimer = setTimeout(() => {
        if (!ready) {
          try {
            child.kill()
          } catch {
            /* ignore */
          }
          reject(new Error(`Windows desktop helper timed out while initializing.${stderrTail ? ` Details: ${stderrTail}` : ''}`))
        }
      }, 15_000)

      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-600)
      })

      const rl = createInterface({ input: child.stdout })
      rl.on('line', (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        if (!ready) {
          try {
            const initMsg = JSON.parse(trimmed) as { ready?: boolean }
            if (initMsg.ready) {
              ready = true
              clearTimeout(bootTimer)
              resolve()
              return
            }
          } catch {
            return
          }
        }
        const cur = this.pending
        if (!cur) return
        this.pending = null
        clearTimeout(cur.timer)
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>
          if (parsed.ok === false && typeof parsed.error === 'string' && parsed.error) {
            cur.reject(new Error(parsed.error))
          } else {
            cur.resolve(parsed)
          }
        } catch (err) {
          cur.reject(new Error(`Invalid response from desktop helper: ${err instanceof Error ? err.message : trimmed}`))
        }
      })

      child.on('exit', (code) => {
        clearTimeout(bootTimer)
        if (this.proc === child) this.proc = null
        if (!ready) {
          reject(new Error(`Windows desktop helper exited during startup (code ${code ?? 'null'}). ${stderrTail}`))
        }
        this.failPending(`Windows desktop helper exited (code ${code ?? 'null'}).`)
      })
    }).finally(() => {
      this.starting = null
    })

    await this.starting
    if (!this.proc) throw new Error('Windows desktop helper failed to stay active.')
    return this.proc
  }

  private request(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const run = this.queue.then(async () => {
      const child = await this.ensureStarted()
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.pending?.reject === reject) {
            this.pending = null
          }
          try {
            child.kill()
          } catch {
            /* ignore */
          }
          reject(new Error(`Desktop operation "${String(payload.op)}" timed out.`))
        }, 12_000)
        this.pending = { resolve, reject, timer }
        child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8')
      })
    })
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

export { DesktopWorker as WinDesktopWorker }
