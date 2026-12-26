import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentLoop } from '../src/core/agent.ts'
import { ChatStore } from '../src/core/chats.ts'
import { McpManager } from '../src/core/mcp/manager.ts'
import { systemPrompt } from '../src/core/prompt.ts'
import { SettingsStore } from '../src/core/settings.ts'
import {
  describeComputerAction,
  formatDesktopSnapshotText,
  runComputerTool,
  type ComputerHostBridge,
} from '../src/core/tools/computer_tools.ts'
import { DoomLoopGuard, canonicalToolSignature } from '../src/core/tools/doomLoop.ts'
import { listWorkspaceFiles, prepareEdit, runReadTool } from '../src/core/tools/files.ts'
import { parseAtriumIgnore } from '../src/core/tools/ignore.ts'
import { toolSpillDir, truncateOrSpillOutput } from '../src/core/tools/spill.ts'
import { DesktopWorker } from '../src/main/desktopDriver.ts'
import {
  aggregateTurnUsage,
  estimateTokenCostUsd,
  formatCostUsd,
} from '../src/shared/usage.ts'
import type {
  AppSettings,
  Conversation,
  DesktopSnapshot,
  Message,
  ProviderConfig,
} from '../src/shared/types.ts'

const TINY_JPEG =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q=='

function makeDesktopSnap(overrides?: Partial<DesktopSnapshot>): DesktopSnapshot {
  return {
    displayIndex: 0,
    displays: [
      {
        index: 0,
        id: 'disp-0',
        primary: true,
        bounds: { x: 0, y: 0, width: 1536, height: 864 },
        scaleFactor: 1.25,
        shotWidth: 1280,
        shotHeight: 720,
      },
    ],
    shotWidth: 1280,
    shotHeight: 720,
    cursor: { x: 400, y: 220, inDisplay: true, virtual: true },
    windows: [
      {
        hwnd: '10101',
        title: 'Demo App',
        processName: 'demo',
        pid: 1234,
        x: 100,
        y: 80,
        width: 800,
        height: 500,
        minimized: false,
        maximized: false,
        foreground: true,
      },
    ],
    elements: [
      { ref: 'd1', role: 'Button', name: 'Submit', x: 260, y: 462, width: 120, height: 36, centerX: 320, centerY: 480 },
      { ref: 'd2', role: 'Edit', name: 'Email', x: 200, y: 394, width: 240, height: 32, centerX: 320, centerY: 410 },
    ],
    screenshotDataUrl: TINY_JPEG,
    ...overrides,
  }
}

/* ── 1. Desktop UI Automation Element Tree ([d1] refs) ─────────────────── */

test('Desktop UIA element tree formats [d1] refs and accepts ref-based desktop_mouse clicks', async () => {
  const snap = makeDesktopSnap()
  const text = formatDesktopSnapshotText(snap)
  assert.match(text, /Interactive UI elements \(2\)/)
  assert.match(text, /\[d1\] Button "Submit" \(x=320, y=480, 120x36\)/)
  assert.match(text, /\[d2\] Edit "Email" \(x=320, y=410, 240x32\)/)

  assert.equal(describeComputerAction('desktop_mouse', { action: 'click', ref: 'd1' }), 'Mouse click [d1]')

  let capturedRef: string | undefined
  const bridge: ComputerHostBridge = {
    screenshot: async () => snap,
    mouse: async (input) => {
      capturedRef = input.ref
      return snap
    },
    keyboard: async () => snap,
    window: async () => snap,
    wait: async () => snap,
    setHud: async () => undefined,
  }

  const ok = await runComputerTool(bridge, 'desktop_mouse', { action: 'click', ref: 'd1' })
  assert.equal(ok.isError, false)
  assert.equal(capturedRef, 'd1')

  const bad = await runComputerTool(bridge, 'desktop_mouse', { action: 'click' })
  assert.equal(bad.isError, true)
  assert.match(bad.output, /`ref`.*numeric `x` and `y`/i)
})

