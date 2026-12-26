import { expect, it } from 'vitest'
import { groupLensCitations } from '../../../../shared/loupist/research-recall-format'
import { citationSnapshot } from '../../../../shared/loupist/lens-page'
import { groupCitedSources } from './lens-api'

it('groups citations with the same canonical URL and deduplicates normalized quotes', () => {
  const time = '2026-03-01T00:00:00.000Z'
  const citations = [
    citationSnapshot.parse({
      id: 'c1',
      pageIds: ['theme/ai-memory'],
      sourceType: 'report',
      title: 'Release',
      url: 'https://www.example.com/press/q2/?utm_source=feed',
      capturedAt: time,
      quote: 'Revenue reached a record high.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'c2',
      pageIds: ['theme/ai-memory'],
      sourceType: 'report',
      title: 'Micron Q2 Earnings Release',
      publisher: 'Micron',
      publishedAt: '2026-03-01',
      url: 'https://example.com/press/q2',
      capturedAt: time,
      quote: 'HBM revenue doubled sequentially.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'c3',
      pageIds: ['theme/ai-memory'],
      sourceType: 'report',
      title: 'Release',
      url: 'https://example.com/press/q2/',
      capturedAt: time,
      quote: 'Revenue   reached a record high.',
      origin: 'external_source'
    })
  ]

  const { groups, byId } = groupCitedSources('First.[^c1] Second.[^c2] Third.[^c3]', citations)
  expect(groups).toHaveLength(1)
  expect(groups[0].index).toBe(1)
  expect(groups[0].primary.title).toBe('Micron Q2 Earnings Release')
  expect(groups[0].primary.publisher).toBe('Micron')
  expect(groups[0].quotes).toEqual([
    { id: 'c1', ids: ['c1', 'c3'], quote: 'Revenue reached a record high.' },
    { id: 'c2', ids: ['c2'], quote: 'HBM revenue doubled sequentially.' }
  ])
  expect(byId.get('c1')?.index).toBe(1)
  expect(byId.get('c2')?.index).toBe(1)
  expect(byId.get('c3')?.index).toBe(1)
})

it('splits rolling-URL citations when publication date, publisher, or title/version conflicts', () => {
  const time = '2026-03-01T00:00:00.000Z'
  const rolling = 'https://example.org/earnings'
  const citations = [
    citationSnapshot.parse({
      id: 'q1',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Q1 earnings update',
      publisher: 'Company Wire',
      publishedAt: '2025-04-01',
      url: rolling,
      capturedAt: time,
      quote: 'Q1 revenue rose.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'q2',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Q2',
      publisher: 'Company Wire',
      publishedAt: '2025-07-01',
      url: rolling,
      capturedAt: time,
      quote: 'Q2 revenue rose.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'pub-b',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Q1 earnings update',
      publisher: 'Other Wire',
      publishedAt: '2025-04-01',
      url: rolling,
      capturedAt: time,
      quote: 'Syndicated note.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'amended',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Q1 earnings update (Amended)',
      publisher: 'Company Wire',
      publishedAt: '2025-04-01',
      url: rolling,
      capturedAt: time,
      quote: 'Amended guidance.',
      origin: 'external_source'
    })
  ]

  const { groups, byId } = groupCitedSources('A.[^q1] B.[^q2] C.[^pub-b] D.[^amended]', citations)
  expect(groups).toHaveLength(4)
  expect(groups.map((g) => g.primary.title)).toEqual([
    'Q1 earnings update',
    'Q2',
    'Q1 earnings update',
    'Q1 earnings update (Amended)'
  ])
  expect(groups.map((g) => g.primary.publishedAt)).toEqual([
    '2025-04-01',
    '2025-07-01',
    '2025-04-01',
    '2025-04-01'
  ])
  expect(byId.get('q1')?.index).toBe(1)
  expect(byId.get('q2')?.index).toBe(2)
  expect(byId.get('pub-b')?.index).toBe(3)
  expect(byId.get('amended')?.index).toBe(4)

  const versionCitations = [
    citationSnapshot.parse({
      id: 'v1',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Report v1',
      publishedAt: '2025-04-01',
      url: rolling,
      capturedAt: time,
      quote: 'First version.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'v12',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Report v1.2',
      publishedAt: '2025-04-01',
      url: rolling,
      capturedAt: time,
      quote: 'Point two version.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'k10',
      pageIds: ['entity/aster'],
      sourceType: 'filing',
      title: 'Form 10-K',
      publishedAt: '2025-04-01',
      url: rolling,
      capturedAt: time,
      quote: 'Original 10-K.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'k10a',
      pageIds: ['entity/aster'],
      sourceType: 'filing',
      title: 'Form 10-K/A',
      publishedAt: '2025-04-01',
      url: rolling,
      capturedAt: time,
      quote: 'Amended 10-K/A.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'undated-rel',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Earnings Release',
      url: rolling,
      capturedAt: time,
      quote: 'Undated release.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'dated-rel',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Earnings Release',
      publishedAt: '2025-07-01',
      url: rolling,
      capturedAt: time,
      quote: 'Dated release.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'undated-upd',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Earnings Update',
      url: rolling,
      capturedAt: time,
      quote: 'Undated update.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'dated-upd',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Q2 Earnings Update',
      publishedAt: '2025-07-01',
      url: rolling,
      capturedAt: time,
      quote: 'Q2 update.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'undated-q1-rel',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Q1 Earnings Release',
      url: rolling,
      capturedAt: time,
      quote: 'Undated Q1 release.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'dated-generic-rel',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Earnings Release',
      publishedAt: '2025-07-01',
      url: rolling,
      capturedAt: time,
      quote: 'Dated generic release.',
      origin: 'external_source'
    })
  ]
  const splitVersions = groupCitedSources(
    '[^v1] [^v12] [^k10] [^k10a] [^undated-rel] [^dated-rel] [^undated-upd] [^dated-upd] [^undated-q1-rel] [^dated-generic-rel]',
    versionCitations
  )
  // dated-rel and dated-generic-rel share identical title + date, so they merge (9 groups total), while undated-q1-rel stays separate.
  expect(splitVersions.groups).toHaveLength(9)
  expect(splitVersions.byId.get('dated-rel')?.index).toBe(
    splitVersions.byId.get('dated-generic-rel')?.index
  )
  expect(splitVersions.byId.get('undated-q1-rel')?.index).not.toBe(
    splitVersions.byId.get('dated-generic-rel')?.index
  )
})

