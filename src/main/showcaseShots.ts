// End-to-end live Electron + Core + Daemon + IDE Bridge showcase runner (ATRIUM_SHOTS_SHOWCASE=1).
// Runs in an isolated throwaway profile and exercises P0, P1, and P2 live without touching user keys.
import { BrowserWindow as ElectronBrowserWindow, nativeTheme, type BrowserWindow } from 'electron'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { AtriumCompanionClient } from '../../extensions/vscode-atrium/src/client.ts'
import { startRemoteWorkspaceDaemon } from '../core/remoteDaemon.ts'

function writeJsonSync(file: string, value: unknown): void {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function shotWindow(win: BrowserWindow, outDir: string, name: string): Promise<void> {
  const image = await win.webContents.capturePage()
  writeFileSync(join(outDir, `${name}.png`), image.toPNG())
  console.log(`[showcase] saved ${name}.png`)
}

async function waitForSelector(win: BrowserWindow, expr: string, timeoutMs = 12_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      if (await win.webContents.executeJavaScript(`Boolean(${expr})`)) return true
    } catch {
      /* page still loading */
    }
    await wait(250)
  }
  console.warn(`[showcase] timed out waiting for: ${expr}`)
  return false
}

async function clickIn(win: BrowserWindow, selector: string, index = 0): Promise<boolean> {
  const ok = (await win.webContents.executeJavaScript(
    `(() => { const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}]; if (!el) return false; el.click(); return true })()`,
  )) as boolean
  await wait(350)
  return ok
}

