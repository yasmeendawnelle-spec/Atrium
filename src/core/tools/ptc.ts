// Sandboxed Programmatic Tool Calling (PTC) engine (`run_tool_script`).
// Lets the model batch multiple read/search/MCP/edit tool calls, loops, and filtering
// in a single isolated child-process round-trip, returning only distilled output to the
// context window.
//
// Security model (defense-in-depth):
// 1. Dedicated child Node process launched with `--permission` and NO `--allow-fs-read`,
//    `--allow-fs-write`, `--allow-child-process`, `--allow-worker`, or `--allow-addons`.
// 2. Sanitized minimal `env` (no API keys, tokens, or host secrets) + `process.env` wiped
//    and outbound networking (`fetch`, `WebSocket`, `net`, `dgram`, `dns`) disabled inside
//    the child before untrusted code runs.
// 3. Hardened `vm.Context` with `codeGeneration: { strings: false, wasm: false }`, captured
//    VM intrinsics, and primitive-only host bridge callbacks wrapped in `try {} catch {}` so
//    NO host-realm object or exception can ever cross into the untrusted script realm.
// 4. Hard timeout + AbortSignal kill (`SIGKILL`), heap cap, and stdout/stderr size caps.
import { spawn, type ChildProcess } from 'node:child_process'
import type { ToolInfo } from '../../shared/types.ts'

export const MAX_PTC_TOOL_CALLS = 40
const DEFAULT_PTC_TIMEOUT_MS = 20_000
const MAX_PTC_TIMEOUT_MS = 60_000
const MAX_PTC_OUTPUT_CHARS = 32_000
const MAX_CHILD_STDOUT_BYTES = 256 * 1024
const MAX_CHILD_STDERR_BYTES = 16 * 1024
const CHILD_MAX_OLD_GEN_MB = 256

export const RUN_TOOL_SCRIPT_TOOL: ToolInfo = {
  name: 'run_tool_script',
  description:
    'Execute a sandboxed JavaScript async script (Programmatic Tool Calling / PTC) to batch multiple workspace & MCP tool calls, loops, regex filtering, and aggregation in one turn without flooding context. Available inside script: `await tools.listDir(path?)`, `await tools.readFile(path, opts?)`, `await tools.search(query, opts?)`, `await tools.mcpListTools(query?)`, `await tools.mcpCall(name, args?)`, `await tools.call(toolName, args?)` (plus `writeFile` / `editFile` when not in Plan Mode), `console.log(...)`, and `return <summary>`. No filesystem/network/process globals exist; use `tools.*` exclusively.',
  inputSchema: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description:
          'Async JavaScript function body using `await tools.*` and `console.log(...)` / `return ...`. Example: `const list = await tools.listDir("src"); return list;`',
      },
      description: {
        type: 'string',
        description: 'Short human-readable summary of what this batch script inspects or computes.',
      },
      timeout_ms: {
        type: 'number',
        description: 'Optional execution timeout in milliseconds (1000-60000, default 20000).',
      },
    },
    required: ['code'],
  },
}

export interface PtcToolDispatchResult {
  output: string
  isError: boolean
}

export interface ExecutePtcOptions {
  code: string
  readOnly?: boolean
  timeoutMs?: number
  maxToolCalls?: number
  signal: AbortSignal
  onStep?: (stepSummary: string, stepCount: number) => void
  invokeTool: (toolName: string, input: Record<string, unknown>) => Promise<PtcToolDispatchResult>
}

const DISALLOWED_DIRECT_TOOLS = new Set([
  'run_tool_script',
  'run_subagent',
  'exit_plan_mode',
  'request_plan_review',
])

const READ_ONLY_PTC_ALLOWED = new Set([
  'list_dir',
  'read_file',
  'search',
  'load_skill',
  'read_background',
  'preview_logs',
  'search_memory',
  'knowledge_search',
  'get_ide_diagnostics',
  'mcp_list_resources',
  'mcp_read_resource',
  'mcp_search_tools',
  'web_search',
  'web_fetch',
])

function clampTimeout(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return DEFAULT_PTC_TIMEOUT_MS
  return Math.max(1_000, Math.min(MAX_PTC_TIMEOUT_MS, Math.round(raw)))
}

