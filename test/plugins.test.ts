// Comprehensive tests for Plugin Bundle System: discovery, isolation, MCP linking, skills/commands, rules & GitHub import.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  checkPluginAppVersion,
  compareSemver,
  extractPluginAppVersionBounds,
  formatPluginAppVersionRequirement,
  hasEnabledPluginFeature,
  normalizeAppVersion,
  type McpServerConfig,
} from '../src/shared/types.ts'
import {
  getDefaultKeyGroupForModel,
  isModelEligibleForCategorySubscription,
  isUnfilteredDeepseekModel,
  UNFILTERED_DEEPSEEK_GROUP_ID,
  UNFILTERED_DEEPSEEK_MODELS,
} from '../src/shared/relaypulse.ts'
import { createRenderer } from '../src/cli/render.ts'
import { RelayPulseAccountManager } from '../src/core/account.ts'
import { MarketHub } from '../src/core/market.ts'
import {
  inspectGithubTreeForPlugin,
  inspectPluginDirectory,
  parsePluginBootConfig,
  PluginManager,
  sanitizePluginCss,
} from '../src/core/plugins.ts'
import { handleMarketRequest, type MarketObjectStore } from '../deploy/market-worker/src/handler.js'
import { systemPrompt } from '../src/core/prompt.ts'
import { bindMessageLocale } from '../src/core/locale.ts'
import { bindPluginFeatureChecker, endpointFor, testConnection } from '../src/core/providers/index.ts'
import { bindSecrets } from '../src/core/secrets.ts'
import { SettingsStore } from '../src/core/settings.ts'
import { SkillsManager } from '../src/core/tools/skills.ts'

// The unlock tests below assert the Chinese copy of core messages.
bindMessageLocale({ preference: () => 'zh' })

async function withTempDirs(fn: (dirs: { appDir: string; homeDir: string; workspace: string; outside: string }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'atrium-plugins-'))
  const appDir = join(root, 'app')
  const homeDir = join(root, 'home')
  const workspace = join(root, 'workspace')
  const outside = join(root, 'outside')
  await Promise.all([
    mkdir(appDir, { recursive: true }),
    mkdir(homeDir, { recursive: true }),
    mkdir(workspace, { recursive: true }),
    mkdir(outside, { recursive: true }),
  ])
  try {
    await fn({ appDir, homeDir, workspace, outside })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function createFakeMcpAdapter(missingSecretIds = new Set<string>()) {
  let servers: McpServerConfig[] = []
  let seq = 1
  const removed: string[] = []

  const adapter = {
    list: () => servers,
    save: async (draft: Omit<McpServerConfig, 'id'> & { id?: string }): Promise<McpServerConfig> => {
      const id = draft.id || `srv_${seq++}`
      const saved: McpServerConfig = { ...draft, id }
      const idx = servers.findIndex((s) => s.id === id)
      if (idx >= 0) servers[idx] = saved
      else servers.push(saved)
      const needsSecret =
        Boolean(saved.secretKeys?.length) ||
        Object.values(saved.env ?? {}).some((v) => v === '' || /\$\{[A-Za-z0-9_]+\}/.test(v)) ||
        Object.values(saved.headers ?? {}).some((v) => v === '' || /\$\{[A-Za-z0-9_]+\}/.test(v))
      if (needsSecret) missingSecretIds.add(id)
      return saved
    },
    remove: async (id: string): Promise<void> => {
      removed.push(id)
      servers = servers.filter((s) => s.id !== id)
    },
    setEnabled: async (id: string, enabled: boolean): Promise<void> => {
      servers = servers.map((s) => (s.id === id ? { ...s, enabled } : s))
    },
    hasMissingSecrets: async (id: string): Promise<boolean> => missingSecretIds.has(id),
    getRemoved: () => removed,
  }
  return adapter
}

test('PluginManager discovers Claude Code, Codex, Antigravity, and Workspace plugins read-only', async () => {
  await withTempDirs(async ({ appDir, homeDir, workspace }) => {
    // 1. Claude Code installed plugin with secret MCP + skill + hooks
    const ccDir = join(homeDir, '.claude', 'plugins', 'cache', 'official', 'github', '1.0.0')
    await mkdir(join(ccDir, '.claude-plugin'), { recursive: true })
    await mkdir(join(ccDir, 'skills', 'gh-issue'), { recursive: true })
    await mkdir(join(ccDir, 'hooks'), { recursive: true })
    await writeFile(
      join(ccDir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'github', version: '1.0.0', description: 'GitHub integration' }),
    )
    await writeFile(
      join(ccDir, '.mcp.json'),
      JSON.stringify({
        github: {
          type: 'http',
          url: 'https://api.githubcopilot.com/mcp/',
          headers: { Authorization: 'Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN}' },
        },
      }),
    )
    await writeFile(join(ccDir, 'skills', 'gh-issue', 'SKILL.md'), '---\nname: gh-issue\ndescription: Manage GitHub issues\n---\nInstructions')
    await writeFile(join(ccDir, 'hooks', 'hooks.json'), '{}')
    await mkdir(join(homeDir, '.claude', 'plugins'), { recursive: true })
    await writeFile(
      join(homeDir, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'github@official': [{ installPath: ccDir, version: '1.0.0' }] } }),
    )

    // Hooks-only Claude Code cache plugin -> not recommended
    const hooksOnlyDir = join(homeDir, '.claude', 'plugins', 'cache', 'community', 'guard-hooks', '0.1.0')
    await mkdir(join(hooksOnlyDir, '.claude-plugin'), { recursive: true })
    await mkdir(join(hooksOnlyDir, 'hooks'), { recursive: true })
    await writeFile(join(hooksOnlyDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'guard-hooks', version: '0.1.0' }))
    await writeFile(join(hooksOnlyDir, 'hooks', 'hooks.json'), '{"PreToolUse":[]}')

    // 2. Codex plugin with .codex-plugin/plugin.json + .app.json
    const codexDir = join(homeDir, '.codex', 'plugins', 'cache', 'openai-curated', 'gmail', '1.2.0')
    await mkdir(join(codexDir, '.codex-plugin'), { recursive: true })
    await mkdir(join(codexDir, 'skills', 'mail-draft'), { recursive: true })
    await writeFile(
      join(codexDir, '.codex-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'gmail',
        version: '1.2.0',
        skills: './skills/',
        apps: './.app.json',
        interface: { displayName: 'Gmail Assistant', shortDescription: 'Draft and triage emails' },
      }),
    )
    await writeFile(join(codexDir, 'skills', 'mail-draft', 'SKILL.md'), '---\nname: mail-draft\ndescription: Draft Gmail replies\n---\nSteps')
    await writeFile(join(codexDir, '.app.json'), '{"appId":"gmail"}')

    // 3. Antigravity plugin with skills + commands + rules + mixed MCPs (relative stdio + agy-node)
    const agyDir = join(homeDir, '.gemini', 'config', 'plugins', 'design-kit')
    await mkdir(join(agyDir, 'skills', 'design-audit'), { recursive: true })
    await mkdir(join(agyDir, 'commands'), { recursive: true })
    await mkdir(join(agyDir, 'rules'), { recursive: true })
    await mkdir(join(agyDir, 'scripts'), { recursive: true })
    await writeFile(join(agyDir, 'plugin.json'), JSON.stringify({ name: 'design-kit', version: '2.0.0', description: 'Design suite' }))
    await writeFile(join(agyDir, 'skills', 'design-audit', 'SKILL.md'), '---\nname: design-audit\ndescription: Audit visual craft\n---\nChecklist')
    await writeFile(join(agyDir, 'commands', 'ship.md'), '---\ndescription: Pre-release check\n---\nVerify builds')
    await writeFile(join(agyDir, 'rules', 'AGENTS.md'), '# Design Standard\nAlways check contrast.')
    await writeFile(join(agyDir, 'scripts', 'srv.mjs'), 'console.log("ok")')
    await writeFile(
      join(agyDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          'design-local': { command: 'node', args: ['./scripts/srv.mjs'] },
          'agy-only': { command: 'agy-node', args: ['internal.mjs'] },
        },
      }),
    )

    // 4. Workspace plugin
    await mkdir(join(workspace, '.claude-plugin'), { recursive: true })
    await mkdir(join(workspace, 'skills', 'repo-helper'), { recursive: true })
    await writeFile(join(workspace, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'repo-helper', description: 'Workspace plugin' }))
    await writeFile(join(workspace, 'skills', 'repo-helper', 'SKILL.md'), '---\nname: repo-helper\ndescription: Repo helper\n---\nBody')

    const mcp = createFakeMcpAdapter()
    const manager = new PluginManager({ dir: appDir, homeDir, mcp })
    await manager.load()

    const candidates = await manager.discoverLocal(workspace)
    assert.equal(candidates.length, 5)
    assert.equal(manager.list().length, 0)

    const byName = new Map(candidates.map((c) => [c.name, c]))
    const gh = byName.get('github')!
    assert.equal(gh.origin, 'claude-code')
    assert.equal(gh.hasHooks, true)
    assert.equal(gh.recommended, true)
    assert.deepEqual(gh.skillNames, ['gh-issue'])
    assert.equal(gh.mcpProposals.length, 1)

    const hooksOnly = byName.get('guard-hooks')!
    assert.equal(hooksOnly.hasHooks, true)
    assert.equal(hooksOnly.recommended, false)

    const gmail = byName.get('gmail')!
    assert.equal(gmail.origin, 'codex')
    assert.equal(gmail.displayName, 'Gmail Assistant')
    assert.equal(gmail.hasAppConnector, true)
    assert.equal(gmail.recommended, true)

    const design = byName.get('design-kit')!
    assert.equal(design.origin, 'antigravity')
    assert.deepEqual(design.skillNames, ['design-audit'])
    assert.deepEqual(design.commandNames, ['ship'])
    assert.deepEqual(design.ruleFiles, ['rules/AGENTS.md'])
    assert.equal(design.mcpProposals.length, 2)
    assert.ok(design.warnings.some((w) => w.includes('agy-node')))

    const ws = byName.get('repo-helper')!
    assert.equal(ws.origin, 'workspace')
  })
})

