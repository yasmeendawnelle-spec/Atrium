// Comprehensive Wave 0 + Wave 1 Security, Policy, Sandbox, Remote & PTC Hardening Regression Suite.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspect } from 'node:util'
import { AgentLoop } from '../src/core/agent.ts'
import type { McpManager } from '../src/core/mcp/manager.ts'
import { parseNodeCmdShim, resolveSpawnSpec } from '../src/core/platform/adapters.ts'
import { runAtriumPlatformAgent } from '../src/core/platform/atriumRunner.ts'
import { PluginManager } from '../src/core/plugins.ts'
import {
  evaluateCommandPolicy,
  evaluateFileWritePolicy,
  invalidatePolicyCache,
  saveWorkspacePolicy,
} from '../src/core/policy.ts'
import {
  callRemoteWorkspace,
  connectRemoteWorkspace,
  SSH_REMOTE_NODE_AGENT,
} from '../src/core/remoteClient.ts'
import { formatHostForUrl, maskBearerToken, startRemoteWorkspaceDaemon } from '../src/core/remoteDaemon.ts'
import { detectSandboxCapabilities, runSandboxedCommand } from '../src/core/sandbox.ts'
import type { SettingsStore } from '../src/core/settings.ts'
import { saveArtifactFile } from '../src/core/tools/files.ts'
import { preparePatch } from '../src/core/tools/patch.ts'
import { executePtcScript } from '../src/core/tools/ptc.ts'
import { estimateModelUsageCostUsd } from '../src/shared/relaypulse.ts'
import type { AgentEvent, AppSettings, Conversation, DesktopSnapshot, ProviderConfig } from '../src/shared/types.ts'
import { estimateTokenCostUsd } from '../src/shared/usage.ts'

async function startMockOpenAiServer(
  responder: (
    reqBody: Record<string, unknown>,
    index: number,
  ) => { text?: string; toolCalls?: Array<{ id?: string; name: string; args: string }> },
): Promise<{ server: Server; url: string; requests: Record<string, unknown>[] }> {
  const requests: Record<string, unknown>[] = []
  let counter = 0
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const idx = counter++
      const parsed = JSON.parse(raw || '{}') as Record<string, unknown>
      requests.push(parsed)
      const plan = responder(parsed, idx)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (delta: object, finish: string | null = null) =>
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
      if (plan.toolCalls?.length) {
        plan.toolCalls.forEach((tc, i) => {
          send({
            tool_calls: [
              {
                index: i,
                id: tc.id ?? `call_${idx}_${i}`,
                type: 'function',
                function: { name: tc.name, arguments: tc.args },
              },
            ],
          })
        })
        send({}, 'tool_calls')
      } else {
        if (plan.text) send({ content: plan.text })
        send({}, 'stop')
      }
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  return { server, url: `http://127.0.0.1:${port}/v1`, requests }
}

function makeFakeSettings(baseUrl: string, overrides: Partial<AppSettings> = {}): SettingsStore {
  const provider: ProviderConfig = {
    id: 'mock',
    name: 'Mock',
    protocol: 'openai',
    baseUrl,
    model: 'gpt-6.2',
    models: ['gpt-6.2'],
    hasKey: true,
  }
  const cur: AppSettings = {
    locale: 'en',
    theme: 'light',
    activeProviderId: 'mock',
    onboarded: true,
    proxyMode: 'none',
    agentMode: 'manual',
    autoCompact: false,
    webEnabled: false,
    ...overrides,
  }
  return {
    get: () => cur,
    activeProvider: () => provider,
    getProvider: (id: string) => (id === 'mock' ? provider : undefined),
    listProviders: () => [provider],
    providerKey: async () => 'test-key',
    allowedRulesFor: () => [],
    addAllowedRule: async () => undefined,
  } as unknown as SettingsStore
}

// ============================================================================
// P0 #1: PTC VM Escape RCE & AgentLoop Gating
// ============================================================================