test('DesktopWorker.listElements discovers real interactive UIA controls on Windows', {
  skip: process.platform !== 'win32' || Boolean(process.env.CI),
}, async (t) => {
  const psScript = `
Add-Type -AssemblyName PresentationFramework
$win = New-Object System.Windows.Window
$win.Title = 'AtriumUiaProbeWindow'
$win.Width = 360
$win.Height = 200
$win.Left = 140
$win.Top = 140
$win.Topmost = $true
$panel = New-Object System.Windows.Controls.StackPanel
$btn = New-Object System.Windows.Controls.Button
$btn.Content = 'AtriumUiaProbeBtn'
$btn.Height = 44
$btn.Margin = New-Object System.Windows.Thickness(12)
$box = New-Object System.Windows.Controls.TextBox
$box.Name = 'ProbeInput'
$box.Text = 'hello'
$box.Height = 30
$box.Margin = New-Object System.Windows.Thickness(12)
$panel.Children.Add($btn) | Out-Null
$panel.Children.Add($box) | Out-Null
$win.Content = $panel
$win.Add_Loaded({
  $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($win)).Handle.ToInt64()
  [Console]::Out.WriteLine("HWND=$hwnd")
  [Console]::Out.Flush()
})
$win.ShowDialog() | Out-Null
`
  const proc = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  })
  const worker = new DesktopWorker()
  t.after(() => {
    worker.dispose()
    try {
      proc.kill()
    } catch {
      /* already gone */
    }
  })

  const hwnd = await new Promise<string>((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for WPF probe HWND: ${buf}`)), 15_000)
    proc.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      const m = /HWND=(\d+)/.exec(buf)
      if (m) {
        clearTimeout(timer)
        resolve(m[1]!)
      }
    })
    proc.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`WPF probe exited early with code ${code}: ${buf}`))
    })
  })

  const els = await worker.listElements({ hwnd, maxCount: 40 })
  const foundBtn = els.find((el) => el.name === 'AtriumUiaProbeBtn')
  assert.ok(foundBtn, `Expected AtriumUiaProbeBtn in UIA tree, got: ${JSON.stringify(els)}`)
  assert.equal(foundBtn.role, 'Button')
  assert.ok(foundBtn.width > 20 && foundBtn.height > 20)
})

/* ── 2. Doom-Loop Circuit Breaker ──────────────────────────────────────── */

test('DoomLoopGuard detects repeated identical calls and consecutive errors while exempting polling tools', () => {
  const guard = new DoomLoopGuard()

  // Polling tools never trip identical-call streak when succeeding.
  for (let i = 0; i < 6; i++) {
    const v = guard.record('desktop_screenshot', {}, false)
    assert.equal(v.action, 'ok')
  }

  // Canonical signature normalizes object key ordering.
  assert.equal(
    canonicalToolSignature('search', { a: 1, b: 'x' }),
    canonicalToolSignature('search', { b: 'x', a: 1 }),
  )

  // Identical non-polling tool calls: 1, 2 ok -> 3 nudge -> 4 break.
  assert.equal(guard.record('search', { query: 'foo' }, false).action, 'ok')
  assert.equal(guard.record('search', { query: 'foo' }, false).action, 'ok')
  const nudge = guard.record('search', { query: 'foo' }, false)
  assert.equal(nudge.action, 'nudge')
  if (nudge.action === 'nudge') {
    assert.match(nudge.notice, /Doom-Loop Warning/)
  }
  const brk = guard.record('search', { query: 'foo' }, false)
  assert.equal(brk.action, 'break')
  if (brk.action === 'break') {
    assert.match(brk.reason, /identical/i)
  }

  // Reset via a successful different tool, then test consecutive errors on same tool with varying args.
  assert.equal(guard.record('read_file', { path: 'a.ts' }, false).action, 'ok')
  assert.equal(guard.record('edit_file', { path: 'a.ts', old_string: '1' }, true).action, 'ok')
  assert.equal(guard.record('edit_file', { path: 'a.ts', old_string: '2' }, true).action, 'ok')
  assert.equal(guard.record('edit_file', { path: 'a.ts', old_string: '3' }, true).action, 'ok')
  const errNudge = guard.record('edit_file', { path: 'a.ts', old_string: '4' }, true)
  assert.equal(errNudge.action, 'nudge')
  assert.equal(guard.record('edit_file', { path: 'a.ts', old_string: '5' }, true).action, 'ok')
  const errBreak = guard.record('edit_file', { path: 'a.ts', old_string: '6' }, true)
  assert.equal(errBreak.action, 'break')
  if (errBreak.action === 'break') {
    assert.match(errBreak.reason, /failed 6/i)
  }
})

test('AgentLoop nudges on 3rd identical call and cleanly breaks on 4th without dangling tool_calls', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-doom-loop-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  await writeFile(join(dir, 'readme.txt'), 'hello world\n', 'utf8')

  let modelCalls = 0
  const srv = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      modelCalls++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      // Always emits the exact same search call to trigger DoomLoopGuard.
      res.end(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: `call_loop_${modelCalls}`,
                    type: 'function',
                    function: { name: 'search', arguments: '{"query":"NONEXISTENT_XYZ"}' },
                  },
                ],
              },
            },
          ],
        })}\n\ndata: ${JSON.stringify({ choices: [{ finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`,
      )
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => {
    srv.closeAllConnections?.()
    srv.close()
  })
  const port = (srv.address() as { port: number }).port

  const provider: ProviderConfig = {
    id: 'prov_loop',
    name: 'MockLoop',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    model: 'gpt-5.4',
    hasKey: true,
  }
  const appSettings: AppSettings = {
    locale: 'en',
    theme: 'system',
    onboarded: true,
    proxyMode: 'none',
    agentMode: 'bypass',
    webEnabled: false,
    memoryEnabled: false,
    computerUseEnabled: false,
  }
  const settings = {
    get: () => appSettings,
    activeProvider: () => provider,
    getProvider: () => provider,
    listProviders: () => [provider],
    providerKey: async () => 'test-key',
    allowedRulesFor: () => [],
    addAllowedRule: async () => undefined,
  } as unknown as SettingsStore

  const loop = new AgentLoop({
    settings,
    mcp: new McpManager(dir, () => undefined),
    dataDir: dir,
    emit: () => undefined,
    save: async () => undefined,
    systemPrompt,
    enableAutoTitle: false,
  })
  const conv: Conversation = {
    id: 'doom-1',
    title: 'Doom loop test',
    providerId: provider.id,
    model: provider.model,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    workspace: dir,
    messages: [],
  }

  await loop.run(conv, 'Find NONEXISTENT_XYZ')

  // Must stop cleanly right after the 4th identical tool call (never loops forever!).
  assert.equal(modelCalls, 4)
  const toolMsgs = conv.messages.filter((m): m is Extract<Message, { role: 'tool' }> => m.role === 'tool')
  assert.equal(toolMsgs.length, 4)
  assert.match(toolMsgs[2]!.output, /Atrium Doom-Loop Warning/)
  const lastMsg = conv.messages[conv.messages.length - 1]
  assert.equal(lastMsg?.role, 'assistant')
  assert.match(lastMsg.role === 'assistant' ? lastMsg.text : '', /Paused automatically/i)
})

