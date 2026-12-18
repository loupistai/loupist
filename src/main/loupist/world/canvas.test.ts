import { randomUUID } from 'node:crypto'
import { assert, expect } from 'vitest'
import { worldPage } from '../../../shared/loupist/world-query'
import { KnowledgeParams } from '../../../shared/rpc-contract/loupist-params'
import { fixture, nativeTest, openStorage } from '../cold-profile.test-fixture'
import { builtin } from '../knowledge/builtin'
import { retireStorage } from '../storage/client'

nativeTest('grouping keeps singleton identity and both directions of its cited links', async () => {
  const { prepare, directory, start, close } = fixture()
  try {
    await prepare()
    const ctx = start()
    const service = builtin(
      await openStorage(directory),
      'fixture',
      () => true,
      ctx.signal,
      () => {}
    )
    const run = (input: object) => {
      const request = KnowledgeParams.parse({
        selector: 'id:fixture',
        action: 'world',
        requestId: randomUUID(),
        ...input
      })
      assert(request.action === 'world')
      return service.run((_view, fn) => fn(ctx), request, undefined, true)
    }
    for (const [from, relation, to] of [
      ['Aster', 'supplies', 'Beryl'],
      ['Aster', 'owns', 'Beryl'],
      ['Aster', 'supplies', 'Cedar'],
      ['Dew', 'supplies', 'Aster']
    ]) {
      const source = `${from} ${relation} ${to}`
      await run({
        verb: 'propose',
        input: JSON.stringify({
          title: 'Record',
          source,
          start: 0,
          end: source.length,
          from,
          relation,
          to
        })
      })
    }
    const graph = { verb: 'graph', mode: 'neighborhood', limit: 1, canvasLimit: 500 }
    const all = worldPage.parse(await run({ ...graph, viewMode: 'all' }))
    expect(all.nodes).toHaveLength(4)
    expect(all.hits).toHaveLength(1)
    const aster = all.nodes.find((node) => node.label === 'Aster')
    assert(aster?.kind === 'entity')
    const grouped = worldPage.parse(await run({ ...graph, viewMode: 'grouped' }))
    expect(grouped.nodes).toHaveLength(2)
    expect(grouped.nodes).toContainEqual(aster)
    const group = grouped.nodes.find((node) => node.kind === 'supernode')
    assert(group?.memberCount === 3)
    expect(grouped.edges).toHaveLength(2)
    expect(grouped.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from: aster.id, to: group.id, evidenceCount: 3 }),
        expect.objectContaining({ from: group.id, to: aster.id, evidenceCount: 1 })
      ])
    )
  } finally {
    await retireStorage(directory)
    await close()
  }
})
