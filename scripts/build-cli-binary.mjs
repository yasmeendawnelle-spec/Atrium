import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { access, chmod, copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildCliBundle } from './build-cli.mjs'

const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const distCliDir = resolve(rootDir, 'dist-cli')
const require = createRequire(import.meta.url)

/** `<platform>-<arch>` pairs that have an official Node.js download. */
export const CLI_BINARY_TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']

export function hostTarget() {
  return `${process.platform}-${process.arch}`
}

function parseFlag(argv, name) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === `--${name}` && argv[i + 1]) return argv[i + 1]
    if (argv[i].startsWith(`--${name}=`)) return argv[i].slice(name.length + 3)
  }
  return undefined
}

async function exists(filePath) {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

/** Resolves the pinned local `postject` CLI entrypoint from `node_modules` without invoking `npx`. */
export function resolvePinnedPostjectEntry() {
  try {
    return require.resolve('postject/dist/cli.js')
  } catch {
    // Fall through to inspect postject/package.json bin field if layout changes.
  }
  try {
    const pkgJsonPath = require.resolve('postject/package.json')
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    const binRel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.postject
    if (typeof binRel === 'string' && binRel.trim()) {
      return resolve(dirname(pkgJsonPath), binRel)
    }
  } catch {
    // Missing local devDependency.
  }
  throw new Error(
    'Local pinned "postject" dependency was not found in node_modules. Run "npm ci" before building CLI binaries.',
  )
}

function runPostject(postjectArgs) {
  const cliEntry = resolvePinnedPostjectEntry()
  execFileSync(process.execPath, [cliEntry, ...postjectArgs], {
    cwd: rootDir,
    stdio: 'inherit',
  })
}

/** Name nodejs.org uses for a target: `win` instead of `win32`. */
function nodeDistName(target) {
  return target.replace(/^win32-/, 'win-')
}

async function download(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}): ${url}`)
  return Buffer.from(await res.arrayBuffer())
}

/**
 * Fetches the official Node.js binary for another platform, same version as the Node running this
 * script (the SEA blob must match it), and checks it against the release's SHASUMS256.txt.
 */
async function fetchNodeBinaryForTarget(target, cacheDir) {
  const version = process.version
  const dist = nodeDistName(target)
  const isWin = target.startsWith('win32-')
  const archiveName = `node-${version}-${dist}.${isWin ? 'zip' : 'tar.gz'}`
  const extractedDir = resolve(cacheDir, `node-${version}-${dist}`)
  const binPath = isWin ? resolve(extractedDir, 'node.exe') : resolve(extractedDir, 'bin', 'node')
  if (await exists(binPath)) return binPath

  const base = `https://nodejs.org/dist/${version}`
  console.log(`Downloading ${archiveName} for the ${target} binary...`)
  const sums = (await download(`${base}/SHASUMS256.txt`)).toString('utf8')
  const expected = sums
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find((parts) => parts[1] === archiveName)?.[0]
  if (!expected) throw new Error(`${archiveName} is not listed in ${base}/SHASUMS256.txt`)
  const archive = await download(`${base}/${archiveName}`)
  const actual = createHash('sha256').update(archive).digest('hex')
  if (actual !== expected) throw new Error(`Checksum mismatch for ${archiveName}: expected ${expected}, got ${actual}`)

  await mkdir(cacheDir, { recursive: true })
  const archivePath = resolve(cacheDir, archiveName)
  await writeFile(archivePath, archive)
  // bsdtar (macOS, Windows 10+) reads .tar.gz and .zip; on Windows use it by full path so a GNU tar
  // from Git for Windows (which reads "D:" as a remote host) is never picked up.
  const tar = process.platform === 'win32' ? resolve(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
  // Extract only the executable: the archive's npm/npx symlinks cannot be created on Windows.
  const member = `node-${version}-${dist}/${isWin ? 'node.exe' : 'bin/node'}`
  execFileSync(tar, ['-xf', archivePath, '-C', cacheDir, member], { stdio: 'inherit' })
  await rm(archivePath, { force: true })
  if (!(await exists(binPath))) throw new Error(`Node binary missing after extracting ${archiveName}`)
  return binPath
}