function summarizeStep(name: string, args: Record<string, unknown>): string {
  const key =
    (typeof args.path === 'string' && args.path) ||
    (typeof args.query === 'string' && args.query) ||
    (typeof args.uri === 'string' && args.uri) ||
    (typeof args.name === 'string' && args.name) ||
    ''
  return key ? `${name}(${key.slice(0, 48)})` : name
}

function formatTimeoutSeconds(timeoutMs: number): string {
  return timeoutMs % 1000 === 0 ? `${timeoutMs / 1000}s` : `${(timeoutMs / 1000).toFixed(1)}s`
}

export function resolveNodePermissionFlag(nodeVersion = process.versions.node): string {
  const [majorRaw, minorRaw] = String(nodeVersion || '22.19.0').split('.')
  const major = Number(majorRaw) || 0
  const minor = Number(minorRaw) || 0
  if (major > 22 || (major === 22 && minor >= 13)) {
    return '--permission'
  }
  return '--experimental-permission'
}

function buildPtcChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_NO_WARNINGS: '1',
    TZ: 'UTC',
    LANG: 'C.UTF-8',
  }
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  return env
}

function killPtcChild(child: ChildProcess): void {
  try {
    child.stdin?.destroy()
  } catch {
    /* ignore */
  }
  try {
    child.kill('SIGKILL')
  } catch {
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }
}

