// Sandboxed Programmatic Tool Calling (PTC) engine (`run_tool_script`).
// Lets the model batch multiple read/search/MCP/edit tool calls, loops, and filtering
// in a single isolated worker_threads + VM round-trip, returning only distilled output
// to the context window. Running inside a dedicated Worker guarantees timeouts and
// user aborts terminate infinite loops (even after `await` or inside `toJSON()`).
import { Worker } from 'node:worker_threads'
import type { ToolInfo } from '../../shared/types.ts'

export const MAX_PTC_TOOL_CALLS = 40
const DEFAULT_PTC_TIMEOUT_MS = 20_000
const MAX_PTC_TIMEOUT_MS = 60_000
const MAX_PTC_OUTPUT_CHARS = 32_000
const WORKER_MAX_OLD_GEN_MB = 256
const WORKER_MAX_YOUNG_GEN_MB = 64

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

const VM_BOOTSTRAP_SOURCE = `(function(hostRequest, hostLog) {
  'use strict';
  let nextReqId = 1;
  const pending = new Map();

  const resolveCall = (id, resJson) => {
    const resolver = pending.get(id);
    if (!resolver) return;
    pending.delete(id);
    resolver(resJson);
  };

  const callRaw = async (name, argsObj) => {
    const reqJson = JSON.stringify({
      name: String(name || ''),
      args: argsObj && typeof argsObj === 'object' && !Array.isArray(argsObj) ? argsObj : {},
    });
    const reqId = nextReqId++;
    const resJson = await new Promise((resolve) => {
      pending.set(reqId, resolve);
      hostRequest(reqId, reqJson);
    });
    const parsed = JSON.parse(resJson);
    if (parsed.fatalError) {
      throw new Error(parsed.fatalError);
    }
    return parsed;
  };

  const unwrapOutput = async (name, argsObj) => {
    const res = await callRaw(name, argsObj);
    if (res.isError) {
      throw new Error(res.output || ('Tool ' + name + ' failed'));
    }
    return res.output;
  };

  const tools = Object.freeze({
    call: (name, args) => callRaw(name, args),
    listDir: (path) => unwrapOutput('list_dir', path ? { path: String(path) } : {}),
    list_dir: (opts) => unwrapOutput('list_dir', typeof opts === 'string' ? { path: opts } : (opts || {})),
    readFile: (path, opts) => unwrapOutput('read_file', Object.assign({ path: String(path) }, opts || {})),
    read_file: (opts) => unwrapOutput('read_file', typeof opts === 'string' ? { path: opts } : (opts || {})),
    search: (query, opts) =>
      unwrapOutput(
        'search',
        typeof query === 'string' ? Object.assign({ query }, opts || {}) : (query || {}),
      ),
    writeFile: (path, content) => unwrapOutput('write_file', { path: String(path), content: String(content) }),
    write_file: (opts) => unwrapOutput('write_file', opts || {}),
    editFile: (path, oldString, newString, replaceAll) =>
      unwrapOutput('edit_file', {
        path: String(path),
        old_string: String(oldString),
        new_string: String(newString),
        ...(replaceAll ? { replace_all: true } : {}),
      }),
    edit_file: (opts) => unwrapOutput('edit_file', opts || {}),
    mcpListTools: (query, server) =>
      unwrapOutput('mcp_search_tools', {
        ...(query ? { query: String(query) } : {}),
        ...(server ? { server: String(server) } : {}),
      }),
    mcpCall: (exposedName, args) => unwrapOutput(String(exposedName), args || {}),
  });

  const formatArg = (v) => {
    if (typeof v === 'string') return v;
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  };

  const consoleFacade = Object.freeze({
    log: (...items) => hostLog('LOG', items.map(formatArg).join(' ')),
    info: (...items) => hostLog('INFO', items.map(formatArg).join(' ')),
    warn: (...items) => hostLog('WARN', items.map(formatArg).join(' ')),
    error: (...items) => hostLog('ERROR', items.map(formatArg).join(' ')),
  });

  const serializeReturn = (value, maxChars) => {
    if (value === undefined) return '';
    let serialized = '';
    if (typeof value === 'string') {
      serialized = value;
    } else {
      try {
        serialized = JSON.stringify(value, null, 2);
      } catch {
        try {
          serialized = String(value);
        } catch {
          serialized = '[unserializable return value]';
        }
      }
    }
    if (typeof serialized !== 'string') return '';
    return serialized.length > maxChars ? serialized.slice(0, maxChars) : serialized;
  };

  const formatError = (err) => {
    try {
      if (err && typeof err === 'object' && 'message' in err) {
        return String(err.message);
      }
      return String(err);
    } catch {
      return 'Script threw an unserializable error';
    }
  };

  globalThis.tools = tools;
  globalThis.console = consoleFacade;
  return { resolveCall, serializeReturn, formatError };
})`