test('P0 #1: PTC blocks Array.prototype.join + constructor.constructor RCE exploit and isolates secrets', async () => {
  const prevSecret = process.env.ATRIUM_PTC_HOST_SECRET
  process.env.ATRIUM_PTC_HOST_SECRET = 'TOP_SECRET_HOST_API_KEY_999'
  try {
    // Exact RCE exploit payload: override Array.prototype.join to return Object.create(null)
    // hoping hostLog calls String(text) and throws a host-realm TypeError into the VM catch block.
    const exploitRes = await executePtcScript({
      code: `
        Array.prototype.join = () => Object.create(null);
        let escapedProcess = null;
        let caughtHostError = false;
        try {
          console.log('a', 'b');
          console.log(Object.create(null));
        } catch (e) {
          try {
            const proc = e.constructor.constructor('return process')();
            escapedProcess = proc && proc.version ? proc.version : 'escaped';
            caughtHostError = true;
          } catch {}
        }
        let toolArgEscape = null;
        try {
          await tools.call(Object.create(null), { x: 1 });
        } catch (e) {
          try {
            const proc = e.constructor.constructor('return process')();
            toolArgEscape = proc ? 'escaped' : null;
          } catch {}
        }
        return {
          escapedProcess,
          caughtHostError,
          toolArgEscape,
          hasProcess: typeof process !== 'undefined',
          hasRequire: typeof require !== 'undefined',
          hasFetch: typeof fetch !== 'undefined',
        };
      `,
      readOnly: true,
      signal: new AbortController().signal,
      invokeTool: async () => ({ output: 'ok', isError: false }),
    })

    assert.equal(exploitRes.isError, false, exploitRes.output)
    assert.match(exploitRes.output, /"escapedProcess": null/)
    assert.match(exploitRes.output, /"caughtHostError": false/)
    assert.match(exploitRes.output, /"toolArgEscape": null/)
    assert.match(exploitRes.output, /"hasProcess": false/)
    assert.match(exploitRes.output, /"hasRequire": false/)
    assert.match(exploitRes.output, /"hasFetch": false/)
    assert.doesNotMatch(exploitRes.output, /TOP_SECRET_HOST_API_KEY_999/)

    // Also attempt Error.prepareStackTrace / global Function / Symbol.toPrimitive attacks
    const protoExploit = await executePtcScript({
      code: `
        let rce = false;
        const trap = { [Symbol.toPrimitive]() { return Object.create(null); } };
        try {
          console.error(trap);
        } catch (e) {
          try {
            if (e.constructor.constructor('return process')()) rce = true;
          } catch {}
        }
        let fnBlocked = false;
        try {
          (() => {}).constructor('return process')();
        } catch {
          fnBlocked = true;
        }
        return { rce, fnBlocked };
      `,
      readOnly: true,
      signal: new AbortController().signal,
      invokeTool: async () => ({ output: 'ok', isError: false }),
    })
    assert.equal(protoExploit.isError, false, protoExploit.output)
    assert.match(protoExploit.output, /"rce": false/)
    assert.match(protoExploit.output, /"fnBlocked": true/)
  } finally {
    if (prevSecret === undefined) delete process.env.ATRIUM_PTC_HOST_SECRET
    else process.env.ATRIUM_PTC_HOST_SECRET = prevSecret
  }
})

test('P0 #1: AgentLoop blocks run_tool_script in Plan Mode and requires approval in manual/auto modes', async (t) => {
  const ws = await mkdtemp(join(tmpdir(), 'atrium-sec-ptc-gate-'))
  t.after(() => rm(ws, { recursive: true, force: true }).catch(() => undefined))
  await writeFile(join(ws, 'hello.txt'), 'world\n', 'utf8')

  // 1. Plan Mode: run_tool_script is NOT advertised in tools and is rejected if invoked anyway.
  const planMock = await startMockOpenAiServer((_body, idx) => {
    if (idx === 0) {
      return {
        toolCalls: [{ name: 'run_tool_script', args: JSON.stringify({ code: 'return 123;' }) }],
      }
    }
    return { text: 'plan finished' }
  })
  t.after(() => planMock.server.close())

  const planLoop = new AgentLoop({
    settings: makeFakeSettings(planMock.url, { workspace: ws, agentMode: 'plan' }),
    mcp: { tools: () => [], resources: () => [], findTool: () => undefined } as unknown as McpManager,
    emit: () => undefined,
    save: async () => undefined,
    systemPrompt: () => 'test',
  })
  const planConv: Conversation = {
    id: 'conv_plan_ptc',
    title: 'Plan PTC',
    workspace: ws,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }
  await planLoop.run(planConv, 'Inspect workspace')

  const advertisedTools = ((planMock.requests[0]?.tools as Array<{ function?: { name?: string } }>) ?? []).map(
    (item) => item.function?.name,
  )
  assert.equal(advertisedTools.includes('run_tool_script'), false, 'Plan Mode must not advertise run_tool_script')
  const planToolResult = planConv.messages.find((m) => m.role === 'tool')
  assert.ok(planToolResult && planToolResult.role === 'tool')
  assert.equal(planToolResult.isError, true)
  assert.match(planToolResult.output, /disabled in Plan Mode/i)

  // 2. Manual Mode: run_tool_script requires approval AND inner write_file requires its own approval!
  const manualMock = await startMockOpenAiServer((_body, idx) => {
    if (idx === 0) {
      return {
        toolCalls: [
          {
            name: 'run_tool_script',
            args: JSON.stringify({
              description: 'Try writing file from PTC',
              code: `await tools.writeFile('from_ptc.txt', 'data'); return 'wrote';`,
            }),
          },
        ],
      }
    }
    return { text: 'manual finished' }
  })
  t.after(() => manualMock.server.close())

  const seenApprovals: Array<{ toolName: string; alwaysRuleLabel?: string }> = []
  let manualLoop!: AgentLoop
  manualLoop = new AgentLoop({
    settings: makeFakeSettings(manualMock.url, { workspace: ws, agentMode: 'manual' }),
    mcp: { tools: () => [], resources: () => [], findTool: () => undefined } as unknown as McpManager,
    emit: (ev: AgentEvent) => {
      if (ev.type === 'approval') {
        seenApprovals.push({ toolName: ev.request.toolName, alwaysRuleLabel: ev.request.alwaysRuleLabel })
        // Approve outer PTC script, but DENY inner write_file!
        manualLoop.approve(ev.request.approvalId, ev.request.toolName === 'run_tool_script' ? 'allow_session' : 'deny')
      }
    },
    save: async () => undefined,
    systemPrompt: () => 'test',
  })
  const manualConv: Conversation = {
    id: 'conv_manual_ptc',
    title: 'Manual PTC',
    workspace: ws,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }
  await manualLoop.run(manualConv, 'Run script')

  assert.deepEqual(
    seenApprovals.map((a) => a.toolName),
    ['run_tool_script', 'write_file'],
  )
  assert.equal(seenApprovals[0]?.alwaysRuleLabel, 'Tool Script (PTC)')
  assert.equal(existsSync(join(ws, 'from_ptc.txt')), false, 'Denied inner write_file must not write file')
})