it('keeps ambiguous sparse citations unenriched in both CLI recall and renderer across orders', () => {
  const time = '2026-03-01T00:00:00.000Z'
  const rolling = 'https://example.org/earnings'
  const undatedSet = [
    citationSnapshot.parse({
      id: 'u0',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Earnings Release',
      url: rolling,
      capturedAt: time,
      quote: 'FY2024 annual revenue rose 6%.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'q1',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Q1 Earnings Release',
      publishedAt: '2025-04-01',
      url: rolling,
      capturedAt: time,
      quote: 'Q1 revenue fell 8%.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'q2',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Q2 Earnings Release',
      publishedAt: '2025-07-01',
      url: rolling,
      capturedAt: time,
      quote: 'Q2 revenue grew 4%.',
      origin: 'external_source'
    })
  ]

  for (const ordered of [
    undatedSet,
    undatedSet.toReversed(),
    [undatedSet[1], undatedSet[0], undatedSet[2]]
  ]) {
    const body = ordered.map((c) => `[^${c.id}]`).join(' ')
    const renderer = groupCitedSources(body, ordered)
    const cli = groupLensCitations(ordered, 16384)
    expect(renderer.groups).toHaveLength(3)
    expect(cli.sources).toHaveLength(3)
    expect(renderer.byId.get('u0')?.primary.publishedAt).toBeUndefined()
    expect(
      cli.sources.find((s) => s.quotes.some((q) => q.citationId === 'u0'))?.publishedAt
    ).toBeUndefined()
  }

  const publessSet = [
    citationSnapshot.parse({
      id: 'p0',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Earnings Release',
      publishedAt: '2025-04-01',
      url: rolling,
      capturedAt: time,
      quote: 'Headline figure.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'px',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Earnings Release',
      publisher: 'X Wire',
      publishedAt: '2025-04-01',
      url: rolling,
      capturedAt: time,
      quote: 'X Wire note.',
      origin: 'external_source'
    }),
    citationSnapshot.parse({
      id: 'py',
      pageIds: ['entity/aster'],
      sourceType: 'report',
      title: 'Earnings Release',
      publisher: 'Y Wire',
      publishedAt: '2025-04-01',
      url: rolling,
      capturedAt: time,
      quote: 'Y Wire note.',
      origin: 'external_source'
    })
  ]
  for (const ordered of [publessSet, publessSet.toReversed()]) {
    const body = ordered.map((c) => `[^${c.id}]`).join(' ')
    const renderer = groupCitedSources(body, ordered)
    const cli = groupLensCitations(ordered, 16384)
    expect(renderer.groups).toHaveLength(3)
    expect(cli.sources).toHaveLength(3)
    expect(renderer.byId.get('p0')?.primary.publisher).toBeUndefined()
    expect(
      cli.sources.find((s) => s.quotes.some((q) => q.citationId === 'p0'))?.publisher
    ).toBeUndefined()
  }

  const uniqueSet = [undatedSet[0], undatedSet[1]]
  const uniqueBody = '[^u0] [^q1]'
  const uniqueRenderer = groupCitedSources(uniqueBody, uniqueSet)
  const uniqueCli = groupLensCitations(uniqueSet, 16384)
  expect(uniqueRenderer.groups).toHaveLength(1)
  expect(uniqueRenderer.groups[0].primary.publishedAt).toBe('2025-04-01')
  expect(uniqueCli.sources).toHaveLength(1)
  expect(uniqueCli.sources[0].publishedAt).toBe('2025-04-01')
})
