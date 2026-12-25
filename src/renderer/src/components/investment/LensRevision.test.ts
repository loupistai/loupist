import { describe, expect, it } from 'vitest'
import type { PageDraft } from '../../../../shared/loupist/lens-page'
import { diffText, formatEntity } from './lens-revision-format'

const pageCiteId = 'a'.repeat(64)
const sugCiteId = 'b'.repeat(64)
const unknownCiteId = 'c'.repeat(64)

const baseDraft: PageDraft = {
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
        listing: {
          mic: 'XKRX',
          exchange: 'KRX',
          ticker: '005930',
          currency: 'KRW',
          shareClass: 'Common'
        }
      }
    }
  ],
  peers: [{ key: 'sk-hynix', name: 'SK hynix' }],
  body: `Existing note [^${pageCiteId}] and new claim [^${sugCiteId}] and unknown [^${unknownCiteId}].`
}

describe('lens-revision-format', () => {
  it('formats entity identifiers cleanly without JSON braces or quotes', () => {
    expect(formatEntity({ key: 'bare', name: 'Alphabet' })).toBe('Alphabet')
    expect(formatEntity({ key: 'empty', name: 'Alphabet', identifiers: {} })).toBe('Alphabet')
    expect(
      formatEntity({
        key: 'listing-mic',
        name: 'Samsung Electronics',
        identifiers: {
          listing: {
            mic: 'XKRX',
            exchange: 'KRX',
            ticker: '005930',
            currency: 'KRW',
            shareClass: 'Common'
          }
        }
      })
    ).toBe('Samsung Electronics (XKRX:005930 · KRX · KRW · Common)')
    expect(
      formatEntity({
        key: 'listing-same-venue',
        name: 'Apple',
        identifiers: {
          listing: { mic: 'XNAS', exchange: 'XNAS', ticker: 'AAPL' }
        }
      })
    ).toBe('Apple (XNAS:AAPL)')
    expect(
      formatEntity({
        key: 'listing-no-venue',
        name: 'Sample Co',
        identifiers: {
          listing: { ticker: 'SMP', currency: 'USD' }
        }
      })
    ).toBe('Sample Co (SMP · USD)')
    expect(
      formatEntity({
        key: 'instrument',
        name: 'Bitcoin',
        identifiers: {
          instrument: {
            category: 'crypto',
            symbol: 'BTC',
            network: 'bitcoin',
            contract: '0xabc'
          }
        }
      })
    ).toBe('Bitcoin (crypto: BTC / bitcoin / 0xabc)')
    expect(
      formatEntity({
        key: 'combined',
        name: 'NVIDIA',
        identifiers: {
          listing: { mic: 'XNAS', ticker: 'NVDA', currency: 'USD' },
          isin: 'US67066G1040',
          lei: '54930059H24B2M81C841',
          figi: { value: 'BBG000BBJQV0', level: 'share_class' }
        }
      })
    ).toBe(
      'NVIDIA (XNAS:NVDA · USD, ISIN US67066G1040, LEI 54930059H24B2M81C841, FIGI BBG000BBJQV0 · share class)'
    )
  })

  it('renders readable modified entity identifiers and never leaks raw JSON or 64-hex citation hashes', () => {
    const rendered = diffText(
      {
        ...baseDraft,
        entities: [
          {
            key: 'samsung',
            name: 'Samsung Electronics',
            identifiers: {
              listing: { mic: 'XKRX', ticker: '005930', currency: 'KRW' },
              figi: { value: 'BBG000BCG881', level: 'trading_venue' }
            }
          }
        ]
      },
      [
        { id: pageCiteId, title: 'Prior Filing' },
        { id: sugCiteId, title: 'FY26 Earnings Release' }
      ]
    )
    expect(rendered).toContain(
      'Entities: Samsung Electronics (XKRX:005930 · KRW, FIGI BBG000BCG881 · trading venue)'
    )
    expect(rendered).toContain('Peers: SK hynix')
    expect(rendered).toContain('[^Prior Filing]')
    expect(rendered).toContain('[^FY26 Earnings Release]')
    expect(rendered).toContain('[^cccccccc]')
    expect(rendered).not.toMatch(/[{}"]/)
    expect(rendered).not.toMatch(/[a-f0-9]{64}/)
  })
})
