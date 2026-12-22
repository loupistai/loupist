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
    expect(attempts.map((a) => a.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
    expect(attempts[1]).toMatchObject({ reason: { message: 'stale' } })
    expect((await authorized(ctx, editor, ctx.signal)).revisions.map((r) => r.from)).toEqual([
      'Three',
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

nativeTest('publishes the committed part of an interrupted extraction as one refresh', async () => {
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
      await expect(
        publishArticleFacts(
          ctx,
          [fact('One'), fact('Two'), fact('Three')],
          'article',
          progress,
          () => {
            if (progress.added === 2) {
              throw new Error('cancelled')
            }
          }
        )
      ).rejects.toThrow('cancelled')
    } finally {
      stop()
    }
    expect(grant.aborted).toBe(true)
    expect(observed).toEqual([2])
    expect((await authorized(ctx, editor, ctx.signal)).revisions.map((r) => r.from)).toEqual([
      'Two',
      'One'
    ])
  } finally {
    await close()
  }
})

nativeTest(
  'renews a superseded desktop graph read only within the original configuration',
  async () => {
    const { prepare, start, scope, close } = fixture()
    try {
      await prepare()
      const ctx = start()
      await authorized(ctx, { scope, purpose: 'editor' }, ctx.signal)
      await editWorld(ctx, fact('Aster'), true, { desktop: true, chat: false })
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
          { desktop: true, chat: false, request: { mode: 'neighborhood' } }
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
