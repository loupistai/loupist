import { createHash } from 'node:crypto'
import type { ChartState } from '../../../shared/chart'
import type { ImportPreview, StructuredInput } from '../../../shared/loupist/import'
import type { KnowledgeRequest } from '../../../shared/rpc-contract/loupist-params'
import { ChartParams } from '../../../shared/rpc-contract/chart-params'
import { requireThat } from '../contract'
import type { StorageClient } from '../storage/client'
import { journalRequestId } from '../world/structured'
import { priceImport } from './price-import'

type ProcessImport = (
  input: StructuredInput,
  review?: string,
  requestId?: string
) => Promise<ImportPreview & { revisionIds?: string[] }>

export function importQueue(
  storage: StorageClient,
  chartScope: string,
  notify: () => void,
  chartChanged?: (state: ChartState) => void
) {
  const completed = new Map<string, { digest: string; expires: number; receipt: object }>()
  const active = new Set<string>()
  async function run(
    request: Extract<KnowledgeRequest, { action: 'ingest' }>,
    process: ProcessImport,
    current: () => boolean
  ) {
    requireThat(current(), 'denied')
    for (const [key, item] of completed) {
      if (item.expires <= Date.now()) {
        completed.delete(key)
      }
    }
    const input = { raw: request.input }
    const digest = createHash('sha256').update(input.raw).digest('hex')
    // Preserve the CLI channel in existing journal retry keys.
    const id = journalRequestId('import', chartScope, false, request.requestId)
    const existing = completed.get(id)
    if (existing) {
      requireThat(existing.digest === digest, 'request_conflict')
      return existing.receipt
    }
    requireThat(completed.size < 1024 && active.size < 8, 'queue_unavailable')
    requireThat(!active.has(id), 'busy')
    active.add(id)
    const check = () => requireThat(current() && active.has(id), 'denied')
    const finish = (receipt: object) => {
      completed.set(id, { digest, receipt, expires: Date.now() + 900000 })
      notify()
      return receipt
    }
    try {
      const preview = priceImport(input, digest) ?? (await process(input))
      check()
      requireThat(preview.batch.digest === digest, 'stale')
      const { chart, figures, identityReview, issues } = preview.batch
      const first = issues?.[0]
      if (first || (!chart && !figures.length)) {
        return {
          status: 'incomplete',
          digest,
          unresolved: identityReview.length,
          issues,
          message: first
            ? `No rows saved. Check row ${first.row}. ${first.reason}`
            : identityReview.length
              ? 'No rows saved. Check the company name, identifiers and listing qualifiers in the source.'
              : 'No rows saved. Check the original headers, periods, metrics, values and units against loupist skills get loupist-research.'
        }
      }
      if (chart) {
        const payload = ChartParams.parse({
          selector: request.selector,
          objectId: `${chart.symbol.slice(0, 48)} · ${id}`,
          command: {
            action: 'load',
            bars: chart.bars,
            tf: chart.tf,
            source: `Import ${digest}`
          }
        })
        const { state } = await storage.chart(chartScope, payload, 'user', current)
        check()
        requireThat(state, 'unavailable')
        chartChanged?.(state)
        return finish({ status: 'committed', digest, chartId: state.objectRef.id })
      }
      const result = await process(input, preview.review, id)
      check()
      requireThat(result.review === preview.review, 'stale')
      return finish({
        status: 'committed',
        digest,
        revisionIds: result.revisionIds,
        saved: figures.length,
        conflicts: result.conflicts.filter(Boolean).length
      })
    } finally {
      active.delete(id)
    }
  }
  return {
    run,
    clear() {
      active.clear()
      completed.clear()
    }
  }
}