const VM_BOOTSTRAP_SOURCE = `(function(hostRequest, hostLog) {
  'use strict';
  // Capture VM-realm intrinsics before user code can mutate prototypes.
  const _ArrayIsArray = Array.isArray;
  const _FunctionCall = Function.prototype.call;
  const _JSONStringify = JSON.stringify;
  const _JSONParse = JSON.parse;
  const _Map = Map;
  const _MapGet = Map.prototype.get;
  const _MapSet = Map.prototype.set;
  const _MapDelete = Map.prototype.delete;
  const _ObjectAssign = Object.assign;
  const _ObjectFreeze = Object.freeze;
  const _Promise = Promise;
  const _String = String;
  const _Error = Error;
  const _StringSlice = String.prototype.slice;

  let nextReqId = 1;
  const pending = new _Map();

  const toSafeString = (v) => {
    if (typeof v === 'string') return v;
    try {
      const s = _String(v);
      return typeof s === 'string' ? s : '';
    } catch {
      return '';
    }
  };

  const resolveCall = (id, resJson) => {
    const resolver = _FunctionCall.call(_MapGet, pending, id);
    if (!resolver) return;
    _FunctionCall.call(_MapDelete, pending, id);
    resolver(typeof resJson === 'string' ? resJson : '{}');
  };

  const callRaw = async (name, argsObj) => {
    let reqJson = '';
    try {
      const serialized = _JSONStringify({
        name: toSafeString(name),
        args: argsObj && typeof argsObj === 'object' && !_ArrayIsArray(argsObj) ? argsObj : {},
      });
      reqJson = typeof serialized === 'string' ? serialized : '{"name":"","args":{}}';
    } catch {
      throw new _Error('Tool arguments could not be serialized to JSON.');
    }
    const reqId = nextReqId++;
    const resJson = await new _Promise((resolve) => {
      _FunctionCall.call(_MapSet, pending, reqId, resolve);
      hostRequest(reqId, reqJson);
    });
    const parsed = _JSONParse(resJson);
    if (parsed && parsed.fatalError) {
      throw new _Error(toSafeString(parsed.fatalError));
    }
    return parsed;
  };

  const unwrapOutput = async (name, argsObj) => {
    const res = await callRaw(name, argsObj);
    if (res && res.isError) {
      throw new _Error(toSafeString(res.output) || ('Tool ' + toSafeString(name) + ' failed'));
    }
    return res ? res.output : '';
  };

  const tools = _ObjectFreeze({
    call: (name, args) => callRaw(name, args),
    listDir: (path) => unwrapOutput('list_dir', path ? { path: toSafeString(path) } : {}),
    list_dir: (opts) => unwrapOutput('list_dir', typeof opts === 'string' ? { path: opts } : (opts || {})),
    readFile: (path, opts) => unwrapOutput('read_file', _ObjectAssign({ path: toSafeString(path) }, opts || {})),
    read_file: (opts) => unwrapOutput('read_file', typeof opts === 'string' ? { path: opts } : (opts || {})),
    search: (query, opts) =>
      unwrapOutput(
        'search',
        typeof query === 'string' ? _ObjectAssign({ query }, opts || {}) : (query || {}),
      ),
    writeFile: (path, content) => unwrapOutput('write_file', { path: toSafeString(path), content: toSafeString(content) }),
    write_file: (opts) => unwrapOutput('write_file', opts || {}),
    editFile: (path, oldString, newString, replaceAll) =>
      unwrapOutput('edit_file', {
        path: toSafeString(path),
        old_string: toSafeString(oldString),
        new_string: toSafeString(newString),
        ...(replaceAll ? { replace_all: true } : {}),
      }),
    edit_file: (opts) => unwrapOutput('edit_file', opts || {}),
    mcpListTools: (query, server) =>
      unwrapOutput('mcp_search_tools', {
        ...(query ? { query: toSafeString(query) } : {}),
        ...(server ? { server: toSafeString(server) } : {}),
      }),
    mcpCall: (exposedName, args) => unwrapOutput(toSafeString(exposedName), args || {}),
  });

  const formatArg = (v) => {
    if (typeof v === 'string') return v;
    try {
      const j = _JSONStringify(v);
      if (typeof j === 'string') return j;
    } catch {}
    try {
      const s = _String(v);
      if (typeof s === 'string') return s;
    } catch {}
    return '[unserializable]';
  };

  const joinArgs = (items) => {
    let out = '';
    for (let i = 0; i < items.length; i++) {
      if (i > 0) out += ' ';
      out += formatArg(items[i]);
    }
    return out;
  };

  const consoleFacade = _ObjectFreeze({
    log: (...items) => hostLog('LOG', joinArgs(items)),
    info: (...items) => hostLog('INFO', joinArgs(items)),
    warn: (...items) => hostLog('WARN', joinArgs(items)),
    error: (...items) => hostLog('ERROR', joinArgs(items)),
  });

  const serializeReturn = (value, maxChars) => {
    if (value === undefined) return '';
    let serialized = '';
    if (typeof value === 'string') {
      serialized = value;
    } else {
      try {
        const j = _JSONStringify(value, null, 2);
        serialized = typeof j === 'string' ? j : '';
      } catch {
        try {
          const s = _String(value);
          serialized = typeof s === 'string' ? s : '[unserializable return value]';
        } catch {
          serialized = '[unserializable return value]';
        }
      }
    }
    if (typeof serialized !== 'string') return '';
    return serialized.length > maxChars ? _FunctionCall.call(_StringSlice, serialized, 0, maxChars) : serialized;
  };

  const formatError = (err) => {
    try {
      if (err && typeof err === 'object' && 'message' in err) {
        return toSafeString(err.message) || 'Script failed.';
      }
      return toSafeString(err) || 'Script failed.';
    } catch {
      return 'Script threw an unserializable error';
    }
  };

  globalThis.tools = tools;
  globalThis.console = consoleFacade;
  return _ObjectFreeze({ resolveCall, serializeReturn, formatError });
})`

