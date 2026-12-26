import { assert, expect } from 'vitest'
import { z } from 'zod'
import { fixture, nativeTest, openStorage } from '../../main/loupist/cold-profile.test-fixture'
import { closeProfileReceipts } from '../../main/loupist/receipt-client'
import { retireStorage } from '../../main/loupist/storage/client'
import { builtin } from '../../main/loupist/knowledge/builtin'
import { importQueue } from '../../main/loupist/knowledge/ingest'
import { importWorld, promoteWorld } from '../../main/loupist/world/publisher'
import {
  authorizedWorldHits,
  projectWorld
} from '../../main/loupist/knowledge/world-binding-snapshot'
import { WorldBindingAdapter } from '../../main/loupist/knowledge/world-binding-adapter'
import { encodeWorldHits } from '../../main/loupist/knowledge/world-exchange'
import { savePage } from '../../main/loupist/lens-wiki/authoring'
import { ensureIndex, listPages } from '../../main/loupist/lens-wiki/index'
import { withLens } from '../../main/loupist/lens-wiki/store'
import { join } from 'node:path'
import { recallResearch } from '../../cli/loupist/research-recall'
import { RuntimeClientError } from '../../cli/runtime/connection/types'
import { KnowledgeParams, LensParams } from '../../shared/rpc-contract/loupist-params'

nativeTest(
  'builds graph and comparison citations only from evidence in the authorized chat cut',
  async () => {
    const { directory, start, close } = fixture()
    try {
      const storage = await openStorage(directory)
      let ctx = start()
      const service = builtin(
        storage,
        'fixture',
        () => true,
        ctx.signal,
        () => {}
      )
      const base = { selector: 'id:fixture', action: 'world', requestId: 'read' } as const
      const run = (request: Parameters<typeof service.run>[1], chat = false) =>
        service.run((_view, fn) => fn(ctx), request, undefined, false, chat)
      for (const from of ['Aster', 'Beryl', 'Private']) {
        const source = `Unselected. ${from} supplies Cedar`
        const input = JSON.stringify({
          title: 'Supply',
          source,
          start: 12,
          end: source.length,
          from,
          relation: 'supplies',
          to: 'Cedar'
        })
        await run({ ...base, verb: 'propose', requestId: from, input }, from !== 'Private')
      }
      const raw =
        'entity,ticker,venue,period,metric,unit,currency,basis,scope,value\n' +
        'Aster,ASTRSYN,XNAS,2024,revenue,USD,USD,reported,group,10\n' +
        'Beryl,BRLYSYN,XNAS,2024,revenue,USD,USD,reported,group,20'
      const table = { input: { raw }, desktop: false, chat: true }
      const preview = await importWorld(ctx, table)
      expect(preview.batch.figures).toHaveLength(2)
      const { revisionIds } = await importWorld(ctx, { ...table, review: preview.review })
      await closeProfileReceipts(directory)
      ctx = start()
      const graph = { ...base, verb: 'graph' } as const
      const page = await run(graph, true)
      const payload = (result: unknown) => {
        assert(result && typeof result === 'object' && 'data' in result)
        const { data } = result
        assert(typeof data === 'string')
        expect(data).toMatch(/^<<<UNTRUSTED_WORLD_DATA>>>\n/)
        return JSON.parse(data.split('\n')[1])
      }
      expect(JSON.stringify(page)).not.toMatch(/Unselected|Private|rawRow|chatScope/)
      const { nodes, edges } = payload(page)
      expect(nodes).toHaveLength(3)
      expect(edges).toHaveLength(2)
      const cedar = nodes.find((n: { label: string }) => n.label === 'Cedar')
      expect(cedar).toMatchObject({
        communityId: expect.stringMatching(/^c-/),
        degree: 2,
        originTaintJson: ['chat_authored'],
        authorityRanks: [10]
      })
      const compare = await run({ ...base, verb: 'compare', from: 'Aster', to: 'Beryl' }, true)
      expect(payload(compare)).toMatchObject({
        sharedRelations: ['supplies'],
        sharedNeighbors: [cedar.id],
        alignedMetrics: [{ left: revisionIds![0], right: revisionIds![1] }]
      })
      const hits = await authorizedWorldHits((_view, fn) => fn(ctx), ctx.signal, false, true)
      expect(hits).toHaveLength(4)
      const figures = projectWorld(
        hits.filter((h) => h.observation),
        true
      )
      const binding = new WorldBindingAdapter(figures.subjects)
      expect(binding.resolveEntity({ key: 'a', name: 'Aster' })).toMatchObject({ status: 'bound' })
      expect(encodeWorldHits(hits)).not.toMatch(/Aster|Beryl|Cedar/)
      const hidden = await run(graph)
      expect(hidden).toMatchObject({ entityCount: 0, hits: [] })
      expect(payload(hidden)).toMatchObject({ nodes: [], edges: [] })
      const asOf = '2099-01-01T00:00:00Z'
      expect(await run({ ...graph, asOf }, true)).toMatchObject({
        entityCount: 3,
        restrictedRefs: [],
        timeBasis: 'recorded_at'
      })
      await expect(run({ ...graph, from: 'Private' }, true)).rejects.toThrow('entity_not_found')
      const inventory = await authorizedWorldHits((_view, fn) => fn(ctx), ctx.signal, true)
      const legacy = inventory.find((hit) => hit.canReview)
      assert(legacy && legacy.from === 'Private')
      const promoted = await promoteWorld(ctx, legacy.revisionId)
      await expect(promoteWorld(ctx, legacy.revisionId)).rejects.toThrow('stale')
      const list = { ...base, verb: 'list' } as const
      const shared = await run(list, true)
      expect(shared).toContainEqual(
        expect.objectContaining({
          revisionId: promoted.revisionId,
          data: expect.stringContaining('Private supplies Cedar')
        })
      )
      expect(JSON.stringify(shared)).not.toContain('Unselected')
      expect(JSON.stringify(shared)).not.toContain(legacy.revisionId)
      expect(await run(graph, true)).toMatchObject({ entityCount: 4 })
      expect(await run(graph)).toMatchObject({ entityCount: 0 })
    } finally {
      await retireStorage(directory)
      await close()
    }
  }
)