/* ── 3. Tool Output Spill-to-File Pagination ───────────────────────────── */

test('truncateOrSpillOutput preserves head+tail and runReadTool paginates spilled log securely', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-spill-'))
  const ws = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  const outsideFile = join(dir, 'secret.txt')
  await mkdir(ws, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(outsideFile, 'DO_NOT_LEAK_OUTSIDE\n', 'utf8')
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  // Short output passes straight through.
  const short = await truncateOrSpillOutput('small output', {
    dataDir,
    toolName: 'run_command',
    callId: 'call_short',
  })
  assert.equal(short.truncated, false)
  assert.equal(short.spilledPath, undefined)
  assert.equal(short.text, 'small output')

  // Huge output spills to <dataDir>/tool-outputs and preserves head + tail!
  const lines: string[] = ['HEAD_BUILD_START_MARKER']
  for (let i = 2; i <= 1499; i++) {
    lines.push(i === 750 ? 'MIDDLE_TARGET_LINE_750_OK' : `log line ${i}: ${'x'.repeat(40)}`)
  }
  lines.push('TAIL_FATAL_ERROR_MARKER: exit code 1')
  const huge = lines.join('\n')
  assert.ok(huge.length > 50_000)

  const spilled = await truncateOrSpillOutput(huge, {
    dataDir,
    toolName: 'run_command',
    callId: 'call_huge',
  })
  assert.equal(spilled.truncated, true)
  assert.ok(spilled.spilledPath)
  assert.match(spilled.text, /HEAD_BUILD_START_MARKER/)
  assert.match(spilled.text, /TAIL_FATAL_ERROR_MARKER/)
  assert.match(spilled.text, /read_file/)

  // Paginate middle lines from the spilled log via read_file + extraReadDirs.
  const page = await runReadTool(
    ws,
    'read_file',
    { path: spilled.spilledPath, offset: 748, limit: 5 },
    { extraReadDirs: [toolSpillDir(dataDir)] },
  )
  assert.equal(page.isError, false)
  assert.match(page.output, /MIDDLE_TARGET_LINE_750_OK/)
  assert.match(page.output, /Spilled log lines 748-752/)

  // Arbitrary absolute path outside workspace AND outside tool-outputs MUST be rejected.
  const blocked = await runReadTool(
    ws,
    'read_file',
    { path: outsideFile },
    { extraReadDirs: [toolSpillDir(dataDir)] },
  )
  assert.equal(blocked.isError, true)
  assert.doesNotMatch(blocked.output, /DO_NOT_LEAK_OUTSIDE/)
})

