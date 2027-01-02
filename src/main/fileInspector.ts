import { basename, extname, isAbsolute, relative, resolve } from 'node:path'
import { open, stat } from 'node:fs/promises'
import { classifyDocumentExt } from '../core/tools/documents.ts'
import type { PickedFileResult } from '../shared/types.ts'

const PICKED_IMAGE_MIMES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
}
const PICKED_FILE_MIMES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
}
const MAX_PICKED_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_PICKED_TEXT_BYTES = 120 * 1024
const KNOWN_BINARY_EXTENSIONS = new Set(['.7z', '.apk', '.bz2', '.dmg', '.gz', '.iso', '.rar', '.tar', '.xz', '.zip'])

function looksBinaryFile(filePath: string, probe: Buffer): boolean {
  const head = probe.subarray(0, 8)
  const hasSignature =
    (head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07)) ||
    (head[0] === 0x1f && head[1] === 0x8b) ||
    (head[0] === 0x37 && head[1] === 0x7a && head[2] === 0xbc && head[3] === 0xaf && head[4] === 0x27 && head[5] === 0x1c) ||
    (head[0] === 0x52 && head[1] === 0x61 && head[2] === 0x72 && head[3] === 0x21) ||
    (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46)
  return KNOWN_BINARY_EXTENSIONS.has(extname(filePath).toLowerCase()) || hasSignature || probe.subarray(0, 8192).includes(0)
}

async function readFileBounded(filePath: string, maxBytes: number): Promise<Buffer> {
  if (maxBytes <= 0) return Buffer.alloc(0)
  const fh = await open(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(maxBytes)
    let offset = 0
    while (offset < maxBytes) {
      const { bytesRead } = await fh.read(buf, offset, maxBytes - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    return buf.subarray(0, offset)
  } finally {
    await fh.close()
  }
}

/** Inspects files selected or dropped in the renderer without loading unbounded data. */
export async function inspectLocalFiles(rawPaths: string[], workspace?: unknown): Promise<PickedFileResult[]> {
  const ws = typeof workspace === 'string' && workspace.trim() ? resolve(workspace.trim()) : ''
  const items: PickedFileResult[] = []
  for (const rawPath of rawPaths.slice(0, 12)) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue
    const filePath = resolve(rawPath)
    const name = basename(filePath)
    const ext = extname(filePath).toLowerCase()
    const mimeType = PICKED_IMAGE_MIMES[ext]
    let size = 0
    try {
      const st = await stat(filePath)
      if (!st.isFile()) continue
      size = st.size
    } catch {
      continue
    }

    if (mimeType) {
      if (size > MAX_PICKED_IMAGE_BYTES) {
        items.push({ kind: 'file', name, path: filePath, mimeType, byteSize: size, tooLarge: true })
        continue
      }
      let buf: Buffer
      try {
        buf = await readFileBounded(filePath, MAX_PICKED_IMAGE_BYTES + 1)
      } catch {
        continue
      }
      if (buf.byteLength > MAX_PICKED_IMAGE_BYTES) {
        items.push({ kind: 'file', name, path: filePath, mimeType, byteSize: size, tooLarge: true })
        continue
      }
      items.push({
        kind: 'image',
        name,
        path: filePath,
        mimeType,
        dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
        byteSize: buf.byteLength,
      })
      continue
    }

    const rel = (() => {
      if (!ws) return undefined
      const r = relative(ws, filePath)
      return r && !r.startsWith('..') && !isAbsolute(r) ? r.replace(/\\/g, '/') : undefined
    })()

    let binary = false
    try {
      const boundedProbeBytes = Math.min(size, MAX_PICKED_TEXT_BYTES + 1)
      const probe = await readFileBounded(filePath, Math.min(boundedProbeBytes, 8193))
      binary = looksBinaryFile(filePath, probe)
    } catch {
      // A selected file remains attachable when probing is unavailable. The
      // original path is still the source of truth for the harness.
    }
    const docKind = classifyDocumentExt(filePath)
    items.push({
      kind: 'file',
      name,
      path: filePath,
      ...(rel ? { relativePath: rel } : {}),
      ...(docKind && docKind !== 'legacy_office' ? { docKind } : {}),
      byteSize: size,
      mimeType: PICKED_FILE_MIMES[ext] ?? 'application/octet-stream',
      ...(binary ? { binary: true } : {}),
    })
  }
  return items
}