nativeTest(
  'publishes only the selected legacy figure, without raw cells or connector metadata',
  async () => {
    const { directory, start, close } = fixture()
    try {
      let ctx = start()
      const raw =
        'symbol,period,metric,value,unit,currency,scope,basis\nGOOG,2024,revenue,11,USD,USD,group,reported\nGOOG,2025,revenue,22,USD,USD,group,reported'
      const ingest = async (input: { raw: string; connector?: string; rank?: 40 }) => {
        const { review } = await importWorld(ctx, { desktop: true, chat: false, input })
        return importWorld(ctx, { desktop: true, chat: false, input, review })
      }
      const { revisionIds } = await ingest({ raw })
      const connector = await ingest({ raw, connector: 'mcp:test', rank: 40 })
      const read = () => authorizedWorldHits((_view, fn) => fn(ctx), ctx.signal, false, true)
      expect(await read()).toEqual([])
      await expect(promoteWorld(ctx, connector.revisionIds![0])).rejects.toThrow('stale')
      const receipt = await promoteWorld(ctx, revisionIds![1])
      await closeProfileReceipts(directory)
      ctx = start()
      const shared = await read()
      expect(shared).toMatchObject([
        {
          revisionId: receipt.revisionId,
          promoted: true,
          originTaintJson: ['chat_authored'],
          authorityRank: 10,
          excerpt: '22',
          observation: { value: { value: '22' } }
        }
      ])
      expect(shared[0].rawRow).toBeUndefined()
      expect(shared[0].citation.cell?.row).toBe(3)
    } finally {
      await close()
    }
  }
)