/* ── 4. Multi-Tier Fuzzy edit_file Matching ────────────────────────────── */

test('prepareEdit supports exact, trailing-whitespace, and block-indent tolerant tiers safely', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-fuzzy-edit-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  // Tier 1: exact
  await writeFile(join(dir, 'exact.ts'), 'const x = 1\nconst y = 2\n', 'utf8')
  const t1 = await prepareEdit(dir, { path: 'exact.ts', old_string: 'const x = 1', new_string: 'const x = 42' })
  assert.equal(t1.matchMode, 'exact')
  assert.match(t1.nextContent, /const x = 42/)

  // Tier 2: trailing whitespace tolerant
  await writeFile(join(dir, 'ws.ts'), 'function greet() {   \n  return "hi"  \n}\n', 'utf8')
  const t2 = await prepareEdit(dir, {
    path: 'ws.ts',
    old_string: 'function greet() {\n  return "hi"\n}',
    new_string: 'function greet() {\n  return "hello"\n}',
  })
  assert.equal(t2.matchMode, 'trailing_ws')
  assert.match(t2.nextContent, /return "hello"/)

  // Tier 3: block-indent tolerant (file uses 6 spaces, model passes 2 spaces -> re-indented cleanly to 6 spaces!)
  const indentedFile = [
    'class Demo {',
    '  run() {',
    '    if (ready) {',
    '      const total = a + b',
    '      console.log(total)',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n')
  await writeFile(join(dir, 'indent.ts'), indentedFile, 'utf8')
  const t3 = await prepareEdit(dir, {
    path: 'indent.ts',
    old_string: '  const total = a + b\n  console.log(total)',
    new_string: '  const total = a + b + c\n  console.log("sum:", total)',
  })
  assert.equal(t3.matchMode, 'indent_tolerant')
  assert.ok(t3.nextContent.includes('      const total = a + b + c\n      console.log("sum:", total)'))

  // Safety guard: ambiguous duplicate block must still reject when replace_all is false.
  const dupFile = '    const alpha = computeValue(1)\n    const alpha = computeValue(1)\n'
  await writeFile(join(dir, 'dup.ts'), dupFile, 'utf8')
  await assert.rejects(
    () =>
      prepareEdit(dir, {
        path: 'dup.ts',
        old_string: 'const alpha = computeValue(1)',
        new_string: 'const alpha = computeValue(2)',
      }),
    /matched 2 places/i,
  )

  // Safety guard: tiny 1-line low-signal string must NOT fuzzy-match across indent levels.
  await writeFile(join(dir, 'tiny.ts'), '  return\n', 'utf8')
  await assert.rejects(
    () =>
      prepareEdit(dir, {
        path: 'tiny.ts',
        old_string: '      return',
        new_string: '      return 0',
      }),
    /was not found/i,
  )
})

