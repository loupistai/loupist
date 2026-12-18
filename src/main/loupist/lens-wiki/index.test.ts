import { expect, it } from 'vitest'
import { citationSnapshot, lensPage } from '../../../shared/loupist/lens-page'
import { digest } from './files'
import { ensureIndex, searchPages } from './index'

it('refreshes the derived index for listing and instrument IDs without exposing private evidence', () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(':memory:')
  try {
    const id = 'entity/aster'
    const time = '2026-01-01T00:00:00.000Z'
    const pages = [
      lensPage.parse({
        id,
        kind: 'entity',
        title: 'Aster',
        body: '## My Notes\nConfidential [^hidden]',
        revision: 1,
        updatedBy: 'user',
        updatedAt: time,
        archived: false,
        restricted: false,
        entities: [{ key: 'vendor', name: 'Aster', identifiers: { listing: { ticker: 'NVDA' } } }],
        peers: [
          {
            key: 'peer',
            name: 'Beryl',
            identifiers: { instrument: { category: 'equity', symbol: 'SPCX' } }
          },
          { key: 'other', name: 'Cedar', identifiers: { listing: { ticker: '005930' } } }
        ]
      })
    ]
    const citations = [
      citationSnapshot.parse({
        id: 'hidden',
        pageIds: [id],
        sourceType: 'note',
        title: 'Hidden',
        capturedAt: time,
        quote: 'Secret evidence',
        origin: 'user'
      })
    ]
    db.exec(
      "CREATE TABLE wiki_index (id TEXT PRIMARY KEY, fingerprint TEXT); CREATE VIRTUAL TABLE public_pages USING fts5(id UNINDEXED, title, content, tokenize='trigram'); CREATE TABLE lens_alerts(id TEXT PRIMARY KEY,state TEXT NOT NULL); INSERT INTO lens_alerts VALUES (1, 'sent')"
    )
    db.prepare("INSERT INTO wiki_index VALUES ('v1',?)").run(
      `v2:${digest(JSON.stringify(pages))}:${digest(`${JSON.stringify(citations)}\n`)}`
    )
    ensureIndex(db, { pages, citations })
    for (const query of ['vendor', 'NVDA', 'SPCX', '005930']) {
      expect(searchPages(db, query)).toEqual([id])
    }
    expect(searchPages(db, 'Confidential')).toEqual([])
    expect(searchPages(db, 'Secret')).toEqual([])
    expect(searchPages(db, 'Secret', true)).toEqual([id])
    expect(db.prepare('SELECT state FROM lens_alerts').get()?.state).toBe('sent')
    // Legacy 3-column table stays intact for v0.3.0-v0.3.3 downgrade rebuilds.
    expect(db.prepare('PRAGMA table_info(public_pages)').all()).toHaveLength(3)
  } finally {
    db.close()
  }
})

it('ranks title matches first, expands starter cross-lingual aliases, and supports multi-word fallback', () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(':memory:')
  try {
    const time = '2026-01-01T00:00:00.000Z'
    const pages = [
      lensPage.parse({
        id: 'theme/ai-semi',
        kind: 'theme',
        title: 'AI 반도체 동향',
        body: 'AI accelerators drive memory demand alongside Samsung Electronics.',
        revision: 1,
        updatedBy: 'agent',
        updatedAt: time,
        archived: false,
        restricted: false,
        tags: ['semiconductor']
      }),
      lensPage.parse({
        id: 'entity/samsung-electronics',
        kind: 'entity',
        title: 'Samsung Electronics',
        body: 'Memory and foundry producer.',
        revision: 1,
        updatedBy: 'agent',
        updatedAt: time,
        archived: false,
        restricted: false,
        entities: [
          {
            key: 'samsung',
            name: 'Samsung Electronics',
            identifiers: { listing: { ticker: '005930', mic: 'XKRX' } }
          }
        ]
      }),
      lensPage.parse({
        id: 'entity/ai-note',
        kind: 'entity',
        title: 'Other AI Vendor',
        body: 'Focuses on cloud software rather than silicon.',
        revision: 1,
        updatedBy: 'agent',
        updatedAt: time,
        archived: false,
        restricted: false
      })
    ]
    ensureIndex(db, { pages, citations: [] })
    expect(searchPages(db, 'AI 반도체')).toEqual(['theme/ai-semi'])
    expect(searchPages(db, '삼성전자')).toEqual(['entity/samsung-electronics'])
    expect(searchPages(db, 'AI')).toEqual(['theme/ai-semi', 'entity/ai-note'])
    expect(searchPages(db, 'AI 메모리 반도체')).toEqual(['theme/ai-semi', 'entity/ai-note'])
  } finally {
    db.close()
  }
})
