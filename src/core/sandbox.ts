// OS-level command sandboxing for Atrium.
// - Windows: native Win32 Restricted Token + Low Integrity (MIC S-1-16-4096) + Job Object (KILL_ON_JOB_CLOSE).
// - macOS: native Seatbelt `/usr/bin/sandbox-exec` SBPL profile.
// - Linux: Bubblewrap (`bwrap`) root-read-only namespace when installed.
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { SandboxCapabilities, SandboxMode } from '../shared/types.ts'
import { buildSandboxProxyEnv, startSandboxNetworkProxy, type RunningSandboxProxy } from './sandboxProxy.ts'

const execFileAsync = promisify(execFile)

const OUTPUT_LIMIT = 100_000
const STREAM_INTERVAL_MS = 180
const WIN_SANDBOX_VERSION = 'v2'

export interface SandboxedCommandResult {
  output: string
  isError: boolean
  exitCode: number | null
}

const dirIntegrityLevel = new Map<string, 'low' | 'medium'>()
let cachedWinExe: string | null = null
let winCompilePromise: Promise<string | null> | null = null
let cachedBwrapPath: string | null | undefined

export function winCscPath(): string | null {
  const root = process.env.SystemRoot || 'C:\\Windows'
  const candidates = [
    join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(root, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ]
  return candidates.find((p) => existsSync(p)) ?? null
}

function findBwrapSync(): string | null {
  if (cachedBwrapPath !== undefined) return cachedBwrapPath
  if (process.platform !== 'linux') {
    cachedBwrapPath = null
    return null
  }
  try {
    const out = execFileSync('which', ['bwrap'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    cachedBwrapPath = out || null
  } catch {
    cachedBwrapPath = null
  }
  return cachedBwrapPath
}

export function detectSandboxCapabilities(): SandboxCapabilities {
  if (process.platform === 'win32') {
    const csc = winCscPath()
    return {
      platform: 'win32',
      supported: true,
      backend: 'Windows Restricted Token + Low Integrity (MIC) + Job Object',
      details: csc
        ? 'Kernel-enforced Low Mandatory Integrity Control blocks writes outside allowed paths. Network rules go through a local proxy, so only programs that honor HTTP(S)_PROXY are filtered; raw connections are not blocked on Windows.'
        : 'Uses PowerShell Win32 P/Invoke Restricted Token & Low Integrity isolation. Network rules go through a local proxy and only cover programs that honor HTTP(S)_PROXY.',
    }
  }
  if (process.platform === 'darwin') {
    const hasSeatbelt = existsSync('/usr/bin/sandbox-exec')
    return {
      platform: 'darwin',
      supported: hasSeatbelt,
      backend: 'macOS Seatbelt (sandbox-exec)',
      details: hasSeatbelt
        ? 'Uses /usr/bin/sandbox-exec SBPL profile to confine writes to the workspace and optionally block network access.'
        : '/usr/bin/sandbox-exec was not found on this macOS system.',
    }
  }
  if (process.platform === 'linux') {
    const bwrap = findBwrapSync()
    return {
      platform: 'linux',
      supported: Boolean(bwrap),
      backend: 'Linux Bubblewrap (bwrap)',
      details: bwrap
        ? `Using ${bwrap} with read-only root bind. Blocking the network unshares it completely; a domain allowlist only covers programs that honor HTTP(S)_PROXY.`
        : 'Install bubblewrap (`bwrap`) to enable OS namespace filesystem and network sandboxing.',
    }
  }
  return {
    platform: process.platform,
    supported: false,
    backend: 'Unsupported',
    details: `OS sandboxing is not implemented for platform "${process.platform}".`,
  }
}

const WIN_SANDBOX_CS = `
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static class AtriumWinSandbox {
  [StructLayout(LayoutKind.Sequential)]
  struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }

  [StructLayout(LayoutKind.Sequential)]
  struct TOKEN_MANDATORY_LABEL { public SID_AND_ATTRIBUTES Label; }

  [StructLayout(LayoutKind.Sequential)]
  struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public bool bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public uint dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  const uint TOKEN_ALL_ACCESS = 0x000F01FF;
  const uint DISABLE_MAX_PRIVILEGE = 0x1;
  const uint LUA_TOKEN = 0x4;
  const int TokenIntegrityLevel = 25;
  const uint SE_GROUP_INTEGRITY = 0x20;
  const uint HANDLE_FLAG_INHERIT = 0x1;
  const uint STARTF_USESTDHANDLES = 0x00000100;
  const uint CREATE_NO_WINDOW = 0x08000000;
  const uint CREATE_SUSPENDED = 0x00000004;
  const uint CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  const uint INFINITE = 0xFFFFFFFF;

  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr h, uint acc, out IntPtr tok);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool CreateRestrictedToken(IntPtr h, uint flags, uint dc, IntPtr ds, uint pc, IntPtr dp, uint rc, IntPtr rs, out IntPtr nt);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSidToSid(string sid, out IntPtr psid);
  [DllImport("advapi32.dll", SetLastError = true)] static extern uint GetLengthSid(IntPtr psid);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr tok, int cls, ref TOKEN_MANDATORY_LABEL info, uint len);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessAsUser(IntPtr hToken, string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out IntPtr readPipe, out IntPtr writePipe, ref SECURITY_ATTRIBUTES sa, uint size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFile(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint len);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr hThread);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr hHandle, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr hProcess, out uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr hObject);

  static Thread PumpPipe(IntPtr readHandle, Stream target) {
    var thread = new Thread(() => {
      try {
        using (var fs = new FileStream(new SafeFileHandle(readHandle, ownsHandle: true), FileAccess.Read)) {
          byte[] buf = new byte[4096];
          int n;
          while ((n = fs.Read(buf, 0, buf.Length)) > 0) {
            target.Write(buf, 0, n);
            target.Flush();
          }
        }
      } catch { }
    });
    thread.IsBackground = true;
    thread.Start();
    return thread;
  }

  static int Main(string[] args) {
    string cmdB64 = Environment.GetEnvironmentVariable("ATRIUM_SB_CMD_B64");
    string cwd = Environment.GetEnvironmentVariable("ATRIUM_SB_CWD") ?? Environment.CurrentDirectory;
    if (string.IsNullOrEmpty(cmdB64)) {
      Console.Error.WriteLine("Missing ATRIUM_SB_CMD_B64");
      return 125;
    }
    string command = Encoding.UTF8.GetString(Convert.FromBase64String(cmdB64));

    IntPtr curTok;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, out curTok)) {
      Console.Error.WriteLine("OpenProcessToken failed: " + Marshal.GetLastWin32Error());
      return 125;
    }
    IntPtr rTok;
    if (!CreateRestrictedToken(curTok, DISABLE_MAX_PRIVILEGE | LUA_TOKEN, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out rTok)) {
      Console.Error.WriteLine("CreateRestrictedToken failed: " + Marshal.GetLastWin32Error());
      return 125;
    }
    IntPtr lowSid;
    if (!ConvertStringSidToSid("S-1-16-4096", out lowSid)) {
      Console.Error.WriteLine("ConvertStringSidToSid failed: " + Marshal.GetLastWin32Error());
      return 125;
    }
    TOKEN_MANDATORY_LABEL tml = new TOKEN_MANDATORY_LABEL();
    tml.Label.Sid = lowSid;
    tml.Label.Attributes = SE_GROUP_INTEGRITY;
    uint tmlLen = (uint)Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL)) + GetLengthSid(lowSid);
    if (!SetTokenInformation(rTok, TokenIntegrityLevel, ref tml, tmlLen)) {
      Console.Error.WriteLine("SetTokenInformation failed: " + Marshal.GetLastWin32Error());
      return 125;
    }

    SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
    sa.nLength = Marshal.SizeOf(sa);
    sa.bInheritHandle = true;

    IntPtr outR, outW, errR, errW;
    CreatePipe(out outR, out outW, ref sa, 0);
    CreatePipe(out errR, out errW, ref sa, 0);
    SetHandleInformation(outR, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(errR, HANDLE_FLAG_INHERIT, 0);
    IntPtr nulIn = CreateFile("NUL", 0x80000000, 3, ref sa, 3, 0, IntPtr.Zero);

    STARTUPINFO si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(si);
    // Avoid inheriting the Medium-integrity interactive desktop so Low-integrity children init user32 cleanly.
    si.lpDesktop = "";
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = nulIn;
    si.hStdOutput = outW;
    si.hStdError = errW;

    string sysRoot = Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\\Windows";
    string cmdExe = Path.Combine(sysRoot, "System32", "cmd.exe");
    string cmdLine = "\\"" + cmdExe + "\\" /d /s /c \\"" + command + "\\"";

    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job != IntPtr.Zero) {
      JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      SetInformationJobObject(job, 9, ref jeli, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
    }

    PROCESS_INFORMATION pi;
    bool ok = CreateProcessAsUser(rTok, cmdExe, cmdLine, IntPtr.Zero, IntPtr.Zero, true, CREATE_NO_WINDOW | CREATE_SUSPENDED, IntPtr.Zero, cwd, ref si, out pi);
    if (!ok) {
      ok = CreateProcessAsUser(rTok, cmdExe, cmdLine, IntPtr.Zero, IntPtr.Zero, true, CREATE_NO_WINDOW | CREATE_SUSPENDED | CREATE_BREAKAWAY_FROM_JOB, IntPtr.Zero, cwd, ref si, out pi);
    }
    int lastErr = Marshal.GetLastWin32Error();

    CloseHandle(outW);
    CloseHandle(errW);
    if (nulIn != IntPtr.Zero && nulIn != new IntPtr(-1)) CloseHandle(nulIn);

    if (!ok) {
      CloseHandle(outR);
      CloseHandle(errR);
      Console.Error.WriteLine("CreateProcessAsUser failed: " + lastErr);
      return 125;
    }

    if (job != IntPtr.Zero) AssignProcessToJobObject(job, pi.hProcess);
    ResumeThread(pi.hThread);

    Thread tOut = PumpPipe(outR, Console.OpenStandardOutput());
    Thread tErr = PumpPipe(errR, Console.OpenStandardError());

    WaitForSingleObject(pi.hProcess, INFINITE);
    tOut.Join(2000);
    tErr.Join(2000);

    uint code = 0;
    GetExitCodeProcess(pi.hProcess, out code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    if (job != IntPtr.Zero) CloseHandle(job);
    return (int)code;
  }
}
`

async function ensureWinSandboxExe(dataDir?: string): Promise<string | null> {
  if (cachedWinExe && existsSync(cachedWinExe)) return cachedWinExe
  if (winCompilePromise) return winCompilePromise
  winCompilePromise = (async () => {
    const csc = winCscPath()
    if (!csc) return null
    const baseDir =
      dataDir && resolve(dataDir).toLowerCase() !== resolve('.').toLowerCase()
        ? join(dataDir, 'sandbox')
        : join(tmpdir(), 'atrium-sandbox-bin')
    mkdirSync(baseDir, { recursive: true })
    const exePath = join(baseDir, `atrium-win-sandbox-${WIN_SANDBOX_VERSION}.exe`)
    if (!existsSync(exePath)) {
      const unique = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
      const tmpCsPath = join(baseDir, `atrium-win-sandbox-${WIN_SANDBOX_VERSION}.${unique}.cs`)
      const tmpExePath = join(baseDir, `atrium-win-sandbox-${WIN_SANDBOX_VERSION}.${unique}.exe`)
      try {
        writeFileSync(tmpCsPath, WIN_SANDBOX_CS, 'utf8')
        const platFlag = process.arch === 'x64' ? '/platform:x64' : '/platform:anycpu'
        await execFileAsync(csc, ['/nologo', '/optimize+', platFlag, '/target:exe', `/out:${tmpExePath}`, tmpCsPath], {
          windowsHide: true,
        })
        if (existsSync(tmpExePath)) {
          try {
            renameSync(tmpExePath, exePath)
          } catch (renameErr) {
            if (!existsSync(exePath)) throw renameErr
          }
        }
      } catch {
        if (!existsSync(exePath)) return null
      } finally {
        try {
          rmSync(tmpCsPath, { force: true })
        } catch {
          /* ignore */
        }
        try {
          if (existsSync(tmpExePath)) rmSync(tmpExePath, { force: true })
        } catch {
          /* ignore */
        }
      }
    }
    cachedWinExe = existsSync(exePath) ? exePath : null
    return cachedWinExe
  })().finally(() => {
    winCompilePromise = null
  })
  return winCompilePromise
}

async function ensureLowIntegrityLabel(dirPath: string): Promise<void> {
  const normalized = resolve(dirPath).toLowerCase()
  if (dirIntegrityLevel.get(normalized) === 'low') return
  mkdirSync(dirPath, { recursive: true })
  try {
    await execFileAsync('icacls', [resolve(dirPath), '/setintegritylevel', '(OI)(CI)L'], { windowsHide: true })
    dirIntegrityLevel.set(normalized, 'low')
  } catch {
    /* keep uncached if icacls cannot tag */
  }
}

async function ensureMediumIntegrityLabel(dirPath: string): Promise<void> {
  const normalized = resolve(dirPath).toLowerCase()
  if (dirIntegrityLevel.get(normalized) === 'medium') return
  mkdirSync(dirPath, { recursive: true })
  await execFileAsync('icacls', [resolve(dirPath), '/setintegritylevel', '(OI)(CI)M'], { windowsHide: true })
  dirIntegrityLevel.set(normalized, 'medium')
}

function sandboxTempDir(workspace: string): string {
  const hash = createHash('sha1').update(resolve(workspace).toLowerCase()).digest('hex').slice(0, 12)
  return join(tmpdir(), `atrium-sb-${hash}`)
}

// Some Windows releases (seen on 11 26H2) deny Low Integrity processes any access to drive roots
// such as C:\ and C:\Users. Node's JavaScript realpath lstat()s the drive root of every module path,
// so node, npm and npx fail with "EPERM: operation not permitted, lstat 'C:\'" inside the sandbox.
const winRootReadProbes = new Map<string, Promise<boolean>>()

/** Adds the flags that make Node skip its JavaScript realpath (and so the drive-root lstat). */
export function withNodeRealpathCompat(existing: string | undefined): string {
  const parts = (existing ?? '').split(/\s+/).filter(Boolean)
  for (const flag of ['--preserve-symlinks', '--preserve-symlinks-main']) {
    if (!parts.includes(flag)) parts.push(flag)
  }
  return parts.join(' ')
}

/** pnpm links packages through symlinks and does not work with --preserve-symlinks. */
export function usesPnpmLayout(workspace: string): boolean {
  return ['pnpm-lock.yaml', 'pnpm-workspace.yaml', join('node_modules', '.pnpm')].some((rel) =>
    existsSync(join(workspace, rel)),
  )
}

/** Drive roots a sandboxed command touches: the system drive and the workspace drive. */
export function sandboxDriveRoots(workspace: string, systemDrive = process.env.SystemDrive || 'C:'): string[] {
  const roots = [systemDrive, parse(resolve(workspace)).root]
    .map((r) => r.replace(/[\\/]+$/, '').toUpperCase())
    .filter((r) => /^[A-Z]:$/.test(r))
  return [...new Set(roots)]
}

function winSandboxCanReadDriveRoots(exe: string, roots: string[], cwd: string): Promise<boolean> {
  const key = roots.join(',')
  const cached = winRootReadProbes.get(key)
  if (cached) return cached
  const command = roots.map((r) => `dir /b ${r}\\ >nul 2>&1`).join(' && ')
  const probe = new Promise<boolean>((resolveProbe) => {
    let child: ChildProcess
    try {
      child = spawn(exe, [], {
        cwd,
        windowsHide: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          ATRIUM_SB_CMD_B64: Buffer.from(command, 'utf8').toString('base64'),
          ATRIUM_SB_CWD: cwd,
          TEMP: cwd,
          TMP: cwd,
        },
      })
    } catch {
      resolveProbe(true)
      return
    }
    // A probe that cannot run says nothing about the roots; keep the normal behaviour then.
    const timer = setTimeout(() => {
      killProcessTree(child)
      resolveProbe(true)
    }, 10_000)
    child.once('error', () => {
      clearTimeout(timer)
      resolveProbe(true)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolveProbe(code === 0)
    })
  })
  winRootReadProbes.set(key, probe)
  return probe
}

function escapeSeatbeltString(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function resolveRealPathSync(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    return target
  }
}

export function buildSeatbeltProfile(
  workspace: string,
  sbTemp: string,
  mode: SandboxMode,
  allowNetwork: boolean,
  proxyPort?: number,
): string {
  const rules = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target self))',
    '(allow signal (target same-sandbox))',
    '(allow mach-lookup)',
    '(allow sysctl-read)',
    '(allow ipc-posix-shm)',
    '(allow file-read*)',
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (regex #"^/dev/fd/"))',
  ]
  if (mode === 'workspace_write') {
    rules.push(`(allow file-write* (subpath "${escapeSeatbeltString(resolveRealPathSync(workspace))}"))`)
    rules.push(`(allow file-write* (subpath "${escapeSeatbeltString(resolveRealPathSync(sbTemp))}"))`)
  }
  if (allowNetwork) {
    if (proxyPort && Number.isInteger(proxyPort) && proxyPort > 0) {
      rules.push(`(allow network-outbound (remote ip "localhost:${proxyPort}"))`)
      rules.push(`(allow network-outbound (remote ip "127.0.0.1:${proxyPort}"))`)
    } else {
      rules.push('(allow network*)')
    }
  }
  return rules.join('\n')
}

function killProcessTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      return
    } catch {
      /* fallback */
    }
  }
  child.kill()
}

export async function runSandboxedCommand(opts: {
  workspace: string
  command: string
  mode: Exclude<SandboxMode, 'off'>
  allowNetwork?: boolean
  allowedDomains?: string[]
  dataDir?: string
  timeoutSeconds?: number
  signal: AbortSignal
  onOutput?: (outputSoFar: string) => void
  /** Internal testing override for verifying cross-platform fail-closed behavior. */
  platformOverride?: string
}): Promise<SandboxedCommandResult> {
  const platform = opts.platformOverride ?? process.platform
  const timeout = Math.min(600, Math.max(5, opts.timeoutSeconds ?? 120)) * 1000
  const allowNetwork = opts.allowNetwork !== false
  const allowedDomains = (opts.allowedDomains ?? []).filter(Boolean)
  const ws = resolve(opts.workspace)
  const realWs = resolveRealPathSync(ws)

  let spawnCmd: string
  let spawnArgs: string[]
  let spawnEnv: NodeJS.ProcessEnv = { ...process.env, ATRIUM_SANDBOX: '1', ATRIUM_SANDBOX_MODE: opts.mode }
  let spawnCwd = ws
  let netProxy: RunningSandboxProxy | null = null

  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') {
    return {
      output: `OS sandboxing (${opts.mode}) is not supported on platform "${platform}". Refusing to execute unsandboxed.`,
      isError: true,
      exitCode: null,
    }
  }

  const needsProxy =
    (allowNetwork && allowedDomains.length > 0) ||
    (!allowNetwork && platform === 'win32')
  if (needsProxy) {
    netProxy = await startSandboxNetworkProxy({
      denyAll: !allowNetwork,
      allowedDomains: allowNetwork ? allowedDomains : [],
    })
    spawnEnv = {
      ...spawnEnv,
      ...buildSandboxProxyEnv(netProxy.proxyUrl, !allowNetwork),
    }
  }

  try {
    if (platform === 'win32') {
      const exe = await ensureWinSandboxExe(opts.dataDir)
      if (!exe) {
        await netProxy?.close()
        return {
          output: 'Windows OS sandbox compiler (csc.exe) was unavailable to initialize restricted execution.',
          isError: true,
          exitCode: null,
        }
      }
      const sbTemp = sandboxTempDir(ws)
      await ensureLowIntegrityLabel(sbTemp)
      if (opts.mode === 'workspace_write') {
        await ensureLowIntegrityLabel(ws)
      } else {
        // Restore Medium integrity so a workspace previously run in workspace_write
        // cannot remain writable by Low Integrity processes when switched back to read_only.
        await ensureMediumIntegrityLabel(ws)
      }
      spawnCmd = exe
      spawnArgs = []
      spawnEnv = {
        ...spawnEnv,
        TEMP: sbTemp,
        TMP: sbTemp,
        ATRIUM_SB_CMD_B64: Buffer.from(opts.command, 'utf8').toString('base64'),
        ATRIUM_SB_CWD: ws,
      }
      // Keep node / npm / npx usable when this Windows version hides drive roots from Low Integrity.
      if (!(await winSandboxCanReadDriveRoots(exe, sandboxDriveRoots(ws), sbTemp)) && !usesPnpmLayout(ws)) {
        spawnEnv.NODE_OPTIONS = withNodeRealpathCompat(spawnEnv.NODE_OPTIONS)
      }
    } else if (platform === 'darwin') {
      if (!existsSync('/usr/bin/sandbox-exec')) {
        await netProxy?.close()
        return { output: 'macOS sandbox-exec is unavailable on this machine.', isError: true, exitCode: null }
      }
      const sbTemp = sandboxTempDir(realWs)
      mkdirSync(sbTemp, { recursive: true })
      const realSbTemp = resolveRealPathSync(sbTemp)
      const profile = buildSeatbeltProfile(realWs, realSbTemp, opts.mode, allowNetwork, netProxy?.port)
      spawnCmd = '/usr/bin/sandbox-exec'
      spawnArgs = ['-p', profile, '/bin/sh', '-c', opts.command]
      spawnEnv = { ...spawnEnv, TMPDIR: realSbTemp }
      spawnCwd = realWs
    } else if (platform === 'linux') {
      const bwrap = findBwrapSync()
      if (!bwrap) {
        await netProxy?.close()
        return {
          output: 'Linux bubblewrap (`bwrap`) is not installed. Disable OS sandbox or install `bubblewrap`.',
          isError: true,
          exitCode: null,
        }
      }
      spawnCmd = bwrap
      // Mount tmpfs /tmp BEFORE binding realWs so workspaces under /tmp are not hidden by the fresh tmpfs.
      spawnArgs = ['--ro-bind', '/', '/', '--tmpfs', '/tmp', '--dev', '/dev', '--proc', '/proc']
      if (opts.mode === 'workspace_write') {
        spawnArgs.push('--bind', realWs, realWs)
      } else {
        spawnArgs.push('--ro-bind', realWs, realWs)
      }
      spawnArgs.push('--die-with-parent', '--chdir', realWs)
      if (!allowNetwork) spawnArgs.push('--unshare-net')
      spawnArgs.push('/bin/sh', '-c', opts.command)
      spawnCwd = realWs
    } else {
      await netProxy?.close()
      return {
        output: `OS sandboxing (${opts.mode}) is not supported on platform "${platform}". Refusing to execute unsandboxed.`,
        isError: true,
        exitCode: null,
      }
    }
  } catch (err) {
    await netProxy?.close()
    return {
      output: `Failed to initialize sandbox environment: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
      exitCode: null,
    }
  }

  // Only macOS (Seatbelt) and Linux "offline" (unshared netns) block raw connections; the rest is
  // the HTTP(S)_PROXY proxy alone, which programs that ignore those variables bypass.
  const proxyOnly = platform === 'win32' || (platform === 'linux' && allowNetwork)
  const netLabel = !allowNetwork
    ? platform === 'win32'
      ? 'net: proxy-deny, best-effort'
      : 'net: offline'
    : allowedDomains.length > 0
      ? `net: allowlist(${allowedDomains.length})${proxyOnly ? ', best-effort' : ''}`
      : ''
  const sandboxTag = netLabel ? `[sandbox: ${opts.mode}] [${netLabel}]` : `[sandbox: ${opts.mode}]`

  return new Promise((resolvePromise) => {
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: spawnCwd,
      shell: false,
      windowsHide: true,
      env: spawnEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    let truncated = false
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    const pushLive = () => {
      flushTimer = null
      if (!opts.onOutput) return
      opts.onOutput(truncated ? `${output}\n… output truncated` : output)
    }
    const collect = (chunk: Buffer) => {
      if (!truncated) {
        output += chunk.toString('utf8')
        if (output.length > OUTPUT_LIMIT) {
          output = output.slice(0, OUTPUT_LIMIT)
          truncated = true
        }
      }
      if (opts.onOutput && !flushTimer) {
        flushTimer = setTimeout(pushLive, STREAM_INTERVAL_MS)
      }
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
    }, timeout)
    const onAbort = () => killProcessTree(child)
    opts.signal.addEventListener('abort', onAbort, { once: true })

    const cleanup = async (): Promise<string> => {
      clearTimeout(timer)
      if (flushTimer) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      opts.signal.removeEventListener('abort', onAbort)
      const blocked = netProxy ? [...netProxy.blockedHosts] : []
      if (netProxy) {
        await netProxy.close().catch(() => undefined)
        netProxy = null
      }
      return blocked.length > 0
        ? `\n[Atrium Sandbox Network Policy] Blocked outbound host(s): ${blocked.join(', ')}`
        : ''
    }

    child.on('error', (err) => {
      void cleanup().then((blockedNote) => {
        resolvePromise({
          output: `Sandboxed command failed to start: ${err.message}${blockedNote}`,
          isError: true,
          exitCode: null,
        })
      })
    })

    child.on('close', (code) => {
      void cleanup().then((blockedNote) => {
        const tail = (truncated ? '\n… output truncated' : '') + blockedNote
        if (opts.signal.aborted) {
          resolvePromise({ output: `${output}${tail}\nStopped by the user.`, isError: true, exitCode: code })
        } else if (timedOut) {
          resolvePromise({
            output: `${output}${tail}\nTimed out after ${timeout / 1000}s and was stopped.`,
            isError: true,
            exitCode: code,
          })
        } else {
          resolvePromise({
            output: `${output}${tail}\nExit code: ${code ?? 'unknown'} ${sandboxTag}`,
            isError: code !== 0,
            exitCode: code,
          })
        }
      })
    })
  })
}