/* ── 5. Live Cost Estimation & Session Budget Guardrail ────────────────── */

test('estimateTokenCostUsd calculates cache-aware spend accurately and returns undefined for local models', () => {
  // Claude Sonnet 4.6: $3/M uncached in, $0.30/M cache read, $3.75/M cache write, $15/M out
  // inputTokens is total context input (uncached + cacheRead + cacheWrite), so uncached = 100k - 80k - 10k = 10k.
  const sonnetCost = estimateTokenCostUsd(
    {
      inputTokens: 100_000,
      outputTokens: 5_000,
      cacheReadTokens: 80_000,
      cacheWriteTokens: 10_000,
    },
    'claude-sonnet-4-6',
  )
  assert.ok(sonnetCost !== undefined)
  // 0.01*3 + 0.08*0.3 + 0.01*3.75 + 0.005*15 = 0.03 + 0.024 + 0.0375 + 0.075 = 0.1665
  assert.ok(Math.abs(sonnetCost - 0.1665) < 1e-6, `Expected ~0.1665, got ${sonnetCost}`)
  assert.equal(formatCostUsd(sonnetCost), '~$0.167')
  assert.equal(formatCostUsd(1.234), '~$1.23')
  assert.equal(formatCostUsd(0.0042), '~$0.0042')
  assert.equal(formatCostUsd(0.0001), '<$0.001')

  // GPT-5.4 & DeepSeek
  const gptCost = estimateTokenCostUsd({ inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 500_000 }, 'gpt-5.4')
  assert.ok(gptCost !== undefined && gptCost > 0)
  const dsCost = estimateTokenCostUsd({ inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 800_000 }, 'deepseek-chat')
  assert.ok(dsCost !== undefined && dsCost < gptCost)

  // Local / unknown models must never show fabricated pricing
  assert.equal(estimateTokenCostUsd({ inputTokens: 50_000, outputTokens: 2_000 }, 'llama3.3:70b'), undefined)
  assert.equal(estimateTokenCostUsd({ inputTokens: 50_000, outputTokens: 2_000 }, 'my-custom-local-model'), undefined)
})

