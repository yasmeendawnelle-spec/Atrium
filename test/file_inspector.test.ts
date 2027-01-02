import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectLocalFiles } from '../src/main/fileInspector.ts'
import { buildAttachmentPayload } from '../src/renderer/src/lib/attachmentPayload.ts'

test('file picker keeps the original path and metadata for binary and text files', async (t) => {
  const ws = await mkdtemp(join(tmpdir(), 'atrium-file-inspector-'))
  t.after(() => rm(ws, { recursive: true, force: true }))

  const zipPath = join(ws, 'SAVEDATA1000~RFI9342 (2).zip')
  const tmpPath = join(ws, 'SAVEDATA1000.tmp')
  const textPath = join(ws, 'notes.txt')
  const docPath = join(ws, 'report.docx')
  const imagePath = join(ws, 'preview.png')
  await writeFile(zipPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02, 0x03, 0x04]))
  await writeFile(tmpPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02, 0x03, 0x04]))
  await writeFile(textPath, 'plain text')
  await writeFile(docPath, Buffer.from('placeholder document bytes'))
  await writeFile(
    imagePath,
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
  )

  const [zip, tmp, text, doc, image] = await Promise.all([
    inspectLocalFiles([zipPath], ws),
    inspectLocalFiles([tmpPath], ws),
    inspectLocalFiles([textPath], ws),
    inspectLocalFiles([docPath], ws),
    inspectLocalFiles([imagePath], ws),
  ])

  assert.deepEqual(zip[0], {
    kind: 'file',
    name: 'SAVEDATA1000~RFI9342 (2).zip',
    path: zipPath,
    relativePath: 'SAVEDATA1000~RFI9342 (2).zip',
    byteSize: 8,
    mimeType: 'application/zip',
    binary: true,
  })
  assert.deepEqual(text[0], {
    kind: 'file',
    name: 'notes.txt',
    path: textPath,
    relativePath: 'notes.txt',
    byteSize: 10,
    mimeType: 'application/octet-stream',
  })
  assert.equal(tmp[0]?.kind, 'file')
  assert.equal(tmp[0]?.binary, true)
  assert.equal(doc[0]?.kind, 'file')
  assert.equal(doc[0]?.docKind, 'docx')
  assert.equal('content' in (doc[0] ?? {}), false)
  assert.equal(image[0]?.kind, 'image')
  assert.equal(image[0]?.path, imagePath)
})

test('attachment payload keeps synthetic document content separate from original files', () => {
  const payload = buildAttachmentPayload(['src/index.ts'], [
    { id: 'doc-1', name: 'Git Diff', path: '@diff', docKind: 'text', content: 'diff body' },
    { id: 'file-1', name: 'archive.zip', path: 'C:/tmp/archive.zip', mimeType: 'application/zip', binary: true },
  ])
  assert.deepEqual(payload.files.map((file) => file.path), ['src/index.ts', 'C:/tmp/archive.zip'])
  assert.equal(payload.documents.length, 1)
  assert.equal(payload.documents[0]?.content, 'diff body')
  assert.equal(payload.documents[0]?.path, '@diff')
})

