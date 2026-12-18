import { expect, it } from 'vitest'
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