export function seedShowcaseProfile(profile: string, shotsDir: string): void {
  process.env.ATRIUM_IDE_BRIDGE_FILE = join(shotsDir, 'ide-bridge.json')
  const now = Date.now()

  // 1. Seed local Git workspace with custom .claude/agents & uncommitted diff for live AI Code Review
  const demoWs = join(profile, 'atrium-engine')
  mkdirSync(join(demoWs, 'src'), { recursive: true })
  mkdirSync(join(demoWs, '.claude', 'agents'), { recursive: true })
  writeJsonSync(join(demoWs, 'package.json'), {
    name: 'atrium-engine',
    version: '1.2.0',
    scripts: { test: 'node --test', typecheck: 'tsc --noEmit' },
  })
  writeFileSync(
    join(demoWs, '.claude', 'agents', 'security-reviewer.md'),
    [
      '---',
      'name: security-reviewer',
      'description: 并发安全、竞态条件与边界校验专家子代理',
      'tools: Read, Grep, Glob, Diagnostics',
      'model: sonnet',
      '---',
      '重点审查异步缓存击穿、未捕获 Promise 与路径越界风险。',
    ].join('\n'),
  )
  writeFileSync(
    join(demoWs, 'src', 'cache.ts'),
    'export class QueryCache {\n  private map = new Map<string, string>()\n  get(k: string) { return this.map.get(k) }\n}\n',
  )
  writeFileSync(
    join(demoWs, 'src', 'index.ts'),
    'import { QueryCache } from "./cache.ts"\nexport const cache = new QueryCache()\n',
  )
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: demoWs, windowsHide: true, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'showcase@atrium.local'], { cwd: demoWs, windowsHide: true, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Atrium Showcase'], { cwd: demoWs, windowsHide: true, stdio: 'ignore' })
    execFileSync('git', ['add', '.'], { cwd: demoWs, windowsHide: true, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'feat: initial query cache'], { cwd: demoWs, windowsHide: true, stdio: 'ignore' })
  } catch {
    /* ignore */
  }

  // Create uncommitted modifications so `workspace.aiReview` reviews a real git diff!
  writeFileSync(
    join(demoWs, 'src', 'cache.ts'),
    [
      'export class QueryCache {',
      '  private map = new Map<string, Promise<string>>()',
      '  async revalidate(key: string, loader: () => Promise<string>): Promise<string> {',
      '    // Subtle race: deletes before awaiting concurrent callers',
      '    this.map.delete(key)',
      '    const pending = loader()',
      '    this.map.set(key, pending)',
      '    return pending',
      '  }',
      '}',
    ].join('\n') + '\n',
  )
  writeFileSync(
    join(demoWs, 'src', 'index.ts'),
    [
      'import { QueryCache } from "./cache.ts"',
      'export const cache = new QueryCache()',
      'export function warmBoot(keys: string[]) {',
      '  for (const k of keys) {',
      '    cache.revalidate(k, async () => fetch("https://internal.example/kv/" + k).then((r) => r.text()))',
      '  }',
      '}',
    ].join('\n') + '\n',
  )

  // 2. Seed remote Linux-style repo directory for `atrium serve`
  const remoteRepo = join(profile, 'remote-prod-cluster')
  mkdirSync(join(remoteRepo, 'deploy'), { recursive: true })
  mkdirSync(join(remoteRepo, 'src'), { recursive: true })
  writeFileSync(join(remoteRepo, 'README.md'), '# Remote Production Worker Cluster\nManaged via `atrium serve`.\n')
  writeFileSync(join(remoteRepo, 'src', 'server.ts'), 'export const PORT = 8080;\n')
  writeFileSync(join(remoteRepo, 'deploy', 'worker-pool.yaml'), 'replicas: 6\nimage: atrium/worker:v2\n')
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: remoteRepo, windowsHide: true, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'ops@atrium.local'], { cwd: remoteRepo, windowsHide: true, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Atrium Ops'], { cwd: remoteRepo, windowsHide: true, stdio: 'ignore' })
    execFileSync('git', ['add', '.'], { cwd: remoteRepo, windowsHide: true, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'chore: init prod cluster'], { cwd: remoteRepo, windowsHide: true, stdio: 'ignore' })
  } catch {
    /* ignore */
  }

  writeJsonSync(join(profile, 'settings.json'), {
    onboarded: true,
    locale: 'zh',
    theme: 'light',
    activeProviderId: 'prov_showcase',
    workspace: demoWs,
    recentWorkspaces: [demoWs],
    pluginDiscoveryDismissed: true,
    enablePluginHooks: true,
    mcpLazyLoad: true,
    mcpToolSearchThreshold: 12,
    ideAutoIncludeContext: true,
    workScene: 'code',
  })

  writeJsonSync(join(profile, 'providers.json'), [
    {
      id: 'prov_showcase',
      name: 'Claude Sonnet 4.5',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'claude-sonnet-4-5',
      models: ['claude-sonnet-4-5', 'deepseek-v3.2'],
      hasKey: true,
    },
  ])

  writeJsonSync(join(profile, 'relaypulse-account.json'), {
    origin: 'https://api.rpulse.top',
    connected: true,
    email: 'showcase@gmail.com',
    balanceCny: 128.0,
  })

  const smartMemoReactCode = [
    'import { useEffect, useState } from "react"',
    'import { Sparkles, CheckCircle2, Database, Plus } from "lucide-react"',
    '',
    'export default function SmartMemoApp() {',
    '  const [notes, setNotes] = useState([])',
    '  const [aiBrief, setAiBrief] = useState("正在通过 window.atriumApp.complete 请求 AI 提炼…")',
    '  const [storageReady, setStorageReady] = useState(false)',
    '',
    '  useEffect(() => {',
    '    let active = true',
    '    ;(async () => {',
    '      const existing = await window.storage.get("sprint_notes")',
    '      let list = existing ? JSON.parse(existing.value) : null',
    '      if (!list) {',
    '        list = [',
    '          { id: 1, text: "修复 QueryCache.revalidate 并发删除竞态", tag: "P0" },',
    '          { id: 2, text: "接入 atrium serve 远端集群与 VS Code LSP 诊断", tag: "P1" },',
    '        ]',
    '        await window.storage.set("sprint_notes", JSON.stringify(list))',
    '        await window.storage.set("last_synced_by", "Atrium Sandbox Bridge")',
    '      }',
    '      if (!active) return',
    '      setNotes(list)',
    '      setStorageReady(true)',
    '      const summary = await window.atriumApp.complete({',
    '        prompt: "提炼这两条研发备忘的核心执行顺序：" + JSON.stringify(list),',
    '        maxTokens: 256,',
    '      })',
    '      if (active) setAiBrief(summary)',
    '    })()',
    '    return () => { active = false }',
    '  }, [])',
    '',
    '  return (',
    '    <div className="space-y-4">',
    '      <div className="flex items-center justify-between">',
    '        <div className="flex items-center gap-2">',
    '          <Sparkles size={18} className="text-orange-600" />',
    '          <h2 className="m-0 text-lg font-bold">Sprint 智能备忘微应用</h2>',
    '        </div>',
    '        <span className="badge">',
    '          <Database size={12} style={{ marginRight: 4 }} />',
    '          {storageReady ? "window.storage 已持久化 (2 Keys)" : "加载存储…"}',
    '        </span>',
    '      </div>',
    '      <div className="card space-y-2">',
    '        <div className="text-xs font-semibold text-muted-foreground">待办事项（跨窗口 / 重启自动保留）</div>',
    '        {notes.map((n) => (',
    '          <div key={n.id} className="flex items-center justify-between py-1.5 border-b">',
    '            <div className="flex items-center gap-2">',
    '              <CheckCircle2 size={14} className="text-emerald-600" />',
    '              <span className="text-sm font-medium">{n.text}</span>',
    '            </div>',
    '            <span className="badge">{n.tag}</span>',
    '          </div>',
    '        ))}',
    '      </div>',
    '      <div className="card bg-orange-50 border-amber-200 space-y-1">',
    '        <div className="flex items-center gap-1.5 text-xs font-semibold text-orange-600">',
    '          <Sparkles size={13} />',
    '          <span>window.atriumApp.complete() 实时推理结果</span>',
    '        </div>',
    '        <div className="text-sm">{aiBrief}</div>',
    '      </div>',
    '    </div>',
    '  )',
    '}',
  ].join('\n')

  const chatShowcase = {
    id: 'chat_showcase_main',
    title: '全栈特性巡检：PTC 批处理、自定义子代理与智能微应用',
    createdAt: now - 300_000,
    updatedAt: now - 20_000,
    workspace: demoWs,
    providerId: 'prov_showcase',
    model: 'claude-sonnet-4-5',
    messages: [
      {
        role: 'user',
        text: '请用沙盒脚本一次性扫描项目结构与 revalidate 调用点，派发 security-reviewer 子代理排查并发隐患，并生成一个带持久化与 AI 总结的 Sprint 备忘面板。',
      },
      {
        role: 'assistant',
        text: '我先通过 `run_tool_script` 在隔离 VM 沙盒内批量完成目录读取与关键字检索，同时按需检索 MCP 工具并派发 `.claude/agents/security-reviewer.md` 子代理。',
        toolCalls: [
          {
            id: 'call_ptc_1',
            name: 'run_tool_script',
            input: {
              description: '批量列出源码目录、读取 package.json 并检索 revalidate 调用位置',
              code: [
                'const rootListing = await tools.listDir(".");',
                'const pkg = await tools.readFile("package.json");',
                'const hits = await tools.search("revalidate", { path: "src" });',
                'return { pkg: JSON.parse(pkg), hits };',
              ].join('\n'),
            },
          },
          {
            id: 'call_mcp_search_1',
            name: 'mcp_search_tools',
            input: { query: 'github pull request' },
          },
          {
            id: 'call_sub_1',
            name: 'run_subagent',
            input: {
              agent: 'security-reviewer',
              isolation: 'worktree',
              task: '审查 src/cache.ts 与 src/index.ts 中的异步缓存竞态与未捕获异常',
            },
          },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'call_ptc_1',
        name: 'run_tool_script',
        output:
          '[PTC Sandbox · 3 tool call(s) in 18ms]\n{\n  "pkg": { "name": "atrium-engine", "version": "1.2.0" },\n  "hits": "src/cache.ts:3: async revalidate(...)\\nsrc/index.ts:5: cache.revalidate(k, ...)"\n}',
        isError: false,
      },
      {
        role: 'tool',
        toolCallId: 'call_mcp_search_1',
        name: 'mcp_search_tools',
        output:
          'Activated 2 MCP tool schema(s) (out of 28 total). You can now call them directly:\n- github__create_pull_request(repo, title, head, base) [github]\n- github__get_pull_request_files(repo, pull_number) [github]',
        isError: false,
      },
      {
        role: 'tool',
        toolCallId: 'call_sub_1',
        name: 'run_subagent',
        output:
          '[Subagent (security-reviewer · isolated worktree) · 3 steps]\n1. src/cache.ts:5 在写入新 Promise 前同步 delete 旧键，高并发下存在重复回源竞态。\n2. src/index.ts:5 循环内调用 cache.revalidate 未 await 且缺少超时控制。',
        isError: false,
      },
      {
        role: 'assistant',
        workScene: 'code',
        providerId: 'prov_showcase',
        model: 'claude-sonnet-4-5',
        usage: { inputTokens: 4820, outputTokens: 214, cacheReadTokens: 3860 },
        telemetry: { ttftMs: 284, durationMs: 2190, tokensPerSec: 96.8 },
        text: [
          '已完成沙盒批处理扫描与 `security-reviewer` 子代理审计！主要发现 **2 处高优先级隐患**（你也可以在右侧 **改动 → AI 审查** 面板一键生成行级修复卡片），并为你生成了支持 **`window.storage` 持久化** 与 **`window.atriumApp.complete` 实时 AI 总结** 的交互微应用：',
          '',
          `<artifact identifier="smart-memo-app" type="react" title="Sprint 智能备忘微应用">\n${smartMemoReactCode}\n</artifact>`,
        ].join('\n'),
        toolCalls: [],
      },
    ],
  }

  const dataDir = join(profile, 'data')
  writeJsonSync(join(dataDir, 'chats', `${chatShowcase.id}.json`), chatShowcase)
  writeJsonSync(join(dataDir, 'chats.json'), [
    {
      id: chatShowcase.id,
      title: chatShowcase.title,
      workspace: demoWs,
      providerId: 'prov_showcase',
      model: 'claude-sonnet-4-5',
      messageCount: chatShowcase.messages.length,
      createdAt: chatShowcase.createdAt,
      updatedAt: chatShowcase.updatedAt,
    },
  ])
}