/**
 * Builds the single-file `atrium` executable. `target` (e.g. `darwin-arm64`) cross-builds for another
 * platform from the official Node.js binary of that platform; the result is not run on this host.
 */
export async function buildCliBinary({ outPath, noBuild = false, target } = {}) {
  const host = hostTarget()
  const buildTarget = target || host
  if (!CLI_BINARY_TARGETS.includes(buildTarget)) {
    throw new Error(`Unsupported CLI binary target "${buildTarget}". Expected one of: ${CLI_BINARY_TARGETS.join(', ')}`)
  }
  const cross = buildTarget !== host
  const targetPlatform = buildTarget.split('-')[0]
  if (cross && targetPlatform === 'darwin' && process.platform !== 'darwin') {
    throw new Error('A macOS binary must be signed with codesign, so cross-build it on a macOS host.')
  }

  const bundlePath = resolve(distCliDir, 'atrium.cjs')
  if (!noBuild || !(await exists(bundlePath))) {
    await buildCliBundle()
  }

  const ext = targetPlatform === 'win32' ? '.exe' : ''
  const targetBin = outPath ? resolve(rootDir, outPath) : resolve(distCliDir, `atrium-${buildTarget}${ext}`)
  await mkdir(dirname(targetBin), { recursive: true })

  const seaBlobPath = resolve(distCliDir, 'sea-prep.blob')
  const seaConfigPath = resolve(distCliDir, 'sea-config.json')
  await writeFile(
    seaConfigPath,
    JSON.stringify(
      {
        main: bundlePath,
        output: seaBlobPath,
        disableExperimentalSEAWarning: true,
        // V8 code cache: the binary skips compiling the 7 MB bundle on every launch (~100 ms on Windows).
        // A cache only loads on the CPU and V8 build that made it, so cross builds go without one
        // (Node documents that a foreign cache can crash the binary at startup).
        useCodeCache: !cross,
      },
      null,
      2,
    ),
  )

  console.log('Generating Node SEA blob...')
  execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], {
    cwd: rootDir,
    stdio: 'inherit',
  })

  const baseNode = cross ? await fetchNodeBinaryForTarget(buildTarget, resolve(distCliDir, '.node-cache')) : process.execPath
  await copyFile(baseNode, targetBin)
  if (targetPlatform !== 'win32') {
    await chmod(targetBin, 0o755)
  }

  if (targetPlatform === 'darwin') {
    execFileSync('codesign', ['--remove-signature', targetBin], { stdio: 'inherit' })
  }

  console.log(`Injecting SEA payload into ${targetBin}...`)
  const postjectArgs = [
    targetBin,
    'NODE_SEA_BLOB',
    seaBlobPath,
    '--sentinel-fuse',
    SEA_FUSE,
    '--overwrite',
  ]
  if (targetPlatform === 'darwin') {
    postjectArgs.push('--macho-segment-name', 'NODE_SEA')
  }

  runPostject(postjectArgs)

  if (targetPlatform === 'darwin') {
    execFileSync('codesign', ['--sign', '-', targetBin], { stdio: 'inherit' })
  }
  if (targetPlatform !== 'win32') {
    await chmod(targetBin, 0o755)
  }

  const info = await stat(targetBin)
  console.log(
    `Built ${cross ? `cross-compiled ${buildTarget}` : 'native'} CLI binary: ${targetBin} (${(info.size / (1024 * 1024)).toFixed(1)} MB)`,
  )

  if (cross) {
    console.log(`Skipping the --version run: a ${buildTarget} binary cannot start on this ${host} host.`)
  } else {
    execFileSync(targetBin, ['--version'], { cwd: rootDir, stdio: 'inherit' })
  }
  return targetBin
}

const isDirect = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirect) {
  const argv = process.argv.slice(2)
  await buildCliBinary({
    outPath: parseFlag(argv, 'out'),
    noBuild: argv.includes('--no-build'),
    target: parseFlag(argv, 'target'),
  })
}