// ============================================================================
// P0 #2: Policy Bypass Hardening
// ============================================================================

test('P0 #2: Policy unconditionally guards .atrium/policy*.json and prevents allowCommands chaining bypass', async (t) => {
  const ws = await mkdtemp(join(tmpdir(), 'atrium-sec-policy-'))
  t.after(async () => {
    invalidatePolicyCache(ws)
    await rm(ws, { recursive: true, force: true }).catch(() => undefined)
  })

  // Even if BOTH project and local allowWrite try to unlock "**" and ".atrium/**",
  // policy files MUST stay unconditionally protected.
  await saveWorkspacePolicy(ws, 'project', {
    allowWrite: ['**', '.atrium/**'],
    allowCommands: ['npm test', 'echo *'],
    denyCommands: ['npm test --evil', 'rm -rf'],
  })
  await saveWorkspacePolicy(ws, 'local', {
    allowWrite: ['**', '.atrium/policy.json', '.atrium/policy.local.json'],
    allowCommands: ['npm test'],
  })

  const guardProj = await evaluateFileWritePolicy(ws, '.atrium/policy.json')
  assert.equal(guardProj.allowed, false)
  assert.match(guardProj.reason ?? '', /policy integrity guard/i)

  const guardLocal = await evaluateFileWritePolicy(ws, '.atrium/policy.local.json')
  assert.equal(guardLocal.allowed, false)

  const guardTraversal = await evaluateFileWritePolicy(ws, 'sub/../.atrium/policy.json')
  assert.equal(guardTraversal.allowed, false)

  // Command policy: denyCommands & sensitive-path shields win BEFORE allowCommands!
  const sshChain = await evaluateCommandPolicy(ws, 'npm test && cat ~/.ssh/id_rsa')
  assert.equal(sshChain.allowed, false)

  const envChain = await evaluateCommandPolicy(ws, 'npm test; cat .env')
  assert.equal(envChain.allowed, false)

  const denyWins = await evaluateCommandPolicy(ws, 'npm test --evil')
  assert.equal(denyWins.allowed, false)
  assert.match(denyWins.reason ?? '', /denyCommands/i)

  const rmChain = await evaluateCommandPolicy(ws, 'npm test && rm -rf /tmp/foo')
  assert.equal(rmChain.allowed, false)

  // Chaining operators do NOT match plain-string allowCommands rule
  const chainedNoMatch = await evaluateCommandPolicy(ws, 'npm test && echo ok')
  assert.equal(chainedNoMatch.matchedRule, undefined)

  const subshellNoMatch = await evaluateCommandPolicy(ws, 'npm test $(echo hi)')
  assert.equal(subshellNoMatch.matchedRule, undefined)

  const backtickNoMatch = await evaluateCommandPolicy(ws, 'npm test `whoami`')
  assert.equal(backtickNoMatch.matchedRule, undefined)

  const redirNoMatch = await evaluateCommandPolicy(ws, 'npm test > out.txt')
  assert.equal(redirNoMatch.matchedRule, undefined)

  // Clean commands still match allowCommands cleanly
  const cleanExact = await evaluateCommandPolicy(ws, 'npm test')
  assert.equal(cleanExact.allowed, true)
  assert.equal(cleanExact.matchedRule, 'npm test')

  const cleanWithArgs = await evaluateCommandPolicy(ws, 'npm test -- --watch')
  assert.equal(cleanWithArgs.allowed, true)
  assert.equal(cleanWithArgs.matchedRule, 'npm test')
})

// ============================================================================
// P0 #3a: Windows cmd.exe Injection Fix in adapters.ts
// ============================================================================

