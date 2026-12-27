import { assert, expect } from 'vitest'
import { z } from 'zod'
import { join } from 'node:path'
import { fixture, nativeTest, openStorage } from '../../main/loupist/cold-profile.test-fixture'
import { closeProfileReceipts } from '../../main/loupist/receipt-client'
import { retireStorage } from '../../main/loupist/storage/client'
import { builtin } from '../../main/loupist/knowledge/builtin'
import { importQueue } from '../../main/loupist/knowledge/ingest'
import { importWorld, initializeWorld } from '../../main/loupist/world/publisher'
import { authorizedWorldHits } from '../../main/loupist/knowledge/world-binding-snapshot'
import { savePage } from '../../main/loupist/lens-wiki/authoring'
import { ensureIndex, listPages } from '../../main/loupist/lens-wiki/index'
import { withLens } from '../../main/loupist/lens-wiki/store'
import { recallResearch } from '../../cli/loupist/research-recall'
import { recordResearch } from '../../cli/loupist/research-record'
import { groupCitedSources } from '../../shared/loupist/lens-source-groups'
import { RuntimeClientError } from '../../cli/runtime/connection/types'
import { KnowledgeParams, LensParams } from '../../shared/rpc-contract/loupist-params'

nativeTest(
  'enforces Item 242 round-2 invariants across native journal, retrieval, recordResearch, and recallResearch',
  async () => {
    const { directory, start, close } = fixture()
    try {
      let storage = await openStorage(directory)
      let ctx = start()
      await initializeWorld(ctx)
      let service = builtin(
        storage,
        'fixture',
        () => true,
        ctx.signal,
        () => {}
      )
      let queue = importQueue(storage, 'fixture', () => {})
      const reopen = async () => {
        await retireStorage(directory)
        await closeProfileReceipts(directory)
        storage = await openStorage(directory)
        ctx = start()
        service = builtin(
          storage,
          'fixture',
          () => true,
          ctx.signal,
          () => {}
        )
        queue = importQueue(storage, 'fixture', () => {})
      }
      const runWorld = (request: Parameters<typeof service.run>[1], chat = true) =>
        service.run((_view, fn) => fn(ctx), request, undefined, false, chat)
      const runIngest = (
        request: Extract<ReturnType<typeof KnowledgeParams.parse>, { action: 'ingest' }>,
        chat = true
      ) =>
        queue.run(
          request,
          chat,
          (structured) => importWorld(ctx, structured),
          () => true
        )
      const base = { selector: 'id:fixture', action: 'world' } as const
      const figReceipt = z.object({
        status: z.string(),
        saved: z.number(),
        deduplicated: z.number().optional(),
        revisionIds: z.array(z.string())
      })
      const edgeReceipt = z.object({ status: z.string(), revisionId: z.string() })
      const incompleteReceipt = z.object({
        status: z.literal('incomplete'),
        issues: z.array(
          z.object({ row: z.number(), field: z.string().optional(), reason: z.string() })
        )
      })
      const graphHits = z.object({ hits: z.array(z.object({ data: z.string() })) })
      const parseHit = (data: string) =>
        z.object({ fromId: z.string(), from: z.string() }).parse(JSON.parse(data.split('\n')[1]))
      const lensRoot = join(directory, 'loupist', 'lens', 'fixture')

      async function mockCall<TResult>(method: string, params?: unknown) {
        let result: unknown
        if (method === 'investment.knowledge') {
          const parsed = KnowledgeParams.parse(params)
          try {
            result = parsed.action === 'ingest' ? await runIngest(parsed) : await runWorld(parsed)
          } catch (error) {
            if (error instanceof Error && error.message === 'entity_not_found') {
              throw new RuntimeClientError('entity_not_found', error.message)
            }
            throw error
          }
        } else {
          const req = LensParams.parse(params).lens
          result = withLens(lensRoot, (lib, db) => {
            ensureIndex(db, lib)
            if (req.action === 'page.show') {
              return {
                page: lib.pages.find((p) => p.id === req.id),
                citations: lib.citations.filter((c) => c.pageIds.includes(req.id!)),
                evolution: []
              }
            }
            return listPages(
              db,
              req,
              lib.pages.filter((p) => !p.archived && !p.restricted),
              undefined
            )
          })
        }
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test RPC bridge returns the exact payload requested by recordResearch/recallResearch.
        return { id: 't', ok: true as const, _meta: { runtimeId: 't' }, result: result as TResult }
      }

      // 1. Strict 0-LLM figure grounding via recordResearch (rejects bad, stores negative as -42500000).
      const baseFig = {
        entity: 'Aster',
        period: '2025-Q1',
        metric: 'operating_income',
        value: '42.5',
        unit: 'USD',
        currency: 'USD',
        scope: 'group',
        basis: 'reported',
        lang: 'en',
        scale: 'million',
        quote: 1
      }
      for (const [quote, override] of [
        ['Operating income was \u221242.5 million USD.', {}],
        ['Operating income was USD 42.5 million.', { scale: 'billion' }],
        ['Operating income was EUR 42.5 million.', {}],
        ['Gross margin was 42.5%.', {}],
        ['The values were 4, 2.5 and 9.', {}]
      ] as const) {
        await expect(
          recordResearch(
            { call: mockCall },
            'id:fixture',
            'bad-grounding',
            JSON.stringify({
              title: 'Check',
              quotes: [quote],
              figures: [{ ...baseFig, ...override }]
            })
          )
        ).rejects.toMatchObject({ code: 'invalid_argument' })
      }
      expect(await authorizedWorldHits((_view, fn) => fn(ctx), ctx.signal, false, true)).toEqual([])
      const negSaved = await recordResearch(
        { call: mockCall },
        'id:fixture',
        'neg-ok',
        JSON.stringify({
          title: 'Loss Report',
          quotes: ['Operating income was \u221242.5 million USD.'],
          figures: [{ ...baseFig, value: '-42.5' }]
        })
      )
      expect(negSaved.status).toBe('complete')
      const negHits = await authorizedWorldHits((_view, fn) => fn(ctx), ctx.signal, false, true)
      expect(negHits[0].observation?.value.value).toBe('-42500000')

      // 2. Durable batch intent across queue.clear() and reopen + no revival after withdrawal.
      const rowQ1 = {
        entity: 'Samsung Electronics',
        ticker: '005930',
        venue: 'XKRX',
        period: '2025-Q1',
        metric: 'operating_income',
        value: '42.5',
        unit: 'USD',
        currency: 'USD',
        scope: 'group',
        basis: 'reported',
        lang: 'en',
        scale: 'million'
      }
      const rowQ2 = { ...rowQ1, period: '2025-Q2' }
      const requestA = {
        action: 'ingest',
        selector: 'id:fixture',
        requestId: 'batch-a',
        title: 'First',
        url: 'https://example.org/doc',
        input: JSON.stringify([rowQ1])
      } as const
      const batchAParsed = figReceipt.parse(await runIngest(requestA))
      await expect(runIngest(requestA, false)).rejects.toThrow('request_conflict')
      queue.clear()
      await expect(runIngest(requestA, false)).rejects.toThrow('conflict')
      await expect(
        runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'batch-a',
          title: 'Changed',
          url: 'https://example.org/doc',
          input: JSON.stringify([rowQ1])
        })
      ).rejects.toThrow('conflict')
      queue.clear()
      await expect(
        runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'batch-a',
          title: 'First',
          url: 'https://example.org/doc',
          input: JSON.stringify([rowQ1, rowQ2])
        })
      ).rejects.toThrow('conflict')
      const batchB = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'batch-b',
          title: 'First',
          url: 'https://example.org/doc',
          input: JSON.stringify([rowQ1])
        })
      )
      expect(batchB).toMatchObject({
        saved: 0,
        deduplicated: 1,
        revisionIds: batchAParsed.revisionIds
      })
      await runWorld({
        ...base,
        verb: 'withdraw',
        requestId: 'rm-sam-fig',
        ref: batchAParsed.revisionIds[0]
      })
      await reopen()
      const batchBReplay = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'batch-b',
          title: 'First',
          url: 'https://example.org/doc',
          input: JSON.stringify([rowQ1])
        })
      )
      expect(batchBReplay.revisionIds).toEqual(batchAParsed.revisionIds)
      const afterFigWithdraw = await authorizedWorldHits(
        (_view, fn) => fn(ctx),
        ctx.signal,
        false,
        true
      )
      expect(
        afterFigWithdraw.some(
          (h) => h.observation?.measurement.metric === 'operating_income' && h.from === '005930'
        )
      ).toBe(false)

      // 3. Literal edge duplicate receipt survives withdrawal without cache clear.
      const edgeText = 'Samsung Electronics supplies Beryl'
      const edgeInput = JSON.stringify({
        title: 'Supply',
        source: edgeText,
        start: 0,
        end: edgeText.length,
        from: 'Samsung Electronics',
        relation: 'supplies',
        to: 'Beryl'
      })
      const edgeA = edgeReceipt.parse(
        await runWorld({ ...base, verb: 'propose', requestId: 'sam-edge-a', input: edgeInput })
      )
      const edgeB = edgeReceipt.parse(
        await runWorld({ ...base, verb: 'propose', requestId: 'sam-edge-b', input: edgeInput })
      )
      expect(edgeB.revisionId).toBe(edgeA.revisionId)
      for (const requestId of ['sam-edge-a', 'sam-edge-b']) {
        await expect(
          runWorld({ ...base, verb: 'propose', requestId, input: edgeInput }, false)
        ).rejects.toThrow('conflict')
      }
      await runWorld({ ...base, verb: 'withdraw', requestId: 'rm-sam-edge', ref: edgeA.revisionId })
      const edgeBRetry = edgeReceipt.parse(
        await runWorld({ ...base, verb: 'propose', requestId: 'sam-edge-b', input: edgeInput })
      )
      expect(edgeBRetry.revisionId).toBe(edgeA.revisionId)
      const afterEdgeWithdraw = await authorizedWorldHits(
        (_view, fn) => fn(ctx),
        ctx.signal,
        false,
        true
      )
      expect(afterEdgeWithdraw.some((h) => h.relation === 'supplies')).toBe(false)
      await expect(
        runWorld({
          ...base,
          verb: 'propose',
          requestId: 'sam-edge-b',
          input: JSON.stringify({ ...JSON.parse(edgeInput), title: 'Mutated' })
        })
      ).rejects.toThrow('conflict')

      // 4. URL-less figures with different documents both survive.
      const rowQ3 = { ...baseFig, period: '2025-Q3', quote: undefined }
      const noUrl1 = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'urlless-1',
          title: 'First',
          publisher: 'First',
          input: JSON.stringify([rowQ3])
        })
      )
      const noUrl2 = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'urlless-2',
          title: 'Another',
          publisher: 'Another',
          input: JSON.stringify([rowQ3])
        })
      )
      expect(noUrl1.saved).toBe(1)
      expect(noUrl2.saved).toBe(1)
      expect(noUrl2.revisionIds).not.toEqual(noUrl1.revisionIds)

      // 5. Cross-script 3rd name conflict across sequential commits (journal rebuild).
      const skRow = (entity: string, period: string, value: string) => ({
        entity,
        ticker: '000660',
        venue: 'XKRX',
        period,
        metric: 'operating_income',
        value,
        unit: 'USD',
        currency: 'USD',
        scope: 'group',
        basis: 'reported'
      })
      expect(
        figReceipt.parse(
          await runIngest({
            action: 'ingest',
            selector: 'id:fixture',
            requestId: 'sk-1',
            input: JSON.stringify([skRow('SK hynix', '2021-Q1', '11')])
          })
        ).saved
      ).toBe(1)
      expect(
        figReceipt.parse(
          await runIngest({
            action: 'ingest',
            selector: 'id:fixture',
            requestId: 'sk-2',
            input: JSON.stringify([skRow('SK하이닉스', '2021-Q2', '22')])
          })
        ).saved
      ).toBe(1)
      const sk3 = incompleteReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'sk-3',
          input: JSON.stringify([skRow('엘지화학', '2021-Q3', '33')])
        })
      )
      expect(sk3.issues[0].row).toBe(1)

      // 6. Rolling-URL Lens recall preserves each quote's original title and date.
      withLens(lensRoot, (lib) => {
        savePage(
          lib,
          {
            id: 'entity/aster',
            kind: 'entity',
            title: 'Aster',
            aliases: [],
            tags: [],
            entities: [],
            peers: [],
            body: '## Earnings\nQ1.[^c-q1] Q2.[^c-q2]'
          },
          0,
          [
            {
              id: 'c-q1',
              pageIds: ['entity/aster'],
              title: 'Q1 earnings update',
              sourceType: 'report',
              url: 'https://example.org/earnings',
              publishedAt: '2025-04-01',
              quote: 'Q1 passage',
              origin: 'external_source',
              capturedAt: '2025-04-02T00:00:00.000Z'
            },
            {
              id: 'c-q2',
              pageIds: ['entity/aster'],
              title: 'Q2',
              sourceType: 'report',
              url: 'https://example.org/earnings',
              publishedAt: '2025-07-01',
              quote: 'Q2 passage',
              origin: 'external_source',
              capturedAt: '2025-07-02T00:00:00.000Z'
            }
          ],
          'agent'
        )
      })
      const recalled = await recallResearch({ call: mockCall }, 'id:fixture', 'Aster', 'lens')
      assert(recalled.lens && 'pages' in recalled.lens)
      const recalledSources = recalled.lens.pages[0].sources ?? []
      expect(recalledSources).toHaveLength(2)
      expect(recalledSources.map((s) => [s.title, s.publishedAt])).toEqual([
        ['Q2', '2025-07-01'],
        ['Q1 earnings update', '2025-04-01']
      ])

      // 7. Starter-issuer redirect + 8. URL query canonicalization parity (?q=a+b vs ?q=a%20b).
      const redirectEdgeText = 'Samsung Electronics supplies Cedar'
      const samEdge2 = edgeReceipt.parse(
        await runWorld({
          ...base,
          verb: 'propose',
          requestId: 'sam-redirect-edge',
          input: JSON.stringify({
            title: 'Supply 2',
            source: redirectEdgeText,
            start: 0,
            end: redirectEdgeText.length,
            from: 'Samsung Electronics',
            relation: 'supplies',
            to: 'Cedar'
          })
        })
      )
      const preImport = graphHits.parse(
        await runWorld({
          ...base,
          verb: 'graph',
          mode: 'neighborhood',
          from: 'Samsung Electronics',
          requestId: 'g-pre'
        })
      )
      expect(preImport.hits.length).toBeGreaterThanOrEqual(1)
      const starterFromId = parseHit(preImport.hits[0].data).fromId
      expect(samEdge2.status).toBe('committed')

      const qPlus = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'url-plus',
          title: 'Search Doc',
          url: 'https://example.org/search?q=a+b',
          input: JSON.stringify([{ ...rowQ1, period: '2024-Q4' }])
        })
      )
      const qPct = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'url-pct',
          title: 'Search Doc',
          url: 'https://example.org/search?q=a%20b',
          input: JSON.stringify([{ ...rowQ1, period: '2024-Q4' }])
        })
      )
      expect(qPlus.saved).toBe(1)
      expect(qPct).toMatchObject({ saved: 0, deduplicated: 1, revisionIds: qPlus.revisionIds })

      const postImport = graphHits.parse(
        await runWorld({
          ...base,
          verb: 'graph',
          mode: 'neighborhood',
          from: starterFromId,
          requestId: 'g-post'
        })
      )
      expect(postImport.hits.length).toBeGreaterThanOrEqual(2)

      // 9. Round 2 P1 #1: unicode grouping spaces, leading dot, and explicit dimension markers.
      for (const [quote, override] of [
        ['Operating income was \u22121\u202f042.5 million USD.', {}],
        ['Operating income was \u2212.5 million USD.', { value: '5' }],
        ['Operating income was USD 1\u00a0234.5 million.', { value: '234.5' }],
        ['Operating income was 42.5 million US dollars.', { unit: 'EUR', currency: 'EUR' }],
        ['Gross margin (%) 42.5', { scale: undefined }],
        ['주당 42.5원', { scale: undefined, unit: 'KRW', currency: 'KRW', lang: 'ko' }]
      ] as const) {
        await expect(
          recordResearch(
            { call: mockCall },
            'id:fixture',
            'r2-bad-grounding',
            JSON.stringify({
              title: 'R2 Check',
              quotes: [quote],
              figures: [{ ...baseFig, ...override }]
            })
          )
        ).rejects.toMatchObject({ code: 'invalid_argument' })
      }
      const nnbspOk = await recordResearch(
        { call: mockCall },
        'id:fixture',
        'r2-nnbsp-ok',
        JSON.stringify({
          title: 'R2 Loss',
          quotes: ['Operating income was \u22121\u202f042.5 million USD.'],
          figures: [{ ...baseFig, period: '2026-Q1', value: '-1042.5' }]
        })
      )
      const nbspOk = await recordResearch(
        { call: mockCall },
        'id:fixture',
        'r2-nbsp-ok',
        JSON.stringify({
          title: 'R2 Gain',
          quotes: ['Operating income was USD 1\u00a0234.5 million.'],
          figures: [{ ...baseFig, period: '2026-Q2', value: '1234.5' }]
        })
      )
      expect(nnbspOk.status).toBe('complete')
      expect(nbspOk.status).toBe('complete')

      // 10. Round 2 P1 #2: same-URL dedup retains second-script alias across reopen.
      const skDocUrl = 'https://example.org/sk-r2-doc'
      const skUrl1 = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'r2-sk-en',
          title: 'First',
          url: skDocUrl,
          input: JSON.stringify([skRow('SK hynix', '2025-Q1', '42.5')])
        })
      )
      const skUrl2 = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'r2-sk-ko',
          title: 'First',
          url: skDocUrl,
          input: JSON.stringify([skRow('SK하이닉스', '2025-Q1', '42.5')])
        })
      )
      expect(skUrl1.saved).toBe(1)
      expect(skUrl2.saved).toBe(1)
      await reopen()
      const lgUrlConflict = incompleteReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'r2-lg-ko',
          title: 'First',
          url: skDocUrl,
          input: JSON.stringify([skRow('엘지화학', '2025-Q3', '33')])
        })
      )
      expect(lgUrlConflict.issues[0].field).toBe('subject')

      // 11. Round 2 P1 #3: ambiguous undated citation stays undated in both recall and renderer.
      const r2RollingUrl = 'https://example.org/r2-earnings'
      const r2Citations = [
        {
          id: 'r2-u0',
          pageIds: ['entity/r2-aster'],
          title: 'Earnings Release',
          sourceType: 'report' as const,
          url: r2RollingUrl,
          quote: 'FY2024 annual revenue rose 6%.',
          origin: 'external_source' as const,
          capturedAt: '2025-07-02T00:00:00.000Z'
        },
        {
          id: 'r2-q1',
          pageIds: ['entity/r2-aster'],
          title: 'Q1 Earnings Release',
          sourceType: 'report' as const,
          url: r2RollingUrl,
          publishedAt: '2025-04-01',
          quote: 'Q1 revenue fell 8%.',
          origin: 'external_source' as const,
          capturedAt: '2025-07-02T00:00:00.000Z'
        },
        {
          id: 'r2-q2',
          pageIds: ['entity/r2-aster'],
          title: 'Q2 Earnings Release',
          sourceType: 'report' as const,
          url: r2RollingUrl,
          publishedAt: '2025-07-01',
          quote: 'Q2 revenue grew 4%.',
          origin: 'external_source' as const,
          capturedAt: '2025-07-02T00:00:00.000Z'
        }
      ]
      const r2Body = '## Results\nFY.[^r2-u0] Q1.[^r2-q1] Q2.[^r2-q2]'
      withLens(lensRoot, (lib) => {
        savePage(
          lib,
          {
            id: 'entity/r2-aster',
            kind: 'entity',
            title: 'R2 Aster',
            aliases: [],
            tags: [],
            entities: [],
            peers: [],
            body: r2Body
          },
          0,
          r2Citations,
          'agent'
        )
      })
      const r2Recalled = await recallResearch({ call: mockCall }, 'id:fixture', 'R2 Aster', 'lens')
      assert(r2Recalled.lens && 'pages' in r2Recalled.lens)
      const r2CliSources = r2Recalled.lens.pages[0].sources ?? []
      const r2Renderer = groupCitedSources(r2Body, r2Citations)
      expect(r2CliSources).toHaveLength(3)
      expect(r2Renderer.groups).toHaveLength(3)
      expect(
        r2CliSources.find((s) => s.quotes.some((q) => q.citationId === 'r2-u0'))?.publishedAt
      ).toBeUndefined()
      expect(r2Renderer.byId.get('r2-u0')?.primary.publishedAt).toBeUndefined()

      // 12. Round 2 P1 #4: distinct 241-byte Korean URL-less titles survive reopen without collision.
      const koPrefix =
        '2025년 1분기 연결 재무제표 및 영업실적 공시 자료 한국채택국제회계기준에 따른 사업 부문별 손익과 부문 간 거래 및 주요 회계처리에 대한 상세 설명 자료 및 주석 첨부 문서'
      const longRow = [{ ...baseFig, period: '2026-Q3', quote: undefined }]
      const prelimSaved = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'r2-long-prelim',
          title: `${koPrefix} (잠정)`,
          publisher: 'Aster',
          input: JSON.stringify(longRow)
        })
      )
      await reopen()
      const finalSaved = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'r2-long-final',
          title: `${koPrefix} (확정)`,
          publisher: 'Aster',
          input: JSON.stringify(longRow)
        })
      )
      const finalDup = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'r2-long-final-dup',
          title: `${koPrefix} (확정)`,
          publisher: 'Aster',
          input: JSON.stringify(longRow)
        })
      )
      expect(prelimSaved.saved).toBe(1)
      expect(finalSaved.saved).toBe(1)
      expect(finalSaved.revisionIds).not.toEqual(prelimSaved.revisionIds)
      expect(finalDup).toMatchObject({
        saved: 0,
        deduplicated: 1,
        revisionIds: finalSaved.revisionIds
      })
      const longHits = (
        await authorizedWorldHits((_view, fn) => fn(ctx), ctx.signal, false, true)
      ).filter(
        (h) =>
          h.observation?.measurement.startUs === Date.UTC(2026, 6, 1) * 1000 &&
          h.observation?.measurement.endUs === Date.UTC(2026, 9, 1) * 1000
      )
      expect(longHits.map((h) => h.revisionId).sort()).toEqual(
        [prelimSaved.revisionIds[0], finalSaved.revisionIds[0]].sort()
      )
    } finally {
      await retireStorage(directory)
      await close()
    }
  }
)

