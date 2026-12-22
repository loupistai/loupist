import { isDeepStrictEqual as same } from 'node:util'
import { restricted } from '../../../shared/loupist/world-disclosure'
import type { WorldEdit } from '../../../shared/world-editor'
import { key, requireThat } from '../contract'
import { evidence, edgeKey } from './history'
import { hasDuplicateEdge } from './structured'
import { editSchema } from './validation'
import { completedImport, type Manifest } from './transition'
import type { JournalOperation } from './operation'
import type { checkedHistory } from './checkpoint'

export function commitArticle(
  article: Extract<WorldEdit, { op: 'save' }>[],
  author: string,
  destination: string,
  checkpoint: ReturnType<typeof checkedHistory>,
  head: Manifest,
  journal: (op: JournalOperation) => unknown
) {
  const { generation, stamp } = head
  const { history, origins, extend, retain } = checkpoint
  const seen = new Set<string>()
  const items: Extract<JournalOperation, { kind: 'commitBatch' }>['items'] = []
  for (const raw of article) {
    const row = editSchema.parse(raw)
    requireThat(row.op === 'save' && !row.previousRevisionId && row.available, 'invalid')
    const prior = history.receipts.get(row.requestId)
    if (prior) {
      requireThat(
        same(row, prior.edit) &&
          history.records.get(prior.revisionId)?.revision.audience === 'project',
        'conflict'
      )
      continue
    }
    const edge = edgeKey(row)
    if (seen.has(edge) || hasDuplicateEdge(history, origins, row, restricted)) {
      continue
    }
    seen.add(edge)
    const { object, selection } = evidence(destination, row)
    items.push({
      change: { author, recordedAt: new Date().toISOString(), edit: row },
      fingerprint: key('world.intent', destination, row),
      capture: { object, selection }
    })
  }
  if (items.length) {
    const next = completedImport.parse(journal({ kind: 'commitBatch', generation, stamp, items }))
    requireThat(
      next.generation === generation + 1 &&
        next.seq === head.seq + items.length &&
        next.digest === head.digest,
      'conflict'
    )
    extend(next)
  }
  retain()
  return { revisions: [], added: items.length }
}
