import { binding } from '../processing/binding'
import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import {
  getActiveRpcAgentSessionId,
  runWithActiveRpcCaller
} from '../../runtime/rpc/callers/active-call'
import { worldAssetAliases } from '../../../shared/asset-catalog'
import { fixture, nativeTest, openStorage } from '../cold-profile.test-fixture'
import { requireThat } from '../contract'
import { importQueue } from '../knowledge/ingest'
import { publishArticleFacts, readWorldPage } from './refresh'
import { withdraw } from './lifetime'
import { retireStorage } from '../storage/client'
import {
  authorized,
  configurationLifetime,
  editWorld,
  importWorld,
  invalidateWorldConfiguration,
  onKnowledgeCommit,
  worldReadLifetime
} from './publisher'

it('retires configuration and read grants only for the changed owner', () => {
  const signal = new AbortController().signal
  const changed = configurationLifetime('["project","first"]')
  const read = worldReadLifetime(signal, 'first')
  const other = worldReadLifetime(signal, 'other')
  const invalidate = invalidateWorldConfiguration(new Set())
  invalidate({ hostId: 'local', ownerKind: 'project', projectId: 'first' }, 2)
  expect(changed.aborted).toBe(true)
  expect(read.aborted).toBe(true)
  expect(other.aborted).toBe(false)
  expect(configurationLifetime('["project","first"]').aborted).toBe(false)
})

function fact(from: string) {
  const source = `${from} supplies Beryl`
  return {
    op: 'save',
    reviewed: true,
    available: true,
    requestId: randomUUID(),
    title: 'Disclosure',
    source,
    start: 0,
    end: source.length,
    from,
    relation: 'supplies',
    to: 'Beryl'
  } as const
}