test('PluginManager isolates copies, guards secrets/symlinks, feeds Skills & rules, toggles, and cleans up', async () => {
  await withTempDirs(async ({ appDir, homeDir, workspace, outside }) => {
    await writeFile(join(outside, 'secret.txt'), 'TOP_SECRET')

    const srcDir = join(homeDir, '.gemini', 'config', 'plugins', 'pro-suite')
    await mkdir(join(srcDir, 'skills', 'code-review'), { recursive: true })
    await mkdir(join(srcDir, 'commands'), { recursive: true })
    await mkdir(join(srcDir, 'rules'), { recursive: true })
    await mkdir(join(srcDir, 'scripts'), { recursive: true })
    await writeFile(join(srcDir, 'plugin.json'), JSON.stringify({ name: 'pro-suite', version: '1.0.0', description: 'Pro workflow bundle' }))
    await writeFile(join(srcDir, 'skills', 'code-review', 'SKILL.md'), '---\nname: code-review\ndescription: Thorough code review\n---\nReview checklist')
    await writeFile(join(srcDir, 'commands', 'audit.md'), '---\ndescription: Security audit prompt\n---\nAudit everything')
    await writeFile(join(srcDir, 'rules', 'style.md'), 'Prefer small pure helpers.')
    await writeFile(join(srcDir, 'scripts', 'helper.mjs'), 'console.log(1)')
    await writeFile(join(srcDir, '.app.json'), '{"ignored":true}')
    await writeFile(
      join(srcDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          localhelper: { command: 'node', args: ['./scripts/helper.mjs'] },
          secretapi: { type: 'http', url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer ${PRO_API_KEY}' } },
        },
      }),
    )

    try {
      await symlink(join(outside, 'secret.txt'), join(srcDir, 'escaped-secret.txt'))
    } catch {
      /* On Windows without Dev Mode, symlink creation may fail; skip assertion if skipped */
    }

    const mcp = createFakeMcpAdapter()
    let disabledSkills: string[] = []
    const manager = new PluginManager({
      dir: appDir,
      homeDir,
      mcp,
      getDisabledSkills: () => disabledSkills,
      setDisabledSkills: (names) => {
        disabledSkills = names
      },
    })
    await manager.load()

    const res = await manager.importLocal([srcDir])
    assert.equal(res.installed.length, 1)
    assert.equal(res.skipped.length, 0)
    const plugin = res.installed[0]!
    assert.equal(plugin.enabled, true)
    assert.equal(plugin.origin, 'antigravity')
    assert.deepEqual(plugin.skillNames, ['code-review'])
    assert.deepEqual(plugin.commandNames, ['audit'])
    assert.deepEqual(plugin.ruleFiles, ['rules/style.md'])

    // Isolated install dir does not contain skipped .app.json or escaped symlink
    await assert.rejects(() => access(join(plugin.installDir, '.app.json')))
    await assert.rejects(() => access(join(plugin.installDir, 'escaped-secret.txt')))

    // Secret-requiring MCP remains disabled while non-secret MCP is enabled with resolved script path
    const servers = mcp.list()
    assert.equal(servers.length, 2)
    const localSrv = servers.find((s) => s.name === 'localhelper')!
    const secretSrv = servers.find((s) => s.name === 'secretapi')!
    assert.equal(localSrv.enabled, true)
    assert.equal(localSrv.args?.[0], resolve(plugin.installDir, 'scripts/helper.mjs'))
    assert.equal(secretSrv.enabled, false)

    // Candidate scan now marks alreadyImported = true
    const candidates = await manager.discoverLocal(workspace)
    assert.equal(candidates[0]?.alreadyImported, true)
    assert.equal(candidates[0]?.importedPluginId, plugin.id)

    // SkillsManager discovers bundled skills + commands as scope 'plugin'
    const skillsMgr = new SkillsManager({
      appDir: join(appDir, 'empty-app'),
      homeDir,
      getDisabled: () => disabledSkills,
      setDisabled: (n) => {
        disabledSkills = n
      },
      getPluginSources: () => manager.activeSkillSources(),
    })
    const listedSkills = await skillsMgr.list(workspace)
    assert.deepEqual(listedSkills.map((s) => s.name).sort(), ['audit', 'code-review'])
    assert.ok(listedSkills.every((s) => s.scope === 'plugin' && s.pluginId === plugin.id))
    const auditDetail = await skillsMgr.get('audit', workspace)
    assert.ok(auditDetail?.content.includes('Audit everything'))

    // System prompt includes active rules
    const rulesPrompt = await manager.formatActiveRulesPrompt()
    assert.ok(rulesPrompt.includes('Prefer small pure helpers.'))
    const promptText = systemPrompt(workspace, undefined, {
      pluginRules: rulesPrompt,
    })
    assert.ok(promptText.includes('<plugin_rules>'))
    assert.ok(promptText.includes('Prefer small pure helpers.'))

    // Disabling plugin disables MCPs, excludes skills/rules, keeps files intact
    await manager.setEnabled(plugin.id, false)
    assert.equal(mcp.list().every((s) => !s.enabled), true)
    assert.equal((await manager.activeSkillSources()).length, 0)
    assert.equal(await manager.formatActiveRulesPrompt(), '')

    // Re-enabling keeps secret-missing MCP disabled, restores local MCP + skills + rules
    await manager.setEnabled(plugin.id, true)
    assert.equal(mcp.list().find((s) => s.id === localSrv.id)?.enabled, true)
    assert.equal(mcp.list().find((s) => s.id === secretSrv.id)?.enabled, false)
    assert.equal((await manager.activeSkillSources()).length, 1)
    assert.equal((await skillsMgr.list(workspace)).length, 2)
    assert.ok((await manager.formatActiveRulesPrompt()).includes('Prefer small pure helpers.'))

    // Detail returns bundled file list & README if present
    const detail = await manager.get(plugin.id)
    assert.ok(detail)
    assert.ok(detail.files.includes('rules/style.md'))

    // Remove deletes copy & linked MCPs without touching original srcDir
    await manager.remove(plugin.id)
    assert.equal(manager.list().length, 0)
    assert.equal(mcp.list().length, 0)
    await assert.rejects(() => access(plugin.installDir))
    const origStillExists = await readFile(join(srcDir, 'plugin.json'), 'utf8')
    assert.ok(origStillExists.includes('pro-suite'))
  })
})