export async function runShowcase(win: BrowserWindow, shotsDir: string): Promise<void> {
  nativeTheme.themeSource = 'light'
  win.setSize(1420, 880)
  win.center()

  const profile = join(shotsDir, 'profile')
  const demoWs = join(profile, 'atrium-engine')
  const remoteRepo = join(profile, 'remote-prod-cluster')
  const discoveryFile = join(shotsDir, 'ide-bridge.json')

  // Start real local mock OpenAI server for live `workspace.aiReview` & `artifactApps.complete`
  const mockLlm = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      const isReview = bodyStr.includes('findings') && bodyStr.includes('verdict')
      const replyContent = isReview
        ? JSON.stringify({
            verdict: 'warning',
            summary: '检测到 QueryCache 并发刷新竞态及 warmBoot 未捕获异步异常，建议合并前修复。',
            findings: [
              {
                severity: 'critical',
                path: 'src/cache.ts',
                line: 5,
                title: '并发回源竞态与重复请求放大',
                body: 'revalidate() 无条件 delete 正在进行中的 Promise，会导致同一热点键被并发请求重复穿透。',
                suggestion: '先检查 map 中是否存在未完成的 Promise 并复用，待完成后再原子替换。',
              },
              {
                severity: 'warning',
                path: 'src/index.ts',
                line: 5,
                title: '未处理的浮动 Promise 与缺少请求超时',
                body: 'warmBoot 循环内未收集 Promise.allSettled 且 fetch 未传入 AbortSignal.timeout()。',
                suggestion: '使用 Promise.allSettled 并增加 AbortSignal.timeout(5000)。',
              },
            ],
          })
        : '✨ AI 执行建议：① 先修复 src/cache.ts 并发去重锁；② 为 warmBoot 增加超时与错误兜底；③ 验证后一键推送。'

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: replyContent }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 320, completion_tokens: 95 },
        }),
      )
    })
  })
  await new Promise<void>((r) => mockLlm.listen(0, '127.0.0.1', () => r()))
  const llmPort = (mockLlm.address() as { port: number }).port

  // Start real `atrium serve` remote workspace daemon!
  const remoteDaemon = await startRemoteWorkspaceDaemon({
    workspace: remoteRepo,
    host: '127.0.0.1',
    port: 0,
    token: 'atrium-remote-demo-2026',
  })

  const companion = new AtriumCompanionClient({
    discoveryFile,
    clientId: 'cursor_showcase_1',
  })

  try {
    await waitForSelector(win, '!document.querySelector(".splash")', 15_000)
    await wait(500)

    // Point `prov_showcase` to our live local LLM server!
    await win.webContents.executeJavaScript(`(async () => {
      await window.atrium.call('providers.save', {
        id: 'prov_showcase',
        name: 'Claude Sonnet 4.5',
        protocol: 'openai',
        baseUrl: ${JSON.stringify(`http://127.0.0.1:${llmPort}/v1`)},
        model: 'claude-sonnet-4-5',
        models: ['claude-sonnet-4-5', 'deepseek-v3.2'],
        apiKey: 'sk-local-showcase',
      });
      await window.atrium.call('providers.selectModel', 'prov_showcase', 'claude-sonnet-4-5');
    })()`)

    // Open the showcase chat
    await clickIn(win, '.chat-item-open', 0)
    await waitForSelector(win, 'document.querySelector(".chat-scroll")', 8_000)
    await wait(400)

    // Expand tool rows so PTC (`run_tool_script`), `mcp_search_tools`, and Custom Agent (`security-reviewer`) are visible!
    await win.webContents.executeJavaScript(`(() => {
      document.querySelectorAll('.tool-head').forEach((b) => b.click());
    })()`)
    await wait(350)

    // ---- SHOT 1: P0 + P1 (Telemetry Badges, PTC, Custom Subagent, & Live AI Code Review Panel) ----
    await clickIn(win, '.topbar-btn') // Open Studio Drawer
    await wait(350)
    await win.webContents.executeJavaScript(`(() => {
      const tabs = [...document.querySelectorAll('.studio-tab')];
      const changesTab = tabs[1];
      changesTab?.click();
    })()`)
    await wait(450)
    await clickIn(win, '.studio-ai-review-btn')
    await waitForSelector(win, 'document.querySelector(".studio-review-card") || document.querySelector(".studio-ai-review-btn.active")', 10_000)
    await wait(550)
    // Capture top of conversation with expanded `run_tool_script` (PTC) + `mcp_search_tools` + AI Review panel!
    await win.webContents.executeJavaScript(`(() => {
      const sc = document.querySelector('.chat-scroll');
      if (sc) sc.scrollTop = 0;
    })()`)
    await wait(300)
    await shotWindow(win, shotsDir, 'showcase-1b-p1-ptc-toolscript')

    await win.webContents.executeJavaScript(`(() => {
      const sc = document.querySelector('.chat-scroll');
      if (sc) sc.scrollTop = sc.scrollHeight;
    })()`)
    await wait(350)
    await shotWindow(win, shotsDir, 'showcase-1-p0-p1-review-telemetry-ptc')

    // ---- SHOT 2a: P2-1 Interactive Artifact running live `window.storage` + `window.atriumApp.complete` ----
    await win.webContents.executeJavaScript(`(() => {
      const tabs = [...document.querySelectorAll('.studio-tab')];
      tabs[0]?.click();
    })()`)
    await wait(2000) // Allow offline React compilation + window.storage.set + live window.atriumApp.complete() HTTP round-trip!
    await shotWindow(win, shotsDir, 'showcase-2a-p2-artifact-bridge')

    // ---- SHOT 2b: Click "固定为微应用" -> Capture Real Standalone Desktop Micro-App Window! ----
    await win.webContents.executeJavaScript(`(() => {
      const btns = [...document.querySelectorAll('.artifact-bar-actions button')];
      const pinBtn = btns.find((b) => b.textContent && (b.textContent.includes('微应用') || b.textContent.includes('Pin')));
      pinBtn?.click();
    })()`)
    await wait(1800)
    const microAppWin = ElectronBrowserWindow.getAllWindows().find(
      (w) => w !== win && !w.isDestroyed() && w.webContents.getURL().includes('#app='),
    )
    if (microAppWin) {
      microAppWin.setSize(900, 620)
      await wait(1600) // Let standalone window load migrated window.storage (2 keys) + complete AI summary
      await shotWindow(microAppWin, shotsDir, 'showcase-2b-p2-standalone-microapp')
      microAppWin.close()
      await wait(250)
    }

    // ---- SHOT 2c: Open Sidebar "更多 -> 微应用" Gallery ----
    await clickIn(win, '.studio-head .studio-close-btn')
    await wait(250)
    await win.webContents.executeJavaScript(`(() => {
      const moreToggle = document.querySelector('.side-more-toggle');
      if (moreToggle && !moreToggle.classList.contains('open')) moreToggle.click();
    })()`)
    await wait(250)
    await clickIn(win, '[data-view="apps"]')
    await wait(500)
    await shotWindow(win, shotsDir, 'showcase-2c-p2-apps-gallery')

    // ---- SHOT 3: P2-2 Live VS Code / Cursor Companion Sync + Composer IDE Pill & Popover ----
    await companion.sync({
      ideName: 'Cursor',
      ideVersion: '1.96.2',
      workspaceFolders: [demoWs],
      activeFile: join(demoWs, 'src', 'cache.ts'),
      languageId: 'typescript',
      cursor: { line: 5, column: 14 },
      selection: {
        file: join(demoWs, 'src', 'cache.ts'),
        startLine: 3,
        startColumn: 3,
        endLine: 9,
        endColumn: 4,
        text: 'async revalidate(key: string, loader: () => Promise<string>): Promise<string> {\n    this.map.delete(key)\n    const pending = loader()\n    this.map.set(key, pending)\n    return pending\n  }',
      },
      openTabs: [join(demoWs, 'src', 'cache.ts'), join(demoWs, 'src', 'index.ts')],
      diagnostics: [
        {
          file: join(demoWs, 'src', 'cache.ts'),
          line: 5,
          column: 5,
          severity: 'error',
          source: 'ts',
          code: '2322',
          message: 'Concurrent map.delete(key) before awaiting loader causes duplicate upstream cache stampede.',
        },
        {
          file: join(demoWs, 'src', 'index.ts'),
          line: 5,
          column: 5,
          severity: 'error',
          source: 'eslint',
          code: 'no-floating-promises',
          message: 'Promises must be awaited, end with a call to .catch, or end with a call to .then with a rejection handler.',
        },
        {
          file: join(demoWs, 'src', 'index.ts'),
          line: 5,
          column: 39,
          severity: 'warning',
          source: 'security',
          code: 'fetch-timeout',
          message: 'Network fetch lacks an explicit AbortSignal.timeout().',
        },
      ],
    })
    await wait(450)
    await clickIn(win, '.chat-item-open', 0)
    await wait(450)
    await clickIn(win, '.ide-pill-btn')
    await waitForSelector(win, 'document.querySelector(".ide-popover")', 5_000)
    await wait(350)
    await shotWindow(win, shotsDir, 'showcase-3-p2-ide-companion')
    await clickIn(win, '.ide-pill-btn')

    // ---- SHOT 4a & 4b: P1-3 Live `atrium serve` Remote Workspace Daemon Connection ----
    await clickIn(win, '.new-chat')
    await wait(400)
    await clickIn(win, '.workspace-picker .ws-chip')
    await wait(300)
    await win.webContents.executeJavaScript(`(() => {
      const btns = [...document.querySelectorAll('.ws-choose-btn')];
      const remoteBtn = btns.find((b) => b.textContent && (b.textContent.includes('SSH') || b.textContent.includes('Remote')));
      remoteBtn?.click();
    })()`)
    await waitForSelector(win, 'document.querySelector(".ws-remote-form")', 5_000)
    await win.webContents.executeJavaScript(`(() => {
      const inputs = document.querySelectorAll('.ws-remote-form input');
      const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (inputs[0]) {
        setVal?.call(inputs[0], ${JSON.stringify(`http://127.0.0.1:${remoteDaemon.port}`)});
        inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (inputs[1]) {
        setVal?.call(inputs[1], 'atrium-remote-demo-2026');
        inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
      }
    })()`)
    await wait(300)
    await shotWindow(win, shotsDir, 'showcase-4a-p1-remote-modal')

    // Submit the Remote Workspace connection form to connect live to `startRemoteWorkspaceDaemon`!
    await win.webContents.executeJavaScript(`(() => {
      const submitBtn = document.querySelector('.ws-remote-form button[type="submit"]');
      submitBtn?.click();
    })()`)
    await wait(900)
    // Open Studio Drawer Files tab to show remote daemon files!
    await clickIn(win, '.topbar-btn')
    await wait(350)
    await win.webContents.executeJavaScript(`(() => {
      const tabs = [...document.querySelectorAll('.studio-tab')];
      const filesTab = tabs[2];
      filesTab?.click();
    })()`)
    await wait(600)
    await shotWindow(win, shotsDir, 'showcase-4b-p1-remote-connected')

    await companion.disconnect()
  } finally {
    await remoteDaemon.close().catch(() => undefined)
    mockLlm.closeAllConnections?.()
    await new Promise<void>((r) => mockLlm.close(() => r()))
  }
}