test('AgentLoop pauses cleanly when sessionBudgetUsd is exceeded and allows a fresh window on follow-up turn', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-budget-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  await writeFile(join(dir, 'a.txt'), 'hello\n', 'utf8')

  let modelCalls = 0
  const srv = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      modelCalls++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (modelCalls === 1) {
        // Round 1: emits a tool call + usage costing ~$0.15 on gpt-5.4 ($2.5/M in, $15/M out) -> exceeds $0.05 cap!
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_budget_1',
                      type: 'function',
                      function: { name: 'list_dir', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({
            choices: [{ finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 40_000, completion_tokens: 4_000 },
          })}\n\n`,
        )
      } else {
        // Turn 2 ("continue"): finishes cleanly with text.
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: 'Continued cleanly within new budget window.' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2_000, completion_tokens: 100 },
          })}\n\n`,
        )
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => {
    srv.closeAllConnections?.()
    srv.close()
  })
  const port = (srv.address() as { port: number }).port

  const provider: ProviderConfig = {
    id: 'prov_budget',
    name: 'MockBudget',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    model: 'gpt-5.4',
    hasKey: true,
  }
  const appSettings: AppSettings = {
    locale: 'en',
    theme: 'system',
    onboarded: true,
    proxyMode: 'none',
    agentMode: 'bypass',
    webEnabled: false,
    memoryEnabled: false,
    computerUseEnabled: false,
    sessionBudgetUsd: 0.05,
  }
  const settings = {
    get: () => appSettings,
    activeProvider: () => provider,
    getProvider: () => provider,
    listProviders: () => [provider],
    providerKey: async () => 'test-key',
    allowedRulesFor: () => [],
    addAllowedRule: async () => undefined,
  } as unknown as SettingsStore
  const mcp = { tools: () => [], findTool: () => undefined, resources: () => [] } as unknown as McpManager

  const loop = new AgentLoop({
    settings,
    mcp,
    dataDir: dir,
    emit: () => undefined,
    save: async () => undefined,
    systemPrompt,
    enableAutoTitle: false,
  })
  const conv: Conversation = {
    id: 'budget-1',
    title: 'Budget guardrail test',
    providerId: provider.id,
    model: provider.model,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    workspace: dir,
    messages: [],
  }

  // Turn 1: Round 1 executes list_dir, then Round 2 is paused by sessionBudgetUsd ($0.05).
  await loop.run(conv, 'Explore the project')
  assert.equal(modelCalls, 1)
  const pauseMsg = conv.messages[conv.messages.length - 1]
  assert.equal(pauseMsg?.role, 'assistant')
  assert.match(pauseMsg.role === 'assistant' ? pauseMsg.text : '', /session cost guardrail/i)

  const turn1Totals = aggregateTurnUsage(conv.messages, conv.messages.length - 1, provider.model)
  assert.ok(turn1Totals?.estimatedCostUsd && turn1Totals.estimatedCostUsd > 0.05)

  // Turn 2: User replies "continue" -> allowed to make 1 fresh window call without deadlock!
  await loop.run(conv, 'continue')
  assert.equal(modelCalls, 2)
  const finalMsg = conv.messages[conv.messages.length - 1]
  assert.equal(finalMsg?.role, 'assistant')
  assert.match(finalMsg.role === 'assistant' ? finalMsg.text : '', /Continued cleanly/)
})

/* ── 6. .atriumignore Context Hygiene ──────────────────────────────────── */

test('parseAtriumIgnore honors comments, dir rules, anchors, globs, and negation precedence', () => {
  const ig = parseAtriumIgnore(
    [
      '# comment',
      '*.lock',
      'fixtures/',
      '/root-only.txt',
      'generated/*',
      '!generated/keep.ts',
      '**/snapshots/*.json',
    ].join('\n'),
  )
  assert.equal(ig.isIgnored('yarn.lock'), true)
  assert.equal(ig.isIgnored('sub/poetry.lock'), true)
  assert.equal(ig.isIgnored('src/app.ts'), false)

  assert.equal(ig.isIgnored('fixtures', true), true)
  assert.equal(ig.isIgnored('fixtures', false), false)
  assert.equal(ig.isIgnored('fixtures/huge.json'), true)
  assert.equal(ig.isIgnored('test/fixtures/huge.json'), true)

  assert.equal(ig.isIgnored('root-only.txt'), true)
  assert.equal(ig.isIgnored('sub/root-only.txt'), false)

  assert.equal(ig.isIgnored('generated', true), false)
  assert.equal(ig.isIgnored('generated/drop.ts'), true)
  assert.equal(ig.isIgnored('generated/keep.ts'), false)

  assert.equal(ig.isIgnored('snapshots/a.json'), true)
  assert.equal(ig.isIgnored('packages/web/snapshots/b.json'), true)
})

