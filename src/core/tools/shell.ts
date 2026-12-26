// Runs a command inside the workspace, after the user has approved that exact
// command. Nothing here is ever invoked without an approval decision.
import { spawn, type ChildProcess } from 'node:child_process'
import type { SandboxMode, ToolInfo } from '../../shared/types.ts'
import { evaluateCommandPolicy, inspectWorkspacePolicy, resolveEffectiveSandbox } from '../policy.ts'
import { callRemoteWorkspace, isRemoteWorkspaceUri } from '../remoteClient.ts'
import { runSandboxedCommand } from '../sandbox.ts'
import { buildSandboxProxyEnv, startSandboxNetworkProxy, type RunningSandboxProxy } from '../sandboxProxy.ts'

export const SHELL_TOOL: ToolInfo = {
  name: 'run_command',
  description:
    'Run a shell command inside the workspace. The user approves every command before it runs. Use it for builds, tests and git, not for reading files (use the file tools).',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command line to run.' },
      timeoutSeconds: { type: 'number', description: 'Give up after this many seconds. Defaults to 120, max 600.' },
    },
    required: ['command'],
  },
}

const OUTPUT_LIMIT = 100_000
const STREAM_INTERVAL_MS = 180

export interface CommandResult {
  output: string
  isError: boolean
  exitCode: number | null
}

export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  const pid = child.pid
  if (process.platform === 'win32' && pid) {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      return
    } catch {
      /* fall back to direct signal */
    }
  }
  if (process.platform !== 'win32' && pid) {
    try {
      process.kill(-pid, signal)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ESRCH') {
        /* fall back to direct child.kill below */
      }
    }
  }
  try {
    child.kill(signal)
  } catch {
    /* ignore already-exited process */
  }
}