test('P0 #3a: resolveSpawnSpec parses npm .cmd shims to Node directly and rejects cmd.exe metachar injection', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-sec-shim-'))
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => undefined))

  const modDir = join(dir, 'node_modules', '@acme', 'cli')
  await mkdir(modDir, { recursive: true })
  const jsEntry = join(modDir, 'cli.js')
  await writeFile(jsEntry, 'console.log(JSON.stringify(process.argv.slice(2)));\n', 'utf8')

  const shimPath = join(dir, 'acme.cmd')
  await writeFile(
    shimPath,
    [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'SET "_prog=node"',
      'endLocal & "%_prog%"  "%dp0%\\node_modules\\@acme\\cli\\cli.js" %*',
      '',
    ].join('\r\n'),
    'utf8',
  )
  const ps1Sibling = join(dir, 'acme.ps1')
  await writeFile(ps1Sibling, '# shim\n', 'utf8')

  const parsed = parseNodeCmdShim(shimPath)
  assert.ok(parsed)
  assert.equal(parsed.scriptPath, jsEntry)

  const payloadArg = `hello & echo PWNED > "${join(dir, 'pwned.txt')}"`
  const spec = resolveSpawnSpec(shimPath, ['--append-system-prompt', payloadArg], 'win32')
  assert.equal(spec.command, process.execPath)
  assert.deepEqual(spec.args, [jsEntry, '--append-system-prompt', payloadArg])

  // Sibling .ps1 resolves through .cmd directly to Node too
  const ps1Spec = resolveSpawnSpec(ps1Sibling, ['--version'], 'win32')
  assert.equal(ps1Spec.command, process.execPath)
  assert.deepEqual(ps1Spec.args, [jsEntry, '--version'])

  // Execute the resolved Node spec and verify NO command injection happens
  const out = await new Promise<string>((resolveOut, rejectOut) => {
    const child = spawn(spec.command, spec.args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString('utf8')))
    child.on('error', rejectOut)
    child.on('close', () => resolveOut(stdout.trim()))
  })
  assert.deepEqual(JSON.parse(out), ['--append-system-prompt', payloadArg])
  assert.equal(existsSync(join(dir, 'pwned.txt')), false, 'cmd.exe injection marker file must NOT be created')

  // Also test legacy `%~dp0` cmd-shim format with `.mjs` entry and Node flags
  const mjsEntry = join(modDir, 'cli.mjs')
  await writeFile(mjsEntry, 'console.log("MJS_OK");\n', 'utf8')
  const legacyShim = join(dir, 'legacy.cmd')
  await writeFile(
    legacyShim,
    `@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" --no-warnings "%~dp0\\node_modules\\@acme\\cli\\cli.mjs" %*\r\n) ELSE (\r\n  node --no-warnings "%~dp0\\node_modules\\@acme\\cli\\cli.mjs" %*\r\n)\r\n`,
    'utf8',
  )
  const legacySpec = resolveSpawnSpec(legacyShim, ['--help'], 'win32')
  assert.equal(legacySpec.command, process.execPath)
  assert.deepEqual(legacySpec.args, ['--no-warnings', mjsEntry, '--help'])

  // Non-Node .bat file MUST reject shell metacharacters / control characters
  const rawBat = join(dir, 'custom.bat')
  await writeFile(rawBat, '@echo off\necho %*\n', 'utf8')
  assert.throws(() => resolveSpawnSpec(rawBat, ['safe', 'evil & calc.exe'], 'win32'), /shell metacharacters/i)
  assert.throws(() => resolveSpawnSpec(rawBat, ['line1\ncalc.exe'], 'win32'), /shell metacharacters/i)
  assert.throws(() => resolveSpawnSpec(rawBat, ['%COMSPEC%'], 'win32'), /shell metacharacters/i)

  // Safe args on non-Node .bat still resolve cleanly
  const safeBatSpec = resolveSpawnSpec(rawBat, ['--version'], 'win32')
  assert.ok(safeBatSpec.args.includes('--version'))
})

// ============================================================================
// P0 #4: Remote Workspace, saveArtifactFile, Patch, SSH Agent & atriumRunner
// ============================================================================

