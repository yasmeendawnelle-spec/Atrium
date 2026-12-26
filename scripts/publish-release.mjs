import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readSync, closeSync, rmSync, statSync } from 'node:fs'
import { readFile, writeFile, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { bumpVersions } from './bump-version.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const DEFAULT_WRANGLER_TOML = join(ROOT, 'deploy', 'updates-worker', 'wrangler.toml')
const DEFAULT_FEED_ORIGIN = 'https://updates.rpulse.top'
const DEFAULT_CHANNEL_PREFIX = 'win'
const CHUNK_SIZE = 16 * 1024 * 1024 // 16 MiB per KV value (well under Cloudflare 25 MiB KV limit)

function parseArgs(argv) {
  const opts = {
    bump: 'patch',
    setVersion: undefined,
    notes: undefined,
    notesFile: undefined,
    outDir: process.env.ATRIUM_RELEASE_OUT_DIR || 'dist-next',
    wranglerBin: process.env.WRANGLER_BIN || undefined,
    wranglerConfig: process.env.WRANGLER_CONFIG || DEFAULT_WRANGLER_TOML,
    feedOrigin: process.env.ATRIUM_UPDATES_ORIGIN || DEFAULT_FEED_ORIGIN,
    channel: process.env.ATRIUM_RELEASE_CHANNEL || DEFAULT_CHANNEL_PREFIX,
    skipBuild: false,
    skipTests: false,
    keepReleases: 1,
    keepBlockmaps: 5,
    dryRun: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--bump' && argv[i + 1]) {
      opts.bump = argv[++i]
    } else if (arg === '--set-version' && argv[i + 1]) {
      opts.setVersion = argv[++i]
    } else if (arg === '--notes' && argv[i + 1]) {
      opts.notes = argv[++i]
    } else if (arg === '--notes-file' && argv[i + 1]) {
      opts.notesFile = argv[++i]
    } else if (arg === '--out-dir' && argv[i + 1]) {
      opts.outDir = argv[++i]
    } else if (arg === '--wrangler' && argv[i + 1]) {
      opts.wranglerBin = argv[++i]
    } else if (arg === '--wrangler-config' && argv[i + 1]) {
      opts.wranglerConfig = resolve(process.cwd(), argv[++i])
    } else if (arg === '--feed-origin' && argv[i + 1]) {
      opts.feedOrigin = argv[++i].replace(/\/+$/, '')
    } else if (arg === '--channel' && argv[i + 1]) {
      opts.channel = argv[++i]
    } else if (arg === '--keep' && argv[i + 1]) {
      opts.keepReleases = Math.max(1, Number.parseInt(argv[++i], 10) || 1)
    } else if (arg === '--skip-build') {
      opts.skipBuild = true
    } else if (arg === '--skip-tests') {
      opts.skipTests = true
    } else if (arg === '--dry-run') {
      opts.dryRun = true
    }
  }
  if (opts.setVersion) opts.bump = 'none'
  if (opts.skipBuild && !opts.setVersion && argv.indexOf('--bump') === -1) {
    opts.bump = 'none'
  }
  return opts
}

function bumpSemver(version, mode) {
  const m = /^(\d+)\.(\d+)\.(\d+)(.*)?$/.exec(version.trim())
  if (!m) throw new Error(`Invalid package.json version: ${version}`)
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  if (mode === 'major') return `${major + 1}.0.0`
  if (mode === 'minor') return `${major}.${minor + 1}.0`
  if (mode === 'patch') return `${major}.${minor}.${patch + 1}`
  if (mode === 'none') return version
  throw new Error(`Unsupported --bump mode "${mode}" (expected patch | minor | major | none)`)
}

export function resolveWranglerCommand({
  wranglerBin = process.env.WRANGLER_BIN,
  rootDir = ROOT,
  cwd = process.cwd(),
  platform = process.platform,
} = {}) {
  const binName = platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
  if (wranglerBin && wranglerBin.trim()) {
    const explicit = resolve(cwd, wranglerBin.trim())
    if (!existsSync(explicit)) {
      throw new Error(`Configured Wrangler binary does not exist: ${explicit}`)
    }
    return { cmd: explicit, prefixArgs: [] }
  }
  const candidates = [
    join(cwd, 'node_modules', '.bin', binName),
    join(rootDir, 'node_modules', '.bin', binName),
    join(rootDir, 'deploy', 'updates-worker', 'node_modules', '.bin', binName),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { cmd: candidate, prefixArgs: [] }
    }
  }
  return { cmd: binName, prefixArgs: [] }
}

