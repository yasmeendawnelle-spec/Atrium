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
  public string windowHwnd;
  public bool isPassword;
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

  const int SM_XVIRTUALSCREEN = 76;
  const int SM_YVIRTUALSCREEN = 77;
  const int SM_CXVIRTUALSCREEN = 78;
  const int SM_CYVIRTUALSCREEN = 79;

  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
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
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] static extern bool IsHungAppWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out int lpdwProcessId);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageName(IntPtr hProcess, int dwFlags, StringBuilder lpExeName, ref int lpdwSize);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr hObject);
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint uPeriod);
  [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint uPeriod);

  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

  static bool dpiInitialized = false;
  static int hostPid = 0;

  static bool BeginHiResTimer() {
    try { return timeBeginPeriod(1) == 0; } catch { return false; }
  }

  static void EndHiResTimer(bool active) {
    if (!active) return;
    try { timeEndPeriod(1); } catch { }
  }

  static string GetProcessNameFast(int pid, Dictionary<int, string> cache) {
    if (pid <= 0) return "";
    string cached;
    if (cache != null && cache.TryGetValue(pid, out cached)) return cached;
    string name = "";
    IntPtr hProc = IntPtr.Zero;
    try {
      hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
      if (hProc != IntPtr.Zero) {
        StringBuilder sb = new StringBuilder(260);
        int size = sb.Capacity;
        if (QueryFullProcessImageName(hProc, 0, sb, ref size) && size > 0) {
          name = System.IO.Path.GetFileNameWithoutExtension(sb.ToString(0, size)) ?? "";
        }
      }
    } catch {
      name = "";
    } finally {
      if (hProc != IntPtr.Zero) CloseHandle(hProc);
    }
    if (cache != null) cache[pid] = name;
    return name;
  }

  public static void Init() {
    if (dpiInitialized) return;
    dpiInitialized = true;
    try {
      string rawPid = Environment.GetEnvironmentVariable("ATRIUM_HOST_PID");
      int parsedPid = 0;
      if (!string.IsNullOrEmpty(rawPid) && int.TryParse(rawPid, out parsedPid)) {
        hostPid = parsedPid;
      }
    } catch { }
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

  static bool IsAtriumOverlayTitle(string title) {
    if (string.IsNullOrEmpty(title)) return false;
    return string.Equals(title, "Atrium Virtual Cursor", StringComparison.OrdinalIgnoreCase) ||
           string.Equals(title, "Atrium HUD", StringComparison.OrdinalIgnoreCase) ||
           string.Equals(title, "Atrium Screen Annotations", StringComparison.OrdinalIgnoreCase) ||
           string.Equals(title, "Atrium Live", StringComparison.OrdinalIgnoreCase) ||
           string.Equals(title, "Atrium Skydive", StringComparison.OrdinalIgnoreCase);
  }

  static bool IsAtriumOverlayWindow(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return false;
    if (IsAtriumOverlayTitle(GetWindowTitleText(hWnd))) return true;
    IntPtr root = GetAncestor(hWnd, GA_ROOT);
    if (root != IntPtr.Zero && root != hWnd && IsAtriumOverlayTitle(GetWindowTitleText(root))) {
      return true;
    }
    return false;
  }

  static string GetWindowClassNameText(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return "";
    try {
      StringBuilder sb = new StringBuilder(128);
      int n = GetClassName(hWnd, sb, sb.Capacity);
      return n > 0 ? sb.ToString() : "";
    } catch {
      return "";
    }
  }

  // Chromium, Electron, Firefox, Qt, UWP/WinUI, WeChat, Java/wxWidgets, and DirectX/OpenGL windows
  // often ignore posted WM_LBUTTONDOWN or incur 150-420ms UIA stalls before falling back to hardware pointer input.
  static bool PrefersHardwarePointerInput(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return false;
    string cls = GetWindowClassNameText(hWnd);
    if (string.IsNullOrEmpty(cls)) return false;
    return cls.StartsWith("Chrome_WidgetWin", StringComparison.OrdinalIgnoreCase) ||
           cls.StartsWith("Chrome_RenderWidgetHost", StringComparison.OrdinalIgnoreCase) ||
           cls.StartsWith("Mozilla", StringComparison.OrdinalIgnoreCase) ||
           cls.StartsWith("Qt", StringComparison.OrdinalIgnoreCase) ||
           cls.StartsWith("SDL_", StringComparison.OrdinalIgnoreCase) ||
           cls.StartsWith("Unity", StringComparison.OrdinalIgnoreCase) ||
           cls.StartsWith("Unreal", StringComparison.OrdinalIgnoreCase) ||
           cls.StartsWith("GLFW", StringComparison.OrdinalIgnoreCase) ||
           cls.StartsWith("ApplicationFrameWindow", StringComparison.OrdinalIgnoreCase) ||
           cls.StartsWith("Windows.UI.Core.CoreWindow", StringComparison.OrdinalIgnoreCase) ||
           cls.StartsWith("WeChatMainWnd", StringComparison.OrdinalIgnoreCase) ||
           cls.Equals("ChatWnd", StringComparison.OrdinalIgnoreCase) ||
           cls.StartsWith("SunAwtFrame", StringComparison.OrdinalIgnoreCase) ||
           cls.StartsWith("wxWindow", StringComparison.OrdinalIgnoreCase) ||
           cls.Equals("Intermediate D3D Window", StringComparison.OrdinalIgnoreCase) ||
           cls.IndexOf("RenderWidgetHost", StringComparison.OrdinalIgnoreCase) >= 0;
  }

  static INPUT MakeAbsMouseMoveInput(int x, int y) {
    int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
    int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    int vw = Math.Max(2, GetSystemMetrics(SM_CXVIRTUALSCREEN));
    int vh = Math.Max(2, GetSystemMetrics(SM_CYVIRTUALSCREEN));
    int nx = (int)Math.Round(((double)(x - vx) * 65535.0) / (double)(vw - 1));
    int ny = (int)Math.Round(((double)(y - vy) * 65535.0) / (double)(vh - 1));
    if (nx < 0) nx = 0; else if (nx > 65535) nx = 65535;
    if (ny < 0) ny = 0; else if (ny > 65535) ny = 65535;
    INPUT inp = new INPUT();
    inp.type = INPUT_MOUSE;
    inp.u.mi.dx = nx;
    inp.u.mi.dy = ny;
    inp.u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    return inp;
  }

  static uint SendInputDownFlag(string button) {
    if (button == "right") return MOUSEEVENTF_RIGHTDOWN;
    if (button == "middle") return MOUSEEVENTF_MIDDLEDOWN;
    return MOUSEEVENTF_LEFTDOWN;
  }

  static uint SendInputUpFlag(string button) {
    if (button == "right") return MOUSEEVENTF_RIGHTUP;
    if (button == "middle") return MOUSEEVENTF_MIDDLEUP;
    return MOUSEEVENTF_LEFTUP;
  }

  static void SendAbsMouseButton(int x, int y, uint buttonFlags, uint mouseData) {
    INPUT mv = MakeAbsMouseMoveInput(x, y);
    INPUT btn = MakeAbsMouseMoveInput(x, y);
    btn.u.mi.dwFlags |= buttonFlags;
    btn.u.mi.mouseData = mouseData;
    DispatchInput(new INPUT[] { mv, btn });
  }

  static void AccumulateUserMotion(ref POINT saved, int targetX, int targetY) {
    POINT cur;
    if (!GetCursorPos(out cur)) return;
    if (cur.X == saved.X && cur.Y == saved.Y) return;
    int dx = cur.X - targetX;
    int dy = cur.Y - targetY;
    // Only add real user hand motion (>2px avoids +/-1px absolute-coordinate rounding jitter).
    if (Math.Abs(dx) > 2 || Math.Abs(dy) > 2) {
      saved.X += dx;
      saved.Y += dy;
    }
  }

  // Ultra-fast motion-preserving SendInput fallback for Chromium/Electron/Games/Canvas targets
  // where UIA/PostMessage cannot synthesize real pointer events. Combines Move+Down atomically,
  // measures any physical hand motion the user made during the brief click window, and restores
  // the user's physical cursor to (saved + userDelta) in the same atomic batch as ButtonUp so
  // the user's physical mouse remains completely free to move without rubber-banding.
  static void RestorePhysicalCursorPreservingMotion(POINT saved, int targetX, int targetY) {
    AccumulateUserMotion(ref saved, targetX, targetY);
    int rx = saved.X;
    int ry = saved.Y;
    int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
    int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    int vw = Math.Max(2, GetSystemMetrics(SM_CXVIRTUALSCREEN));
    int vh = Math.Max(2, GetSystemMetrics(SM_CYVIRTUALSCREEN));
    if (rx < vx) rx = vx; else if (rx >= vx + vw) rx = vx + vw - 1;
    if (ry < vy) ry = vy; else if (ry >= vy + vh) ry = vy + vh - 1;
    SetCursorPos(rx, ry);
  }

  static void SendAtomicHardwareMouse(string action, int x, int y, int endX, int endY, int deltaX, int deltaY, string btn) {
    POINT saved;
    bool hadSaved = GetCursorPos(out saved);
    int lastTargetX = x;
    int lastTargetY = y;
    bool hiRes = BeginHiResTimer();
    try {
      if (action == "click" || action == "right_click" || action == "middle_click") {
        uint downFlag = action == "right_click" ? MOUSEEVENTF_RIGHTDOWN : (action == "middle_click" ? MOUSEEVENTF_MIDDLEDOWN : SendInputDownFlag(btn));
        uint upFlag = action == "right_click" ? MOUSEEVENTF_RIGHTUP : (action == "middle_click" ? MOUSEEVENTF_MIDDLEUP : SendInputUpFlag(btn));
        SendAbsMouseButton(x, y, downFlag, 0);
        Thread.Sleep(8);
        if (hadSaved) AccumulateUserMotion(ref saved, x, y);
        SendAbsMouseButton(x, y, upFlag, 0);
      } else if (action == "double_click") {
        SendAbsMouseButton(x, y, MOUSEEVENTF_LEFTDOWN, 0);
        Thread.Sleep(8);
        if (hadSaved) AccumulateUserMotion(ref saved, x, y);
        SendAbsMouseButton(x, y, MOUSEEVENTF_LEFTUP, 0);
        Thread.Sleep(24);
        if (hadSaved) AccumulateUserMotion(ref saved, x, y);
        SendAbsMouseButton(x, y, MOUSEEVENTF_LEFTDOWN, 0);
        Thread.Sleep(8);
        if (hadSaved) AccumulateUserMotion(ref saved, x, y);
        SendAbsMouseButton(x, y, MOUSEEVENTF_LEFTUP, 0);
      } else if (action == "down") {
        SendAbsMouseButton(x, y, SendInputDownFlag(btn), 0);
      } else if (action == "up") {
        SendAbsMouseButton(x, y, SendInputUpFlag(btn), 0);
      } else if (action == "drag") {
        SendAbsMouseButton(x, y, SendInputDownFlag(btn), 0);
        Thread.Sleep(8);
        int steps = 16;
        for (int i = 1; i <= steps; i++) {
          if (hadSaved) AccumulateUserMotion(ref saved, lastTargetX, lastTargetY);
          double u = (double)i / steps;
          double ease = u * u * (3.0 - 2.0 * u);
          int sx = x + (int)Math.Round((endX - x) * ease);
          int sy = y + (int)Math.Round((endY - y) * ease);
          DispatchInput(new INPUT[] { MakeAbsMouseMoveInput(sx, sy) });
          lastTargetX = sx;
          lastTargetY = sy;
          Thread.Sleep(8);
        }
        if (hadSaved) AccumulateUserMotion(ref saved, lastTargetX, lastTargetY);
        SendAbsMouseButton(endX, endY, SendInputUpFlag(btn), 0);
        lastTargetX = endX;
        lastTargetY = endY;
      } else if (action == "scroll") {
        if (deltaY != 0) {
          SendAbsMouseButton(x, y, MOUSEEVENTF_WHEEL, unchecked((uint)(-deltaY)));
        }
        if (deltaX != 0) {
          SendAbsMouseButton(x, y, MOUSEEVENTF_HWHEEL, unchecked((uint)(deltaX)));
        }
      }
    } finally {
      EndHiResTimer(hiRes);
      if (hadSaved && action != "down") {
        RestorePhysicalCursorPreservingMotion(saved, lastTargetX, lastTargetY);
      }
    }
  }

  // Walk top-level windows in Z-order and explicitly skip Atrium virtual cursor/HUD and
  // click-through/cloaked overlays before descending into child HWNDs.
  // Filters cheapest Win32 geometry checks first so off-point windows never incur DWM or SendMessageTimeout calls.
  static IntPtr ResolveTargetWindow(POINT screenPt, out int topHitTest, bool needHitTest) {
    topHitTest = 0;
    IntPtr screenLParam = MakeLParam(screenPt.X, screenPt.Y);
    IntPtr matchedTop = IntPtr.Zero;
    int capturedHit = 0;
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (!IsWindowVisible(hWnd) || IsIconic(hWnd) || !IsWindowEnabled(hWnd)) return true;
      RECT r;
      if (!GetWindowRect(hWnd, out r)) return true;
      if (screenPt.X < r.Left || screenPt.X >= r.Right || screenPt.Y < r.Top || screenPt.Y >= r.Bottom) return true;
      int exStyle = GetWindowLong(hWnd, GWL_EXSTYLE);
      if ((exStyle & WS_EX_TRANSPARENT) != 0) return true;
      int cloaked = 0;
      if (DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) return true;
      if (IsAtriumOverlayWindow(hWnd)) return true;
      if (needHitTest) {
        IntPtr hitRes;
        IntPtr hitOk = SendMessageTimeout(hWnd, WM_NCHITTEST, IntPtr.Zero, screenLParam, SMTO_ABORTIFHUNG, 60, out hitRes);
        if (hitOk != IntPtr.Zero) {
          int hit = hitRes.ToInt32();
          if (hit == HTTRANSPARENT || hit == HTNOWHERE) return true;
          capturedHit = hit;
        }
      }
      matchedTop = hWnd;
      return false;
    }, IntPtr.Zero);

    topHitTest = capturedHit;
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
    int hit;
    IntPtr target = ResolveTargetWindow(pt, out hit, true);
    if (target == IntPtr.Zero) return new string[] { "0", "", "0" };
    IntPtr root = GetAncestor(target, GA_ROOT);
    if (root == IntPtr.Zero) root = target;
    return new string[] { target.ToInt64().ToString(), GetWindowTitleText(root), root.ToInt64().ToString() };
  }

  static readonly int[] WATCHED_USER_VKS = new int[] {
    0x08, 0x09, 0x0D, 0x1B, 0x20,
    0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E,
    0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
    0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4A, 0x4B, 0x4C, 0x4D,
    0x4E, 0x4F, 0x50, 0x51, 0x52, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5A,
    0x70, 0x71, 0x72, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7A, 0x7B
  };

  public static int[] PressedKeys() {
    Init();
    List<int> down = new List<int>();
    for (int i = 0; i < WATCHED_USER_VKS.Length; i++) {
      int vk = WATCHED_USER_VKS[i];
      if ((GetAsyncKeyState(vk) & 0x8000) != 0) down.Add(vk);
    }
    return down.ToArray();
  }

  public static void ReleaseHeldInputs(bool releaseMouse) {
    Init();
    int[] mods = new int[] { 0x10, 0xA0, 0xA1, 0x11, 0xA2, 0xA3, 0x12, 0xA4, 0xA5, 0x5B, 0x5C };
    List<INPUT> ups = new List<INPUT>();
    for (int i = 0; i < mods.Length; i++) {
      int vk = mods[i];
      if ((GetAsyncKeyState(vk) & 0x8000) != 0) {
        INPUT inp = new INPUT();
        inp.type = INPUT_KEYBOARD;
        inp.u.ki.wVk = (ushort)vk;
        inp.u.ki.dwFlags = KEYEVENTF_KEYUP | ((vk == 0x5B || vk == 0x5C || vk == 0xA3 || vk == 0xA5) ? KEYEVENTF_EXTENDEDKEY : 0u);
        ups.Add(inp);
      }
    }
    if (releaseMouse) {
      if ((GetAsyncKeyState(0x01) & 0x8000) != 0) {
        INPUT m = new INPUT();
        m.type = INPUT_MOUSE;
        m.u.mi.dwFlags = MOUSEEVENTF_LEFTUP;
        ups.Add(m);
      }
      if ((GetAsyncKeyState(0x02) & 0x8000) != 0) {
        INPUT m = new INPUT();
        m.type = INPUT_MOUSE;
        m.u.mi.dwFlags = MOUSEEVENTF_RIGHTUP;
        ups.Add(m);
      }
      if ((GetAsyncKeyState(0x04) & 0x8000) != 0) {
        INPUT m = new INPUT();
        m.type = INPUT_MOUSE;
        m.u.mi.dwFlags = MOUSEEVENTF_MIDDLEUP;
        ups.Add(m);
      }
    }
    if (ups.Count > 0) {
      try { SendInput((uint)ups.Count, ups.ToArray(), Marshal.SizeOf(typeof(INPUT))); } catch { }
    }
  }

  static bool IsInteractiveControlType(ControlType ct) {
    if (ct == null) return false;
    return ct == ControlType.Button || ct == ControlType.MenuItem || ct == ControlType.Hyperlink ||
           ct == ControlType.CheckBox || ct == ControlType.RadioButton || ct == ControlType.TabItem ||
           ct == ControlType.ListItem || ct == ControlType.TreeItem || ct == ControlType.ComboBox ||
           ct == ControlType.SplitButton || ct == ControlType.DataItem || ct == ControlType.Edit;
  }

  static bool RunPatternWithTimeout(ThreadStart action, int timeoutMs, bool[] dispatchedFlag) {
    if (dispatchedFlag != null && dispatchedFlag.Length > 0) dispatchedFlag[0] = true;
    bool failed = false;
    Thread t = new Thread(delegate() {
      try {
        action();
      } catch {
        failed = true;
      }
    });
    t.IsBackground = true;
    t.Start();
    if (t.Join(timeoutMs)) {
      if (failed) {
        if (dispatchedFlag != null && dispatchedFlag.Length > 0) dispatchedFlag[0] = false;
        return false;
      }
      return true;
    }
    // Pattern action is still running past timeout (e.g. button opened a modal Save/Confirm dialog):
    // treat as dispatched so we never freeze the single-threaded worker or double-click with hardware fallback.
    return true;
  }

  static bool IsClickableTopLevel(IntPtr hWnd) {
    if (!IsWindowVisible(hWnd) || IsIconic(hWnd) || !IsWindowEnabled(hWnd)) return false;
    int exStyle = GetWindowLong(hWnd, GWL_EXSTYLE);
    if ((exStyle & WS_EX_TRANSPARENT) != 0) return false;
    int cloaked = 0;
    if (DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) return false;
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

  static bool IsLeafUiControlType(ControlType ct) {
    if (ct == null) return false;
    return ct == ControlType.Button || ct == ControlType.CheckBox || ct == ControlType.RadioButton ||
           ct == ControlType.Hyperlink || ct == ControlType.Edit || ct == ControlType.Image ||
           ct == ControlType.Text || ct == ControlType.ScrollBar || ct == ControlType.Separator ||
           ct == ControlType.Thumb;
  }

  static bool TryInvokeUiaElement(AutomationElement cur, ControlType ct, bool[] dispatchedFlag) {
    if (cur == null) return false;
    if (ct == null) ct = cur.Current.ControlType;
    if (ct == ControlType.Edit) {
      try { cur.SetFocus(); } catch { }
      return false; // Let hardware/caret click place the text caret at the exact clicked offset.
    }
    object pat;
    bool isButtonLike = ct == ControlType.Button || ct == ControlType.MenuItem || ct == ControlType.Hyperlink ||
                        ct == ControlType.SplitButton || ct == ControlType.ListItem || ct == ControlType.TreeItem ||
                        ct == ControlType.TabItem || ct == ControlType.DataItem;
    if (isButtonLike && cur.TryGetCurrentPattern(InvokePattern.Pattern, out pat)) {
      InvokePattern inv = (InvokePattern)pat;
      return RunPatternWithTimeout(delegate() { inv.Invoke(); }, 120, dispatchedFlag);
    }
    if ((ct == ControlType.CheckBox || ct == ControlType.Button || ct == ControlType.MenuItem || ct == ControlType.RadioButton) &&
        cur.TryGetCurrentPattern(TogglePattern.Pattern, out pat)) {
      TogglePattern tog = (TogglePattern)pat;
      return RunPatternWithTimeout(delegate() { tog.Toggle(); }, 120, dispatchedFlag);
    }
    if ((ct == ControlType.TabItem || ct == ControlType.RadioButton || ct == ControlType.ListItem || ct == ControlType.TreeItem || ct == ControlType.MenuItem) &&
        cur.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat)) {
      SelectionItemPattern sel = (SelectionItemPattern)pat;
      return RunPatternWithTimeout(delegate() { sel.Select(); }, 120, dispatchedFlag);
    }
    if ((ct == ControlType.ComboBox || ct == ControlType.SplitButton || ct == ControlType.MenuItem || ct == ControlType.TreeItem) &&
        cur.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat)) {
      ExpandCollapsePattern ec = (ExpandCollapsePattern)pat;
      ExpandCollapseState st = ec.Current.ExpandCollapseState;
      if (st == ExpandCollapseState.Collapsed) {
        return RunPatternWithTimeout(delegate() { ec.Expand(); }, 120, dispatchedFlag);
      }
      if (st == ExpandCollapseState.Expanded) {
        return RunPatternWithTimeout(delegate() { ec.Collapse(); }, 120, dispatchedFlag);
      }
      return true;
    }
    return false;
  }

  // Fast bounded Windows UI Automation direct-hit activation for native Win32/WPF controls.
  // Uses CacheRequest and skips deep tree scans so non-UIA targets fall back immediately to ~10ms
  // motion-preserving SendAtomicHardwareMouse instead of stalling 300-420ms.
  static bool TryUiaCursorlessClick(int x, int y, IntPtr targetTopHwnd) {
    if (targetTopHwnd != IntPtr.Zero && IsHungAppWindow(targetTopHwnd)) return false;
    bool result = false;
    bool[] invokeDispatched = new bool[1];
    Thread t = new Thread(delegate() {
      try {
        Stopwatch sw = Stopwatch.StartNew();
        int targetPid = 0;
        if (targetTopHwnd != IntPtr.Zero) GetWindowThreadProcessId(targetTopHwnd, out targetPid);
        CacheRequest cr = new CacheRequest();
        cr.TreeScope = TreeScope.Element;
        cr.Add(AutomationElement.NativeWindowHandleProperty);
        cr.Add(AutomationElement.ProcessIdProperty);
        cr.Add(AutomationElement.IsEnabledProperty);
        cr.Add(AutomationElement.IsOffscreenProperty);
        cr.Add(AutomationElement.BoundingRectangleProperty);
        cr.Add(AutomationElement.ControlTypeProperty);
        using (cr.Activate()) {
          AutomationElement rawEl = AutomationElement.FromPoint(new System.Windows.Point(x, y));
          AutomationElement el = rawEl != null ? rawEl.GetUpdatedCache(cr) : null;
          if (el != null && sw.ElapsedMilliseconds < 110) {
            TreeWalker walker = TreeWalker.ControlViewWalker;
            AutomationElement cur = el;
            for (int depth = 0; depth < 4 && cur != null && sw.ElapsedMilliseconds < 110; depth++) {
              int nativeHandle = cur.Cached.NativeWindowHandle;
              if (nativeHandle != 0 && IsAtriumOverlayWindow(new IntPtr(nativeHandle))) break;
              if (targetPid != 0 && cur.Cached.ProcessId != 0 && cur.Cached.ProcessId != targetPid) break;
              if (!cur.Cached.IsEnabled || cur.Cached.IsOffscreen) return;
              System.Windows.Rect rect = cur.Cached.BoundingRectangle;
              if (rect.IsEmpty || x < rect.Left - 2 || x > rect.Right + 2 || y < rect.Top - 2 || y > rect.Bottom + 2) {
                return;
              }
              ControlType ct = cur.Cached.ControlType;
              if (ct == ControlType.Window || ct == ControlType.Pane || ct == ControlType.Document || ct == ControlType.Group || ct == ControlType.Custom) {
                break;
              }
              if (TryInvokeUiaElement(cur, ct, invokeDispatched)) {
                result = true;
                return;
              }
              if (ct == ControlType.Edit) return;
              cur = walker.GetParent(cur, cr);
            }
          }
        }
      } catch {
        result = false;
      }
    });
    t.IsBackground = true;
    t.Start();
    if (t.Join(130)) return result;
    return invokeDispatched[0];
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
  // Z-order EnumWindows + ChildWindowFromPointEx + PostMessage / motion-preserving SendInput.
  // Returns null when dispatched normally, or [rootHwnd, title] if expectedRootHwnd drifted (stale click aborted).
  public static string[] Mouse(string action, int x, int y, int endX, int endY, int deltaX, int deltaY, string button, long expectedRootHwnd) {
    Init();
    string btn = string.IsNullOrEmpty(button) ? "left" : button;
    POINT pt;
    pt.X = x;
    pt.Y = y;
    // Keep WM_NCHITTEST transparency filtering enabled for scroll (as well as clicks/drags)
    // so transparent overlays and invisible DWM borders never swallow WM_MOUSEWHEEL.
    bool needHit = action != "move";
    bool checkNonClient = action != "move" && action != "scroll";
    int topHit;
    IntPtr target = ResolveTargetWindow(pt, out topHit, needHit);
    if (target == IntPtr.Zero) {
      if (action == "move") return null;
      SendAtomicHardwareMouse(action, x, y, endX, endY, deltaX, deltaY, btn);
      return null;
    }

    IntPtr topHwnd = GetAncestor(target, GA_ROOT);
    if (topHwnd == IntPtr.Zero) topHwnd = target;

    if (expectedRootHwnd != 0 && action != "move" && action != "scroll" && action != "up" && topHwnd != IntPtr.Zero) {
      long actualRoot = topHwnd.ToInt64();
      if (actualRoot != 0 && actualRoot != expectedRootHwnd) {
        return new string[] { actualRoot.ToString(), GetWindowTitleText(topHwnd) };
      }
    }

    if (action != "move" && action != "scroll" && action != "up" && topHwnd != IntPtr.Zero) {
      if (GetForegroundWindow() != topHwnd) {
        FocusWindow(topHwnd.ToInt64());
        if (GetForegroundWindow() != topHwnd) Thread.Sleep(8);
      }
    }

    IntPtr screenLParam = MakeLParam(x, y);
    if (checkNonClient) {
      int hit = HTCLIENT;
      if (target == topHwnd && topHit != 0) {
        hit = topHit;
      } else {
        IntPtr hitRes;
        IntPtr hitOk = SendMessageTimeout(target, WM_NCHITTEST, IntPtr.Zero, screenLParam, SMTO_ABORTIFHUNG, 90, out hitRes);
        hit = hitOk != IntPtr.Zero ? hitRes.ToInt32() : HTCLIENT;
      }

      if (hit != HTCLIENT && hit > 0) {
        if (action == "click" && btn == "left") {
          if (hit == HTCLOSE) {
            PostMessage(topHwnd, WM_SYSCOMMAND, new IntPtr(SC_CLOSE), screenLParam);
            return null;
          }
          if (hit == HTMINBUTTON) {
            ShowWindowAsync(topHwnd, 6);
            return null;
          }
          if (hit == HTMAXBUTTON) {
            ShowWindowAsync(topHwnd, IsZoomed(topHwnd) ? 9 : 3);
            return null;
          }
        }
        if (action == "double_click" && hit == HTCAPTION) {
          ShowWindowAsync(topHwnd, IsZoomed(topHwnd) ? 9 : 3);
          return null;
        }
        if (action == "drag" && hit == HTCAPTION) {
          RECT winRect;
          if (GetWindowRect(topHwnd, out winRect)) {
            bool hiRes = BeginHiResTimer();
            try {
              int steps = 16;
              for (int i = 1; i <= steps; i++) {
                double u = (double)i / steps;
                double ease = u * u * (3.0 - 2.0 * u);
                int nx = winRect.Left + (int)Math.Round((endX - x) * ease);
                int ny = winRect.Top + (int)Math.Round((endY - y) * ease);
                SetWindowPos(topHwnd, IntPtr.Zero, nx, ny, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
                Thread.Sleep(8);
              }
            } finally {
              EndHiResTimer(hiRes);
            }
            return null;
          }
        }
      }
    }

    if (action == "move") {
      POINT cpt = pt;
      ScreenToClient(target, ref cpt);
      PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, MakeLParam(cpt.X, cpt.Y));
      return null;
    }
    if (action == "scroll") {
      // Pure cursorless wheel dispatch: split multi-notch scrolls (>=240px) into crisp 120-unit notches
      // spaced ~14ms apart so scrolling glides smoothly across frames while keeping physical cursor free.
      bool posted = false;
      int stepsY = Math.Abs(deltaY) >= 240 ? Math.Min(6, Math.Max(2, Math.Abs(deltaY) / 120)) : (deltaY != 0 ? 1 : 0);
      int stepsX = Math.Abs(deltaX) >= 240 ? Math.Min(6, Math.Max(2, Math.Abs(deltaX) / 120)) : (deltaX != 0 ? 1 : 0);
      int totalSteps = Math.Max(stepsY, stepsX);
      bool hiRes = totalSteps > 1 ? BeginHiResTimer() : false;
      try {
        int remY = deltaY;
        int remX = deltaX;
        for (int i = 0; i < totalSteps; i++) {
          if (remY != 0) {
            int curY = (i == totalSteps - 1 || stepsY <= 1)
              ? remY
              : (remY > 0 ? Math.Min(120, remY) : Math.Max(-120, remY));
            remY -= curY;
            if (curY != 0) {
              posted = PostMessage(target, WM_MOUSEWHEEL, MakeWheelWParam(-curY, 0), screenLParam) || posted;
            }
          }
          if (remX != 0) {
            int curX = (i == totalSteps - 1 || stepsX <= 1)
              ? remX
              : (remX > 0 ? Math.Min(120, remX) : Math.Max(-120, remX));
            remX -= curX;
            if (curX != 0) {
              posted = PostMessage(target, WM_MOUSEHWHEEL, MakeWheelWParam(curX, 0), screenLParam) || posted;
            }
          }
          if (i < totalSteps - 1) Thread.Sleep(14);
        }
      } finally {
        EndHiResTimer(hiRes);
      }
      if (posted) return null;
      SendAtomicHardwareMouse("scroll", x, y, endX, endY, deltaX, deltaY, btn);
      return null;
    }
    if (action == "click") {
      bool preferHw = PrefersHardwarePointerInput(target) || PrefersHardwarePointerInput(topHwnd);
      if (btn == "left" && !preferHw && TryUiaCursorlessClick(x, y, topHwnd)) {
        return null;
      }
      SendAtomicHardwareMouse("click", x, y, endX, endY, deltaX, deltaY, btn);
      return null;
    }
    if (action == "double_click" || action == "right_click" || action == "middle_click" ||
        action == "down" || action == "up" || action == "drag") {
      SendAtomicHardwareMouse(action, x, y, endX, endY, deltaX, deltaY, btn);
      return null;
    }
    return null;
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
    bool hiRes = text.Length > 32 ? BeginHiResTimer() : false;
    try {
      List<INPUT> batch = new List<INPUT>(64);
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

        if (batch.Count >= 64) {
          FlushBatch(batch);
          Thread.Sleep(1);
        }
      }
      FlushBatch(batch);
    } finally {
      EndHiResTimer(hiRes);
    }
  }

  static void FlushBatch(List<INPUT> batch) {
    if (batch.Count == 0) return;
    DispatchInput(batch.ToArray());
    batch.Clear();
  }

  public static void KeyChord(int[] vks, bool[] exts) {
    Init();
    if (vks == null || vks.Length == 0) return;
    bool hiRes = BeginHiResTimer();
    try {
      for (int i = 0; i < vks.Length; i++) {
        bool ext = (exts != null && i < exts.Length) ? exts[i] : false;
        SendVk((ushort)vks[i], ext, false);
      }
      Thread.Sleep(12);
      for (int i = vks.Length - 1; i >= 0; i--) {
        bool ext = (exts != null && i < exts.Length) ? exts[i] : false;
        SendVk((ushort)vks[i], ext, true);
      }
    } finally {
      EndHiResTimer(hiRes);
    }
  }

  public static AtriumWinInfo[] ListWindows() {
    Init();
    List<AtriumWinInfo> list = new List<AtriumWinInfo>();
    Dictionary<int, string> pidCache = new Dictionary<int, string>();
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
      if (IsAtriumOverlayTitle(title)) return true;
      RECT r;
      if (DwmGetWindowAttribute(hWnd, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) {
        if (!GetWindowRect(hWnd, out r)) return true;
      }
      int w = r.Right - r.Left;
      int h = r.Bottom - r.Top;
      if (w < 40 || h < 30) return true;
      int pid = 0;
      GetWindowThreadProcessId(hWnd, out pid);
      string procName = GetProcessNameFast(pid, pidCache);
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
    if (maxCount <= 0) maxCount = 50;
    IntPtr hwnd = IntPtr.Zero;
    string winTitle = "";
    try {
      hwnd = targetHwnd != 0 ? new IntPtr(targetHwnd) : IntPtr.Zero;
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
      if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || IsHungAppWindow(hwnd)) return new AtriumElementInfo[0];
      winTitle = GetWindowTitleText(hwnd);
    } catch {
      return new AtriumElementInfo[0];
    }

    object listLock = new object();
    List<AtriumElementInfo> outList = new List<AtriumElementInfo>();
    IntPtr capturedHwnd = hwnd;
    string capturedTitle = winTitle;
    int limit = maxCount;
    Thread t = new Thread(delegate() {
      try {
        Stopwatch sw = Stopwatch.StartNew();
        CacheRequest cr = new CacheRequest();
        cr.TreeScope = TreeScope.Element | TreeScope.Children;
        cr.TreeFilter = Automation.ControlViewCondition;
        cr.Add(AutomationElement.ControlTypeProperty);
        cr.Add(AutomationElement.IsEnabledProperty);
        cr.Add(AutomationElement.IsOffscreenProperty);
        cr.Add(AutomationElement.BoundingRectangleProperty);
        cr.Add(AutomationElement.IsPasswordProperty);
        cr.Add(AutomationElement.NameProperty);
        cr.Add(AutomationElement.AutomationIdProperty);
        using (cr.Activate()) {
          AutomationElement rawRoot = AutomationElement.FromHandle(capturedHwnd);
          if (rawRoot == null) return;
          AutomationElement root = rawRoot.GetUpdatedCache(cr);
          if (root == null) return;
          Queue<KeyValuePair<AutomationElement, int>> q = new Queue<KeyValuePair<AutomationElement, int>>();
          q.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
          HashSet<string> seen = new HashSet<string>();
          int visited = 0;
          while (q.Count > 0 && visited < 500 && sw.ElapsedMilliseconds < 700) {
            int curCount;
            lock (listLock) { curCount = outList.Count; }
            if (curCount >= limit) break;
            KeyValuePair<AutomationElement, int> node = q.Dequeue();
            AutomationElement el = node.Key;
            int depth = node.Value;
            visited++;
            if (el == null) continue;
            try {
              ControlType ct = null;
              if (depth > 0) {
                ct = el.Cached.ControlType;
                if (IsInteractiveControlType(ct) && el.Cached.IsEnabled && !el.Cached.IsOffscreen) {
                  System.Windows.Rect r = el.Cached.BoundingRectangle;
                  if (!r.IsEmpty && r.Width >= 6 && r.Height >= 6 && r.Width <= 3200 && r.Height <= 2000) {
                    bool isPwd = false;
                    try { isPwd = el.Cached.IsPassword; } catch { }
                    string role = isPwd ? "PasswordEdit" : (ct != null ? ct.ProgrammaticName.Replace("ControlType.", "") : "Control");
                    string name = "";
                    bool keep = true;
                    if (isPwd) {
                      name = "[Password field]";
                    } else {
                      name = (el.Cached.Name ?? "").Trim();
                      if (string.IsNullOrEmpty(name)) name = (el.Cached.AutomationId ?? "").Trim();
                      if (string.IsNullOrEmpty(name) && ct != ControlType.Edit) keep = false;
                      if (name.Length > 72) name = name.Substring(0, 69) + "...";
                    }
                    if (keep) {
                      int exX = (int)Math.Round(r.Left);
                      int exY = (int)Math.Round(r.Top);
                      int exW = (int)Math.Round(r.Width);
                      int exH = (int)Math.Round(r.Height);
                      string dedupKey = role + ":" + name + ":" + (exX / 8) + ":" + (exY / 8);
                      if (seen.Add(dedupKey)) {
                        AtriumElementInfo info = new AtriumElementInfo();
                        info.role = role;
                        info.name = name;
                        info.x = exX;
                        info.y = exY;
                        info.width = exW;
                        info.height = exH;
                        info.windowTitle = capturedTitle;
                        info.windowHwnd = capturedHwnd.ToInt64().ToString();
                        info.isPassword = isPwd;
                        lock (listLock) { outList.Add(info); }
                      }
                    }
                  }
                }
              }
              if (depth < 12 && sw.ElapsedMilliseconds < 700 && (depth == 0 || !IsLeafUiControlType(ct))) {
                AutomationElement expanded = depth == 0 ? el : el.GetUpdatedCache(cr);
                AutomationElementCollection children = expanded != null ? expanded.CachedChildren : null;
                if (children != null) {
                  int childLimit = Math.Min(children.Count, 80);
                  for (int ci = 0; ci < childLimit && sw.ElapsedMilliseconds < 700; ci++) {
                    q.Enqueue(new KeyValuePair<AutomationElement, int>(children[ci], depth + 1));
                  }
                }
              }
            } catch {
              /* skip transient UIA elements */
            }
          }
        }
      } catch {
        /* graceful fallback when UIA is unavailable */
      }
    });
    t.IsBackground = true;
    t.Start();
    t.Join(800);

    AtriumElementInfo[] snapshot;
    lock (listLock) {
      snapshot = outList.ToArray();
    }
    Array.Sort(snapshot, delegate(AtriumElementInfo a, AtriumElementInfo b) {
      int rowCmp = (a.y / 14).CompareTo(b.y / 14);
      return rowCmp != 0 ? rowCmp : a.x.CompareTo(b.x);
    });
    return snapshot;
  }

  public static bool FocusWindow(long rawHwnd) {
    Init();
    IntPtr hWnd = new IntPtr(rawHwnd);
    if (!IsWindow(hWnd) || IsHungAppWindow(hWnd)) return false;
    if (IsIconic(hWnd)) ShowWindowAsync(hWnd, 9);
    BringWindowToTop(hWnd);
    if (SetForegroundWindow(hWnd) && GetForegroundWindow() == hWnd) {
      return true;
    }
    IntPtr fg = GetForegroundWindow();
    if (fg == IntPtr.Zero || fg == hWnd || IsHungAppWindow(fg) || IsAtriumOverlayWindow(fg)) {
      return SetForegroundWindow(hWnd);
    }
    uint curTid = GetCurrentThreadId();
    int fgPid = 0;
    uint fgTid = GetWindowThreadProcessId(fg, out fgPid);
    if (fgTid == 0 || fgTid == curTid || (hostPid != 0 && fgPid == hostPid)) {
      return SetForegroundWindow(hWnd);
    }
    bool attached = AttachThreadInput(fgTid, curTid, true);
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
    if (!IsWindow(hWnd) || IsHungAppWindow(hWnd)) return false;
    int cmd = state == "minimize" ? 6 : (state == "maximize" ? 3 : 9);
    return ShowWindowAsync(hWnd, cmd);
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
  $reqId = $null
  try {
    $req = $line | ConvertFrom-Json
    $reqId = $req._id
    $op = [string]$req.op
    $res = $null
    if ($op -eq 'cursor') {
      $c = [AtriumDesktopHost]::Cursor()
      $res = @{ ok = $true; x = [int]$c[0]; y = [int]$c[1] }
    } elseif ($op -eq 'resolvePoint') {
      $rp = [AtriumDesktopHost]::ResolvePointInfo([int]$req.x, [int]$req.y)
      $res = @{ ok = $true; hwnd = [string]$rp[0]; title = [string]$rp[1]; rootHwnd = [string]$rp[2] }
    } elseif ($op -eq 'pressedKeys') {
      $ks = [AtriumDesktopHost]::PressedKeys()
      $res = @{ ok = $true; keys = @($ks) }
    } elseif ($op -eq 'releaseInputs') {
      [AtriumDesktopHost]::ReleaseHeldInputs([bool]$req.releaseMouse)
      $res = @{ ok = $true }
    } elseif ($op -eq 'windows') {
      $w = [AtriumDesktopHost]::ListWindows()
      $res = @{ ok = $true; windows = @($w) }
    } elseif ($op -eq 'elements') {
      $els = [AtriumDesktopHost]::ListElements([long]$req.hwnd, [int]$req.maxCount)
      $res = @{ ok = $true; elements = @($els) }
    } elseif ($op -eq 'snapshotMeta') {
      $w = [AtriumDesktopHost]::ListWindows()
      $els = @()
      if ([bool]$req.includeElements) {
        $fgHwnd = 0L
        foreach ($item in $w) {
          if ($item.foreground -and -not $item.minimized) { $fgHwnd = [long]$item.hwnd; break }
        }
        $els = [AtriumDesktopHost]::ListElements($fgHwnd, [int]$req.maxCount)
      }
      $res = @{ ok = $true; windows = @($w); elements = @($els) }
    } elseif ($op -eq 'mouse') {
      $expectedRoot = 0L
      if ($null -ne $req.expectedRootHwnd) { $expectedRoot = [long]$req.expectedRootHwnd }
      $stale = [AtriumDesktopHost]::Mouse([string]$req.action, [int]$req.x, [int]$req.y, [int]$req.endX, [int]$req.endY, [int]$req.deltaX, [int]$req.deltaY, [string]$req.button, $expectedRoot)
      if ($null -ne $stale -and $stale.Length -ge 2) {
        $res = @{ ok = $true; staleTarget = $true; rootHwnd = [string]$stale[0]; title = [string]$stale[1] }
      } else {
        $res = @{ ok = $true }
      }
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
    $res._id = $reqId
    Write-Output ($res | ConvertTo-Json -Depth 5 -Compress)
  } catch {
    $errMsg = $_.Exception.Message
    Write-Output (@{ ok = $false; _id = $reqId; error = $errMsg } | ConvertTo-Json -Compress)
  }
}
`

interface PendingRequest {
  id: number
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
    if (wName === 'Atrium Virtual Cursor' || wName === 'Atrium HUD' || wName === 'Atrium Screen Annotations' || wName === 'Atrium Live' || wName === 'Atrium Skydive') continue;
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
  private nextReqId = 1
  private generation = 0
  private lastAbortReason = 'Desktop operation aborted.'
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

  /** Cancels any hung in-flight or queued desktop operations and recycles the PowerShell worker immediately. */
  abortPending(reason = 'Desktop operation aborted.'): void {
    this.generation += 1
    this.lastAbortReason = reason
    const hadPending = Boolean(this.pending)
    this.failPending(reason)
    if (hadPending && this.proc) {
      this.detachAndKill(this.proc)
    }
    this.queue = Promise.resolve()
  }

  /** Resolves the clickable target window underneath (x, y) while skipping Atrium overlays. */
  async resolvePoint(x: number, y: number): Promise<{ hwnd: string; rootHwnd: string; title: string }> {
    if (process.platform !== 'win32') return { hwnd: '0', rootHwnd: '0', title: '' }
    const res = await this.request({ op: 'resolvePoint', x: Math.round(x), y: Math.round(y) }, 2_000)
    return {
      hwnd: String(res.hwnd ?? '0'),
      rootHwnd: String(res.rootHwnd ?? res.hwnd ?? '0'),
      title: String(res.title ?? ''),
    }
  }

  /** Returns currently depressed user keyboard virtual-key codes on Windows for physical takeover detection. */
  async pressedKeys(): Promise<number[]> {
    if (process.platform !== 'win32') return []
    const res = await this.request({ op: 'pressedKeys' }, 2_000)
    const raw = Array.isArray(res.keys) ? res.keys : []
    return raw.map((k) => Number(k)).filter((k) => Number.isFinite(k) && k > 0)
  }

  /** Releases any stuck modifier keys (and optionally held mouse buttons) on abort or human takeover. */
  async releaseHeldInputs(releaseMouse = false): Promise<void> {
    if (process.platform !== 'win32') return
    await this.request({ op: 'releaseInputs', releaseMouse }, 2_500).catch(() => undefined)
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
    const res = await this.request({ op: 'cursor' }, 3_000)
    return { x: Number(res.x ?? 0), y: Number(res.y ?? 0) }
  }

  /** Lists interactive UI Automation controls in the active (or specified) desktop window. */
  async listElements(opts?: {
    hwnd?: string
    maxCount?: number
  }): Promise<
    Array<{
      role: string
      name: string
      x: number
      y: number
      width: number
      height: number
      windowTitle?: string
      windowHwnd?: string
      isPassword?: boolean
    }>
  > {
    if (process.platform !== 'win32') return []
    const res = await this.request(
      {
        op: 'elements',
        hwnd: Number(opts?.hwnd ?? 0) || 0,
        maxCount: opts?.maxCount ?? 50,
      },
      3_000,
    )
    const raw = Array.isArray(res.elements) ? res.elements : []
    return this.mapElementRows(raw)
  }

  /** Fetches visible windows and foreground UIA elements in a single worker round-trip. */
  async snapshotMeta(opts?: {
    includeElements?: boolean
    maxCount?: number
  }): Promise<{
    windows: DesktopWindowInfo[]
    elements: Array<{
      role: string
      name: string
      x: number
      y: number
      width: number
      height: number
      windowTitle?: string
      windowHwnd?: string
      isPassword?: boolean
    }>
  }> {
    if (process.platform !== 'win32') {
      const windows = await this.listWindows().catch(() => [] as DesktopWindowInfo[])
      return { windows, elements: [] }
    }
    const res = await this.request(
      {
        op: 'snapshotMeta',
        includeElements: opts?.includeElements !== false,
        maxCount: opts?.maxCount ?? 50,
      },
      3_500,
    )
    return {
      windows: this.mapWindowRows(res.windows),
      elements: this.mapElementRows(res.elements),
    }
  }

  private mapElementRows(rawInput: unknown): Array<{
    role: string
    name: string
    x: number
    y: number
    width: number
    height: number
    windowTitle?: string
    windowHwnd?: string
    isPassword?: boolean
  }> {
    const raw = Array.isArray(rawInput) ? rawInput : []
    return raw.map((e: Record<string, unknown>) => ({
      role: String(e.role ?? 'Control'),
      name: String(e.name ?? ''),
      x: Number(e.x ?? 0),
      y: Number(e.y ?? 0),
      width: Number(e.width ?? 0),
      height: Number(e.height ?? 0),
      ...(typeof e.windowTitle === 'string' && e.windowTitle ? { windowTitle: e.windowTitle } : {}),
      ...(typeof e.windowHwnd === 'string' && e.windowHwnd ? { windowHwnd: e.windowHwnd } : {}),
      ...(e.isPassword ? { isPassword: true } : {}),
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
    const res = await this.request({ op: 'windows' }, 4_000)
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
    expectedRootHwnd?: string
  }): Promise<{ staleTarget?: boolean; rootHwnd?: string; title?: string }> {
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
      return {}
    }
    if (process.platform === 'linux') {
      await this.runLinuxMouse(opts)
      return {}
    }
    const res = await this.request({
      op: 'mouse',
      action: opts.action,
      x: Math.round(opts.x),
      y: Math.round(opts.y),
      endX: Math.round(opts.endX ?? opts.x),
      endY: Math.round(opts.endY ?? opts.y),
      deltaX: Math.round(opts.deltaX ?? 0),
      deltaY: Math.round(opts.deltaY ?? 0),
      button: opts.button ?? 'left',
      expectedRootHwnd: opts.expectedRootHwnd ? Number(opts.expectedRootHwnd) || 0 : 0,
    })
    if (res.staleTarget) {
      return {
        staleTarget: true,
        rootHwnd: String(res.rootHwnd ?? '0'),
        title: String(res.title ?? ''),
      }
    }
    return {}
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

  private detachAndKill(child: ChildProcessWithoutNullStreams): void {
    if (this.proc === child) this.proc = null
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }

  dispose(): void {
    this.disposed = true
    this.failPending('Desktop worker disposed.')
    if (this.proc) {
      this.detachAndKill(this.proc)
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
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, ATRIUM_HOST_PID: String(process.pid) },
        },
      )
      this.proc = child
      let ready = false
      let settledBoot = false
      let stderrTail = ''
      const settleBootError = (err: Error) => {
        if (settledBoot) return
        settledBoot = true
        clearTimeout(bootTimer)
        reject(err)
      }
      const bootTimer = setTimeout(() => {
        if (!ready) {
          this.detachAndKill(child)
          settleBootError(
            new Error(`Windows desktop helper timed out while initializing.${stderrTail ? ` Details: ${stderrTail}` : ''}`),
          )
        }
      }, 15_000)

      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-600)
      })
      child.stdin.on('error', (err) => {
        if (this.proc !== child) return
        this.detachAndKill(child)
        this.failPending(`Windows desktop helper pipe error: ${err.message}`)
      })
      child.on('error', (err) => {
        if (this.proc !== child) return
        this.detachAndKill(child)
        if (!ready) settleBootError(new Error(`Windows desktop helper failed to spawn: ${err.message}`))
        this.failPending(`Windows desktop helper error: ${err.message}`)
      })

      const rl = createInterface({ input: child.stdout })
      rl.on('line', (line) => {
        if (this.proc !== child) return
        const trimmed = line.trim()
        if (!trimmed || !trimmed.startsWith('{')) return
        if (!ready) {
          try {
            const initMsg = JSON.parse(trimmed) as { ready?: boolean }
            if (initMsg.ready) {
              ready = true
              settledBoot = true
              clearTimeout(bootTimer)
              resolve()
              return
            }
          } catch {
            return
          }
          return
        }
        const cur = this.pending
        if (!cur) return
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          // Ignore stray non-protocol stdout lines instead of desyncing subsequent requests.
          return
        }
        if (parsed._id !== undefined && Number(parsed._id) !== cur.id) {
          return
        }
        this.pending = null
        clearTimeout(cur.timer)
        if (parsed.ok === false && typeof parsed.error === 'string' && parsed.error) {
          cur.reject(new Error(parsed.error))
        } else {
          cur.resolve(parsed)
        }
      })

      child.on('exit', (code) => {
        clearTimeout(bootTimer)
        rl.close()
        if (this.proc !== child) return
        this.proc = null
        if (!ready) {
          settleBootError(new Error(`Windows desktop helper exited during startup (code ${code ?? 'null'}). ${stderrTail}`))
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

  private request(payload: Record<string, unknown>, timeoutMs = 8_000): Promise<Record<string, unknown>> {
    const reqGen = this.generation
    const run = this.queue.then(async () => {
      if (this.generation !== reqGen) {
        throw new Error(this.lastAbortReason)
      }
      const child = await this.ensureStarted()
      if (this.generation !== reqGen) {
        throw new Error(this.lastAbortReason)
      }
      const reqId = this.nextReqId++
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        if (this.proc !== child || child.killed || child.exitCode !== null || !child.stdin.writable) {
          this.detachAndKill(child)
          reject(new Error(`Desktop operation "${String(payload.op)}" failed: worker stdin closed.`))
          return
        }
        const timer = setTimeout(() => {
          if (this.pending?.id === reqId) {
            this.pending = null
          }
          this.detachAndKill(child)
          reject(new Error(`Desktop operation "${String(payload.op)}" timed out.`))
        }, timeoutMs)
        this.pending = { id: reqId, resolve, reject, timer }
        try {
          child.stdin.write(`${JSON.stringify({ ...payload, _id: reqId })}\n`, 'utf8')
        } catch (err) {
          clearTimeout(timer)
          if (this.pending?.id === reqId) this.pending = null
          this.detachAndKill(child)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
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