const PTC_CHILD_RUNNER_SOURCE = `
'use strict';
const vm = require('node:vm');
const net = require('node:net');
const dgram = require('node:dgram');
const dns = require('node:dns');

// Wipe environment variables inside the isolated process.
for (const k of Object.keys(process.env)) {
  try { delete process.env[k]; } catch {}
}

// Defense-in-depth: disable outbound network primitives in addition to Node --permission.
const denyNetwork = () => {
  const err = new Error('Network access is disabled inside PTC sandbox');
  err.code = 'ERR_ACCESS_DENIED';
  throw err;
};
for (const g of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']) {
  try { delete globalThis[g]; } catch {}
}
try {
  net.Socket.prototype.connect = denyNetwork;
  net.connect = denyNetwork;
  net.createConnection = denyNetwork;
  dgram.createSocket = denyNetwork;
  dns.lookup = denyNetwork;
  dns.resolve = denyNetwork;
} catch {}

const writeStdout = process.stdout.write.bind(process.stdout);
const safeStringify = JSON.stringify;

const sendLine = (obj, exitAfter) => {
  let line = '';
  try {
    line = safeStringify(obj) + '\\n';
  } catch {
    line = '{"type":"error","message":"Failed to serialize PTC IPC message."}\\n';
  }
  if (exitAfter) {
    try {
      writeStdout(line, () => process.exit(0));
    } catch {
      process.exit(0);
    }
    return;
  }
  try { writeStdout(line); } catch {}
};

let initialized = false;
let bridge = null;
let maxLogChars = 32000;
let loggedChars = 0;

// Host bridge callbacks: strictly check primitive types (never call String()/Number()
// on VM values) and swallow all errors so no host-realm exception can ever leak to VM.
const hostRequest = (id, reqJson) => {
  try {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return;
    if (typeof reqJson !== 'string' || reqJson.length > 262144) return;
    sendLine({ type: 'call', id, reqJson }, false);
  } catch {}
};
Object.setPrototypeOf(hostRequest, null);
Object.freeze(hostRequest);

const hostLog = (level, text) => {
  try {
    if (typeof level !== 'string' || typeof text !== 'string') return;
    if (loggedChars >= maxLogChars) return;
    const cleanLevel = level.slice(0, 16);
    const remaining = maxLogChars - loggedChars;
    const cleanText = text.length > remaining ? text.slice(0, remaining) : text;
    loggedChars += cleanText.length + 1;
    sendLine({ type: 'log', level: cleanLevel, text: cleanText }, false);
  } catch {}
};
Object.setPrototypeOf(hostLog, null);
Object.freeze(hostLog);

const startExecution = (bootstrapSource, code, maxOutputChars) => {
  maxLogChars = typeof maxOutputChars === 'number' && maxOutputChars > 0 ? maxOutputChars : 32000;
  const context = vm.createContext(Object.create(null), {
    name: 'AtriumPTC',
    codeGeneration: { strings: false, wasm: false },
  });

  try {
    const bootstrapFn = vm.runInContext(bootstrapSource, context, {
      filename: 'ptc-bootstrap.js',
      timeout: 1000,
    });
    bridge = bootstrapFn(hostRequest, hostLog);
  } catch (err) {
    sendLine({
      type: 'error',
      message: err && typeof err === 'object' && 'message' in err ? String(err.message) : 'Failed to initialize PTC sandbox.',
    }, true);
    return;
  }

  (async () => {
    try {
      const userWrapperSource = '(async () => {\\n' + code + '\\n})()';
      const script = new vm.Script(userWrapperSource, { filename: 'tool_script.js' });
      const returnValue = await Promise.resolve(script.runInContext(context));
      const hasReturnValue = returnValue !== undefined;
      let serializedReturn = '';
      if (hasReturnValue) {
        const rawRet = bridge.serializeReturn(returnValue, maxLogChars + 1024);
        serializedReturn = typeof rawRet === 'string' ? rawRet : '';
      }
      sendLine({ type: 'done', hasReturnValue, serializedReturn }, true);
    } catch (err) {
      let msg = 'Script failed.';
      try {
        const formatted = bridge.formatError(err);
        if (typeof formatted === 'string' && formatted) msg = formatted;
      } catch {}
      sendLine({ type: 'error', message: msg }, true);
    }
  })();
};

let stdinBuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinBuf += chunk;
  let nl;
  while ((nl = stdinBuf.indexOf('\\n')) >= 0) {
    const line = stdinBuf.slice(0, nl).trim();
    stdinBuf = stdinBuf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (!msg || typeof msg !== 'object') continue;
    if (msg.type === 'init' && !initialized) {
      initialized = true;
      startExecution(
        typeof msg.bootstrapSource === 'string' ? msg.bootstrapSource : '',
        typeof msg.code === 'string' ? msg.code : '',
        typeof msg.maxOutputChars === 'number' ? msg.maxOutputChars : 32000,
      );
    } else if (msg.type === 'result' && bridge) {
      try {
        bridge.resolveCall(Number(msg.id), typeof msg.resJson === 'string' ? msg.resJson : '{}');
      } catch {}
    }
  }
});
process.stdin.on('end', () => {
  if (!initialized) process.exit(0);
});
`

