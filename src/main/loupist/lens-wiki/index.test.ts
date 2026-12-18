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
      "CREATE TABLE wiki_index (id TEXT PRIMARY KEY, fingerprint TEXT); CREATE TABLE lens_alerts(id TEXT PRIMARY KEY,state TEXT NOT NULL); INSERT INTO lens_alerts VALUES (1, 'sent')"
    )
    db.prepare("INSERT INTO wiki_index VALUES ('v1',?)").run(
      `${digest(JSON.stringify(pages))}:${digest(`${JSON.stringify(citations)}\n`)}`
    )
    ensureIndex(db, { pages, citations })
    for (const query of ['vendor', 'NVDA', 'SPCX', '005930']) {
      expect(searchPages(db, query)).toEqual([id])
    }
    expect(searchPages(db, 'Confidential')).toEqual([])
    expect(searchPages(db, 'Secret')).toEqual([])
    expect(searchPages(db, 'Secret', true)).toEqual([id])
    expect(db.prepare('SELECT state FROM lens_alerts').get()?.state).toBe('sent')
  } finally {
    db.close()
  }
})