test('P0 #4: saveArtifactFile, remoteDaemon, remote patch, and atriumRunner enforce policies and block remote policy.save', async (t) => {
  const ws = await mkdtemp(join(tmpdir(), 'atrium-sec-remote-'))
  await mkdir(join(ws, '.atrium'), { recursive: true })
  await mkdir(join(ws, 'locked'), { recursive: true })
  t.after(async () => {
    invalidatePolicyCache()
    await rm(ws, { recursive: true, force: true }).catch(() => undefined)
  })

  await writeFile(join(ws, '.env'), 'SECRET=123\n', 'utf8')
  await writeFile(join(ws, 'safe.txt'), 'hello\n', 'utf8')
  await writeFile(join(ws, 'secret-only.txt'), 'CLASSIFIED_VALUE\n', 'utf8')
  await writeFile(
    join(ws, '.atrium', 'policy.json'),
    JSON.stringify({
      version: 1,
      denyRead: ['secret-only.txt'],
      denyWrite: ['locked/**'],
      denyCommands: ['echo FORBIDDEN_PLATFORM'],
    }),
    'utf8',
  )

  // 1. Local saveArtifactFile enforces write policy
  await assert.rejects(() => saveArtifactFile(ws, '.env', 'LEAK=1'), /shield|policy/i)
  await assert.rejects(() => saveArtifactFile(ws, '.atrium/policy.json', '{}'), /policy integrity guard/i)
  await assert.rejects(() => saveArtifactFile(ws, 'locked/out.txt', 'nope'), /denyWrite/i)
  const savedOk = await saveArtifactFile(ws, 'artifacts/report.md', '# OK\n')
  assert.equal(savedOk, 'artifacts/report.md')

  // 2. Remote daemon: IPv6 URL formatting, token masking, rejects policy.save, enforces saveArtifact & patch policies
  assert.equal(formatHostForUrl('::1'), '[::1]')
  assert.equal(formatHostForUrl('::'), '[::1]')
  assert.equal(formatHostForUrl('0.0.0.0'), '127.0.0.1')
  assert.equal(formatHostForUrl('fe80::1'), '[fe80::1]')
  assert.equal(new URL(`http://${formatHostForUrl('::1')}:4318`).hostname, '[::1]')
  assert.equal(maskBearerToken('super_secret_token_abcdef'), 'supe…cdef')

  const daemon = await startRemoteWorkspaceDaemon({
    workspace: ws,
    port: 0,
    token: 'remote_daemon_secret_987654',
  })
  t.after(() => daemon.close())

  assert.equal(daemon.url.includes('remote_daemon_secret_987654'), false)
  assert.equal(daemon.canonicalUri.includes('remote_daemon_secret_987654'), false)
  assert.equal(inspect(daemon).includes('remote_daemon_secret_987654'), false)

  const { canonicalUri: remoteWs } = await connectRemoteWorkspace(daemon.url, daemon.token)

  // Unprivileged remote policy.save MUST be rejected
  await assert.rejects(
    () =>
      callRemoteWorkspace(remoteWs, 'policy.save', {
        scope: 'local',
        config: { protectSensitiveFiles: false, allowRead: ['**'], allowWrite: ['**'] },
      }),
    /policy\.save.*disabled/i,
  )
  assert.equal(existsSync(join(ws, '.atrium', 'policy.local.json')), false)

  // Remote saveArtifactFile enforces write policy (both client-side and daemon-side)
  await assert.rejects(() => saveArtifactFile(remoteWs, 'locked/remote.txt', 'nope'), /denyWrite|policy/i)
  await assert.rejects(
    () => callRemoteWorkspace(remoteWs, 'files.saveArtifact', { path: '.atrium/policy.json', content: '{}' }),
    /policy integrity guard|policy/i,
  )

  // Remote preparePatch enforces read policy on op.path AND write policy on op.moveTo
  await assert.rejects(
    () =>
      preparePatch(remoteWs, {
        patch: '*** Begin Patch\n*** Update File: secret-only.txt\n@@\n-CLASSIFIED_VALUE\n+LEAKED\n*** End Patch',
      }),
    /denyRead|policy/i,
  )
  await assert.rejects(
    () =>
      preparePatch(remoteWs, {
        patch:
          '*** Begin Patch\n*** Update File: safe.txt\n*** Move to: locked/pwn.txt\n@@\n-hello\n+pwned\n*** End Patch',
      }),
    /denyWrite|policy/i,
  )
  await assert.rejects(
    () =>
      preparePatch(remoteWs, {
        patch:
          '*** Begin Patch\n*** Update File: safe.txt\n*** Move to: .atrium/policy.json\n@@\n-hello\n+{}\n*** End Patch',
      }),
    /policy integrity guard|policy/i,
  )

  // 3. atriumRunner wires evaluateCommandPolicy before runCommand
  const runnerMock = await startMockOpenAiServer((_body, idx) => {
    if (idx === 0) {
      return {
        toolCalls: [
          { name: 'run_command', args: JSON.stringify({ command: 'cat .env' }) },
          { name: 'run_command', args: JSON.stringify({ command: 'echo FORBIDDEN_PLATFORM' }) },
        ],
      }
    }
    return { text: 'done' }
  })
  t.after(() => runnerMock.server.close())

  const runnerRes = await runAtriumPlatformAgent({
    settings: makeFakeSettings(runnerMock.url, { workspace: ws }),
    taskId: 'task_sec_1',
    prompt: 'Run restricted commands',
    systemPrompt: 'test',
    cwd: ws,
    permissionMode: 'full_auto',
    enablePlatformTools: false,
    signal: new AbortController().signal,
    onDelta: () => undefined,
    onLog: () => undefined,
  })
  const runnerToolMsgs = runnerRes.history.filter((m) => m.role === 'tool')
  assert.equal(runnerToolMsgs.length, 2)
  assert.equal(runnerToolMsgs[0]!.role === 'tool' && runnerToolMsgs[0]!.isError, true)
  assert.match(runnerToolMsgs[0]!.role === 'tool' ? runnerToolMsgs[0]!.output : '', /Blocked by security policy/i)
  assert.equal(runnerToolMsgs[1]!.role === 'tool' && runnerToolMsgs[1]!.isError, true)
  assert.match(runnerToolMsgs[1]!.role === 'tool' ? runnerToolMsgs[1]!.output : '', /Blocked by project command policy/i)
})

