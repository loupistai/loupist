import { assert, expect } from 'vitest'
import { fixture, nativeTest, openStorage } from './cold-profile.test-fixture'
import { closeProfileReceipts } from './receipt-client'
import { retireStorage } from './storage/client'
import { builtin } from './knowledge/builtin'
import { importWorld, promoteWorld } from './world/publisher'
import { authorizedWorldHits, projectWorld } from './knowledge/world-binding-snapshot'
import { WorldBindingAdapter } from './knowledge/world-binding-adapter'
import { encodeWorldHits } from './knowledge/world-exchange'

nativeTest(
  'builds graph and comparison citations only from evidence in the authorized chat cut',
  async () => {
    const { directory, start, prepare, close } = fixture()
    try {
      await prepare()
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
      const table = { input: { raw }, chat: true }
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
      const legacy = inventory.find((hit) => hit.legacyPrivate)
      assert(legacy && legacy.from === 'Private')
      const promoted = await promoteWorld(ctx, legacy.revisionId, () => {})
      await expect(promoteWorld(ctx, legacy.revisionId, () => {})).rejects.toThrow('stale')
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
    const { directory, start, prepare, close } = fixture()
    try {
      await prepare()
      let ctx = start()
      const raw =
        'symbol,period,metric,value,unit,currency,scope,basis\nGOOG,2024,revenue,11,USD,USD,group,reported\nGOOG,2025,revenue,22,USD,USD,group,reported'
      const ingest = async (input: { raw: string; connector?: string; rank?: 40 }) => {
        const { review } = await importWorld(ctx, { input })
        return importWorld(ctx, { input, review })
      }
      const { revisionIds } = await ingest({ raw })
      const connector = await ingest({ raw, connector: 'mcp:test', rank: 40 })
      const read = () => authorizedWorldHits((_view, fn) => fn(ctx), ctx.signal, false, true)
      expect(await read()).toEqual([])
      await expect(promoteWorld(ctx, connector.revisionIds![0], () => {})).rejects.toThrow('stale')
      const receipt = await promoteWorld(ctx, revisionIds![1], () => {})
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
