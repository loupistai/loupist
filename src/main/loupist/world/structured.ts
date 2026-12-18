import { randomUUID } from 'node:crypto'
import type { ImportPreview, StructuredInput } from '../../../shared/loupist/import'
import { key, requireThat } from '../contract'
import { evidence, type replay } from './history'

// The journal uses UUID-shaped request keys. Bind retries to their original workspace and channel.
export function journalRequestId(...parts: unknown[]) {
  const hash = key('world.request', ...parts)
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `4${hash.slice(13, 16)}`,
    `8${hash.slice(17, 20)}`,
    hash.slice(20, 32)
  ].join('-')
}

export function reviewedChanges(
  input: StructuredInput,
  preview: ImportPreview,
  author: string,
  destination: string,
  history: ReturnType<typeof replay>,
  requestId?: string
) {
  const bytes = Buffer.from(input.raw)
  return preview.batch.figures.map((f, index) => {
    const { measurement: m } = f.observation
    const source = bytes.subarray(f.start, f.end).toString()
    const edit = {
      op: 'save',
      requestId: requestId ? journalRequestId('figure', requestId, index) : randomUUID(),
      reviewed: true,
      available: true,
      source,
      start: 0,
      end: source.length,
      title: f.title,
      from: f.subject.symbol ?? f.subject.name,
      relation: m.metric,
      to: f.amount
    } as const
    const previous = history.receipts.get(edit.requestId)
    const object = evidence(destination, edit).object
    if (previous) {
      requireThat(
        previous.importDigest === preview.batch.digest && previous.revisionId === object.revision,
        'conflict'
      )
    } else {
      history.check(edit)
    }
    return {
      author,
      recordedAt: new Date().toISOString(),
      edit,
      object
    }
  })
}
