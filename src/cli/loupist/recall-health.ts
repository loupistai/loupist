import { entityRef } from '../../shared/loupist/lens-wiki'
import { kinds, worldSignals, type HealthSignal } from '../../shared/loupist/curation-signals'
import { worldPayload, type Excerpt } from './research-recall-format'

// Only already disclosed records contribute. No extra lookups or side effects.
export function recallHealth(hits: string[], pages: Excerpt[], now = Date.now()) {
  const rows = hits.slice(0, 16).flatMap((data) => {
    if (data.length > 32768) {
      return []
    }
    const r = worldPayload(data)
    if (
      !r ||
      typeof r.from !== 'string' ||
      typeof r.fromId !== 'string' ||
      typeof r.revisionId !== 'string' ||
      !/^[a-f0-9]{64}$/.test(r.revisionId)
    ) {
      return []
    }
    return [
      {
        identifiers: r.identifiers,
        from: r.from,
        fromId: r.fromId,
        revisionId: r.revisionId,
        historical: r.historical === true,
        contested: r.contested === true,
        observation: r.observation,
        url: typeof r.url === 'string' ? r.url : undefined
      }
    ]
  })
  const signals: HealthSignal[] = worldSignals(rows)
  const entities = new Set<string>()
  for (const page of pages.slice(0, 4)) {
    const pageId = page.id
    const due = page.forecasts?.oldestOpen?.dueAt
    if (due && Date.parse(due) <= now) {
      signals.push({ kind: 'forecast_due', pageId })
    }
    for (const ref of page.entities?.slice(0, 4) ?? []) {
      const ids = ref.identifiers
      if (!ids) {
        continue
      }
      const fold = (s: string) => s.normalize('NFKC').toLowerCase().trim()
      const names = new Set([ref.name, ...(ref.aliases ?? [])].map(fold))
      const matches = rows.filter((h) => names.has(fold(h.from)))
      if (
        matches.length &&
        matches.every((row) => {
          const result = entityRef.shape.identifiers.safeParse(row.identifiers)
          const other = result.data
          return (
            !!other &&
            ((ids.lei && other.lei && ids.lei !== other.lei) ||
              (ids.isin && other.isin && ids.isin !== other.isin) ||
              (ids.figi &&
                other.figi &&
                ids.figi.level === other.figi.level &&
                ids.figi.value !== other.figi.value))
          )
        })
      ) {
        signals.push({ kind: 'broken_binding', pageId })
      }
    }
    if (pageId.startsWith('entity/')) {
      const key = page.title.normalize('NFKC').toLowerCase().trim()
      if (entities.has(key)) {
        signals.push({ kind: 'duplicate_page', pageId })
      }
      entities.add(key)
    }
    for (const kind of page.issues ?? []) {
      signals.push({ kind, pageId })
    }
  }
  const seen = new Set<string>()
  return signals
    .sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind))
    .filter(({ kind }) => {
      if (seen.has(kind)) {
        return false
      }
      seen.add(kind)
      return true
    })
    .slice(0, 5)
}