export async function runCommand(
  workspace: string,
  command: string,
  timeoutSeconds: number,
  signal: AbortSignal,
  onOutput?: (outputSoFar: string) => void,
  opts?: { sandboxMode?: SandboxMode; allowNetwork?: boolean; allowedDomains?: string[]; dataDir?: string },
): Promise<CommandResult> {
  if (isRemoteWorkspaceUri(workspace)) {
    const clampedSec = Math.min(600, Math.max(5, timeoutSeconds || 120))
    return (async () => {
      const policy = await inspectWorkspacePolicy(workspace)
      const cmdDecision = await evaluateCommandPolicy(workspace, command, policy)
      if (!cmdDecision.allowed) {
        return {
          output: cmdDecision.reason ?? 'Blocked by project command security policy.',
          isError: true,
          exitCode: null,
        }
      }
      const effSandbox = resolveEffectiveSandbox(opts?.sandboxMode, opts?.allowNetwork, policy)
      return callRemoteWorkspace<CommandResult>(
        workspace,
        'shell.run',
        {
          command,
          timeoutSeconds: clampedSec,
          sandboxMode: effSandbox.sandboxMode,
          allowNetwork: effSandbox.allowNetwork,
          ...(effSandbox.allowedDomains.length ? { allowedDomains: effSandbox.allowedDomains } : {}),
        },
        { timeoutMs: (clampedSec + 10) * 1000, signal },
      )
    })().catch((err) => ({
      output: err instanceof Error ? err.message : String(err),
      isError: true,
      exitCode: null,
    }))
  }
  if (opts?.sandboxMode && opts.sandboxMode !== 'off') {
    return runSandboxedCommand({
      workspace,
      command,
      mode: opts.sandboxMode,
      allowNetwork: opts.allowNetwork,
      allowedDomains: opts.allowedDomains,
      dataDir: opts.dataDir,
      timeoutSeconds,
      signal,
      onOutput,
    })
  }
  if (signal.aborted) {
    return { output: 'Stopped by the user.', isError: true, exitCode: null }
  }
  const allowedDomains = (opts?.allowedDomains ?? []).filter(Boolean)
  const enforceDomainProxy = opts?.allowNetwork === false || allowedDomains.length > 0
  let netProxy: RunningSandboxProxy | null = null
  let childEnv: NodeJS.ProcessEnv = process.env
  if (enforceDomainProxy) {
    netProxy = await startSandboxNetworkProxy({
      denyAll: opts?.allowNetwork === false,
      allowedDomains: opts?.allowNetwork === false ? [] : allowedDomains,
    })
    childEnv = {
      ...process.env,
      ...buildSandboxProxyEnv(netProxy.proxyUrl, opts?.allowNetwork === false),
    }
  }
  const timeout = Math.min(600, Math.max(5, timeoutSeconds || 120)) * 1000
  return new Promise((resolvePromise) => {
    // `shell: true` is what makes `npm test` work on Windows without the user
    // having to know about cmd.exe. On POSIX, `detached: true` creates a new
    // process group so `process.kill(-pid)` reaps the full grandchild tree.
    const child = spawn(command, {
      cwd: workspace,
      shell: true,
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: childEnv,
    })
    let output = ''
    let truncated = false
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    const pushLive = () => {
      flushTimer = null
      if (!onOutput) return
      onOutput(truncated ? `${output}\n… output truncated` : output)
    }
    const collect = (chunk: Buffer) => {
      if (!truncated) {
        output += chunk.toString('utf8')
        if (output.length > OUTPUT_LIMIT) {
          output = output.slice(0, OUTPUT_LIMIT)
          truncated = true
        }
      }
      if (onOutput && !flushTimer) {
        flushTimer = setTimeout(pushLive, STREAM_INTERVAL_MS)
      }
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)

    let settled = false
    let timedOut = false
    let exitFallbackTimer: ReturnType<typeof setTimeout> | null = null
    let abortFallbackTimer: ReturnType<typeof setTimeout> | null = null
    const settle = (result: CommandResult) => {
      if (settled) return
      settled = true
      cleanup()
      const blocked = netProxy ? [...netProxy.blockedHosts] : []
      const closing = netProxy ? netProxy.close().catch(() => undefined) : Promise.resolve()
      netProxy = null
      void closing.then(() => {
        if (blocked.length > 0) {
          resolvePromise({
            ...result,
            output: `${result.output}\n[Atrium Sandbox Network Policy] Blocked outbound host(s): ${blocked.join(', ')}`,
          })
          return
        }
        resolvePromise(result)
      })
    }
    const killFallbackGraceMs = process.platform === 'win32' ? 1500 : 400
    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child, 'SIGTERM')
      exitFallbackTimer = setTimeout(() => {
        killProcessTree(child, 'SIGKILL')
        child.stdout?.destroy()
        child.stderr?.destroy()
        const tail = truncated ? '\n… output truncated' : ''
        settle({
          output: `${output}${tail}\nTimed out after ${timeout / 1000}s and was stopped.`,
          isError: true,
          exitCode: child.exitCode,
        })
      }, killFallbackGraceMs)
      exitFallbackTimer.unref?.()
    }, timeout)
    const onAbort = () => {
      killProcessTree(child, 'SIGTERM')
      abortFallbackTimer = setTimeout(() => {
        killProcessTree(child, 'SIGKILL')
        child.stdout?.destroy()
        child.stderr?.destroy()
        const tail = truncated ? '\n… output truncated' : ''
        settle({ output: `${output}${tail}\nStopped by the user.`, isError: true, exitCode: child.exitCode })
      }, killFallbackGraceMs)
      abortFallbackTimer.unref?.()
    }
    signal.addEventListener('abort', onAbort, { once: true })

    child.on('error', (err) => {
      settle({ output: `Could not start the command: ${err.message}`, isError: true, exitCode: null })
    })
    child.on('exit', (code) => {
      // On Windows, a spawned GUI/daemon child may keep inherited stdout/stderr pipes open after taskkill.
      if ((signal.aborted || timedOut) && !exitFallbackTimer) {
        exitFallbackTimer = setTimeout(() => {
          child.stdout?.destroy()
          child.stderr?.destroy()
          const tail = truncated ? '\n… output truncated' : ''
          settle({
            output: signal.aborted
              ? `${output}${tail}\nStopped by the user.`
              : `${output}${tail}\nTimed out after ${timeout / 1000}s and was stopped.`,
            isError: true,
            exitCode: code,
          })
        }, 250)
        exitFallbackTimer.unref?.()
      }
    })
    child.on('close', (code) => {
      const tail = truncated ? '\n… output truncated' : ''
      if (signal.aborted) {
        settle({ output: `${output}${tail}\nStopped by the user.`, isError: true, exitCode: code })
      } else if (timedOut) {
        settle({ output: `${output}${tail}\nTimed out after ${timeout / 1000}s and was stopped.`, isError: true, exitCode: code })
      } else {
        settle({
          output: `${output}${tail}\nExit code: ${code ?? 'unknown'}`,
          isError: code !== 0,
          exitCode: code,
        })
      }
    })

    function cleanup() {
      clearTimeout(timer)
      if (exitFallbackTimer) {
        clearTimeout(exitFallbackTimer)
        exitFallbackTimer = null
      }
      if (abortFallbackTimer) {
        clearTimeout(abortFallbackTimer)
        abortFallbackTimer = null
      }
      if (flushTimer) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      signal.removeEventListener('abort', onAbort)
    }
  })
}