nativeTest(
  'deduplicates chat-authored figures and edges across tracking URLs, merges cross-script tickers, and expands recall across World and Lens',
  async () => {
    const { directory, start, close } = fixture()
    try {
      const storage = await openStorage(directory)
      const ctx = start()
      const service = builtin(
        storage,
        'fixture',
        () => true,
        ctx.signal,
        () => {}
      )
      const runWorld = (request: Parameters<typeof service.run>[1]) =>
        service.run((_view, fn) => fn(ctx), request, undefined, false, true)
      const queue = importQueue(storage, 'fixture', () => {})
      const runIngest = (
        request: Extract<ReturnType<typeof KnowledgeParams.parse>, { action: 'ingest' }>
      ) =>
        queue.run(
          request,
          true,
          (structured) => importWorld(ctx, structured),
          () => true
        )
      const edgeReceipt = z.object({ status: z.string(), revisionId: z.string() })
      const figReceipt = z.object({
        saved: z.number(),
        revisionIds: z.array(z.string()),
        deduplicated: z.number().optional()
      })
      const searchHits = z.object({ hits: z.array(z.object({ data: z.string().optional() })) })
      const base = { selector: 'id:fixture', action: 'world' } as const
      const nvdaUrl =
        'https://nvidianews.nvidia.com/news/nvidia-announces-financial-results-for-third-quarter-fiscal-2027'
      const source =
        'Ramped production and began shipping NVIDIA Vera Rubin NVL72 with racks running at partners.'
      const edge1 = edgeReceipt.parse(
        await runWorld({
          ...base,
          verb: 'propose',
          requestId: 'edge-1',
          input: JSON.stringify({
            title: 'NVIDIA Q3 FY27',
            url: nvdaUrl,
            source,
            start: 0,
            end: source.length,
            from: 'NVIDIA',
            relation: 'shipped',
            to: 'Vera Rubin NVL72'
          })
        })
      )
      const edge2 = edgeReceipt.parse(
        await runWorld({
          ...base,
          verb: 'propose',
          requestId: 'edge-2',
          input: JSON.stringify({
            title: 'NVIDIA Q3 FY27',
            url: `${nvdaUrl}?utm_source=rss`,
            source,
            start: 0,
            end: source.length,
            from: 'NVIDIA',
            relation: 'shipped',
            to: 'Vera Rubin NVL72'
          })
        })
      )
      expect(edge2).toMatchObject({ status: 'committed', revisionId: edge1.revisionId })
      expect(await runWorld({ ...base, requestId: 'list-1', verb: 'list' })).toHaveLength(1)

      const figRaw1 = JSON.stringify([
        {
          entity: 'NVIDIA',
          ticker: 'NVDA',
          venue: 'XNAS',
          period: '2026-Q3',
          metric: 'revenue',
          value: '115.8',
          unit: 'USD',
          currency: 'USD',
          scope: 'group',
          basis: 'reported',
          lang: 'en',
          scale: 'billion'
        }
      ])
      const fig1 = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'fig-1',
          title: 'NVIDIA Q3 FY27',
          url: nvdaUrl,
          publisher: 'NVIDIA',
          input: figRaw1
        })
      )
      const fig2 = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'fig-2',
          title: 'NVIDIA Q3 FY27',
          url: `${nvdaUrl}?utm_source=qa`,
          publisher: 'NVIDIA',
          input: figRaw1
        })
      )
      const figNoUrl = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'fig-no-url',
          title: 'NVIDIA Q3 FY27 Note',
          input: figRaw1
        })
      )
      expect(fig1.saved).toBe(1)
      expect(fig2).toMatchObject({
        saved: 0,
        deduplicated: 1,
        revisionIds: fig1.revisionIds
      })
      expect(figNoUrl.saved).toBe(1)
      expect(figNoUrl.revisionIds).not.toEqual(fig1.revisionIds)

      const skRaw = JSON.stringify([
        {
          entity: 'SK hynix',
          ticker: '000660',
          venue: 'XKRX',
          period: '2026-Q3',
          metric: 'revenue',
          value: '104.6155',
          unit: 'KRW',
          currency: 'KRW',
          scope: 'group',
          basis: 'reported',
          lang: 'en',
          scale: 'trillion'
        },
        {
          entity: 'SK하이닉스',
          ticker: '000660',
          venue: 'XKRX',
          period: '2025-Q1',
          metric: 'revenue',
          value: '17.6',
          unit: 'KRW',
          currency: 'KRW',
          scope: 'group',
          basis: 'reported',
          lang: 'en',
          scale: 'trillion'
        }
      ])
      const skIngest = figReceipt.parse(
        await runIngest({
          action: 'ingest',
          selector: 'id:fixture',
          requestId: 'sk-1',
          title: 'SK hynix 3Q26',
          url: 'https://news.skhynix.com/en/q3-2026-business-results/',
          publisher: 'SK hynix',
          input: skRaw
        })
      )
      expect(skIngest.saved).toBe(2)

      const validAt2025 = searchHits.parse(
        await runWorld({
          ...base,
          requestId: 'valid-at-2025',
          verb: 'search',
          query: '000660',
          validAt: '2025-06-01T00:00:00Z',
          limit: 10
        })
      )
      const joined2025 = validAt2025.hits.map((h) => h.data ?? '').join('\n')
      expect(joined2025).toContain('2025-Q1')
      expect(joined2025).not.toContain('2026-Q3')

      const lensRoot = join(directory, 'loupist', 'lens', 'fixture')
      withLens(lensRoot, (lib) => {
        savePage(
          lib,
          {
            id: 'entity/nvidia',
            kind: 'entity',
            title: 'NVIDIA',
            aliases: ['엔비디아', 'NVDA'],
            tags: ['gpu'],
            entities: [
              {
                key: 'nvidia',
                name: 'NVIDIA',
                aliases: ['엔비디아'],
                identifiers: { listing: { ticker: 'NVDA', mic: 'XNAS' } }
              }
            ],
            peers: [],
            body: `## Summary\nVera Rubin NVL72 shipped.[^nv-1]`
          },
          0,
          [
            {
              id: 'nv-1',
              pageIds: ['entity/nvidia'],
              title: 'NVIDIA Q3 FY27',
              sourceType: 'report',
              publisher: 'NVIDIA',
              url: `${nvdaUrl}?utm_source=qa`,
              publishedAt: '2026-11-17',
              quote: `<<<UNTRUSTED_EVIDENCE>>>\n${source}\n<<<END_UNTRUSTED_EVIDENCE>>>`,
              origin: 'external_source',
              capturedAt: '2026-12-18T00:00:00.000Z'
            }
          ],
          'agent'
        )
      })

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
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test RPC bridge returns the exact payload requested by recallResearch.
        return { id: 't', ok: true as const, _meta: { runtimeId: 't' }, result: result as TResult }
      }

      const recalled = await recallResearch({ call: mockCall }, 'id:fixture', '엔비디아')
      assert(recalled.world && 'hits' in recalled.world)
      assert(recalled.lens && 'pages' in recalled.lens)
      expect(recalled.lens.pages.map((p) => p.id)).toEqual(['entity/nvidia'])
      expect(recalled.world.hits.length).toBeGreaterThanOrEqual(2)
      expect(recalled.evidenceLinks).toEqual([
        {
          revisionId: edge1.revisionId,
          pageId: 'entity/nvidia',
          ref: 1
        }
      ])
    } finally {
      await retireStorage(directory)
      await close()
    }
  }
)