type ChildToParentMessage =
  | { type: 'call'; id: number; reqJson: string }
  | { type: 'log'; level: string; text: string }
  | { type: 'done'; hasReturnValue: boolean; serializedReturn: string }
  | { type: 'error'; message: string }

export async function executePtcScript(opts: ExecutePtcOptions): Promise<PtcToolDispatchResult> {
  const code = opts.code.trim()
  if (!code) {
    return { output: 'run_tool_script requires non-empty `code`.', isError: true }
  }
  if (opts.signal.aborted) {
    return { output: 'Stopped.', isError: true }
  }

  const timeoutMs = clampTimeout(opts.timeoutMs)
  const maxCalls = Math.max(1, Math.min(100, opts.maxToolCalls ?? MAX_PTC_TOOL_CALLS))
  const logs: string[] = []
  const trace: string[] = []
  let callCount = 0
  let logChars = 0

  const appendLog = (level: string, text: string): void => {
    if (logChars >= MAX_PTC_OUTPUT_CHARS) return
    const prefix = level === 'LOG' || level === 'INFO' ? '' : `[${level}] `
    const line = `${prefix}${String(text ?? '')}`
    logs.push(line)
    logChars += line.length + 1
  }

  const dispatchToolJson = async (reqJson: string): Promise<string> => {
    if (opts.signal.aborted) {
      return JSON.stringify({ fatalError: 'Stopped.' })
    }
    let parsed: { name?: unknown; args?: unknown }
    try {
      parsed = JSON.parse(String(reqJson)) as { name?: unknown; args?: unknown }
    } catch {
      return JSON.stringify({ fatalError: 'Invalid tool request JSON.' })
    }
    const toolName = typeof parsed.name === 'string' ? parsed.name.trim() : ''
    if (!toolName) {
      return JSON.stringify({ fatalError: 'Tool name is required.' })
    }
    if (DISALLOWED_DIRECT_TOOLS.has(toolName)) {
      return JSON.stringify({ fatalError: `Tool "${toolName}" cannot be nested inside run_tool_script.` })
    }
    if (opts.readOnly && !READ_ONLY_PTC_ALLOWED.has(toolName)) {
      return JSON.stringify({
        fatalError: `Tool "${toolName}" is disabled inside read-only/plan PTC execution.`,
      })
    }
    if (callCount >= maxCalls) {
      return JSON.stringify({
        fatalError: `Exceeded maximum programmatic tool call limit (${maxCalls}) in a single script.`,
      })
    }
    callCount++
    const args =
      parsed.args && typeof parsed.args === 'object' && !Array.isArray(parsed.args)
        ? (parsed.args as Record<string, unknown>)
        : {}
    const summary = summarizeStep(toolName, args)
    trace.push(summary)
    opts.onStep?.(summary, callCount)

    try {
      const res = await opts.invokeTool(toolName, args)
      return JSON.stringify({
        output: String(res.output ?? ''),
        isError: Boolean(res.isError),
      })
    } catch (err) {
      return JSON.stringify({
        output: err instanceof Error ? err.message : String(err),
        isError: true,
      })
    }
  }

  const formatSuccess = (hasReturnValue: boolean, serializedReturn: string): PtcToolDispatchResult => {
    const sections: string[] = [
      `[PTC completed · ${callCount} tool call${callCount === 1 ? '' : 's'}${trace.length ? ` (${trace.slice(-8).join(' -> ')})` : ''}]`,
    ]
    if (logs.length > 0) {
      sections.push(`Stdout:\n${logs.join('\n')}`)
    }
    if (hasReturnValue && serializedReturn) {
      sections.push(`Return:\n${serializedReturn}`)
    }
    if (logs.length === 0 && !hasReturnValue) {
      sections.push('(Script finished with no console output or return value.)')
    }
    const combined = sections.join('\n\n')
    return {
      output:
        combined.length > MAX_PTC_OUTPUT_CHARS
          ? `${combined.slice(0, MAX_PTC_OUTPUT_CHARS)}\n… (PTC output truncated)`
          : combined,
      isError: false,
    }
  }

  const formatErrorResult = (rawMsg: string): PtcToolDispatchResult => {
    const sections: string[] = [
      `[PTC error after ${callCount} tool call${callCount === 1 ? '' : 's'}]: ${rawMsg}`,
    ]
    if (logs.length > 0) {
      sections.push(`Stdout before error:\n${logs.join('\n').slice(0, 8_000)}`)
    }
    return { output: sections.join('\n\n'), isError: true }
  }

  return new Promise<PtcToolDispatchResult>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let child: ChildProcess
    let stdoutBuf = ''
    let totalStdoutBytes = 0
    let stderrBuf = ''

    try {
      const permFlag = resolveNodePermissionFlag()
      child = spawn(
        process.execPath,
        [permFlag, `--max-old-space-size=${CHILD_MAX_OLD_GEN_MB}`, '--no-warnings', '-e', PTC_CHILD_RUNNER_SOURCE],
        {
          env: buildPtcChildEnv(),
          windowsHide: true,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      )
    } catch (err) {
      resolve(formatErrorResult(err instanceof Error ? err.message : String(err)))
      return
    }

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      opts.signal.removeEventListener('abort', onAbort)
    }

    const finish = (result: PtcToolDispatchResult) => {
      if (settled) return
      settled = true
      cleanup()
      killPtcChild(child)
      resolve(result)
    }

    const onAbort = () => {
      finish(formatErrorResult('Stopped.'))
    }

    timer = setTimeout(() => {
      finish(formatErrorResult(`PTC script timed out after ${formatTimeoutSeconds(timeoutMs)}.`))
    }, timeoutMs)
    opts.signal.addEventListener('abort', onAbort, { once: true })

    child.stdin?.on('error', () => {
      /* ignore EPIPE when child exits or is killed */
    })

    const sendToChild = (payload: Record<string, unknown>) => {
      if (settled || !child.stdin || child.stdin.destroyed) return
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8')
      } catch {
        /* child already terminating */
      }
    }

    const handleChildMessage = (msg: ChildToParentMessage) => {
      if (settled || !msg || typeof msg !== 'object') return
      if (msg.type === 'log') {
        appendLog(String(msg.level ?? 'LOG'), String(msg.text ?? ''))
        return
      }
      if (msg.type === 'call') {
        void dispatchToolJson(String(msg.reqJson ?? '')).then((resJson) => {
          if (settled) return
          sendToChild({ type: 'result', id: msg.id, resJson })
        })
        return
      }
      if (msg.type === 'done') {
        finish(formatSuccess(Boolean(msg.hasReturnValue), String(msg.serializedReturn ?? '')))
        return
      }
      if (msg.type === 'error') {
        finish(formatErrorResult(String(msg.message ?? 'Script failed.')))
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      totalStdoutBytes += chunk.length
      if (totalStdoutBytes > MAX_CHILD_STDOUT_BYTES) {
        finish(formatErrorResult('PTC script exceeded maximum IPC output buffer limit.'))
        return
      }
      stdoutBuf += chunk.toString('utf8')
      let nl = stdoutBuf.indexOf('\n')
      while (nl >= 0) {
        const line = stdoutBuf.slice(0, nl).trim()
        stdoutBuf = stdoutBuf.slice(nl + 1)
        if (line) {
          try {
            const parsed = JSON.parse(line) as ChildToParentMessage
            handleChildMessage(parsed)
          } catch {
            /* ignore non-protocol noise */
          }
        }
        if (settled) return
        nl = stdoutBuf.indexOf('\n')
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < MAX_CHILD_STDERR_BYTES) {
        stderrBuf += chunk.toString('utf8').slice(0, MAX_CHILD_STDERR_BYTES - stderrBuf.length)
      }
    })

    child.on('error', (err) => {
      finish(formatErrorResult(err instanceof Error ? err.message : String(err)))
    })

    child.on('exit', (exitCode, exitSignal) => {
      if (settled) return
      const tail = stderrBuf.trim()
      const detail = tail
        ? `PTC sandbox exited unexpectedly (${exitSignal ?? `code ${exitCode}`}): ${tail.slice(0, 400)}`
        : `PTC sandbox exited unexpectedly (${exitSignal ?? `code ${exitCode}`}).`
      finish(formatErrorResult(detail))
    })

    sendToChild({
      type: 'init',
      bootstrapSource: VM_BOOTSTRAP_SOURCE,
      code,
      maxOutputChars: MAX_PTC_OUTPUT_CHARS,
    })
  })
}
