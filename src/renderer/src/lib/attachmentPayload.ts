import type { AttachedExternalFile, DocumentAttachment, FileAttachment } from '../../../shared/types.ts'

export interface AttachmentPayload {
  files: FileAttachment[]
  documents: DocumentAttachment[]
}

/** Keeps path-backed files separate from synthetic documents that already contain text. */
export function buildAttachmentPayload(attachedFiles: string[], externalFiles: AttachedExternalFile[]): AttachmentPayload {
  const files: FileAttachment[] = [
    ...attachedFiles.map((path) => ({
      id: `workspace_${path}`,
      name: path.split(/[\\/]/).pop() ?? path,
      path,
      relativePath: path,
    })),
    ...externalFiles
      .filter((doc) => typeof doc.content !== 'string')
      .map((doc) => ({
        id: doc.id,
        name: doc.name,
        path: doc.path,
        relativePath: doc.relativePath,
        docKind: doc.docKind,
        byteSize: doc.byteSize,
        mimeType: doc.mimeType,
        binary: doc.binary,
      })),
  ]
  const documents: DocumentAttachment[] = externalFiles
    .filter((doc): doc is AttachedExternalFile & { content: string } => typeof doc.content === 'string')
    .map((doc) => ({
      id: doc.id,
      name: doc.name,
      path: doc.path,
      docKind: doc.docKind ?? 'text',
      content: doc.content,
      truncated: doc.truncated,
      byteSize: doc.byteSize,
      pageCount: doc.pageCount,
      sheetCount: doc.sheetCount,
      slideCount: doc.slideCount,
      sheetNames: doc.sheetNames,
    }))
  return { files, documents }
}