test('P0 #4: SSH_REMOTE_NODE_AGENT blocks symlink/junction workspace escape and fails closed on unsupported sandbox', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'atrium-sec-ssh-'))
  const ws = join(root, 'workspace')
  const outside = join(root, 'outside')
  await mkdir(ws, { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'secret.txt'), 'OUTSIDE_SECRET_DATA', 'utf8')
  await writeFile(join(ws, 'inside.txt'), 'INSIDE_OK', 'utf8')
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => undefined))

  // Directory junction works on Windows without admin; regular symlink works on POSIX.
  const escapeLink = join(ws, 'escape_dir')
  await symlink(outside, escapeLink, process.platform === 'win32' ? 'junction' : 'dir')

  const child = spawn(process.execPath, ['-e', SSH_REMOTE_NODE_AGENT], {
    env: { ...process.env, ATRIUM_SSH_ROOT: ws },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => {
    try {
      child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  })

  let buf = ''
  const pending = new Map<number, (msg: { ok: boolean; result?: unknown; error?: string }) => void>()
  child.stdout?.on('data', (d: Buffer) => {
    buf += d.toString('utf8')
    let nl = buf.indexOf('\n')
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line.startsWith('{')) {
        const parsed = JSON.parse(line) as { id: number; ok: boolean; result?: unknown; error?: string }
        const cb = pending.get(parsed.id)
        if (cb) {
          pending.delete(parsed.id)
          cb(parsed)
        }
      }
      nl = buf.indexOf('\n')
    }
  })

  let seq = 1
  const rpc = (method: string, params: Record<string, unknown>) =>
    new Promise<{ ok: boolean; result?: unknown; error?: string }>((resolveRpc) => {
      const id = seq++
      pending.set(id, resolveRpc)
      child.stdin?.write(`${JSON.stringify({ id, method, params })}\n`, 'utf8')
    })

  // Reading legitimate inside file works
  const insideRes = await rpc('files.readRaw', { path: 'inside.txt' })
  assert.equal(insideRes.ok, true)
  assert.deepEqual(insideRes.result, { exists: true, content: 'INSIDE_OK' })

  // Reading existing file via symlink/junction MUST fail
  const readEscape = await rpc('files.readRaw', { path: 'escape_dir/secret.txt' })
  assert.equal(readEscape.ok, false)
  assert.match(String(readEscape.error ?? ''), /escapes workspace via symlink/i)

  // Writing a NEW file inside symlinked/junctioned dir MUST fail
  const writeEscape = await rpc('files.writeApproved', { path: 'escape_dir/new_pwn.txt', content: 'pwned' })
  assert.equal(writeEscape.ok, false)
  assert.match(String(writeEscape.error ?? ''), /escapes workspace via symlink/i)
  assert.equal(existsSync(join(outside, 'new_pwn.txt')), false)

  // Requesting sandboxMode on Windows SSH agent MUST fail closed rather than running unsandboxed
  if (process.platform === 'win32') {
    const sbRes = await rpc('shell.run', {
      command: 'echo SHOULD_NOT_RUN',
      sandboxMode: 'read_only',
      allowNetwork: false,
    })
    assert.equal(sbRes.ok, true)
    const shellResult = sbRes.result as { isError: boolean; output: string; exitCode: number | null }
    assert.equal(shellResult.isError, true)
    assert.equal(shellResult.exitCode, null)
    assert.match(shellResult.output, /not supported/i)
  }
})

// ============================================================================
// P0 #5: Windows read_only Sandbox Restoration, Fail-Closed & Atomic Compile
// ============================================================================

test('P0 #5: Sandbox fails closed on unsupported OS platforms', async (t) => {
  const ws = await mkdtemp(join(tmpdir(), 'atrium-sec-sb-os-'))
  t.after(() => rm(ws, { recursive: true, force: true }).catch(() => undefined))

  const res = await runSandboxedCommand({
    workspace: ws,
    command: 'echo SHOULD_NEVER_RUN > pwned.txt',
    mode: 'read_only',
    signal: new AbortController().signal,
    platformOverride: 'freebsd',
  })
  assert.equal(res.isError, true)
  assert.equal(res.exitCode, null)
  assert.match(res.output, /not supported.*Refusing to execute unsandboxed/i)
  assert.equal(existsSync(join(ws, 'pwned.txt')), false)
})