test('PluginManager.importFolder supports a standalone single-SKILL folder', async () => {
  await withTempDirs(async ({ appDir, homeDir, outside }) => {
    const bareSkill = join(outside, 'my-bare-skill')
    await mkdir(join(bareSkill, 'references'), { recursive: true })
    await writeFile(join(bareSkill, 'SKILL.md'), '---\nname: bare-craft\ndescription: Single folder skill\n---\nFollow these steps.')
    await writeFile(join(bareSkill, 'references', 'notes.md'), 'Ref notes')

    const inspected = await inspectPluginDirectory(bareSkill)
    assert.ok(inspected)
    assert.equal(inspected.isBareSingleSkill, true)
    assert.deepEqual(inspected.skillNames, ['bare-craft'])

    const manager = new PluginManager({ dir: appDir, homeDir, mcp: createFakeMcpAdapter() })
    await manager.load()
    const res = await manager.importFolder(bareSkill)
    assert.equal(res.installed.length, 1)
    assert.deepEqual(res.installed[0]?.skillNames, ['bare-craft'])
    assert.equal(res.installed[0]?.origin, 'local')

    const skillsMgr = new SkillsManager({
      appDir: join(appDir, 'empty-app'),
      homeDir,
      getDisabled: () => [],
      setDisabled: () => {},
      getPluginSources: () => manager.activeSkillSources(),
    })
    const loaded = await skillsMgr.get('bare-craft')
    assert.ok(loaded?.content.includes('Follow these steps.'))
  })
})

test('inspectGithubTreeForPlugin & PluginManager.importGithub import GitHub subdir plugin bundle', async () => {
  await withTempDirs(async ({ appDir, homeDir }) => {
    const files: Record<string, string> = {
      'plugins/cool-pack/plugin.json': JSON.stringify({
        name: 'cool-pack',
        version: '0.4.0',
        description: 'Remote GitHub bundle',
      }),
      'plugins/cool-pack/skills/api-helper/SKILL.md': '---\nname: api-helper\ndescription: API helper skill\n---\nCheck docs.',
      'plugins/cool-pack/commands/check.md': '---\ndescription: Run API check\n---\nVerify API',
      'plugins/cool-pack/rules/policy.md': 'Keep payloads small.',
      'plugins/cool-pack/.mcp.json': JSON.stringify({
        remote: { type: 'http', url: 'https://mcp.acme.test/sse', headers: { Authorization: 'Bearer ${ACME_KEY}' } },
      }),
    }

    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://api.github.com/repos/acme/tools') {
        return new Response(JSON.stringify({ default_branch: 'main', description: 'Acme Tools' }), { status: 200 })
      }
      if (url === 'https://api.github.com/repos/acme/tools/git/trees/main?recursive=1') {
        return new Response(
          JSON.stringify({
            tree: Object.keys(files).map((path) => ({ path, type: 'blob' })),
          }),
          { status: 200 },
        )
      }
      const prefix = 'https://raw.githubusercontent.com/acme/tools/main/'
      if (url.startsWith(prefix)) {
        const rel = url.slice(prefix.length)
        if (files[rel] !== undefined) {
          return new Response(files[rel], { status: 200 })
        }
      }
      return new Response('Not Found', { status: 404 })
    }

    const subPrefix = 'plugins/cool-pack/'
    const subTreePaths = Object.keys(files)
      .filter((p) => p.startsWith(subPrefix))
      .map((p) => p.slice(subPrefix.length))
    const proposal = await inspectGithubTreeForPlugin(
      'https://github.com/acme/tools/tree/main/plugins/cool-pack',
      subTreePaths,
      async (rel) => files[`${subPrefix}${rel}`] ?? null,
    )
    assert.ok(proposal)
    assert.equal(proposal.name, 'cool-pack')
    assert.deepEqual(proposal.skillNames, ['api-helper'])
    assert.deepEqual(proposal.commandNames, ['check'])
    assert.deepEqual(proposal.ruleFiles, ['rules/policy.md'])
    assert.equal(proposal.mcpCount, 1)

    const mcp = createFakeMcpAdapter()
    const manager = new PluginManager({
      dir: appDir,
      homeDir,
      mcp,
      fetchImpl: mockFetch as any,
    })
    await manager.load()
    const res = await manager.importGithub('https://github.com/acme/tools/tree/main/plugins/cool-pack')
    assert.equal(res.installed.length, 1)
    const installed = res.installed[0]!
    assert.equal(installed.origin, 'github')
    assert.equal(installed.version, '0.4.0')
    assert.deepEqual(installed.skillNames, ['api-helper'])
    assert.deepEqual(installed.commandNames, ['check'])
    assert.deepEqual(installed.ruleFiles, ['rules/policy.md'])
    assert.equal(mcp.list().length, 1)
    assert.equal(mcp.list()[0]?.enabled, false)
  })
})

test('sanitizePluginCss and parsePluginBootConfig enforce strict declarative boundaries', () => {
  const dirtyCss = [
    '@import url("https://evil.example/leak.css");',
    ':root[data-plugin-theme="x"] { --bg: #090d14; background: url(https://track.example/p.png); }',
    '.a { width: expression(alert(1)); background-image: url("data:image/svg+xml;utf8,<svg></svg>"); behavior: url(foo.htc); }',
    '.b { background: javascript:alert(1); }',
  ].join('\n')
  const clean = sanitizePluginCss(dirtyCss)
  assert.ok(!clean.includes('@import url'))
  assert.ok(!clean.includes('https://track.example'))
  assert.ok(!clean.includes('expression('))
  assert.ok(!clean.includes('behavior:'))
  assert.ok(!clean.includes('javascript:'))
  assert.ok(clean.includes('--bg: #090d14'))
  assert.ok(clean.includes('data:image/svg+xml'))

  assert.equal(parsePluginBootConfig('{bad json'), null)
  assert.equal(parsePluginBootConfig(JSON.stringify({ style: 'rhine-lab-orbital' })), null)

  const parsedBoot = parsePluginBootConfig(
    JSON.stringify({
      style: 'rhine-lab-access',
      durationMs: 99999,
      brand: '  RHINE LAB \x00 ',
      telemetryLines: ['  [01] OK  ', 123, ''],
      palette: {
        bg: '#e8e5e1',
        brass: '#9b7247',
        accent: 'rgb(242, 116, 56)',
        accent2: 'expression(alert(1))',
      },
    }),
  )
  assert.ok(parsedBoot)
  assert.equal(parsedBoot.style, 'rhine-lab-access')
  assert.equal(parsedBoot.durationMs, 4500)
  assert.equal(parsedBoot.brand, 'RHINE LAB')
  assert.deepEqual(parsedBoot.telemetryLines, ['[01] OK'])
  assert.equal(parsedBoot.palette?.bg, '#e8e5e1')
  assert.equal(parsedBoot.palette?.brass, '#9b7247')
  assert.equal(parsedBoot.palette?.accent, 'rgb(242, 116, 56)')
  assert.equal(parsedBoot.palette?.accent2, undefined)
})

