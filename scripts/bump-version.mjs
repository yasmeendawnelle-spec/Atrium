#!/usr/bin/env node
// Atomic version check & bump tool across Atrium root app, CLI package, VS Code extension, CLI_VERSION, and official plugins.
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
const CLI_VERSION_RE = /(export const CLI_VERSION = process\.env\.ATRIUM_CLI_VERSION \|\| )(['"])([^'"]+)\2/

const defaultRootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function parseSemver(raw) {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().replace(/^v/i, '')
  const match = SEMVER_RE.exec(clean)
  if (!match) return null
  return {
    version: clean,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.') : [],
  }
}

export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return String(a).localeCompare(String(b))
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0
  if (pa.pre.length === 0) return 1
  if (pb.pre.length === 0) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i += 1) {
    const ia = pa.pre[i]
    const ib = pb.pre[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    const na = /^\d+$/.test(ia)
    const nb = /^\d+$/.test(ib)
    if (na && nb) {
      const diff = Number(ia) - Number(ib)
      if (diff !== 0) return diff < 0 ? -1 : 1
    } else if (na !== nb) {
      return na ? -1 : 1
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1
    }
  }
  return 0
}

function versionFilePaths(rootDir) {
  return {
    rootPkg: join(rootDir, 'package.json'),
    cliPkg: join(rootDir, 'packages', 'cli', 'package.json'),
    vscodePkg: join(rootDir, 'extensions', 'vscode-atrium', 'package.json'),
    cliIndex: join(rootDir, 'src', 'cli', 'index.ts'),
  }
}

async function readVersionLocations(rootDir) {
  const paths = versionFilePaths(rootDir)
  const [rootRaw, cliRaw, vscodeRaw, indexRaw] = await Promise.all([
    readFile(paths.rootPkg, 'utf8'),
    readFile(paths.cliPkg, 'utf8'),
    readFile(paths.vscodePkg, 'utf8'),
    readFile(paths.cliIndex, 'utf8'),
  ])
  const rootPkg = JSON.parse(rootRaw)
  const cliPkg = JSON.parse(cliRaw)
  const vscodePkg = JSON.parse(vscodeRaw)
  const cliMatch = CLI_VERSION_RE.exec(indexRaw)
  const cliVersion = cliMatch?.[3] ?? null

  return {
    paths,
    raw: { rootRaw, cliRaw, vscodeRaw, indexRaw },
    parsed: { rootPkg, cliPkg, vscodePkg },
    locations: [
      { file: 'package.json', version: typeof rootPkg.version === 'string' ? rootPkg.version : null },
      { file: 'packages/cli/package.json', version: typeof cliPkg.version === 'string' ? cliPkg.version : null },
      { file: 'extensions/vscode-atrium/package.json', version: typeof vscodePkg.version === 'string' ? vscodePkg.version : null },
      { file: 'src/cli/index.ts (CLI_VERSION)', version: cliVersion },
    ],
  }
}

export async function checkVersions(rootDir = defaultRootDir, opts = {}) {
  const errors = []
  const state = await readVersionLocations(rootDir)
  for (const loc of state.locations) {
    if (!loc.version) {
      errors.push(`Missing version in ${loc.file}`)
    } else if (!parseSemver(loc.version)) {
      errors.push(`Invalid semver "${loc.version}" in ${loc.file}`)
    }
  }

  const uniqueVersions = new Set(state.locations.map((l) => l.version).filter(Boolean))
  if (uniqueVersions.size !== 1) {
    errors.push(
      `Version mismatch across release files: ${state.locations.map((l) => `${l.file}=${l.version ?? '<missing>'}`).join(', ')}`,
    )
  }

  const alignedVersion = uniqueVersions.size === 1 ? [...uniqueVersions][0] : null

  if (opts.expectedTag) {
    const parsedTag = parseSemver(opts.expectedTag)
    if (!parsedTag) {
      errors.push(`Invalid expected tag/version "${opts.expectedTag}"`)
    } else if (alignedVersion && parsedTag.version !== alignedVersion) {
      errors.push(`Tag "${opts.expectedTag}" (${parsedTag.version}) does not match repo version (${alignedVersion})`)
    }
  }

  // Verify official repository plugins do not declare a minAppVersion higher than the repo's app version.
  const pluginChecks = []
  const pluginsDir = join(rootDir, 'plugins')
  let pluginEntries = []
  try {
    pluginEntries = await readdir(pluginsDir, { withFileTypes: true })
  } catch {
    pluginEntries = []
  }

  for (const entry of pluginEntries) {
    if (!entry.isDirectory()) continue
    const manifestPath = join(pluginsDir, entry.name, 'plugin.json')
    let manifestRaw
    try {
      manifestRaw = await readFile(manifestPath, 'utf8')
    } catch {
      continue
    }
    let manifest
    try {
      manifest = JSON.parse(manifestRaw)
    } catch (err) {
      errors.push(`Invalid JSON in plugins/${entry.name}/plugin.json: ${err instanceof Error ? err.message : String(err)}`)
      continue
    }
    const minVer = typeof manifest.minAppVersion === 'string' ? manifest.minAppVersion.trim() : undefined
    const maxVer = typeof manifest.maxAppVersion === 'string' ? manifest.maxAppVersion.trim() : undefined
    pluginChecks.push({ id: manifest.id || entry.name, minAppVersion: minVer ?? null, maxAppVersion: maxVer ?? null })

    if (minVer) {
      if (!parseSemver(minVer)) {
        errors.push(`Invalid minAppVersion "${minVer}" in plugins/${entry.name}/plugin.json`)
      } else if (alignedVersion && compareSemver(minVer, alignedVersion) > 0) {
        errors.push(
          `Official plugin plugins/${entry.name}/plugin.json requires minAppVersion ${minVer}, which is newer than repo version ${alignedVersion}`,
        )
      }
    }
    if (maxVer) {
      if (!parseSemver(maxVer)) {
        errors.push(`Invalid maxAppVersion "${maxVer}" in plugins/${entry.name}/plugin.json`)
      } else if (minVer && parseSemver(minVer) && compareSemver(minVer, maxVer) > 0) {
        errors.push(
          `Official plugin plugins/${entry.name}/plugin.json has minAppVersion (${minVer}) > maxAppVersion (${maxVer})`,
        )
      }
    }
  }

  return {
    ok: errors.length === 0,
    version: alignedVersion,
    locations: state.locations,
    pluginChecks,
    errors,
  }
}

export async function bumpVersions(rootDir = defaultRootDir, rawNewVersion, opts = {}) {
  const parsed = parseSemver(rawNewVersion)
  if (!parsed) {
    throw new Error(`Invalid target semver "${rawNewVersion}". Expected X.Y.Z (optional prerelease).`)
  }
  const nextVersion = parsed.version
  const state = await readVersionLocations(rootDir)
  if (!CLI_VERSION_RE.test(state.raw.indexRaw)) {
    throw new Error('Could not locate CLI_VERSION constant in src/cli/index.ts')
  }

  const nextRootPkg = { ...state.parsed.rootPkg, version: nextVersion }
  const nextCliPkg = { ...state.parsed.cliPkg, version: nextVersion }
  const nextVscodePkg = { ...state.parsed.vscodePkg, version: nextVersion }
  const nextIndexSrc = state.raw.indexRaw
    .replace(/\r\n/g, '\n')
    .replace(CLI_VERSION_RE, `$1$2${nextVersion}$2`)

  const writes = [
    { file: 'package.json', path: state.paths.rootPkg, content: `${JSON.stringify(nextRootPkg, null, 2)}\n` },
    { file: 'packages/cli/package.json', path: state.paths.cliPkg, content: `${JSON.stringify(nextCliPkg, null, 2)}\n` },
    { file: 'extensions/vscode-atrium/package.json', path: state.paths.vscodePkg, content: `${JSON.stringify(nextVscodePkg, null, 2)}\n` },
    { file: 'src/cli/index.ts', path: state.paths.cliIndex, content: nextIndexSrc },
  ]

  if (!opts.dryRun) {
    await Promise.all(writes.map((w) => writeFile(w.path, w.content, 'utf8')))
  }

  return {
    ok: true,
    version: nextVersion,
    dryRun: Boolean(opts.dryRun),
    updatedFiles: writes.map((w) => w.file),
  }
}

function parseCliArgs(argv) {
  let check = false
  let dryRun = false
  let expectedTag
  let rootDir = defaultRootDir
  let targetVersion
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') {
      check = true
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--tag' || arg === '--expect') {
      expectedTag = argv[++i]
    } else if (arg.startsWith('--tag=')) {
      expectedTag = arg.slice('--tag='.length)
    } else if (arg.startsWith('--expect=')) {
      expectedTag = arg.slice('--expect='.length)
    } else if (arg === '--root') {
      rootDir = resolve(argv[++i])
    } else if (arg.startsWith('--root=')) {
      rootDir = resolve(arg.slice('--root='.length))
    } else if (arg === '-h' || arg === '--help') {
      return { help: true }
    } else if (!arg.startsWith('-') && !targetVersion) {
      targetVersion = arg
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return { help: false, check, dryRun, expectedTag, rootDir, targetVersion }
}

const isDirect = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirect) {
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    if (opts.help || (!opts.check && !opts.targetVersion)) {
      console.log(`Usage:
  node scripts/bump-version.mjs --check [--tag <vX.Y.Z>] [--root <dir>]
  node scripts/bump-version.mjs <new-version> [--dry-run] [--root <dir>]`)
      process.exit(opts.help ? 0 : 2)
    }

    if (opts.check) {
      const res = await checkVersions(opts.rootDir, { expectedTag: opts.expectedTag })
      if (!res.ok) {
        for (const err of res.errors) console.error(`[bump-version] ERROR: ${err}`)
        process.exit(1)
      }
      console.log(
        `[bump-version] OK: v${res.version} aligned across ${res.locations.length} release files and ${res.pluginChecks.length} official plugin(s).`,
      )
      process.exit(0)
    }

    const bumped = await bumpVersions(opts.rootDir, opts.targetVersion, { dryRun: opts.dryRun })
    console.log(
      `[bump-version] ${bumped.dryRun ? 'Dry-run:' : 'Updated'} version -> v${bumped.version} (${bumped.updatedFiles.join(', ')})`,
    )
    if (!bumped.dryRun) {
      const verify = await checkVersions(opts.rootDir, { expectedTag: bumped.version })
      if (!verify.ok) {
        for (const err of verify.errors) console.error(`[bump-version] ERROR: ${err}`)
        process.exit(1)
      }
    }
  } catch (err) {
    console.error(`[bump-version] Failed: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