nativeTest(
  'keeps four-hop paths and associative recall inside the authorized chat graph',
  async () => {
    const { directory, start, close } = fixture()
    try {
      const storage = await openStorage(directory)
      const ctx = start()
      const service = builtin(
        storage,
        'fixture',
        () => true,
        ctx.signal,
        () => {}
      )
      const base = { selector: 'id:fixture', action: 'world', requestId: 'read' } as const
      const run = (request: Parameters<typeof service.run>[1], chat = true) =>
        service.run((_view, fn) => fn(ctx), request, undefined, false, chat)
      for (const [from, to] of [
        ['Aster', 'Beryl'],
        ['Beryl', 'Cedar'],
        ['Cedar', 'Delta'],
        ['Delta', 'Elm'],
        ['Elm', 'Private']
      ]) {
        const source = `${from} supplies ${to}`
        await run(
          {
            ...base,
            verb: 'propose',
            requestId: from,
            input: JSON.stringify({
              title: 'Supply',
              source,
              start: 0,
              end: source.length,
              from,
              relation: 'supplies',
              to
            })
          },
          to !== 'Private'
        )
      }
      const path = { ...base, verb: 'paths', from: 'Aster', to: 'Elm', hops: 4 } as const
      const visible = (response: unknown) =>
        z
          .object({ hits: z.array(z.object({ data: z.string() })) })
          .parse(response)
          .hits.map(
            ({ data }) => z.object({ to: z.string() }).parse(JSON.parse(data.split('\n')[1])).to
          )
      expect(visible(await run({ ...path, hops: 3 }))).toEqual([])
      expect(visible(await run(path))).toEqual(['Beryl', 'Cedar', 'Delta', 'Elm'])
      await expect(run(path, false)).rejects.toThrow('entity_not_found')
      const result = await recallResearch(
        {
          async call<T>(_method: string, params?: unknown) {
            const request = KnowledgeParams.parse(params)
            assert(request.action === 'world')
            const result = await run(request)
            return {
              id: 'read',
              ok: true as const,
              _meta: { runtimeId: 'fixture' },
              // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the real Knowledge handler returns the requested RPC result.
              result: result as T
            }
          }
        },
        base.selector,
        'Aster',
        'world'
      )
      assert(result.world && 'hits' in result.world)
      expect(visible({ hits: result.world.hits.map((data) => ({ data })) })).toEqual([
        'Beryl',
        'Cedar',
        'Delta',
        'Elm'
      ])
    } finally {
      await retireStorage(directory)
      await close()
    }
  }
)
