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

it('handles >8-word queries and Simplified-to-Traditional Chinese cross-script recall', () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(':memory:')
  try {
    const time = '2026-01-01T00:00:00.000Z'
    const pages = [
      lensPage.parse({
        id: 'entity/grid-interconnect',
        kind: 'entity',
        title: 'Thermal Reserve Adequacy Framework',
        body: 'Secured 18 MW under sovereign grid interconnect thermal reserve adequacy curtailment settlement rules.',
        revision: 1,
        updatedBy: 'agent',
        updatedAt: time,
        archived: false,
        restricted: false
      }),
      lensPage.parse({
        id: 'entity/hant-foundry',
        kind: 'entity',
        title: '積體電路先進封裝產能觀察',
        body: '先進封裝產能利用率達到91.2%，擴建測試線。',
        revision: 1,
        updatedBy: 'agent',
        updatedAt: time,
        archived: false,
        restricted: false
      })
    ]
    ensureIndex(db, { pages, citations: [] })
    expect(
      searchPages(
        db,
        'sovereign grid interconnect thermal reserve adequacy curtailment settlement framework details'
      )
    ).toEqual(['entity/grid-interconnect'])
    expect(searchPages(db, '积体电路先进封装产能')).toEqual(['entity/hant-foundry'])
  } finally {
    db.close()
  }
})

it('recovers rare terms across noisy prompts while keeping private matches out of public ranking', () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(':memory:')
  const page = (name: string, title: string, body: string) =>
    lensPage.parse({
      id: `theme/${name}`,
      kind: 'theme',
      title,
      body,
      revision: 1,
      updatedBy: 'user',
      updatedAt: '2026-01-01T00:00:00.000Z',
      archived: false,
      restricted: false
    })
  try {
    const pages = [
      page('grid', 'Curtailment settlement', 'Sovereign grid thermal reserve adequacy'),
      page('yen', 'Nordlicht AG', 'Konzerngewinn JPY 240億円, davon JPY 20億円 einmalig.'),
      page('usd', 'Nordlicht USA', 'Adjusted EBITDA USD 540M.\n## My Notes\nJPY 240億円'),
      page('mill', 'Papierfabrik', 'Rohstoffkosten des Frischfaserbedarfs'),
      page('robot', '産業用ロボット', '減速機の輸出規制で受注見通し変更。'),
      page('battery', '배터리 공급망', '음극재 가격과 재고'),
      page('foundry', '積體電路先進封裝產能觀察', '先進封裝產能利用率達到91.2%，擴建測試線。'),
      page('memory', 'HBM5', '封裝\n## My Notes\nPrivateMarker'),
      page('symbol', 'VW', 'Neue Daten'),
      page('other', 'Volkswagen', 'Neue Daten'),
      ...Array.from({ length: 128 }, (_, i) =>
        page(
          `report-${i}`,
          `Report ${i}`,
          'please review the current analysis and market volatility details financial demand company annual reports in depth avec des risques des problèmes 日本 分析 影响 前景 资料 请帮我 조사 내용 분석 지금 현재 요청 드립니다 기업 분석 결과 이번 분기 시장 세계'
        )
      )
    ]
    ensureIndex(db, { pages, citations: [] })
    for (const [id, query] of [
      [
        'grid',
        'Can you please review the annual reports in depth and describe grid curtailment settlement?'
      ],
      [
        'mill',
        'Quels sont les risques concernant les stocks de matières premières Rohstoffkosten?'
      ],
      [
        'robot',
        'この分野で今期予定していた輸出規制について業界の反応と今後の見通しをまとめてください'
      ],
      [
        'battery',
        '최근 발표된 새로운 자료 기반으로 이번 분기 시장 전망과 배터리의 음극재를 분석해 주세요'
      ],
      ['foundry', '请帮我按照之前的标准研究最近影响先进封装产能利用率的原因是什么？'],
      ['memory', '기업 분석 결과 지금 시장 가치 日本 新聞 业界 哪家公司 HBM5?'],
      [
        'symbol',
        'please review the current analysis and market volatility details financial demand company annual reports in depth regulations industrial equipment VW?'
      ],
      ['yen', 'Wie hoch ist der Konzerngewinn der Nordlicht AG ohne den Einmaleffekt in JPY?'],
      ['symbol', 'VW Neue']
    ]) {
      expect(searchPages(db, query)[0], query).toBe(`theme/${id}`)
    }
    expect(searchPages(db, 'JPY ２４０億円')).toEqual(['theme/yen'])
    const query = 'unmatched unseen hidden masked protected archived unrelated absent PrivateMarker'
    expect(searchPages(db, query)).toEqual([])
    expect(searchPages(db, query, true)).toEqual(['theme/memory'])
  } finally {
    db.close()
  }
})