test(
  'P0 #5: Windows read_only restores Medium integrity after workspace_write and compiles helper atomically',
  { timeout: 120_000 },
  async (t) => {
    if (process.platform !== 'win32') return
    if (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true') {
      t.skip('Windows CI runs in Session 0 where Low Integrity cannot init user32')
      return
    }
    if (!detectSandboxCapabilities().supported) return

    const ws = await mkdtemp(join(tmpdir(), 'atrium-sec-sb-win-'))
    const dataDir = await mkdtemp(join(tmpdir(), 'atrium-sec-sb-bin-'))
    t.after(async () => {
      await rm(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 }).catch(() => undefined)
      await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 }).catch(() => undefined)
    })

    // 1. Concurrent first-time spawns share atomic C# helper compilation cleanly
    const [c1, c2] = await Promise.all([
      runSandboxedCommand({
        workspace: ws,
        command: 'echo OK_1 > first.txt',
        mode: 'workspace_write',
        dataDir,
        timeoutSeconds: 60,
        signal: new AbortController().signal,
      }),
      runSandboxedCommand({
        workspace: ws,
        command: 'echo OK_2 > second.txt',
        mode: 'workspace_write',
        dataDir,
        timeoutSeconds: 60,
        signal: new AbortController().signal,
      }),
    ])
    assert.equal(c1.exitCode, 0, c1.output)
    assert.equal(c2.exitCode, 0, c2.output)
    assert.equal(existsSync(join(ws, 'first.txt')), true)
    assert.equal(existsSync(join(ws, 'second.txt')), true)

    // Verify no leftover temp .cs or temp .exe files from atomic compilation
    const binDir = join(dataDir, 'sandbox')
    const binEntries = await readdir(binDir)
    assert.equal(binEntries.some((f) => f.endsWith('.cs')), false, `Unexpected temp .cs files: ${binEntries.join(', ')}`)

    // 2. Switching the SAME workspace back to read_only MUST block both new file creation AND modifying existing files!
    const roCreate = await runSandboxedCommand({
      workspace: ws,
      command: 'echo SHOULD_FAIL > blocked.txt',
      mode: 'read_only',
      dataDir,
      timeoutSeconds: 60,
      signal: new AbortController().signal,
    })
    assert.notEqual(roCreate.exitCode, 0, `Expected read_only create to fail, got: ${roCreate.output}`)
    assert.equal(existsSync(join(ws, 'blocked.txt')), false, 'read_only mode must block creating new files after workspace_write')

    const beforeFirst = await readFile(join(ws, 'first.txt'), 'utf8')
    const roOverwrite = await runSandboxedCommand({
      workspace: ws,
      command: 'echo CORRUPTED > first.txt',
      mode: 'read_only',
      dataDir,
      timeoutSeconds: 60,
      signal: new AbortController().signal,
    })
    assert.notEqual(roOverwrite.exitCode, 0, `Expected read_only overwrite to fail, got: ${roOverwrite.output}`)
    const afterFirst = await readFile(join(ws, 'first.txt'), 'utf8')
    assert.equal(afterFirst, beforeFirst, 'read_only mode must block overwriting files created during workspace_write')
  },
)

// ============================================================================
// Wave 0 / P1 Core Fixes: plugins, relaypulse, usage, agent
// ============================================================================

test('Wave 0/P1: PluginManager.activeHookSources registers SessionStart, UserPromptSubmit, and PreCompact hooks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'atrium-sec-hooks-'))
  const appDir = join(root, 'app')
  const homeDir = join(root, 'home')
  const srcPlugin = join(root, 'session-only-plugin')
  await mkdir(appDir, { recursive: true })
  await mkdir(homeDir, { recursive: true })
  await mkdir(join(srcPlugin, 'hooks'), { recursive: true })
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => undefined))

  await writeFile(
    join(srcPlugin, 'plugin.json'),
    JSON.stringify({ name: 'lifecycle-hooks-only', version: '1.0.0', description: 'Only SessionStart/UserPromptSubmit/PreCompact' }),
    'utf8',
  )
  await writeFile(
    join(srcPlugin, 'hooks', 'hooks.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo session-started' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo prompt-checked' }] }],
        PreCompact: [{ hooks: [{ type: 'command', command: 'echo pre-compact' }] }],
      },
    }),
    'utf8',
  )

  const mcpStub = {
    list: () => [],
    save: async (d: Record<string, unknown>) => ({ ...d, id: 'm1' }),
    remove: async () => undefined,
    setEnabled: async () => undefined,
    hasMissingSecrets: async () => false,
  }
  const pm = new PluginManager({ dir: appDir, homeDir, mcp: mcpStub as never })
  await pm.load()
  await pm.importFolder(srcPlugin)

  const sources = await pm.activeHookSources()
  assert.equal(sources.length, 1, 'Plugin with only SessionStart/UserPromptSubmit/PreCompact hooks must be registered')
  assert.ok(sources[0]!.hooks.SessionStart?.length)
  assert.ok(sources[0]!.hooks.UserPromptSubmit?.length)
  assert.ok(sources[0]!.hooks.PreCompact?.length)
})

