import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseTopScalar(ymlText, key) {
  const re = new RegExp(`^${key}:\\s*(.+?)\\s*$`, 'm')
  const match = re.exec(ymlText)
  return match?.[1] ? unquoteYamlScalar(match[1]) : undefined
}

function parseManifestFiles(ymlText) {
  const lines = ymlText.replace(/\r\n/g, '\n').split('\n')
  const files = []
  let inFiles = false
  let current = null

  for (const line of lines) {
    if (!inFiles) {
      if (/^files:\s*$/.test(line)) {
        inFiles = true
      }
      continue
    }
    if (/^[A-Za-z0-9_-]+:\s*/.test(line)) {
      break
    }
    const itemStart = /^\s+-\s+([A-Za-z0-9_-]+):\s*(.*?)\s*$/.exec(line)
    if (itemStart) {
      if (current) files.push(current)
      current = { [itemStart[1]]: unquoteYamlScalar(itemStart[2]) }
      continue
    }
    const prop = /^\s{4,}([A-Za-z0-9_-]+):\s*(.*?)\s*$/.exec(line)
    if (prop && current) {
      current[prop[1]] = unquoteYamlScalar(prop[2])
    }
  }
  if (current) files.push(current)
  return files
}

/**
 * Merge per-architecture electron-builder `latest-mac.yml` manifests (e.g. arm64 + x64)
 * into a single manifest containing all `.zip` and `.dmg` download entries.
 */
export function mergeMacManifests(yamlTexts) {
  const entries = yamlTexts.filter((text) => typeof text === 'string' && text.trim().length > 0)
  if (entries.length === 0) {
    throw new Error('mergeMacManifests requires at least one non-empty manifest')
  }

  let version = ''
  let primaryPath = ''
  let primarySha512 = ''
  let releaseDate = ''
  const byUrl = new Map()

  for (const text of entries) {
    const ver = parseTopScalar(text, 'version')
    if (ver && !version) version = ver

    const p = parseTopScalar(text, 'path')
    const s = parseTopScalar(text, 'sha512')
    if (!primaryPath && p) {
      primaryPath = p
      primarySha512 = s ?? ''
    }

    const rd = parseTopScalar(text, 'releaseDate')
    if (rd && (!releaseDate || rd > releaseDate)) {
      releaseDate = rd
    }

    for (const file of parseManifestFiles(text)) {
      if (!file.url) continue
      byUrl.set(file.url, file)
    }
  }

  const lines = []
  if (version) lines.push(`version: ${version}`)
  if (byUrl.size > 0) {
    lines.push('files:')
    for (const file of byUrl.values()) {
      lines.push(`  - url: ${file.url}`)
      if (file.sha512) lines.push(`    sha512: ${file.sha512}`)
      if (file.size) lines.push(`    size: ${file.size}`)
      if (file.blockMapSize) lines.push(`    blockMapSize: ${file.blockMapSize}`)
    }
  }
  if (primaryPath) lines.push(`path: ${primaryPath}`)
  if (primarySha512) lines.push(`sha512: ${primarySha512}`)
  if (releaseDate) lines.push(`releaseDate: '${releaseDate.replace(/'/g, "''")}'`)

  return `${lines.join('\n')}\n`
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , outPath, ...inputPaths] = process.argv
  if (!outPath || inputPaths.length === 0) {
    console.error('Usage: node scripts/merge-mac-manifest.mjs <outPath> <input1> [input2...]')
    process.exit(1)
  }
  const contents = inputPaths
    .filter((p) => existsSync(p))
    .map((p) => readFileSync(p, 'utf8'))
  if (contents.length === 0) {
    console.warn('No latest-mac-*.yml inputs found; skipping merge.')
    process.exit(0)
  }
  const merged = mergeMacManifests(contents)
  writeFileSync(outPath, merged, 'utf8')
  console.log(`Wrote merged manifest to ${outPath} from ${contents.length} architecture manifest(s).`)
}