nativeTest('keeps ownership and revision checks through overlapping chat saves', async () => {
  const { prepare, start, scope, close } = fixture()
  try {
    await prepare()
    const ctx = start()
    const editor = { scope, purpose: 'editor' } as const
    await authorized(ctx, editor, ctx.signal)
    const local = worldReadLifetime(ctx.signal, 'project')
    const other = worldReadLifetime(ctx.signal, 'other')
    const save = (session: string, expectedRevision?: number) =>
      runWithActiveRpcCaller(
        { kind: 'local-cli' },
        () =>
          editWorld(
            {
              ...ctx,
              check: () => requireThat(getActiveRpcAgentSessionId() === `chat-${session}`, 'denied')
            },
            fact(session),
            true,
            { desktop: false, chat: true, expectedRevision }
          ),
        `chat-${session}`
      )
    const attempts = await Promise.allSettled([save('One', 0), save('Two', 0), save('Three')])
    expect(attempts.map((a) => a.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled'])
    const [current] = (await authorized(ctx, editor, ctx.signal)).revisions
    await expect(
      editWorld(ctx, { ...fact('Edit'), previousRevisionId: current.revisionId }, true, {
        desktop: false,
        chat: true,
        expectedRevision: 0
      })
    ).rejects.toThrow('stale')
    expect((await authorized(ctx, editor, ctx.signal)).revisions.map((r) => r.from)).toEqual([
      'Three',
      'Two',
      'One'
    ])
    expect(local.aborted).toBe(true)
    expect(other.aborted).toBe(false)
  } finally {
    await close()
  }
})

nativeTest(
  'commits concurrent CLI imports once without rebasing a separate explicit review',
  async () => {
    const { prepare, start, directory, scope, close } = fixture()
    try {
      await prepare()
      const storage = await openStorage(directory)
      const ctx = start()
      const imports = importQueue(storage, 'fixture', () => {})
      const raw = (year: number) =>
        `symbol,period,metric,unit,currency,basis,scope,lang,value\n005930,${year},Revenue,USD,USD,GAAP,group,en,12.50`
      const input = { raw: raw(2021) }
      const { review } = await importWorld(ctx, { desktop: true, chat: false, input })
      const ingest = (year: number) =>
        imports.run(
          {
            selector: 'id:fixture',
            action: 'ingest',
            requestId: `batch-${year}`,
            input: raw(year)
          },
          false,
          (structured) => importWorld(ctx, structured),
          () => true
        )
      const [first, second] = await Promise.all([
        ingest(2022),
        ingest(2023),
        editWorld(ctx, fact('One'), true, { desktop: false, chat: false })
      ])
      expect(first).toMatchObject({ status: 'committed', saved: 1 })
      expect(second).toMatchObject({ status: 'committed', saved: 1 })
      await expect(importWorld(ctx, { desktop: true, chat: false, input, review })).rejects.toThrow(
        'stale'
      )
      const { revisions } = await authorized(ctx, { scope, purpose: 'editor' }, ctx.signal)
      expect(revisions).toHaveLength(3)
    } finally {
      await retireStorage(directory)
      await close()
    }
  }
)

nativeTest('publishes an article atomically and refreshes once across replay', async () => {
  const { prepare, start, scope, close } = fixture()
  try {
    await prepare()
    const ctx = start()
    const editor = { scope, purpose: 'editor' } as const
    await authorized(ctx, editor, ctx.signal)
    const progress = { added: 0 }
    const observed: number[] = []
    const stop = onKnowledgeCommit(() => observed.push(progress.added))
    const grant = worldReadLifetime(ctx.signal, 'project')
    try {
      const facts = [fact('One'), fact('Two'), fact('Three')]
      await publishArticleFacts(ctx, facts, 'article', progress, () => {})
      await publishArticleFacts(ctx, facts, 'article', progress, () => {})
      const result = await authorized(
        ctx,
        {
          scope,
          purpose: 'graph',
          bindingTerms: ['One'],
          retrieval: { desktop: false, chat: true, request: { mode: 'neighborhood' } }
        },
        ctx.signal
      )
      expect(result.hits?.map((hit) => hit.excerpt)).toEqual(['One supplies Beryl'])
    } finally {
      stop()
    }
    expect(grant.aborted).toBe(true)
    expect(observed).toEqual([3])
    expect((await authorized(ctx, editor, ctx.signal)).revisions.map((r) => r.from)).toEqual([
      'Three',
      'Two',
      'One'
    ])
  } finally {
    await close()
  }
})

nativeTest(
  'renews a superseded chat graph read only within the original configuration',
  async () => {
    const { prepare, start, scope, close } = fixture()
    try {
      await prepare()
      const ctx = start()
      await authorized(ctx, { scope, purpose: 'editor' }, ctx.signal)
      await editWorld(ctx, fact('Aster'), true, { desktop: false, chat: true })
      const refresh = (change: () => void) => {
        let pending = true
        return readWorldPage(
          {
            ...ctx,
            check() {
              ctx.check()
              if (pending) {
                pending = false
                change()
              }
            }
          },
          { desktop: false, chat: true, request: { mode: 'neighborhood' } }
        )
      }
      const page = await refresh(() => withdraw(scope.owner))
      expect(page?.hits).toContainEqual(
        expect.objectContaining({ excerpt: 'Aster supplies Beryl' })
      )
      await expect(
        refresh(() => {
          withdraw(scope.owner)
          invalidateWorldConfiguration(new Set())(
            { hostId: 'local', ownerKind: 'project', projectId: 'project' },
            2
          )
        })
      ).rejects.toThrow()
    } finally {
      await close()
    }
  }
)

nativeTest(
  'withdraws watchlist aliases from a warm desktop graph without changing saved claims',
  async () => {
    const { prepare, start, scope, close } = fixture()
    try {
      await prepare()
      const ctx = start()
      await authorized(ctx, { scope, purpose: 'editor' }, ctx.signal)
      for (const name of ['Aster', 'AST']) {
        await editWorld(ctx, fact(name), true, { desktop: true, chat: false })
      }
      const read = async (workspaceAliases: string[][]) => {
        const request = { mode: 'neighborhood' as const, workspaceAliases }
        const { page } = await authorized(
          ctx,
          { scope, purpose: 'graph', retrieval: { desktop: true, request } },
          ctx.signal
        )
        return page!
      }
      const aliases = worldAssetAliases([
        {
          id: '1',
          status: 'manual',
          asset: { name: 'Aster', ticker: 'AST', market: 'X', currency: 'USD' }
        }
      ])
      const joined = await read(aliases)
      expect(joined.entityCount).toBe(2)
      expect(joined.hits.map((hit) => hit.from).sort()).toEqual(['AST', 'Aster'])
      expect((await read([])).entityCount).toBe(3)
    } finally {
      await close()
    }
  }
)

nativeTest(
  'rolls back the whole article if a later row conflicts and keeps concurrent chat saves',
  async () => {
    const { prepare, start, scope, close } = fixture()
    try {
      await prepare()
      const ctx = start()
      const editor = { scope, purpose: 'editor' } as const
      await authorized(ctx, editor, ctx.signal)
      const one = fact('One')
      await expect(
        authorized(
          ctx,
          { ...editor, article: [one, { ...fact('Two'), requestId: one.requestId }] },
          ctx.signal
        )
      ).rejects.toThrow()
      expect((await authorized(ctx, editor, ctx.signal)).revisions).toEqual([])
      const progress = { added: 0 }
      await Promise.all([
        publishArticleFacts(ctx, [one, fact('Two')], 'article', progress, () => {}),
        editWorld(ctx, fact('Chat'), true, { desktop: false, chat: true, expectedRevision: 0 }),
        readWorldPage(ctx, { desktop: false, chat: true, request: { mode: 'neighborhood' } })
      ])
      expect(progress.added).toBe(2)
      expect(
        (await authorized(ctx, editor, ctx.signal)).revisions.map((r) => r.from).sort()
      ).toEqual(['Chat', 'One', 'Two'])
    } finally {
      await close()
    }
  }
)

nativeTest('an empty or fully withdrawn World has no current content', async () => {
  const { prepare, start, scope, close } = fixture()
  try {
    await prepare()
    const ctx = start()
    const editor = { scope, purpose: 'editor' } as const
    const has = async () =>
      (await authorized(ctx, { ...editor, manifestOnly: { chat: true } }, ctx.signal)).hasContent
    expect(await has()).toBe(false)
    const { revisionId } = await editWorld(ctx, fact('Aster'), true, {
      desktop: false,
      chat: true
    })
    expect(await has()).toBe(true)
    await editWorld(ctx, { op: 'remove', requestId: randomUUID(), revisionId }, true, {
      desktop: false,
      chat: true,
      expectedRevision: 1
    })
    expect(await has()).toBe(false)
  } finally {
    await close()
  }
})

nativeTest(
  'runs a graph read and receipt closure ahead of queued extraction reads and reservations',
  async () => {
    const { prepare, start, scope, close } = fixture()
    try {
      await prepare()
      const ctx = start()
      await authorized(ctx, { purpose: 'editor', scope }, ctx.signal)
      const { access: process } = binding(ctx, ctx.signal)
      const initial = await process({ op: 'read' })
      const stamp = 'a'.repeat(64)
      const { revision } = await process({
        op: 'configure',
        mode: 'model',
        revision: initial.revision,
        preference: {
          configuration: initial.configuration,
          stamp,
          route: { provider: 'local', model: 'mini' }
        }
      })
      const reserve = (runId: string) =>
        process({ op: 'reserve', revision, runId, requestId: randomUUID(), digest: stamp })
      const runId = randomUUID()
      await reserve(runId)
      const order: string[] = []
      await Promise.all([
        process({ op: 'read' }).then(() => order.push('active')),
        process({ op: 'read', runId }).then((result) => order.push(result.selected!.status)),
        reserve(randomUUID()).then(() => order.push('reserved')),
        process({ op: 'finish', revision, runId, status: 'failed' }).then(() =>
          order.push('finish')
        ),
        authorized(
          ctx,
          {
            scope,
            purpose: 'graph',
            retrieval: { desktop: true, request: { mode: 'neighborhood' } }
          },
          ctx.signal
        ).then(() => order.push('graph'))
      ])
      expect(order).toEqual(['active', 'graph', 'finish', 'failed', 'reserved'])
    } finally {
      await close()
    }
  }
)
