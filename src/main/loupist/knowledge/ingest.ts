import { createHash } from 'node:crypto'
import type { ChartState } from '../../../shared/chart'
import type { ImportPreview, ReplayedImport, StructuredInput } from '../../../shared/loupist/import'
import { label } from '../../../shared/loupist/world-fields'
import { worldSourceUrl } from '../../../shared/loupist/public-source-url'
import { parseInput } from '../../../shared/loupist/input-issue'
import type { KnowledgeRequest } from '../../../shared/rpc-contract/loupist-params'
import { ChartParams } from '../../../shared/rpc-contract/chart-params'
import { requireThat } from '../contract'
import type { StorageClient } from '../storage/client'
import { journalRequestId } from '../world/structured'

type ImportResult = (ImportPreview & { revisionIds?: string[]; replayed?: true }) | ReplayedImport
type ProcessImport = (structured: {
  input: StructuredInput
  requestId: string
  desktop: false
  chat: boolean
  immediate: true
}) => Promise<ImportResult>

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
    chat: boolean,
    process: ProcessImport,
    current: () => boolean,
    allowChart = true,
    signal?: AbortSignal
  ) {
    requireThat(current(), 'denied')
    for (const [key, item] of completed) {
      if (item.expires <= Date.now()) {
        completed.delete(key)
      }
    }
    const input: StructuredInput = parseInput(() => ({
      raw: request.input,
      ...(request.title && { title: label.parse(request.title) }),
      ...(request.publisher && { publisher: label.parse(request.publisher) }),
      ...(request.url && { url: worldSourceUrl.parse(request.url) })
    }))
    const digest = createHash('sha256').update(input.raw).digest('hex')
    const requestDigest = createHash('sha256')
      .update(
        JSON.stringify([
          chat,
          digest,
          input.title ?? null,
          input.publisher ?? null,
          input.url ?? null
        ])
      )
      .digest('hex')
    // Preserve the CLI channel in existing journal retry keys.
    const id = journalRequestId('import', chartScope, false, request.requestId)
    const existing = completed.get(id)
    if (existing) {
      requireThat(existing.digest === requestDigest, 'request_conflict')
      completed.delete(id)
      completed.set(id, existing)
      return existing.receipt
    }
    requireThat(active.size < 32, 'queue_unavailable')
    requireThat(!active.has(id), 'busy')
    active.add(id)
    const check = () => requireThat(current() && active.has(id), 'denied')
    const finish = (receipt: object, replayed?: true) => {
      if (completed.size >= 4096) {
        completed.delete(completed.keys().next().value!)
      }
      completed.set(id, { digest: requestDigest, receipt, expires: Date.now() + 900000 })
      if (!replayed) {
        notify()
      }
      return receipt
    }
    try {
      const preview = await process({ input, requestId: id, desktop: false, chat, immediate: true })
      check()
      if ('replayed' in preview && preview.replayed && !('batch' in preview)) {
        requireThat(preview.digest === digest, 'stale')
        const deduplicated = preview.existingRevisions?.filter(Boolean).length ?? 0
        const receipt = {
          status: 'committed',
          digest,
          revisionIds: preview.revisionIds,
          saved: preview.revisionIds.length - deduplicated,
          ...(deduplicated > 0 && { deduplicated }),
          conflicts: preview.conflicts.filter(Boolean).length
        }
        return finish(receipt, true)
      }
      requireThat(preview.batch.digest === digest, 'stale')
      const { chart, figures, identityReview, issues } = preview.batch
      const first = issues?.[0]
      if (first || (!chart && !figures.length)) {
        return {
          status: 'incomplete',
          digest,
          unresolved: identityReview.length,
          identityReview: identityReview.slice(0, 10).map((term) =>
            Array.from(term.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' '))
              .slice(0, 128)
              .join('')
          ),
          issues,
          message: first
            ? `No rows saved. Check row ${first.row}. ${first.reason}`
            : identityReview.length
              ? 'No rows saved. Check the company name, identifiers and listing qualifiers in the source.'
              : 'No rows saved. Check the original headers, periods, metrics, values and units against loupist skills get loupist-research --reference imports.'
        }
      }
      if (chart) {
        requireThat(allowChart, 'denied')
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
        const { state } = await storage.chart(
          chartScope,
          payload,
          chat ? 'agent' : 'user',
          current,
          signal
        )
        check()
        requireThat(state, 'unavailable')
        chartChanged?.(state)
        return finish({ status: 'committed', digest, chartId: state.objectRef.id })
      }
      requireThat(preview.revisionIds?.length === figures.length, 'unavailable')
      const deduplicated = preview.existingRevisions?.filter(Boolean).length ?? 0
      const receipt = {
        status: 'committed',
        digest,
        revisionIds: preview.revisionIds,
        saved: figures.length - deduplicated,
        ...(deduplicated > 0 && { deduplicated }),
        conflicts: preview.conflicts.filter(Boolean).length
      }
      return finish(receipt, preview.replayed)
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
