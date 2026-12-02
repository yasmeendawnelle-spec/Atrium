// Unit & integration tests for native `update_plan` tool, Plan Mode allowlist, AgentLoop events, fork derivation, and prompt guidance.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { AgentEvent, AppSettings, Conversation, Message, ProviderConfig } from '../src/shared/types.ts'
import {
  derivePlanFromMessages,
  formatPlanToolOutput,
  getPlanStats,
  MAX_PLAN_STEPS,
  normalizePlanStatus,
  parsePlanInput,
  shouldCarryOverPlanToNextTurn,
  UPDATE_PLAN_TOOL_NAME,
} from '../src/shared/plan.ts'
import { AgentLoop } from '../src/core/agent.ts'
import { ChatStore } from '../src/core/chats.ts'
import { orchestratorDirective } from '../src/core/orchestrator.ts'
import { systemPrompt } from '../src/core/prompt.ts'
import type { McpManager } from '../src/core/mcp/manager.ts'
import type { SettingsStore } from '../src/core/settings.ts'

async function startMockOpenAi(
  t: { after: (fn: () => Promise<void> | void) => void },
  responder: (reqBody: any, index: number) => { text?: string; toolCalls?: Array<{ id?: string; name: string; args: string }> },
): Promise<{ url: string; requests: any[] }> {
  const requests: any[] = []
  let idx = 0
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : {}
      const callIdx = idx++
      requests.push(body)
      const reply = responder(body, callIdx)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (delta: object, finish: string | null = null) =>
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
      if (reply.toolCalls?.length) {
        reply.toolCalls.forEach((tc, i) => {
          send({
            tool_calls: [
              {
                index: i,
                id: tc.id ?? `call_${callIdx}_${i}`,
                type: 'function',
                function: { name: tc.name, arguments: tc.args },
              },
            ],
          })
        })
        send({}, 'tool_calls')
      } else {
        if (reply.text) send({ content: reply.text })
        send({}, 'stop')
      }
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/v1`, requests }
}

function makeLoop(provider: ProviderConfig, appSettings: AppSettings) {
  const settings = {
    activeProvider: () => provider,
    getProvider: (id: string) => (id === provider.id ? provider : undefined),
    listProviders: () => [provider],
    providerKey: async () => 'test-key',
    get: () => appSettings,
  } as unknown as SettingsStore
  const mcp = { tools: () => [], findTool: () => undefined, resources: () => [] } as unknown as McpManager
  const events: AgentEvent[] = []
  let approvalsAsked = 0
  const loop = new AgentLoop({
    settings,
    mcp,
    enableAutoTitle: false,
    emit: (e) => {
      if (e.type === 'approval') approvalsAsked++
      events.push(e)
    },
    save: async () => undefined,
    systemPrompt,
  })
  return { loop, events, getApprovalsAsked: () => approvalsAsked }
}

test('plan helpers: normalizePlanStatus, parsePlanInput, getPlanStats & formatPlanToolOutput', () => {
  assert.equal(normalizePlanStatus('pending'), 'pending')
  assert.equal(normalizePlanStatus('COMPLETED'), 'done')
  assert.equal(normalizePlanStatus('in-progress'), 'in_progress')
  assert.equal(normalizePlanStatus('cancelled'), 'skipped')
  assert.equal(normalizePlanStatus('error'), 'failed')
  assert.equal(normalizePlanStatus('unknown_state'), null)

  const missingSteps = parsePlanInput({})
  assert.equal(missingSteps.ok, false)

  const badStatus = parsePlanInput({ steps: [{ title: 'Step 1', status: 'bogus' }] })
  assert.equal(badStatus.ok, false)

  const cleared = parsePlanInput({ steps: [] })
  assert.deepEqual(cleared, { ok: true, plan: null })

  const manySteps = Array.from({ length: 20 }, (_, i) => ({
    title: `  Task   ${i + 1} `,
    status: i === 0 ? 'completed' : i === 1 ? 'running' : 'todo',
  }))
  const parsed = parsePlanInput({ focus: '  Running   checks  ', explanation: 'Re-ordered steps', steps: manySteps }, 1234)
  assert.equal(parsed.ok, true)
  if (parsed.ok && parsed.plan) {
    assert.equal(parsed.plan.steps.length, MAX_PLAN_STEPS)
    assert.equal(parsed.plan.focus, 'Running checks')
    assert.equal(parsed.plan.explanation, 'Re-ordered steps')
    assert.equal(parsed.plan.updatedAt, 1234)
    const stats = getPlanStats(parsed.plan)
    assert.equal(stats.total, MAX_PLAN_STEPS)
    assert.equal(stats.done, 1)
    assert.equal(stats.inProgress, 1)
    assert.equal(stats.pending, MAX_PLAN_STEPS - 2)
    assert.equal(stats.activeStep?.title, 'Task 2')
    assert.equal(stats.isAllDone, false)
    const txt = formatPlanToolOutput(parsed.plan)
    assert.match(txt, /1\/15 done · Running checks/)
    assert.match(txt, /1\. \[done\] Task 1/)
  }
  assert.equal(formatPlanToolOutput(null), 'Plan cleared.')
})

test('derivePlanFromMessages: picks latest valid non-error plan and handles explicit clear', () => {
  const msgs: Message[] = [
    { role: 'user', text: 'do task' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [
        {
          id: 'tc_1',
          name: UPDATE_PLAN_TOOL_NAME,
          input: { steps: [{ title: 'Step A', status: 'done' }, { title: 'Step B', status: 'in_progress' }] },
        },
      ],
    },
    { role: 'tool', toolCallId: 'tc_1', name: UPDATE_PLAN_TOOL_NAME, output: 'ok', isError: false },
    {
      role: 'assistant',
      text: '',
      toolCalls: [
        {
          id: 'tc_2',
          name: UPDATE_PLAN_TOOL_NAME,
          input: { steps: [{ title: 'Bad Step', status: 'invalid_status' }] },
        },
      ],
    },
    { role: 'tool', toolCallId: 'tc_2', name: UPDATE_PLAN_TOOL_NAME, output: 'err', isError: true },
  ]
  const derived = derivePlanFromMessages(msgs)
  assert.ok(derived)
  assert.equal(derived.steps.length, 2)
  assert.equal(derived.steps[1]?.status, 'in_progress')

  const clearedMsgs: Message[] = [
    ...msgs,
    {
      role: 'assistant',
      text: '',
      toolCalls: [{ id: 'tc_3', name: UPDATE_PLAN_TOOL_NAME, input: { steps: [] } }],
    },
    { role: 'tool', toolCallId: 'tc_3', name: UPDATE_PLAN_TOOL_NAME, output: 'Plan cleared.', isError: false },
  ]
  assert.equal(derivePlanFromMessages(clearedMsgs), undefined)
})

test('AgentLoop executes update_plan in auto mode with live plan_update events & zero approval prompts', async (t) => {
  const { url, requests } = await startMockOpenAi(t, (_body, idx) => {
    if (idx === 0) {
      return {
        toolCalls: [
          {
            name: UPDATE_PLAN_TOOL_NAME,
            args: JSON.stringify({
              focus: 'Inspecting project files',
              steps: [
                { title: 'Read config', status: 'in_progress' },
                { title: 'Edit handler', status: 'pending' },
                { title: 'Verify build', status: 'pending' },
              ],
            }),
          },
        ],
      }
    }
    if (idx === 1) {
      return {
        toolCalls: [
          {
            name: UPDATE_PLAN_TOOL_NAME,
            args: JSON.stringify({
              focus: 'Completed',
              steps: [
                { title: 'Read config', status: 'done' },
                { title: 'Edit handler', status: 'done' },
                { title: 'Verify build', status: 'done' },
              ],
            }),
          },
        ],
      }
    }
    return { text: 'All 3 steps completed.' }
  })

  const provider: ProviderConfig = {
    id: 'p_mock',
    name: 'Mock',
    protocol: 'openai',
    baseUrl: url,
    model: 'mock-model',
    hasKey: true,
  }
  const appSettings: AppSettings = {
    locale: 'en',
    theme: 'light',
    onboarded: true,
    proxyMode: 'none',
    activeProviderId: provider.id,
    agentMode: 'auto',
    recentWorkspaces: [],
  }
  const { loop, events, getApprovalsAsked } = makeLoop(provider, appSettings)
  const conv: Conversation = {
    id: 'chat_plan_auto',
    title: 'Plan Auto',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }

  await loop.run(conv, 'Implement multi-step feature')
  const turnEnd = events.find((e): e is Extract<AgentEvent, { type: 'turn_end' }> => e.type === 'turn_end')
  assert.equal(turnEnd?.reason, 'done')
  assert.equal(getApprovalsAsked(), 0)
  const sentTools = (requests[0]?.tools ?? []).map((x: any) => x.function?.name)
  assert.ok(sentTools.includes(UPDATE_PLAN_TOOL_NAME))

  const planUpdates = events.filter((e): e is Extract<AgentEvent, { type: 'plan_update' }> => e.type === 'plan_update')
  assert.equal(planUpdates.length, 2)
  assert.equal(planUpdates[0]?.plan?.steps[0]?.status, 'in_progress')
  assert.equal(planUpdates[1]?.plan?.steps[2]?.status, 'done')
  assert.ok(conv.plan)
  assert.equal(getPlanStats(conv.plan).done, 3)
})

test('AgentLoop allows update_plan inside read-only plan mode without blocking', async (t) => {
  const { url, requests } = await startMockOpenAi(t, (_body, idx) => {
    if (idx === 0) {
      return {
        toolCalls: [
          {
            name: UPDATE_PLAN_TOOL_NAME,
            args: JSON.stringify({
              focus: 'Drafting architecture plan',
              steps: [
                { title: 'Map API routes', status: 'done' },
                { title: 'Design schema', status: 'in_progress' },
                { title: 'Write migration plan', status: 'pending' },
              ],
            }),
          },
        ],
      }
    }
    return { text: 'Plan ready for review.' }
  })

  const provider: ProviderConfig = {
    id: 'p_mock_plan',
    name: 'Mock',
    protocol: 'openai',
    baseUrl: url,
    model: 'mock-model',
    hasKey: true,
  }
  const appSettings: AppSettings = {
    locale: 'en',
    theme: 'light',
    onboarded: true,
    proxyMode: 'none',
    activeProviderId: provider.id,
    agentMode: 'plan',
    recentWorkspaces: [],
  }
  const { loop, events, getApprovalsAsked } = makeLoop(provider, appSettings)
  const conv: Conversation = {
    id: 'chat_plan_mode',
    title: 'Plan Readonly',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }

  await loop.run(conv, 'Plan refactor')
  const turnEnd = events.find((e): e is Extract<AgentEvent, { type: 'turn_end' }> => e.type === 'turn_end')
  assert.equal(turnEnd?.reason, 'done')
  assert.equal(getApprovalsAsked(), 0)
  const sentTools = (requests[0]?.tools ?? []).map((x: any) => x.function?.name)
  assert.ok(sentTools.includes(UPDATE_PLAN_TOOL_NAME))
  assert.equal(conv.plan?.focus, 'Drafting architecture plan')
  const toolResult = conv.messages.find((m) => m.role === 'tool')
  assert.ok(toolResult && toolResult.role === 'tool')
  assert.equal(toolResult.isError, false)
})

test('systemPrompt & orchestratorDirective document update_plan and ChatStore.fork derives sliced plan', async (t) => {
  const prompt = systemPrompt(undefined)
  assert.match(prompt, /update_plan/)
  assert.match(
    orchestratorDirective({
      phase: 'execute',
      plannerModel: 'opus',
      executorModel: 'sonnet',
      handoffCount: 0,
      maxHandoffs: 3,
      execMode: 'auto',
    }),
    /update_plan/,
  )

  const dir = await mkdtemp(join(tmpdir(), 'atrium-plan-fork-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const chats = new ChatStore(dir)
  await chats.load()
  const conv = await chats.create()
  conv.messages = [
    { role: 'user', text: 'step 1' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [
        {
          id: 'tc_early',
          name: UPDATE_PLAN_TOOL_NAME,
          input: { steps: [{ title: 'Step 1', status: 'in_progress' }, { title: 'Step 2', status: 'pending' }] },
        },
      ],
    },
    { role: 'tool', toolCallId: 'tc_early', name: UPDATE_PLAN_TOOL_NAME, output: 'ok', isError: false },
    { role: 'assistant', text: 'First checkpoint', toolCalls: [] },
    { role: 'user', text: 'finish' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [
        {
          id: 'tc_final',
          name: UPDATE_PLAN_TOOL_NAME,
          input: { steps: [{ title: 'Step 1', status: 'done' }, { title: 'Step 2', status: 'done' }] },
        },
      ],
    },
    { role: 'tool', toolCallId: 'tc_final', name: UPDATE_PLAN_TOOL_NAME, output: 'ok', isError: false },
    { role: 'assistant', text: 'Done!', toolCalls: [] },
  ]
  await chats.save(conv)

  // Fork right after first checkpoint (index 3) -> should carry early 0/2 plan, not final 2/2 plan!
  const forked = await chats.fork(conv.id, 3)
  assert.ok(forked.plan)
  assert.equal(getPlanStats(forked.plan).done, 0)
  assert.equal(forked.plan.steps[0]?.status, 'in_progress')
})

test('AgentLoop.regenerate recomputes/clears stale plan from trimmed turns', async (t) => {
  const { url } = await startMockOpenAi(t, () => ({ text: 'Clean direct answer without update_plan.' }))
  const provider: ProviderConfig = {
    id: 'p_regen',
    name: 'Mock',
    protocol: 'openai',
    baseUrl: url,
    model: 'mock-model',
    hasKey: true,
  }
  const appSettings: AppSettings = {
    locale: 'en',
    theme: 'light',
    onboarded: true,
    proxyMode: 'none',
    activeProviderId: provider.id,
    agentMode: 'auto',
    recentWorkspaces: [],
  }
  const { loop, events } = makeLoop(provider, appSettings)
  const conv: Conversation = {
    id: 'chat_regen_plan',
    title: 'Regen Plan',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    plan: {
      focus: 'Stale reply plan',
      updatedAt: 100,
      steps: [
        { title: 'Old step 1', status: 'done' },
        { title: 'Old step 2', status: 'in_progress' },
      ],
    },
    messages: [
      { role: 'user', text: 'Answer directly please' },
      {
        role: 'assistant',
        text: '',
        toolCalls: [
          {
            id: 'tc_stale',
            name: UPDATE_PLAN_TOOL_NAME,
            input: {
              focus: 'Stale reply plan',
              steps: [
                { title: 'Old step 1', status: 'done' },
                { title: 'Old step 2', status: 'in_progress' },
              ],
            },
          },
        ],
      },
      { role: 'tool', toolCallId: 'tc_stale', name: UPDATE_PLAN_TOOL_NAME, output: 'ok', isError: false },
      { role: 'assistant', text: 'Old reply', toolCalls: [] },
    ],
  }

  await loop.regenerate(conv)
  assert.equal(conv.plan, undefined)
  const syncEvent = events.find((e) => e.type === 'conversation_sync')
  assert.ok(syncEvent && syncEvent.type === 'conversation_sync')
  assert.equal(syncEvent.conversation.plan, undefined)
})

test('AgentLoop.stop clears active plan, prevents derivePlan resurrection, and injects clearedPlanNote on next turn', { timeout: 20_000 }, async (t) => {
  const requests: any[] = []
  let idx = 0
  let onRound2Streamed: (() => void) | null = null
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : {}
      const callIdx = idx++
      requests.push(body)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (delta: object, finish: string | null = null) =>
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
      if (callIdx === 0) {
        send({
          tool_calls: [
            {
              index: 0,
              id: 'call_plan_1',
              type: 'function',
              function: {
                name: UPDATE_PLAN_TOOL_NAME,
                arguments: JSON.stringify({
                  focus: 'Installing MC 1.20.4',
                  steps: [
                    { title: 'Check Java', status: 'done' },
                    { title: 'Download MC 1.20.4', status: 'in_progress' },
                    { title: 'Configure launcher', status: 'pending' },
                  ],
                }),
              },
            },
          ],
        })
        send({}, 'tool_calls')
        res.end('data: [DONE]\n\n')
        return
      }
      if (callIdx === 1) {
        send({ content: 'Starting download now...' })
        // Hold SSE stream open until Stop aborts the request.
        onRound2Streamed?.()
        return
      }
      if (callIdx === 2) {
        send({ content: 'Understood, skipping installation.' })
        send({}, 'stop')
        res.end('data: [DONE]\n\n')
        return
      }
      send({
        tool_calls: [
          {
            index: 0,
            id: 'call_plan_2',
            type: 'function',
            function: {
              name: UPDATE_PLAN_TOOL_NAME,
              arguments: JSON.stringify({
                focus: 'New task',
                steps: [{ title: 'Verify existing setup', status: 'in_progress' }],
              }),
            },
          },
        ],
      })
      send({}, 'tool_calls')
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const { port } = server.address() as AddressInfo

  const provider: ProviderConfig = {
    id: 'p_stop_plan',
    name: 'Mock',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    model: 'mock-model',
    hasKey: true,
  }
  const appSettings: AppSettings = {
    locale: 'zh',
    theme: 'light',
    onboarded: true,
    proxyMode: 'none',
    activeProviderId: provider.id,
    agentMode: 'auto',
    recentWorkspaces: [],
  }
  const { loop, events } = makeLoop(provider, appSettings)
  const conv: Conversation = {
    id: 'chat_stop_plan',
    title: 'Stop Plan',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }

  onRound2Streamed = () => {
    setTimeout(() => loop.stop(conv.id), 15)
  }

  await loop.run(conv, 'Install MC 1.20.4')
  const turnEnd1 = events.filter((e): e is Extract<AgentEvent, { type: 'turn_end' }> => e.type === 'turn_end').at(-1)
  assert.equal(turnEnd1?.reason, 'aborted')
  assert.equal(conv.plan, undefined)
  assert.equal(typeof conv.planClearedMessageCount, 'number')
  assert.equal(derivePlanFromMessages(conv.messages, conv.planClearedMessageCount ?? 0), undefined)
  const planUpdates = events.filter((e): e is Extract<AgentEvent, { type: 'plan_update' }> => e.type === 'plan_update')
  assert.equal(planUpdates.at(-1)?.plan, null)

  // Next turn without calling update_plan should receive clearedPlanNote and keep plan cleared.
  await loop.run(conv, 'I already installed MC 1.20.4')
  assert.match(String(requests[2]?.system ?? requests[2]?.messages?.[0]?.content ?? ''), /stopped or cleared by the user/i)
  assert.equal(conv.plan, undefined)
  assert.equal(derivePlanFromMessages(conv.messages, conv.planClearedMessageCount ?? 0), undefined)

  // A later turn starting a brand-new plan should replace and remove planClearedMessageCount.
  await loop.run(conv, 'Create new verification checklist')
  const updatedConv: Conversation = conv
  assert.ok(updatedConv.plan)
  assert.equal(updatedConv.plan.focus, 'New task')
  assert.equal(updatedConv.planClearedMessageCount, undefined)
})

test('ChatStore.clearPlan persists cleared plan and prevents fork from resurrecting old checklist', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atrium-clear-plan-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const chats = new ChatStore(dir)
  await chats.load()
  const conv = await chats.create()
  conv.messages = [
    { role: 'user', text: 'do task' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [
        {
          id: 'tc_old',
          name: UPDATE_PLAN_TOOL_NAME,
          input: {
            focus: 'Old checklist',
            steps: [
              { title: 'Step 1', status: 'done' },
              { title: 'Step 2', status: 'in_progress' },
            ],
          },
        },
      ],
    },
    { role: 'tool', toolCallId: 'tc_old', name: UPDATE_PLAN_TOOL_NAME, output: 'ok', isError: false },
    { role: 'assistant', text: 'Paused midway', toolCalls: [] },
  ]
  conv.plan = {
    focus: 'Old checklist',
    updatedAt: 500,
    steps: [
      { title: 'Step 1', status: 'done' },
      { title: 'Step 2', status: 'in_progress' },
    ],
  }
  await chats.save(conv)

  const cleared = await chats.clearPlan(conv.id)
  assert.equal(cleared.plan, undefined)
  assert.equal(cleared.planClearedMessageCount, 4)

  const reloaded = await chats.get(conv.id)
  assert.equal(reloaded?.plan, undefined)
  assert.equal(reloaded?.planClearedMessageCount, 4)
  assert.equal(derivePlanFromMessages(reloaded?.messages ?? [], reloaded?.planClearedMessageCount ?? 0), undefined)

  const forked = await chats.fork(conv.id)
  assert.equal(forked.plan, undefined)
  assert.equal(derivePlanFromMessages(forked.messages, forked.planClearedMessageCount ?? 0), undefined)
})

test('Codex compatibility & multi-turn lifecycle: parsePlanInput accepts plan/step, auto-completes final step, retires on next turn, and mints fresh plan.id', async (t) => {
  // 1. Native Codex `plan: [{ step, status }]` schema support
  const codexParsed = parsePlanInput(
    {
      explanation: 'Switching strategy',
      plan: [
        { step: 'Inspect repo', status: 'completed' },
        { step: 'Patch module', status: 'in_progress' },
      ],
    },
    900,
    'plan_custom_1',
  )
  assert.equal(codexParsed.ok, true)
  if (codexParsed.ok && codexParsed.plan) {
    assert.equal(codexParsed.plan.id, 'plan_custom_1')
    assert.equal(codexParsed.plan.steps[0]?.title, 'Inspect repo')
    assert.equal(codexParsed.plan.steps[0]?.status, 'done')
    assert.equal(codexParsed.plan.steps[1]?.title, 'Patch module')
    assert.equal(codexParsed.plan.steps[1]?.status, 'in_progress')
  }

  // 2. shouldCarryOverPlanToNextTurn rules
  const unfinishedPlan = {
    id: 'p1',
    updatedAt: 1,
    steps: [
      { title: 'A', status: 'done' as const },
      { title: 'B', status: 'in_progress' as const },
    ],
  }
  const finishedPlan = {
    id: 'p2',
    updatedAt: 2,
    steps: [{ title: 'A', status: 'done' as const }],
  }
  assert.equal(
    shouldCarryOverPlanToNextTurn(finishedPlan, [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'done', toolCalls: [] }]),
    false,
  )
  assert.equal(
    shouldCarryOverPlanToNextTurn(unfinishedPlan, [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'done', toolCalls: [] }]),
    false,
  )
  assert.equal(
    shouldCarryOverPlanToNextTurn(unfinishedPlan, [
      { role: 'user', text: 'plan it' },
      { role: 'assistant', text: 'Here is plan', toolCalls: [], mode: 'plan' },
    ]),
    true,
  )
  assert.equal(
    shouldCarryOverPlanToNextTurn(unfinishedPlan, [
      { role: 'user', text: 'do it' },
      { role: 'assistant', text: 'Cut off...', toolCalls: [], incomplete: 'token_limit' },
    ]),
    true,
  )

  // 3. Multi-turn AgentLoop lifecycle:
  // Turn 1 leaves final step `in_progress` when answering -> auto-completed to `done`.
  // Turn 2 asks a simple question -> Turn 1 plan retired (`plan_update: null`), no clearedPlanNote warning.
  // Turn 3 starts a new task plan -> receives a fresh `plan.id` distinct from Turn 1!
  const { url, requests } = await startMockOpenAi(t, (_body, idx) => {
    if (idx === 0) {
      return {
        toolCalls: [
          {
            name: UPDATE_PLAN_TOOL_NAME,
            args: JSON.stringify({
              plan: [
                { step: 'Step 1', status: 'completed' },
                { step: 'Step 2', status: 'in_progress' },
              ],
            }),
          },
        ],
      }
    }
    if (idx === 1) {
      // Model finishes Turn 1 without calling update_plan a second time.
      return { text: 'Finished both steps!' }
    }
    if (idx === 2) {
      // Turn 2: simple Q&A without update_plan.
      return { text: 'Just a quick explanation.' }
    }
    if (idx === 3) {
      // Turn 3: brand-new multi-step task!
      return {
        toolCalls: [
          {
            name: UPDATE_PLAN_TOOL_NAME,
            args: JSON.stringify({
              steps: [
                { title: 'New Task A', status: 'in_progress' },
                { title: 'New Task B', status: 'pending' },
              ],
            }),
          },
        ],
      }
    }
    return { text: 'Started new task.' }
  })

  const provider: ProviderConfig = {
    id: 'p_codex_lifecycle',
    name: 'Mock',
    protocol: 'openai',
    baseUrl: url,
    model: 'mock-model',
    hasKey: true,
  }
  const appSettings: AppSettings = {
    locale: 'zh',
    theme: 'light',
    onboarded: true,
    proxyMode: 'none',
    activeProviderId: provider.id,
    agentMode: 'auto',
    recentWorkspaces: [],
  }
  const { loop, events } = makeLoop(provider, appSettings)
  const conv: Conversation = {
    id: 'chat_codex_lifecycle',
    title: 'Codex Plan Lifecycle',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  }

  // Turn 1
  await loop.run(conv, 'Run 2-step task')
  assert.ok(conv.plan)
  const turn1PlanId = conv.plan.id
  assert.ok(turn1PlanId)
  assert.equal(getPlanStats(conv.plan).isAllDone, true)
  assert.equal(conv.plan.steps[1]?.status, 'done')

  // Turn 2: simple follow-up -> Turn 1 plan retired immediately, no abort warning in system prompt
  events.length = 0
  await loop.run(conv, 'What did you change?')
  const snapshotAfterTurn2: Conversation = conv
  assert.equal(snapshotAfterTurn2.plan, undefined)
  assert.equal(derivePlanFromMessages(snapshotAfterTurn2.messages, snapshotAfterTurn2.planClearedMessageCount ?? 0), undefined)
  const turn2PlanNull = events.find((e) => e.type === 'plan_update' && e.plan === null)
  assert.ok(turn2PlanNull)
  const turn2Sys = String(requests[2]?.system ?? requests[2]?.messages?.[0]?.content ?? '')
  assert.doesNotMatch(turn2Sys, /stopped or cleared by the user/i)

  // Turn 3: new multi-step plan gets a brand-new plan.id so UI always expands!
  await loop.run(conv, 'Now build a second feature')
  const snapshotAfterTurn3: Conversation = conv
  assert.ok(snapshotAfterTurn3.plan)
  assert.ok(snapshotAfterTurn3.plan.id)
  assert.notEqual(snapshotAfterTurn3.plan.id, turn1PlanId)
})
