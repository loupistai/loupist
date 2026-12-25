import type { PageDraft } from '../../../../shared/loupist/lens-page'

type EntityItem = PageDraft['entities'][number]
type EntityIdentifiers = NonNullable<EntityItem['identifiers']>
type DiffCitation = { id: string; title: string }

export function revisionContent({ title, body, aliases, tags, entities, peers }: PageDraft) {
  return { title, aliases, tags, entities, peers, body }
}

export function formatEntityIdentifiers(ids: EntityIdentifiers): string {
  const parts: string[] = []
  if (ids.listing) {
    const { mic, exchange, ticker, currency, shareClass } = ids.listing
    const venue = mic ?? exchange
    const head = venue ? `${venue}:${ticker}` : ticker
    const extras = [
      mic && exchange && exchange !== mic ? exchange : undefined,
      currency,
      shareClass
    ].filter((value): value is string => Boolean(value))
    parts.push([head, ...extras].join(' · '))
  }
  if (ids.instrument) {
    const { category, symbol, network, contract } = ids.instrument
    const details = [symbol, network, contract].filter((value): value is string => Boolean(value))
    parts.push(`${category}: ${details.join(' / ')}`)
  }
  if (ids.isin) {
    parts.push(`ISIN ${ids.isin}`)
  }
  if (ids.lei) {
    parts.push(`LEI ${ids.lei}`)
  }
  if (ids.figi) {
    parts.push(`FIGI ${ids.figi.value} · ${ids.figi.level.replace(/_/g, ' ')}`)
  }
  return parts.join(', ')
}

export function formatEntity(entity: EntityItem): string {
  if (!entity.identifiers) {
    return entity.name
  }
  const formatted = formatEntityIdentifiers(entity.identifiers)
  return formatted ? `${entity.name} (${formatted})` : entity.name
}

export function diffText(page: PageDraft, citations?: readonly DiffCitation[]): string {
  const { title, aliases, tags, entities, peers } = revisionContent(page)
  const meta = [
    `# ${title}`,
    ...(aliases.length ? [`Aliases: ${aliases.join(', ')}`] : []),
    ...(tags.length ? [`Tags: ${tags.join(', ')}`] : []),
    ...(entities.length ? [`Entities: ${entities.map(formatEntity).join(', ')}`] : []),
    ...(peers.length ? [`Peers: ${peers.map(formatEntity).join(', ')}`] : [])
  ]
  const labels = new Map(
    (citations ?? []).map((c, i) => [c.id, c.title.trim().slice(0, 40) || String(i + 1)])
  )
  const body = page.body.replace(/\[\^([a-f0-9]{64})\]/g, (_match, id: string) => {
    const label = labels.get(id)
    return `[^${label ?? id.slice(0, 8)}]`
  })
  return `${meta.join('\n')}\n\n${body}`
}