const PTC_WORKER_SOURCE = `
'use strict';
const vm = require('node:vm');
const { parentPort, workerData } = require('node:worker_threads');

const { bootstrapSource, code, maxOutputChars } = workerData;

const hostRequest = (id, reqJson) => {
  parentPort.postMessage({ type: 'call', id: Number(id), reqJson: String(reqJson ?? '') });
};
Object.setPrototypeOf(hostRequest, null);

const hostLog = (level, text) => {
  parentPort.postMessage({ type: 'log', level: String(level ?? 'LOG'), text: String(text ?? '') });
};
Object.setPrototypeOf(hostLog, null);

const context = vm.createContext(Object.create(null), {
  name: 'AtriumPTC',
  codeGeneration: { strings: false, wasm: false },
});

let bridge;
try {
  const bootstrapFn = vm.runInContext(bootstrapSource, context, {
    filename: 'ptc-bootstrap.js',
    timeout: 1000,
  });
  bridge = bootstrapFn(hostRequest, hostLog);
} catch (err) {
  parentPort.postMessage({
    type: 'error',
    message: err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err),
  });
  process.exit(0);
}

parentPort.on('message', (msg) => {
  if (msg && msg.type === 'result') {
    bridge.resolveCall(Number(msg.id), String(msg.resJson ?? '{}'));
  }
});

(async () => {
  try {
    const userWrapperSource = '(async () => {\\n' + code + '\\n})()';
    const script = new vm.Script(userWrapperSource, { filename: 'tool_script.js' });
    const returnValue = await Promise.resolve(script.runInContext(context));
    const hasReturnValue = returnValue !== undefined;
    const serializedReturn = hasReturnValue
      ? bridge.serializeReturn(returnValue, maxOutputChars + 1024)
      : '';
    parentPort.postMessage({
      type: 'done',
      hasReturnValue,
      serializedReturn,
    });
  } catch (err) {
    parentPort.postMessage({
      type: 'error',
      message: bridge.formatError(err),
    });
  }
})();
`

type WorkerToParentMessage =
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
    let worker: Worker

    try {
      worker = new Worker(PTC_WORKER_SOURCE, {
        eval: true,
        execArgv: [],
        workerData: {
          bootstrapSource: VM_BOOTSTRAP_SOURCE,
          code,
          maxOutputChars: MAX_PTC_OUTPUT_CHARS,
        },
        resourceLimits: {
          maxOldGenerationSizeMb: WORKER_MAX_OLD_GEN_MB,
          maxYoungGenerationSizeMb: WORKER_MAX_YOUNG_GEN_MB,
        },
      })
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
      void worker
        .terminate()
        .catch(() => undefined)
        .finally(() => resolve(result))
    }

    const onAbort = () => {
      finish(formatErrorResult('Stopped.'))
    }

    timer = setTimeout(() => {
      finish(formatErrorResult(`PTC script timed out after ${formatTimeoutSeconds(timeoutMs)}.`))
    }, timeoutMs)
    opts.signal.addEventListener('abort', onAbort, { once: true })

    worker.on('message', (msg: WorkerToParentMessage) => {
      if (settled || !msg || typeof msg !== 'object') return
      if (msg.type === 'log') {
        appendLog(msg.level, msg.text)
        return
      }
      if (msg.type === 'call') {
        void dispatchToolJson(msg.reqJson).then((resJson) => {
          if (settled) return
          try {
            worker.postMessage({ type: 'result', id: msg.id, resJson })
          } catch {
            /* worker already terminating */
          }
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
    })

    worker.on('error', (err) => {
      finish(formatErrorResult(err instanceof Error ? err.message : String(err)))
    })

    worker.on('exit', (exitCode) => {
      if (settled) return
      finish(formatErrorResult(`PTC worker exited unexpectedly (code ${exitCode}).`))
    })
  })
}