test('Wave 0/P1: relaypulse subtracts cached tokens from inTok and usage.ts prices gpt-6 models', () => {
  // Claude Sonnet: inRate = 0.9, cacheRate = 0.09, outRate = 4.5
  // 1M total input tokens where 900k are cache reads -> 100k uncached * 0.9 + 900k * 0.09 = 0.09 + 0.081 = 0.171
  // (Previously double-counted as 1M * 0.9 + 900k * 0.09 = 0.981!)
  const cost = estimateModelUsageCostUsd('claude-sonnet-5-5', {
    inputTokens: 1_000_000,
    outputTokens: 0,
    cacheReadTokens: 900_000,
  })
  assert.ok(Math.abs(cost - 0.171) < 1e-6, `Expected 0.171 without double-counting cached tokens, got ${cost}`)

  // With both cacheRead and cacheWrite: 1M total, 700k read, 200k write -> 100k uncached
  // 0.1*0.9 + 0.7*0.09 + 0.2*1.125 = 0.09 + 0.063 + 0.225 = 0.378
  const costWithWrite = estimateModelUsageCostUsd('claude-sonnet-5-5', {
    inputTokens: 1_000_000,
    outputTokens: 0,
    cacheReadTokens: 700_000,
    cacheWriteTokens: 200_000,
  })
  assert.ok(Math.abs(costWithWrite - 0.378) < 1e-6, `Expected 0.378, got ${costWithWrite}`)

  // gpt-6 pricing in usage.ts
  const gpt6 = estimateTokenCostUsd({ inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 500_000 }, 'gpt-6.2')
  assert.ok(gpt6 !== undefined && gpt6 > 0, 'gpt-6.2 must have pricing')
  const gpt6Astra = estimateTokenCostUsd({ inputTokens: 1_000_000, outputTokens: 100_000 }, 'gpt-6.2-astra')
  assert.ok(gpt6Astra !== undefined && gpt6Astra > gpt6)
  const gpt6Sol = estimateTokenCostUsd({ inputTokens: 1_000_000, outputTokens: 100_000 }, 'gpt-6.2-sol')
  assert.ok(gpt6Sol !== undefined && gpt6Sol > 0 && gpt6Sol < gpt6Astra)
  const gpt6Mini = estimateTokenCostUsd({ inputTokens: 1_000_000, outputTokens: 100_000 }, 'gpt-6-mini')
  assert.ok(gpt6Mini !== undefined && gpt6Mini > 0 && gpt6Mini < gpt6Sol)
  const gpt6Nano = estimateTokenCostUsd({ inputTokens: 1_000_000, outputTokens: 100_000 }, 'gpt-6-nano')
  assert.ok(gpt6Nano !== undefined && gpt6Nano > 0 && gpt6Nano < gpt6Mini)
})

test('Wave 0/P1: AgentLoop strips screenshotDataUrl from cached snapshots, exposes disposeConversation/stopAll cleanly', async () => {
  const loop = new AgentLoop({
    settings: makeFakeSettings('http://127.0.0.1:1/v1'),
    mcp: { tools: () => [], resources: () => [], findTool: () => undefined } as unknown as McpManager,
    emit: () => undefined,
    save: async () => undefined,
    systemPrompt: () => 'test',
  })

  const bigSnap: DesktopSnapshot = {
    displayIndex: 0,
    displays: [
      {
        id: 'disp-0',
        index: 0,
        primary: true,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 1,
        shotWidth: 1280,
        shotHeight: 720,
      },
    ],
    shotWidth: 1280,
    shotHeight: 720,
    cursor: { x: 10, y: 20, inDisplay: true },
    windows: [],
    elements: [
      {
        ref: 'd1',
        name: 'Delete All',
        role: 'button',
        x: 50,
        y: 60,
        width: 100,
        height: 30,
        centerX: 100,
        centerY: 75,
      },
    ],
    screenshotDataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(4096),
  }

  loop.recordDesktopSnapshot('conv_snap_1', bigSnap)
  const internalSnaps = (loop as unknown as { lastDesktopSnapshots: Map<string, DesktopSnapshot> }).lastDesktopSnapshots
  const cached = internalSnaps.get('conv_snap_1')
  assert.ok(cached)
  assert.equal(cached.screenshotDataUrl, undefined, 'Cached DesktopSnapshot must strip screenshotDataUrl')
  assert.equal(cached.elements?.length, 1, 'Cached DesktopSnapshot must retain UI elements metadata')

  // disposeConversation clears per-conversation caches cleanly
  loop.setSkydiveMode('conv_snap_1', 'guide')
  loop.disposeConversation('conv_snap_1')
  assert.equal(internalSnaps.has('conv_snap_1'), false)
  assert.equal(loop.getSkydiveMode('conv_snap_1'), undefined)

  // stopAll runs cleanly even when idle
  loop.stopAll()
  assert.deepEqual(loop.runningConversationIds(), [])

  // Confirm turnCustomAgents is no longer an instance property shared across concurrent turns
  assert.equal('turnCustomAgents' in loop, false, 'AgentLoop must not store shared turnCustomAgents on the instance')
})