test('Rhine Lab theme & boot plugin loads cleanly, toggles activeTheme, and packs for Official Marketplace', async () => {
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
  const pluginDir = join(repoRoot, 'plugins', 'rhine-lab-theme')

  const inspected = await inspectPluginDirectory(pluginDir)
  assert.ok(inspected)
  assert.equal(inspected.id, 'rhine-lab-theme')
  assert.equal(inspected.author, 'Lucas Qiu')
  assert.equal(inspected.hasTheme, true)
  assert.equal(inspected.hasBootAnimation, true)
  assert.equal(inspected.recommended, true)

  await withTempDirs(async ({ appDir, homeDir }) => {
    const manager = new PluginManager({ dir: appDir, homeDir, mcp: createFakeMcpAdapter() })
    await manager.load()
    assert.equal(await manager.getActiveTheme(), null)

    const res = await manager.importFolder(pluginDir)
    assert.equal(res.installed.length, 1)
    assert.equal(res.installed[0]?.hasTheme, true)
    assert.equal(res.installed[0]?.hasBootAnimation, true)

    const active = await manager.getActiveTheme()
    assert.ok(active)
    assert.equal(active.themeId, 'rhine-lab')
    assert.equal(active.chrome, 'rhine-lab')
    assert.deepEqual(active.effects, {
      clickReticle: true,
      telemetryHud: true,
      rollingClock: true,
      tactileAudio: true,
      redactionReveal: true,
      archiveBackdrop: true,
      archiveMode: true,
    })
    assert.ok(active.css.includes('--bg: #e8e5e1'))
    assert.ok(active.css.includes('--rl-olive: #565c46'))
    assert.ok(active.css.includes('--accent: #9b7247'))
    assert.ok(active.css.includes(":root[data-plugin-theme='rhine-lab'][data-theme='dark']"))
    assert.ok(active.css.includes('@keyframes rl-redaction-wipe'))
    assert.ok(active.css.length < 128 * 1024)
    assert.equal(active.boot?.brand, 'RHINE LAB')
    assert.equal(active.boot?.style, 'rhine-lab-access')
    assert.equal(active.boot?.confirmEntry, true)
    assert.equal(active.boot?.entryReadyText, 'INTERNAL DATABASE / READY')
    assert.equal(active.boot?.accessPrompt, 'ACCESS PERMISSION REQUIRED')
    assert.equal(active.boot?.companyTag, 'RHINE LAB.LLC.')
    assert.equal(active.boot?.palette?.olive, '#565c46')
    assert.equal(active.boot?.palette?.brass, '#9b7247')
    assert.equal(active.boot?.palette?.accent, '#ed821b')
    assert.equal(active.boot?.specCode, 'SPEC.NO // RL-X-001')

    await manager.setEnabled('rhine-lab-theme', false)
    assert.equal(await manager.getActiveTheme(), null)

    await manager.setEnabled('rhine-lab-theme', true)
    assert.equal((await manager.getActiveTheme())?.themeId, 'rhine-lab')

    // Verify packed bundle passes Cloudflare Worker Official Co-contributor submission validation
    const packed = await manager.packLocalFolder(pluginDir)
    assert.equal(packed.hasTheme, true)
    assert.equal(packed.hasBootAnimation, true)
    assert.equal(packed.hasScripts, false)

    const kv = new Map<string, unknown>()
    const store: MarketObjectStore = {
      async getJson(k) {
        return kv.has(k) ? structuredClone(kv.get(k)) : null
      },
      async putJson(k, v) {
        kv.set(k, structuredClone(v))
      },
      async delete(k) {
        kv.delete(k)
      },
    }
    const submitRes = await handleMarketRequest(
      new Request('https://market.example.com/api/market/plugins', {
        method: 'POST',
        headers: { authorization: 'Bearer tok-co', 'content-type': 'application/json' },
        body: JSON.stringify({
          name: packed.name,
          displayName: packed.displayName,
          version: packed.version,
          description: packed.description,
          submissionKind: 'bundle',
          targetSection: 'official',
          hasTheme: packed.hasTheme,
          hasBootAnimation: packed.hasBootAnimation,
          files: packed.files,
        }),
      }),
      store,
      {
        authOrigin: 'https://auth.example.com',
        coContributorEmails: 'lucas@example.com',
        reviewerEmails: 'lucas@example.com',
        githubRepo: '',
        fetchImpl: (async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (url.endsWith('/api/user/profile')) {
            return new Response(
              JSON.stringify({
                user: { email: 'lucas@example.com', display_name: 'Lucas Qiu', avatar: 'https://example.com/lucas.png' },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          }
          return new Response('Not Found', { status: 404 })
        }) as typeof fetch,
      },
    )
    assert.equal(submitRes.status, 201)
    const submitJson = (await submitRes.json()) as {
      plugin: { status: string; section: string; hasTheme: boolean; hasBootAnimation: boolean; author: { name: string } }
    }
    assert.equal(submitJson.plugin.status, 'approved')
    assert.equal(submitJson.plugin.section, 'official')
    assert.equal(submitJson.plugin.hasTheme, true)
    assert.equal(submitJson.plugin.hasBootAnimation, true)
    assert.equal(submitJson.plugin.author.name, 'Lucas Qiu')

    await manager.remove('rhine-lab-theme')
    assert.equal(await manager.getActiveTheme(), null)
  })
})

test('Official Usage & Cache Telemetry plugin (by Lucas Qiu) gates telemetry displays, syncs to Official Market, and installs cleanly', async () => {
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
  const pluginDir = join(repoRoot, 'plugins', 'usage-telemetry')

  const inspected = await inspectPluginDirectory(pluginDir)
  assert.ok(inspected)
  assert.equal(inspected.id, 'usage-telemetry')
  assert.equal(inspected.author, 'Lucas Qiu')
  assert.deepEqual(inspected.features, ['usage-telemetry'])
  assert.equal(inspected.recommended, true)

  await withTempDirs(async ({ appDir, homeDir }) => {
    const manager = new PluginManager({ dir: appDir, homeDir, mcp: createFakeMcpAdapter() })
    await manager.load()

    // Default Atrium state: usage/cache telemetry display is OFF until official plugin is installed.
    assert.equal(manager.hasFeature('usage-telemetry'), false)
    assert.equal(hasEnabledPluginFeature(manager.list(), 'usage-telemetry'), false)

    const emitTurn = (renderer: ReturnType<typeof createRenderer>) => {
      renderer.onEvent({ type: 'turn_start', conversationId: 'c1' })
      renderer.onEvent({
        type: 'message_saved',
        conversationId: 'c1',
        message: {
          role: 'assistant',
          text: 'Hello',
          toolCalls: [],
          usage: { inputTokens: 10_000, outputTokens: 200, cacheReadTokens: 8_000 },
        },
      })
      renderer.onEvent({ type: 'turn_end', conversationId: 'c1', reason: 'done' })
    }

    const stdout = new PassThrough()
    const stderr = new PassThrough() as PassThrough & { isTTY?: boolean }
    stderr.isTTY = true
    let errBuf = ''
    stderr.on('data', (chunk) => {
      errBuf += chunk.toString('utf8')
    })

    const renderer = createRenderer({
      color: false,
      stdout,
      stderr,
      showUsageTelemetry: () => manager.hasFeature('usage-telemetry'),
    })

    // Without plugin installed: CLI footer stays clean (no cache hit rate / token footer).
    emitTurn(renderer)
    assert.doesNotMatch(errBuf, /in 10k|cache 8k|80%|✦/)

    // Install & verify Market Worker auto-sync from plugins/usage-telemetry by Lucas Qiu.
    const packed = await manager.packLocalFolder(pluginDir)
    assert.deepEqual(packed.features, ['usage-telemetry'])
    assert.equal(packed.hasScripts, false)

    const kv = new Map<string, unknown>()
    const store: MarketObjectStore = {
      async getJson(k) {
        return kv.has(k) ? structuredClone(kv.get(k)) : null
      },
      async putJson(k, v) {
        kv.set(k, structuredClone(v))
      },
      async delete(k) {
        kv.delete(k)
      },
    }

    const manifestRaw = await readFile(join(pluginDir, 'plugin.json'), 'utf8')
    const readmeRaw = await readFile(join(pluginDir, 'README.md'), 'utf8')
    const workerFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/contributors?')) {
        return new Response(
          JSON.stringify([{ login: 'Reimu-miu', avatar_url: 'https://avatars.githubusercontent.com/u/276154778?v=4' }]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/git/trees/main?recursive=1')) {
        return new Response(
          JSON.stringify({
            tree: [
              { path: 'plugins/usage-telemetry/plugin.json', type: 'blob', size: manifestRaw.length },
              { path: 'plugins/usage-telemetry/README.md', type: 'blob', size: readmeRaw.length },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/commits?path=plugins%2Fusage-telemetry')) {
        return new Response(
          JSON.stringify([
            {
              author: { login: 'Reimu-miu', avatar_url: 'https://avatars.githubusercontent.com/u/276154778?v=4' },
              commit: { author: { name: 'Lucas Qiu', date: '2026-12-12T14:00:00Z' } },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/plugins/usage-telemetry/plugin.json')) {
        return new Response(manifestRaw, { status: 200 })
      }
      if (url.endsWith('/plugins/usage-telemetry/README.md')) {
        return new Response(readmeRaw, { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }) as typeof fetch

    const opts = {
      authOrigin: 'https://auth.example.com',
      githubRepo: 'yasmeendawnelle-spec/Atrium',
      coContributorEmails: '',
      fetchImpl: workerFetch,
    }

    const catRes = await handleMarketRequest(new Request('https://market.example.com/api/market/catalog'), store, opts)
    const catJson = (await catRes.json()) as {
      official: Array<{ id: string; section: string; author: { name: string }; features?: string[] }>
    }
    assert.equal(catJson.official.length, 1)
    assert.equal(catJson.official[0]?.id, 'usage-telemetry')
    assert.equal(catJson.official[0]?.section, 'official')
    assert.equal(catJson.official[0]?.author.name, 'Lucas Qiu')
    assert.deepEqual(catJson.official[0]?.features, ['usage-telemetry'])

    // One-click install via MarketHub enables usage-telemetry immediately!
    const hub = new MarketHub({
      baseUrl: 'https://market.example.com',
      plugins: manager,
      getAccountState: () => ({ origin: 'https://api.rpulse.top', connected: false }),
      getAuthToken: async () => null,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init)
        return handleMarketRequest(req, store, opts)
      }) as never,
    })

    const installed = await hub.installPlugin('usage-telemetry')
    assert.equal(installed.installed[0]?.id, 'usage-telemetry')
    assert.equal(installed.installed[0]?.author, 'Lucas Qiu')
    assert.deepEqual(installed.installed[0]?.features, ['usage-telemetry'])
    assert.equal(manager.hasFeature('usage-telemetry'), true)
    assert.equal(hasEnabledPluginFeature(manager.list(), 'usage-telemetry'), true)

    // With plugin enabled: CLI renderer displays full cache hit rate & tokens!
    emitTurn(renderer)
    assert.match(errBuf, /in 10k · out 200 · cache 8k \(80%\)/)

    // Disabling plugin immediately turns display back off without deleting data.
    await manager.setEnabled('usage-telemetry', false)
    assert.equal(manager.hasFeature('usage-telemetry'), false)
    errBuf = ''
    emitTurn(renderer)
    assert.doesNotMatch(errBuf, /in 10k|cache 8k|80%|✦/)

    // Re-enabling turns it right back on; removing turns it off cleanly.
    await manager.setEnabled('usage-telemetry', true)
    assert.equal(manager.hasFeature('usage-telemetry'), true)
    await manager.remove('usage-telemetry')
    assert.equal(manager.hasFeature('usage-telemetry'), false)
    renderer.dispose()
  })
})

test('official deepseek-unfiltered plugin enforces password lock, server unlock & model sync', async () => {
  await withTempDirs(async ({ appDir, homeDir }) => {
    const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
    const pluginDir = join(repoRoot, 'plugins', 'deepseek-unfiltered')
    const manifestRaw = await readFile(join(pluginDir, 'plugin.json'), 'utf8')
    const readmeRaw = await readFile(join(pluginDir, 'README.md'), 'utf8')

    // Zero hardcoded upstream keys, passwords, or private upstream endpoints inside public plugin files
    assert.equal(/sk-[a-zA-Z0-9]{20,}/.test(manifestRaw + readmeRaw), false)
    assert.equal(/https?:\/\//i.test(manifestRaw), false)

    const inspected = await inspectPluginDirectory(pluginDir)
    assert.ok(inspected)
    assert.equal(inspected.id, 'deepseek-unfiltered')
    assert.equal(inspected.author, 'Lucas Qiu')
    assert.equal(inspected.requiresUnlock, true)
    assert.deepEqual(inspected.features, ['deepseek-unfiltered'])
    assert.deepEqual(inspected.unlockModels, [...UNFILTERED_DEEPSEEK_MODELS])

    // Shared model helpers isolate abliterated models from regular subscriptions
    assert.equal(isUnfilteredDeepseekModel('deepseek-v4.1-flash-abliterated'), true)
    assert.equal(isUnfilteredDeepseekModel('deepseek-v4.1-flash-abliterated-fast'), true)
    assert.equal(isUnfilteredDeepseekModel('deepseek-v4.1-flash'), false)
    assert.equal(getDefaultKeyGroupForModel('deepseek-v4.1-flash-abliterated'), UNFILTERED_DEEPSEEK_GROUP_ID)
    assert.equal(isModelEligibleForCategorySubscription('deepseek-v4.1-flash-abliterated', 'deepseek-unfiltered'), false)
    assert.equal(isModelEligibleForCategorySubscription('deepseek-v4.1-flash-abliterated', 'deepseek'), false)

    // Market Worker exposes deepseek-unfiltered in Official Plugins with Lucas Qiu metadata + requiresUnlock
    const kv = new Map<string, string>()
    const store: MarketObjectStore = {
      async getJson(k) {
        const raw = kv.get(k)
        return raw ? JSON.parse(raw) : null
      },
      async putJson(k, v) {
        kv.set(k, JSON.stringify(v))
      },
      async delete(k) {
        kv.delete(k)
      },
    }
    const workerFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/contributors')) {
        return new Response(
          JSON.stringify([{ login: 'Reimu-miu', avatar_url: 'https://avatars.githubusercontent.com/u/276154778?v=4' }]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/git/trees/main?recursive=1')) {
        return new Response(
          JSON.stringify({
            tree: [
              { path: 'plugins/deepseek-unfiltered/plugin.json', type: 'blob', size: manifestRaw.length },
              { path: 'plugins/deepseek-unfiltered/README.md', type: 'blob', size: readmeRaw.length },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/commits?path=plugins%2Fdeepseek-unfiltered')) {
        return new Response(
          JSON.stringify([
            {
              author: { login: 'Reimu-miu', avatar_url: 'https://avatars.githubusercontent.com/u/276154778?v=4' },
              commit: { author: { name: 'Lucas Qiu', date: '2026-12-14T12:00:00Z' } },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/plugins/deepseek-unfiltered/plugin.json')) return new Response(manifestRaw, { status: 200 })
      if (url.endsWith('/plugins/deepseek-unfiltered/README.md')) return new Response(readmeRaw, { status: 200 })
      return new Response('Not Found', { status: 404 })
    }) as typeof fetch

    const opts = {
      authOrigin: 'https://auth.example.com',
      githubRepo: 'yasmeendawnelle-spec/Atrium',
      coContributorEmails: '',
      fetchImpl: workerFetch,
    }

    const catRes = await handleMarketRequest(new Request('https://market.example.com/api/market/catalog'), store, opts)
    const catJson = (await catRes.json()) as {
      official: Array<{
        id: string
        section: string
        author: { name: string }
        features?: string[]
        requiresUnlock?: boolean
        unlockModels?: string[]
      }>
    }
    assert.equal(catJson.official.length, 1)
    assert.equal(catJson.official[0]?.id, 'deepseek-unfiltered')
    assert.equal(catJson.official[0]?.author.name, 'Lucas Qiu')
    assert.equal(catJson.official[0]?.requiresUnlock, true)
    assert.deepEqual(catJson.official[0]?.features, ['deepseek-unfiltered'])
    assert.deepEqual(catJson.official[0]?.unlockModels, [...UNFILTERED_DEEPSEEK_MODELS])

    // Installing via MarketHub starts LOCKED (enabled=false, unlocked=false)
    const manager = new PluginManager({ dir: appDir, homeDir, mcp: createFakeMcpAdapter() })
    await manager.load()
    const hub = new MarketHub({
      baseUrl: 'https://market.example.com',
      plugins: manager,
      getAccountState: () => ({ origin: 'https://api.rpulse.top', connected: false }),
      getAuthToken: async () => null,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init)
        return handleMarketRequest(req, store, opts)
      }) as never,
    })

    const installed = await hub.installPlugin('deepseek-unfiltered')
    const p = installed.installed[0]!
    assert.equal(p.requiresUnlock, true)
    assert.equal(p.unlocked, false)
    assert.equal(p.enabled, false)
    assert.equal(manager.hasFeature('deepseek-unfiltered'), false)
    assert.equal(hasEnabledPluginFeature(manager.list(), 'deepseek-unfiltered'), false)

    // Cannot enable before unlocking
    await assert.rejects(() => manager.setEnabled('deepseek-unfiltered', true), /解锁密码/)

    // Mock Atrium Cloud server to verify password validation + model injection/removal
    const secretMap = new Map<string, string>()
    bindSecrets((async (method: string, ...args: unknown[]) => {
      if (method === 'secrets.get') return secretMap.get(String(args[0])) ?? null
      if (method === 'secrets.set') {
        const k = String(args[0])
        const v = args[1] as string | null
        if (v === null) secretMap.delete(k)
        else secretMap.set(k, v)
        return
      }
      return null
    }) as never)

    const mockApi = createServer((req, res) => {
      const url = req.url ?? '/'
      let rawBody = ''
      req.on('data', (chunk) => {
        rawBody += String(chunk)
      })
      req.on('end', () => {
        res.setHeader('content-type', 'application/json')
        if (url === '/api/auth/password-login' && req.method === 'POST') {
          res.writeHead(200)
          res.end(
            JSON.stringify({
              success: true,
              token: 'rps-test-session',
              user: {
                email: 'tester@gmail.com',
                apiKey: 'sk-test-atrium-key',
                balance_cny: 10,
                group: 'gpt-pro',
                unlocked_groups: [],
              },
            }),
          )
          return
        }
        if (url === '/v1/models') {
          res.writeHead(200)
          res.end(JSON.stringify({ data: [{ id: 'gpt-6.2' }, { id: 'deepseek-v4.1-flash' }] }))
          return
        }
        if (url === '/api/user/keys/default' && req.method === 'PATCH') {
          res.writeHead(200)
          res.end(JSON.stringify({ success: true, item: { group: 'gpt-pro' } }))
          return
        }
        if (url === '/api/plugins/unlock' && req.method === 'POST') {
          const parsed = JSON.parse(rawBody || '{}') as { plugin_id?: string; password?: string }
          if (parsed.password !== 'secret-ds-pass-2026') {
            res.writeHead(403)
            res.end(JSON.stringify({ error: '解锁密码不正确，请检查后重试。' }))
            return
          }
          res.writeHead(200)
          res.end(
            JSON.stringify({
              success: true,
              group: 'deepseek-unfiltered',
              unlocked_groups: ['deepseek-unfiltered'],
              models: [...UNFILTERED_DEEPSEEK_MODELS],
            }),
          )
          return
        }
        res.writeHead(404)
        res.end(JSON.stringify({ error: 'not found' }))
      })
    })
    await new Promise<void>((resolveListen) => mockApi.listen(0, '127.0.0.1', () => resolveListen()))
    const port = (mockApi.address() as { port: number }).port

    try {
      const settings = new SettingsStore(appDir)
      await settings.load()
      const account = new RelayPulseAccountManager({
        dir: appDir,
        settings,
        openExternal: async () => undefined,
        onChange: () => undefined,
        isFeatureEnabled: (f) => manager.hasFeature(f),
      })
      await account.load()
      await account.setOrigin(`http://127.0.0.1:${port}`)
      await account.loginEmail({ email: 'tester@gmail.com', password: 'pw' })

      // Locked: abliterated models must NOT appear on managed Atrium Cloud provider
      const initialModels = settings.listProviders().find((pr) => pr.managedBy === 'relaypulse')?.models ?? []
      assert.equal(initialModels.some((m) => isUnfilteredDeepseekModel(m)), false)

      // Wrong password rejected cleanly
      await assert.rejects(() => account.unlockPlugin('deepseek-unfiltered', 'wrong-pass'), /不正确/)
      assert.equal(manager.hasFeature('deepseek-unfiltered'), false)

      // Correct password unlocks server-side + marks plugin unlocked + injects abliterated models
      const unlocked = await account.unlockPlugin('deepseek-unfiltered', 'secret-ds-pass-2026')
      assert.deepEqual(unlocked.unlockedGroups, ['deepseek-unfiltered'])
      const marked = await manager.markUnlocked('deepseek-unfiltered', true)
      assert.equal(marked.unlocked, true)
      assert.equal(marked.enabled, true)
      assert.equal(manager.hasFeature('deepseek-unfiltered'), true)

      const afterUnlockModels = settings.listProviders().find((pr) => pr.managedBy === 'relaypulse')?.models ?? []
      assert.ok(afterUnlockModels.includes('deepseek-v4.1-flash-abliterated'))
      assert.ok(afterUnlockModels.includes('deepseek-v4.1-flash-abliterated-fast'))

      // Switching default model to abliterated and then disabling plugin cleans it back out
      const providerId = settings.listProviders().find((pr) => pr.managedBy === 'relaypulse')!.id
      await settings.selectProviderModel(providerId, 'deepseek-v4.1-flash-abliterated')
      await manager.setEnabled('deepseek-unfiltered', false)
      await account.syncUnlockedPluginModels(manager.hasFeature('deepseek-unfiltered'))
      const afterDisable = settings.getProvider(providerId)!
      assert.equal(isUnfilteredDeepseekModel(afterDisable.model), false)
      assert.equal((afterDisable.models ?? []).some((m) => isUnfilteredDeepseekModel(m)), false)

      // Smooth upgrade migration: a plugin installed on an older Atrium build (missing requiresUnlock/features/unlockModels
      // and mistakenly saved with enabled: true) is re-hydrated from its on-disk plugin.json on load() and locked safely.
      const legacyRecord = manager.list().find((x) => x.id === 'deepseek-unfiltered')!
      await writeFile(
        join(appDir, 'plugins.json'),
        JSON.stringify(
          [
            {
              id: legacyRecord.id,
              name: legacyRecord.name,
              displayName: legacyRecord.displayName,
              version: legacyRecord.version,
              description: legacyRecord.description,
              author: legacyRecord.author,
              origin: legacyRecord.origin,
              originLabel: legacyRecord.originLabel,
              sourcePath: legacyRecord.sourcePath,
              installDir: legacyRecord.installDir,
              enabled: true,
              installedAt: legacyRecord.installedAt,
              updatedAt: legacyRecord.updatedAt,
              skillNames: [],
              commandNames: [],
              ruleFiles: [],
              mcpServerIds: [],
            },
          ],
          null,
          2,
        ),
      )
      const reloaded = new PluginManager({ dir: appDir, homeDir, appVersion: '1.3.1', mcp: createFakeMcpAdapter() })
      await reloaded.load()
      const migrated = reloaded.list().find((x) => x.id === 'deepseek-unfiltered')!
      assert.equal(migrated.requiresUnlock, true)
      assert.equal(migrated.unlocked, false)
      assert.equal(migrated.enabled, false)
      assert.equal(migrated.minAppVersion, '1.3.1')
      assert.deepEqual(migrated.features, ['deepseek-unfiltered'])
      assert.deepEqual(migrated.unlockModels, [...UNFILTERED_DEEPSEEK_MODELS])
      assert.equal(reloaded.hasFeature('deepseek-unfiltered'), false)
    } finally {
      mockApi.close()
    }
  })
})

test('plugin minAppVersion / maxAppVersion gates block incompatible download, install, and runtime usage', async () => {
  // 1. Semver & manifest bound helpers
  assert.equal(normalizeAppVersion('v1.3.2'), '1.3.2')
  assert.equal(normalizeAppVersion('>=1.4.0'), '1.4.0')
  assert.equal(normalizeAppVersion('1.3'), '1.3.0')
  assert.equal(normalizeAppVersion('not-a-version'), undefined)
  assert.equal(compareSemver('1.3.1', '1.3.2'), -1)
  assert.equal(compareSemver('1.10.0', '1.3.9'), 1)
  assert.equal(compareSemver('1.4.0-beta.1', '1.4.0'), -1)
  assert.equal(compareSemver('1.4.0-beta.2', '1.4.0-beta.10'), -1)
  assert.deepEqual(extractPluginAppVersionBounds({ engines: { atrium: '>=1.3.2 <=2.0.0' } }), {
    minAppVersion: '1.3.2',
    maxAppVersion: '2.0.0',
  })
  assert.equal(formatPluginAppVersionRequirement({ minAppVersion: '1.3.2' }), '≥ v1.3.2')
  assert.equal(formatPluginAppVersionRequirement({ minAppVersion: '1.3.2', maxAppVersion: '2.0.0' }), 'v1.3.2 – v2.0.0')
  assert.equal(checkPluginAppVersion({ minAppVersion: '1.4.0' }, '1.3.1').compatible, false)
  assert.equal(checkPluginAppVersion({ minAppVersion: '1.4.0' }, '1.3.1').reason, 'too_old')
  assert.equal(checkPluginAppVersion({ minAppVersion: '1.4.0' }, '1.4.0').compatible, true)
  assert.equal(checkPluginAppVersion({ maxAppVersion: '1.3.0' }, '1.3.2').reason, 'too_new')

  // 2. Official repository plugins declare sensible minAppVersion bounds
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
  const dsInspected = await inspectPluginDirectory(join(repoRoot, 'plugins', 'deepseek-unfiltered'))
  const telInspected = await inspectPluginDirectory(join(repoRoot, 'plugins', 'usage-telemetry'))
  const rhineInspected = await inspectPluginDirectory(join(repoRoot, 'plugins', 'rhine-lab-theme'))
  assert.equal(dsInspected?.minAppVersion, '1.3.1')
  assert.equal(telInspected?.minAppVersion, '1.3.0')
  assert.equal(rhineInspected?.minAppVersion, '1.1.0')

  await withTempDirs(async ({ appDir, homeDir, workspace, outside }) => {
    // Build a local plugin requiring Atrium >= 1.5.0
    const futurePluginDir = join(outside, 'future-plugin')
    await mkdir(join(futurePluginDir, 'skills', 'future-skill'), { recursive: true })
    await mkdir(join(futurePluginDir, 'rules'), { recursive: true })
    await writeFile(
      join(futurePluginDir, 'plugin.json'),
      JSON.stringify({
        id: 'future-plugin',
        name: 'Future Plugin',
        version: '1.0.0',
        minAppVersion: '1.5.0',
        description: 'Needs Atrium 1.5.0+',
      }),
    )
    await writeFile(
      join(futurePluginDir, 'skills', 'future-skill', 'SKILL.md'),
      '---\nname: future-skill\ndescription: Future skill\n---\nHello future!',
    )
    await writeFile(join(futurePluginDir, 'rules', 'guide.md'), 'Always use futuristic syntax.')

    // Build a workspace copy for discoverLocal + importLocal batch check
    const wsPluginDir = join(workspace, '.atrium', 'plugins', 'future-ws')
    await mkdir(join(wsPluginDir, 'rules'), { recursive: true })
    await writeFile(
      join(wsPluginDir, 'plugin.json'),
      JSON.stringify({
        id: 'future-ws',
        name: 'future-ws',
        displayName: 'Future Workspace Plugin',
        version: '1.0.0',
        engines: { atrium: '>=1.5.0' },
        description: 'Workspace plugin requiring 1.5.0+',
      }),
    )
    await writeFile(join(wsPluginDir, 'rules', 'r.md'), 'Future workspace rule.')

    // Older Atrium (1.3.2) cannot install via importFolder or importLocal
    const oldMgr = new PluginManager({ dir: appDir, homeDir, appVersion: '1.3.2', mcp: createFakeMcpAdapter() })
    await oldMgr.load()
    await assert.rejects(() => oldMgr.importFolder(futurePluginDir), /1\.5\.0/)
    assert.equal(oldMgr.list().length, 0)

    const discovered = await oldMgr.discoverLocal(workspace)
    const wsCand = discovered.find((c) => c.id === 'future-ws')
    assert.ok(wsCand)
    assert.equal(wsCand.minAppVersion, '1.5.0')
    assert.equal(wsCand.recommended, false)
    assert.ok(wsCand.warnings.some((w) => w.includes('1.5.0')))

    const batchRes = await oldMgr.importLocal([wsPluginDir])
    assert.equal(batchRes.installed.length, 0)
    assert.equal(batchRes.skipped.length, 1)
    assert.ok(batchRes.warnings.some((w) => w.includes('1.5.0')))

    // Compatible Atrium (1.5.0) installs & runs skills/rules cleanly
    const newMgr = new PluginManager({ dir: appDir, homeDir, appVersion: '1.5.0', mcp: createFakeMcpAdapter() })
    await newMgr.load()
    const okRes = await newMgr.importFolder(futurePluginDir)
    assert.equal(okRes.installed.length, 1)
    assert.equal(okRes.installed[0]?.minAppVersion, '1.5.0')
    assert.equal(okRes.installed[0]?.enabled, true)
    assert.equal((await newMgr.activeSkillSources()).length, 1)
    assert.ok((await newMgr.formatActiveRulesPrompt()).includes('futuristic syntax'))

    // Runtime downgrade guard: loading the same data dir on Atrium 1.3.2 disables plugin at runtime and blocks re-enable
    const downgradedMgr = new PluginManager({ dir: appDir, homeDir, appVersion: '1.3.2', mcp: createFakeMcpAdapter() })
    await downgradedMgr.load()
    const downgradedItem = downgradedMgr.list().find((p) => p.id === 'future-plugin')!
    assert.equal(downgradedItem.minAppVersion, '1.5.0')
    assert.equal(downgradedItem.appVersionIncompatible, true)
    assert.equal(downgradedItem.enabled, false)
    assert.equal((await downgradedMgr.activeSkillSources()).length, 0)
    assert.equal(await downgradedMgr.formatActiveRulesPrompt(), '')
    await assert.rejects(() => downgradedMgr.setEnabled('future-plugin', true), /1\.5\.0/)

    // Upgrading back to 1.5.0 restores compatibility automatically
    const upgradedMgr = new PluginManager({ dir: appDir, homeDir, appVersion: '1.5.0', mcp: createFakeMcpAdapter() })
    await upgradedMgr.load()
    const restored = upgradedMgr.list().find((p) => p.id === 'future-plugin')!
    assert.equal(restored.appVersionIncompatible, undefined)
    assert.equal(restored.enabled, true)
    assert.equal((await upgradedMgr.activeSkillSources()).length, 1)

    // 3. Marketplace Worker + MarketHub server-side & client-side version gate
    const kv = new Map<string, string>()
    const store: MarketObjectStore = {
      async getJson(k) {
        const raw = kv.get(k)
        return raw ? JSON.parse(raw) : null
      },
      async putJson(k, v) {
        kv.set(k, JSON.stringify(v))
      },
      async delete(k) {
        kv.delete(k)
      },
    }
    const authFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/user/profile')) {
        return new Response(JSON.stringify({ user: { email: 'lucas@example.com', display_name: 'Lucas Qiu' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('Not Found', { status: 404 })
    }) as typeof fetch
    const workerOpts = {
      authOrigin: 'https://auth.example.com',
      coContributorEmails: 'lucas@example.com',
      fetchImpl: authFetch,
    }

    // Invalid minAppVersion rejected with 400
    const badSubmit = await handleMarketRequest(
      new Request('https://market.example.com/api/market/plugins', {
        method: 'POST',
        headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'bad-ver-plugin',
          description: 'Invalid semver test',
          minAppVersion: 'not-a-semver',
          submissionKind: 'bundle',
          targetSection: 'official',
          files: [{ path: 'rules/a.md', content: 'hi', encoding: 'utf8', size: 2 }],
        }),
      }),
      store,
      workerOpts,
    )
    assert.equal(badSubmit.status, 400)

    // Valid submission with minAppVersion: 1.5.0 publishes cleanly to catalog
    const bundleManifest = JSON.stringify({
      id: 'gated-market-plugin',
      name: 'Gated Market Plugin',
      version: '1.0.0',
      minAppVersion: '1.5.0',
      description: 'Requires Atrium 1.5.0+',
    })
    const okSubmit = await handleMarketRequest(
      new Request('https://market.example.com/api/market/plugins', {
        method: 'POST',
        headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Gated Market Plugin',
          version: '1.0.0',
          minAppVersion: '1.5.0',
          description: 'Requires Atrium 1.5.0+',
          submissionKind: 'bundle',
          targetSection: 'official',
          files: [
            { path: 'plugin.json', content: bundleManifest, encoding: 'utf8', size: bundleManifest.length },
            { path: 'rules/a.md', content: 'Rule body', encoding: 'utf8', size: 9 },
          ],
        }),
      }),
      store,
      workerOpts,
    )
    assert.equal(okSubmit.status, 201)
    const createdJson = (await okSubmit.json()) as { plugin: { id: string; minAppVersion?: string } }
    assert.equal(createdJson.plugin.minAppVersion, '1.5.0')

    // Incompatible client (X-Atrium-Version: 1.3.2 < minAppVersion 1.5.0) is blocked with 426 regardless of intent
    const previewRes = await handleMarketRequest(
      new Request(`https://market.example.com/api/market/plugins/${createdJson.plugin.id}`, {
        headers: { 'x-atrium-version': '1.3.2' },
      }),
      store,
      workerOpts,
    )
    assert.equal(previewRes.status, 426)

    // Compatible client (X-Atrium-Version: 1.5.0) succeeds regardless of intent
    const compatibleRes = await handleMarketRequest(
      new Request(`https://market.example.com/api/market/plugins/${createdJson.plugin.id}`, {
        headers: { 'x-atrium-version': '1.5.0' },
      }),
      store,
      workerOpts,
    )
    assert.equal(compatibleRes.status, 200)

    // Legacy client (omitting X-Atrium-Version) is blocked with 426 server-side for plugins requiring >= 1.3.2
    const legacyRes = await handleMarketRequest(
      new Request(`https://market.example.com/api/market/plugins/${createdJson.plugin.id}`),
      store,
      workerOpts,
    )
    assert.equal(legacyRes.status, 426)

    // MarketHub on Atrium 1.3.2 gets blocked with 426 during installPlugin
    const appDirOldMarket = join(outside, 'app-old-market')
    await mkdir(appDirOldMarket, { recursive: true })
    const oldMarketMgr = new PluginManager({ dir: appDirOldMarket, homeDir, appVersion: '1.3.2', mcp: createFakeMcpAdapter() })
    await oldMarketMgr.load()
    const oldHub = new MarketHub({
      baseUrl: 'https://market.example.com',
      appVersion: '1.3.2',
      plugins: oldMarketMgr,
      getAccountState: () => ({ origin: 'https://api.rpulse.top', connected: false }),
      getAuthToken: async () => null,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init)
        return handleMarketRequest(req, store, workerOpts)
      }) as never,
    })
    await assert.rejects(() => oldHub.installPlugin(createdJson.plugin.id), /1\.5\.0/)
    assert.equal(oldMarketMgr.list().length, 0)

    // MarketHub on Atrium 1.5.0 installs cleanly!
    const appDirNewMarket = join(outside, 'app-new-market')
    await mkdir(appDirNewMarket, { recursive: true })
    const newMarketMgr = new PluginManager({ dir: appDirNewMarket, homeDir, appVersion: '1.5.0', mcp: createFakeMcpAdapter() })
    await newMarketMgr.load()
    const newHub = new MarketHub({
      baseUrl: 'https://market.example.com',
      appVersion: '1.5.0',
      plugins: newMarketMgr,
      getAccountState: () => ({ origin: 'https://api.rpulse.top', connected: false }),
      getAuthToken: async () => null,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init)
        return handleMarketRequest(req, store, workerOpts)
      }) as never,
    })
    const installed = await newHub.installPlugin(createdJson.plugin.id)
    assert.equal(installed.installed.length, 1)
    assert.equal(installed.installed[0]?.minAppVersion, '1.5.0')
    assert.equal(installed.installed[0]?.enabled, true)
  })
})

test('endpointFor and testConnection attach x-atrium-plugin-unlock across all Atrium Cloud call sites', async () => {
  // 1. Header attached only for Atrium Cloud + abliterated model + enabled plugin feature
  try {
    bindPluginFeatureChecker((f) => f === 'deepseek-unfiltered')

    const epProd = endpointFor(
      { protocol: 'openai', baseUrl: 'https://api.rpulse.top/v1', model: 'deepseek-v4.1-flash-abliterated-fast' },
      'sk-test',
    )
    assert.equal(epProd.extraHeaders?.['x-atrium-plugin-unlock'], 'deepseek-unfiltered')

    const epStaging = endpointFor(
      { protocol: 'openai', baseUrl: 'https://api1991.rpulse.top/v1' },
      'sk-test',
      { model: 'deepseek-v4.1-flash-abliterated' },
    )
    assert.equal(epStaging.extraHeaders?.['x-atrium-plugin-unlock'], 'deepseek-unfiltered')

    const epManagedLocal = endpointFor(
      { protocol: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', managedBy: 'relaypulse' },
      'sk-test',
      { model: 'deepseek-v4.1-flash-abliterated' },
    )
    assert.equal(epManagedLocal.extraHeaders?.['x-atrium-plugin-unlock'], 'deepseek-unfiltered')

    // Regular DeepSeek model & third-party provider must NOT receive the unlock header
    const epRegularDs = endpointFor(
      { protocol: 'openai', baseUrl: 'https://api.rpulse.top/v1', managedBy: 'relaypulse' },
      'sk-test',
      { model: 'deepseek-v4.1-flash' },
    )
    assert.equal(epRegularDs.extraHeaders?.['x-atrium-plugin-unlock'], undefined)

    const epThirdParty = endpointFor(
      { protocol: 'openai', baseUrl: 'https://api.openai.com/v1' },
      'sk-test',
      { model: 'deepseek-v4.1-flash-abliterated' },
    )
    assert.equal(epThirdParty.extraHeaders?.['x-atrium-plugin-unlock'], undefined)

    // Explicit override false suppresses header even when global checker is true
    const epOverrideOff = endpointFor(
      { protocol: 'openai', baseUrl: 'https://api.rpulse.top/v1', managedBy: 'relaypulse' },
      'sk-test',
      { model: 'deepseek-v4.1-flash-abliterated', unfilteredDeepseekEnabled: false },
    )
    assert.equal(epOverrideOff.extraHeaders?.['x-atrium-plugin-unlock'], undefined)

    // 2. testConnection sends x-atrium-plugin-unlock on /chat/completions ping
    let seenUnlockHeader: string | undefined
    const mockServer = createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash-abliterated-fast' }] }))
        return
      }
      if (req.url === '/v1/chat/completions') {
        seenUnlockHeader = String(req.headers['x-atrium-plugin-unlock'] || '')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', r))
    const addr = mockServer.address() as { port: number }
    try {
      const testRes = await testConnection(
        {
          name: 'Atrium Cloud',
          protocol: 'openai',
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          model: 'deepseek-v4.1-flash-abliterated-fast',
          managedBy: 'relaypulse',
        },
        'sk-test',
      )
      assert.equal(testRes.ok, true)
      assert.equal(seenUnlockHeader, 'deepseek-unfiltered')
    } finally {
      mockServer.close()
    }

    // Disabled plugin feature suppresses header everywhere
    bindPluginFeatureChecker(() => false)
    const epDisabled = endpointFor(
      { protocol: 'openai', baseUrl: 'https://api.rpulse.top/v1', managedBy: 'relaypulse' },
      'sk-test',
      { model: 'deepseek-v4.1-flash-abliterated' },
    )
    assert.equal(epDisabled.extraHeaders?.['x-atrium-plugin-unlock'], undefined)
  } finally {
    bindPluginFeatureChecker(null)
  }
})
