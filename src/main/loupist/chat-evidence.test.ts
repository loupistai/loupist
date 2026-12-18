import { assert, expect } from 'vitest'
import { fixture, nativeTest, openStorage } from './cold-profile.test-fixture'
import { closeProfileReceipts } from './receipt-client'
import { retireStorage } from './storage/client'
import { builtin } from './knowledge/builtin'
import { importWorld } from './world/publisher'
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
      const owner = 'b'.repeat(64)
      const base = { selector: 'id:fixture', action: 'world', requestId: 'read' } as const
      const run = (request: Parameters<typeof service.run>[1], scope?: string) =>
        service.run((_view, fn) => fn(ctx), request, undefined, false, scope)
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
        await run(
          { ...base, verb: 'propose', requestId: from, input },
          from === 'Private' ? undefined : owner
        )
      }
      const raw =
        'entity,ticker,venue,period,metric,unit,currency,basis,scope,value\n' +
        'Aster,ASTRSYN,XNAS,2024,revenue,USD,USD,reported,group,10\n' +
        'Beryl,BRLYSYN,XNAS,2024,revenue,USD,USD,reported,group,20'
      const table = { input: { raw }, chatScope: owner }
      const preview = await importWorld(ctx, table)
      expect(preview.batch.figures).toHaveLength(2)
      const { revisionIds } = await importWorld(ctx, { ...table, review: preview.review })
      await closeProfileReceipts(directory)
      ctx = start()
      const graph = { ...base, verb: 'graph' } as const
      const page = await run(graph, owner)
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
      const compare = await run({ ...base, verb: 'compare', from: 'Aster', to: 'Beryl' }, owner)
      expect(payload(compare)).toMatchObject({
        sharedRelations: ['supplies'],
        sharedNeighbors: [cedar.id],
        alignedMetrics: [{ left: revisionIds![0], right: revisionIds![1] }]
      })
      const hits = await authorizedWorldHits((_view, fn) => fn(ctx), ctx.signal, false, owner)
      expect(hits).toHaveLength(4)
      const figures = projectWorld(
        hits.filter((h) => h.observation),
        true
      )
      const binding = new WorldBindingAdapter(figures.subjects)
      expect(binding.resolveEntity({ key: 'a', name: 'Aster' })).toMatchObject({ status: 'bound' })
      expect(encodeWorldHits(hits)).not.toMatch(/Aster|Beryl|Cedar/)
      for (const hidden of [
        await run(graph),
        await run(graph, 'c'.repeat(64)),
        await run({ ...graph, asOf: '2099-01-01T00:00:00Z' }, owner)
      ]) {
        expect(hidden).toMatchObject({ entityCount: 0, hits: [] })
        expect(payload(hidden)).toMatchObject({ nodes: [], edges: [] })
      }
    } finally {
      await retireStorage(directory)
      await close()
    }
  }
)
