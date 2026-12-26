import { expect, it } from 'vitest'
import type { PageDraft } from '../../../../shared/loupist/lens-page'
import { diffText } from './lens-revision-format'

const pageCiteId = 'a'.repeat(64)
const sugCiteId = 'b'.repeat(64)
const unknownCiteId = 'c'.repeat(64)

const draft: PageDraft = {
  id: 'entity/samsung-electronics',
  kind: 'entity',
  title: 'Samsung Electronics',
  aliases: ['SEC'],
  tags: ['semiconductors'],
  entities: [
    {
      key: 'samsung',
      name: 'Samsung Electronics',
      identifiers: {
        listing: { mic: 'XKRX', ticker: '005930', currency: 'KRW' },
        figi: { value: 'BBG000BCG881', level: 'trading_venue' }
      }
    }
  ],
  peers: [{ key: 'sk-hynix', name: 'SK hynix' }],
  body: `Existing note [^${pageCiteId}] and new claim [^${sugCiteId}] and unknown [^${unknownCiteId}].`
}

it('preserves listing identifiers and remaps citations without exposing raw hashes or JSON', () => {
  const rendered = diffText(draft, [
    { id: pageCiteId, title: 'Prior Filing' },
    { id: sugCiteId, title: 'FY26 Earnings Release' }
  ])
  expect(rendered).toContain('XKRX')
  expect(rendered).toContain('005930')
  expect(rendered).toContain('BBG000BCG881')
  expect(rendered).toContain('SK hynix')
  expect(rendered).toContain('[^Prior Filing]')
  expect(rendered).toContain('[^FY26 Earnings Release]')
  expect(rendered).toContain('[^cccccccc]')
  expect(rendered).not.toMatch(/[{}"]/)
  expect(rendered).not.toMatch(/[a-f0-9]{64}/)
})