nativeTest(
  'rejects unquoted figures and sibling World passages from a disputed Lens source',
  async () => {
    const { directory, start, close } = fixture()
    try {
      const storage = await openStorage(directory)
      const ctx = start()
      await initializeWorld(ctx)
      const service = builtin(
        storage,
        'fixture',
        () => true,
        ctx.signal,
        () => {}
      )
      const scopeKey = 'a'.repeat(64)
      const body = 'Aster supplies Beryl with advanced components for northern warehouse expansion.'
      await storage.lens(
        {
          scopeKey,
          actor: 'agent',
          request: {
            action: 'page.create',
            input: { id: 'note/earlier', kind: 'note', title: 'Earlier', body }
          }
        },
        () => true,
        ctx.signal
      )
      const echoed = body.replace('advanced', 'specialized')
      const queue = importQueue(storage, 'fixture', () => {})
      const result = await recordResearch(
        {
          async call<T>(method: string, params: unknown) {
            const run = () => {
              const request = KnowledgeParams.parse(params)
              if (request.action === 'ingest') {
                return queue.run(
                  request,
                  true,
                  (structured) => importWorld(ctx, structured),
                  () => true
                )
              }
              assert(request.action === 'world')
              return service.run((_view, fn) => fn(ctx), request, undefined, false, true)
            }
            const result =
              method === 'investment.lens'
                ? await storage.lens(
                    { scopeKey, actor: 'agent', request: LensParams.parse(params).lens },
                    () => true,
                    ctx.signal
                  )
                : await run()
            return {
              id: 'record',
              ok: true as const,
              _meta: { runtimeId: 'fixture' },
              // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the dispatch above parses both RPC payloads before calling their native services.
              result: result as T
            }
          }
        },
        'id:fixture',
        'mixed-evidence',
        JSON.stringify({
          title: 'Report',
          url: 'https://example.org/dispatch',
          quotes: [echoed, 'Cedar supplies Delta.', echoed.replace(' supplies ', '  supplies  ')],
          figures: [
            {
              entity: 'Aster',
              period: '2025-Q1',
              metric: 'operating_income',
              value: '42.5',
              unit: 'USD',
              currency: 'USD',
              scope: 'group',
              basis: 'reported'
            }
          ],
          lens: {
            id: 'note/new',
            title: 'New',
            revision: 0,
            heading: 'Supply',
            claims: [{ text: 'Finding', quotes: [1] }]
          },
          world: [
            { from: 'Aster', relation: 'supplies', to: 'Beryl', quote: 1 },
            { from: 'Cedar', relation: 'supplies', to: 'Delta', quote: 2 },
            { from: 'Aster', relation: 'supplies', to: 'Beryl', quote: 3 }
          ]
        })
      )
      expect(result).toMatchObject({
        status: 'failed',
        lens: { error: 'wiki_is_not_primary_evidence' },
        figures: { status: 'skipped' },
        summary: {
          committed: { lens: false, world: 0, figures: 0 },
          skipped: { world: 3, figures: 1 }
        }
      })
      const hits = await authorizedWorldHits((_view, fn) => fn(ctx), ctx.signal, false, true)
      expect(hits).toEqual([])
    } finally {
      await close()
    }
  }
)