test('.atriumignore filters listWorkspaceFiles, list_dir, and search while reflecting live edits', async (t) => {
  const ws = await mkdtemp(join(tmpdir(), 'atrium-ignore-ws-'))
  t.after(() => rm(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  await mkdir(join(ws, 'src'), { recursive: true })
  await mkdir(join(ws, 'fixtures'), { recursive: true })
  await mkdir(join(ws, 'generated'), { recursive: true })
  await writeFile(join(ws, 'src', 'main.ts'), 'export const NEEDLE = "visible"\n', 'utf8')
  await writeFile(join(ws, 'fixtures', 'big.json'), '{"NEEDLE": "hidden_dir"}\n', 'utf8')
  await writeFile(join(ws, 'generated', 'dump.ts'), 'export const NEEDLE = "hidden_gen"\n', 'utf8')
  await writeFile(join(ws, 'generated', 'keep.ts'), 'export const NEEDLE = "kept_gen"\n', 'utf8')
  await writeFile(join(ws, 'yarn.lock'), 'NEEDLE lockfile\n', 'utf8')
  await writeFile(
    join(ws, '.atriumignore'),
    ['*.lock', 'fixtures/', 'generated/*', '!generated/keep.ts'].join('\n'),
    'utf8',
  )

  const files = await listWorkspaceFiles(ws)
  assert.ok(files.includes('src/main.ts'))
  assert.ok(files.includes('generated/keep.ts'))
  assert.ok(!files.includes('yarn.lock'))
  assert.ok(!files.includes('fixtures/big.json'))
  assert.ok(!files.includes('generated/dump.ts'))

  const listedRoot = await runReadTool(ws, 'list_dir', {})
  assert.equal(listedRoot.isError, false)
  assert.match(listedRoot.output, /dir\s+src/)
  assert.doesNotMatch(listedRoot.output, /fixtures/)
  assert.doesNotMatch(listedRoot.output, /yarn\.lock/)

  const found = await runReadTool(ws, 'search', { query: 'NEEDLE' })
  assert.equal(found.isError, false)
  assert.match(found.output, /src\/main\.ts/)
  assert.match(found.output, /generated\/keep\.ts/)
  assert.doesNotMatch(found.output, /fixtures\/big\.json/)
  assert.doesNotMatch(found.output, /generated\/dump\.ts/)
  assert.doesNotMatch(found.output, /yarn\.lock/)

  // Updating .atriumignore on disk must invalidate listWorkspaceFiles cache immediately.
  await writeFile(join(ws, '.atriumignore'), 'fixtures/\n', 'utf8')
  const updatedFiles = await listWorkspaceFiles(ws)
  assert.ok(updatedFiles.includes('yarn.lock'))
  assert.ok(updatedFiles.includes('generated/dump.ts'))
  assert.ok(!updatedFiles.includes('fixtures/big.json'))
})

test('SettingsStore persists sessionBudgetUsd and ChatStore.summarizeUsage aggregates estimatedCostUsd', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-cost-store-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const settings = new SettingsStore(dir)
  await settings.load()
  assert.equal(settings.get().sessionBudgetUsd, 0)
  await settings.update({ sessionBudgetUsd: 2.5 })
  const reloaded = new SettingsStore(dir)
  await reloaded.load()
  assert.equal(reloaded.get().sessionBudgetUsd, 2.5)
  await reloaded.update({ sessionBudgetUsd: 0 })
  assert.equal(reloaded.get().sessionBudgetUsd, 0)

  const chats = new ChatStore(dir)
  await chats.save({
    id: 'c_cost_1',
    title: 'Cost Chat',
    providerId: 'p1',
    model: 'claude-sonnet-4-6',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [
      { role: 'user', text: 'hi' },
      {
        role: 'assistant',
        text: 'done',
        toolCalls: [],
        model: 'claude-sonnet-4-6',
        providerId: 'p1',
        usage: { inputTokens: 100_000, outputTokens: 5_000, cacheReadTokens: 80_000, cacheWriteTokens: 10_000 },
      },
    ],
  })
  const summary = await chats.summarizeUsage()
  assert.ok(summary.estimatedCostUsd !== undefined)
  assert.ok(Math.abs(summary.estimatedCostUsd - 0.1665) < 1e-6)
})

test('GitHub Actions CI workflow exists and validates version parity, typecheck, tests, and builds', async () => {
  const ci = await readFile(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.match(ci, /ubuntu-latest/)
  assert.match(ci, /windows-latest/)
  assert.match(ci, /npm run typecheck/)
  assert.match(ci, /npm test/)
  assert.match(ci, /npm run build/)
  assert.match(ci, /npm run build:cli/)
  assert.match(ci, /scripts\/bump-version\.mjs --check/)
  const bumpScript = await readFile(join(process.cwd(), 'scripts', 'bump-version.mjs'), 'utf8')
  assert.match(bumpScript, /extensions\/vscode-atrium\/package\.json/)
})