function resolveElectronBuilderCommand(rootDir = ROOT, platform = process.platform) {
  const binName = platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder'
  const local = join(rootDir, 'node_modules', '.bin', binName)
  if (!existsSync(local)) {
    throw new Error(`Local electron-builder binary not found at ${local}. Run "npm ci" first.`)
  }
  return local
}

function runProcess(cmd, args, { cwd = ROOT, capture = false, quiet = false } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)
    const child = spawn(cmd, args, {
      cwd,
      shell: useShell,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : quiet ? 'ignore' : 'inherit',
      env: process.env,
    })
    let stdout = ''
    let stderr = ''
    if (capture) {
      child.stdout?.on('data', (chunk) => {
        stdout += String(chunk)
      })
      child.stderr?.on('data', (chunk) => {
        stderr += String(chunk)
      })
    }
    child.on('error', rejectPromise)
    child.on('exit', (code) => {
      if (code === 0) {
        resolvePromise({ stdout, stderr })
      } else {
        const msg = capture ? `${stderr}\n${stdout}`.trim() : `exit code ${code}`
        rejectPromise(new Error(`${cmd} ${args.join(' ')} failed: ${msg}`))
      }
    })
  })
}

async function runNpm(scriptArgs) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  await runProcess(npmCmd, scriptArgs, { cwd: ROOT })
}

export function injectReleaseNotesIntoLatestYml(ymlText, notesText) {
  const cleanLines = ymlText.replace(/\r\n/g, '\n').split('\n')
  const out = []
  let skippingNotes = false
  for (const line of cleanLines) {
    if (/^releaseNotes\s*:/.test(line)) {
      skippingNotes = true
      continue
    }
    if (skippingNotes) {
      if (line === '' || /^\s+/.test(line)) {
        continue
      }
      skippingNotes = false
    }
    out.push(line)
  }
  while (out.length > 0 && out[out.length - 1] === '') {
    out.pop()
  }
  const normalizedNotes = (notesText || '').replace(/\r\n/g, '\n').trim()
  if (normalizedNotes) {
    out.push('releaseNotes: |')
    for (const nLine of normalizedNotes.split('\n')) {
      out.push(nLine ? `  ${nLine}` : '')
    }
  }
  return `${out.join('\n')}\n`
}

async function sha512Base64(filePath) {
  const buf = await readFile(filePath)
  return createHash('sha512').update(buf).digest('base64')
}

async function kvPutFile(wrangler, wranglerConfig, key, filePath, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      await runProcess(
        wrangler.cmd,
        [
          ...wrangler.prefixArgs,
          'kv',
          'key',
          'put',
          key,
          '--config',
          wranglerConfig,
          '--binding',
          'ATRIUM_RELEASES_KV',
          '--remote',
          '--path',
          filePath,
        ],
        { cwd: ROOT, capture: true },
      )
      return
    } catch (err) {
      if (attempt >= retries) throw err
      console.warn(`[publish]   retry ${attempt}/${retries - 1} for ${key} (${err.message.split('\n')[0]})`)
      await new Promise((r) => setTimeout(r, 1500 * attempt))
    }
  }
}

async function kvListKeys(wrangler, wranglerConfig, prefix) {
  const { stdout } = await runProcess(
    wrangler.cmd,
    [
      ...wrangler.prefixArgs,
      'kv',
      'key',
      'list',
      '--config',
      wranglerConfig,
      '--binding',
      'ATRIUM_RELEASES_KV',
      '--remote',
      '--prefix',
      prefix,
    ],
    { cwd: ROOT, capture: true },
  )
  return JSON.parse(stdout)
}

