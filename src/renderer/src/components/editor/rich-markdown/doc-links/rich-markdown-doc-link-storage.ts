import type { MarkdownDocument } from '../../../../../../shared/file-listing/file-document'
import {
  getMarkdownDocumentIndex,
  type MarkdownDocumentIndex
} from '../../markdown/documents/markdown-doc-links'

export type DocLinkStorage = {
  documents: MarkdownDocument[]
  /** Keep complete links as atoms when edits must serialize at the cursor. */
  atomic?: boolean
  isResolved?: (target: string) => boolean
}

declare module '@tiptap/core' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- Tiptap Storage requires declaration merging.
  interface Storage {
    markdownDocLink?: DocLinkStorage
  }
}

export function getDocIndex(storage: DocLinkStorage): MarkdownDocumentIndex {
  return getMarkdownDocumentIndex(storage.documents)
}