async function kvDeleteKey(wrangler, wranglerConfig, key) {
  await runProcess(
    wrangler.cmd,
    [
      ...wrangler.prefixArgs,
      'kv',
      'key',
      'delete',
      key,
      '--config',
      wranglerConfig,
      '--binding',
      'ATRIUM_RELEASES_KV',
      '--remote',
    ],
    { cwd: ROOT, capture: true },
  )
}

function defaultNotesFor(version) {
  return [
    `Atrium v${version}`,
    '- 自动更新检测与升级提醒弹窗（支持立即更新、稍后提醒、跳过此版本）',
    '- 优化体验与稳定性修复',
  ].join('\n')
}

async function uploadReleaseToKv(wrangler, wranglerConfig, channelPrefix, { version, outPath, notesText }) {
  const exeName = `Atrium-Setup-${version}.exe`
  const blockmapName = `${exeName}.blockmap`
  const exePath = join(outPath, exeName)
  const blockmapPath = join(outPath, blockmapName)
  const latestYmlPath = join(outPath, 'latest.yml')

  if (!existsSync(exePath)) throw new Error(`Missing installer binary: ${exePath}`)
  if (!existsSync(latestYmlPath)) throw new Error(`Missing latest.yml manifest: ${latestYmlPath}`)

  const rawLatestYml = await readFile(latestYmlPath, 'utf8')
  const updatedLatestYml = injectReleaseNotesIntoLatestYml(rawLatestYml, notesText)
  await writeFile(latestYmlPath, updatedLatestYml, 'utf8')

  const exeSize = statSync(exePath).size
  const exeSha512 = await sha512Base64(exePath)
  const chunkCount = Math.ceil(exeSize / CHUNK_SIZE)

  const scratch = await mkdtemp(join(tmpdir(), 'atrium-release-'))
  try {
    console.log(`[publish] Uploading ${exeName} (${(exeSize / 1048576).toFixed(1)} MB) in ${chunkCount} chunks...`)
    const fd = openSync(exePath, 'r')
    try {
      const buf = Buffer.allocUnsafe(CHUNK_SIZE)
      for (let i = 0; i < chunkCount; i += 1) {
        const offset = i * CHUNK_SIZE
        const bytesToRead = Math.min(CHUNK_SIZE, exeSize - offset)
        let readTotal = 0
        while (readTotal < bytesToRead) {
          const n = readSync(fd, buf, readTotal, bytesToRead - readTotal, offset + readTotal)
          if (n <= 0) break
          readTotal += n
        }
        const chunkFile = join(scratch, `chunk-${i}.bin`)
        await writeFile(chunkFile, buf.subarray(0, readTotal))
        await kvPutFile(wrangler, wranglerConfig, `chunk:${channelPrefix}:${exeName}:${i}`, chunkFile)
        rmSync(chunkFile, { force: true })
        console.log(`[publish]   chunk ${i + 1}/${chunkCount} uploaded`)
      }
    } finally {
      closeSync(fd)
    }

    const exeMetaFile = join(scratch, 'meta-exe.json')
    await writeFile(
      exeMetaFile,
      JSON.stringify({
        kind: 'chunked',
        contentType: 'application/octet-stream',
        size: exeSize,
        sha512: exeSha512,
        chunkSize: CHUNK_SIZE,
        chunkCount,
        version,
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    )
    await kvPutFile(wrangler, wranglerConfig, `meta:${channelPrefix}:${exeName}`, exeMetaFile)

    if (existsSync(blockmapPath)) {
      const bmSize = statSync(blockmapPath).size
      const bmSha = await sha512Base64(blockmapPath)
      await kvPutFile(wrangler, wranglerConfig, `blob:${channelPrefix}:${blockmapName}`, blockmapPath)
      const bmMetaFile = join(scratch, 'meta-blockmap.json')
      await writeFile(
        bmMetaFile,
        JSON.stringify({
          kind: 'inline',
          contentType: 'application/octet-stream',
          size: bmSize,
          sha512: bmSha,
          version,
          updatedAt: new Date().toISOString(),
        }),
        'utf8',
      )
      await kvPutFile(wrangler, wranglerConfig, `meta:${channelPrefix}:${blockmapName}`, bmMetaFile)
      console.log(`[publish] Uploaded ${blockmapName} (${(bmSize / 1024).toFixed(1)} KB)`)
    }

    // Atomic flip: write latest.yml last after all binary chunks + metadata are present.
    const ymlBuf = Buffer.from(updatedLatestYml, 'utf8')
    const ymlFile = join(scratch, 'latest.yml')
    await writeFile(ymlFile, ymlBuf)
    await kvPutFile(wrangler, wranglerConfig, `blob:${channelPrefix}:latest.yml`, ymlFile)

    const ymlMetaFile = join(scratch, 'meta-latest.json')
    await writeFile(
      ymlMetaFile,
      JSON.stringify({
        kind: 'inline',
        contentType: 'text/yaml; charset=utf-8',
        size: ymlBuf.byteLength,
        sha512: createHash('sha512').update(ymlBuf).digest('base64'),
        version,
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    )
    await kvPutFile(wrangler, wranglerConfig, `meta:${channelPrefix}:latest.yml`, ymlMetaFile)

    const indexFile = join(scratch, 'index.json')
    await writeFile(
      indexFile,
      JSON.stringify({
        latest: version,
        artifact: exeName,
        size: exeSize,
        sha512: exeSha512,
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    )
    await kvPutFile(wrangler, wranglerConfig, `index:${channelPrefix}`, indexFile)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function verifyLiveFeed(feedOrigin, channelPrefix, version, expectedExePath) {
  const ymlRes = await fetch(`${feedOrigin}/${channelPrefix}/latest.yml?t=${Date.now()}`, {
    headers: { 'Cache-Control': 'no-cache' },
  })
  if (!ymlRes.ok) {
    throw new Error(`Live verification failed: GET latest.yml returned ${ymlRes.status}`)
  }
  const ymlText = await ymlRes.text()
  if (!ymlText.includes(`version: ${version}`)) {
    throw new Error(`Live latest.yml did not reflect version ${version}:\n${ymlText}`)
  }

  const exeUrl = `${feedOrigin}/${channelPrefix}/Atrium-Setup-${version}.exe`
  const headRes = await fetch(exeUrl, { method: 'HEAD' })
  if (!headRes.ok) {
    throw new Error(`Live verification failed: HEAD ${exeUrl} returned ${headRes.status}`)
  }
  const remoteSize = Number(headRes.headers.get('content-length'))
  const localSize = statSync(expectedExePath).size
  if (remoteSize !== localSize) {
    throw new Error(`Content-Length mismatch: remote=${remoteSize} vs local=${localSize}`)
  }

  const rangeRes = await fetch(exeUrl, { headers: { Range: 'bytes=0-63' } })
  if (rangeRes.status !== 206) {
    throw new Error(`Expected 206 Partial Content for Range probe, got ${rangeRes.status}`)
  }
  const rangeBuf = Buffer.from(await rangeRes.arrayBuffer())
  if (rangeBuf.byteLength !== 64) {
    throw new Error(`Expected 64 bytes from Range probe, got ${rangeBuf.byteLength}`)
  }
  console.log(`[verify] Live feed verified at ${feedOrigin}/${channelPrefix}/latest.yml (v${version}, ${localSize} bytes, Range 206 OK)`)
}

async function pruneOldReleases(wrangler, wranglerConfig, channelPrefix, currentVersion, keepReleases, keepBlockmaps) {
  const metaEntries = await kvListKeys(wrangler, wranglerConfig, `meta:${channelPrefix}:Atrium-Setup-`)
  const exeRe = new RegExp(`^meta:${channelPrefix}:Atrium-Setup-(.+)\\.exe$`)
  const bmRe = new RegExp(`^meta:${channelPrefix}:Atrium-Setup-(.+)\\.exe\\.blockmap$`)
  const exeVersions = []
  const blockmapVersions = []
  for (const item of metaEntries) {
    const exeMatch = exeRe.exec(item.name)
    if (exeMatch) exeVersions.push(exeMatch[1])
    const bmMatch = bmRe.exec(item.name)
    if (bmMatch) blockmapVersions.push(bmMatch[1])
  }

  const compareSemverDesc = (a, b) => {
    const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0)
    const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0)
    for (let i = 0; i < 3; i += 1) {
      if ((pb[i] ?? 0) !== (pa[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0)
    }
    return 0
  }

  const sortedExes = [...new Set([currentVersion, ...exeVersions])].sort(compareSemverDesc)
  const obsoleteExes = sortedExes.slice(keepReleases).filter((v) => v !== currentVersion)
  for (const oldVer of obsoleteExes) {
    const oldExe = `Atrium-Setup-${oldVer}.exe`
    const chunkKeys = await kvListKeys(wrangler, wranglerConfig, `chunk:${channelPrefix}:${oldExe}:`)
    for (const k of chunkKeys) {
      await kvDeleteKey(wrangler, wranglerConfig, k.name)
    }
    await kvDeleteKey(wrangler, wranglerConfig, `meta:${channelPrefix}:${oldExe}`)
    console.log(`[prune] Removed superseded installer chunks for v${oldVer} (${chunkKeys.length} chunks)`)
  }

  const sortedBlockmaps = [...new Set([currentVersion, ...blockmapVersions])].sort(compareSemverDesc)
  const obsoleteBms = sortedBlockmaps.slice(keepBlockmaps).filter((v) => v !== currentVersion)
  for (const oldVer of obsoleteBms) {
    const oldBm = `Atrium-Setup-${oldVer}.exe.blockmap`
    await kvDeleteKey(wrangler, wranglerConfig, `blob:${channelPrefix}:${oldBm}`)
    await kvDeleteKey(wrangler, wranglerConfig, `meta:${channelPrefix}:${oldBm}`)
    console.log(`[prune] Removed old blockmap for v${oldVer}`)
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const pkgPath = join(ROOT, 'package.json')
  const pkgRaw = await readFile(pkgPath, 'utf8')
  const pkg = JSON.parse(pkgRaw)

  const targetVersion = opts.setVersion ?? bumpSemver(pkg.version, opts.bump)
  const versionChanged = targetVersion !== pkg.version
  if (versionChanged) {
    await bumpVersions(ROOT, targetVersion)
    console.log(`[publish] Bumped release versions -> ${targetVersion}`)
  } else {
    console.log(`[publish] Publishing current version ${targetVersion}`)
  }

  const outPath = resolve(process.cwd(), opts.outDir)
  mkdirSync(outPath, { recursive: true })

  if (!opts.skipBuild) {
    if (!opts.skipTests) {
      console.log('[publish] Running typecheck + unit tests...')
      await runNpm(['run', 'typecheck'])
      await runNpm(['test'])
    }
    console.log('[publish] Building bundle (electron-vite build)...')
    await runNpm(['run', 'build'])
    console.log(`[publish] Packaging NSIS installer into ${outPath}...`)
    const electronBuilderCmd = resolveElectronBuilderCommand(ROOT)
    await runProcess(
      electronBuilderCmd,
      ['--win', 'nsis', '--publish', 'never', `--config.directories.output=${outPath}`],
      { cwd: ROOT },
    )
  }

  let notesText = opts.notes
  if (!notesText && opts.notesFile) {
    notesText = await readFile(resolve(process.cwd(), opts.notesFile), 'utf8')
  }
  if (!notesText) {
    notesText = defaultNotesFor(targetVersion)
  }

  const exePath = join(outPath, `Atrium-Setup-${targetVersion}.exe`)
  if (opts.dryRun) {
    console.log(`[dry-run] Built ${exePath} cleanly (skipping Cloudflare KV upload).`)
    return
  }

  const wrangler = resolveWranglerCommand({ wranglerBin: opts.wranglerBin, rootDir: ROOT, cwd: process.cwd() })
  await uploadReleaseToKv(wrangler, opts.wranglerConfig, opts.channel, { version: targetVersion, outPath, notesText })
  await verifyLiveFeed(opts.feedOrigin, opts.channel, targetVersion, exePath)
  await pruneOldReleases(wrangler, opts.wranglerConfig, opts.channel, targetVersion, opts.keepReleases, opts.keepBlockmaps)
  console.log(`[publish] Atrium v${targetVersion} is now live at ${opts.feedOrigin}/${opts.channel}`)
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('[publish] Failed:', err)
    process.exit(1)
  })
}
