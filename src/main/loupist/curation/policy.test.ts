import { expect, it } from 'vitest'
import { fixture, nativeTest, openStorage } from '../cold-profile.test-fixture'
import { retireStorage } from '../storage/client'
import { curationPolicy, approved } from './policy'
import { createWorldProcessor } from '../processing/processor'
import { configurationLifetime, inspectWorld } from '../world/publisher'
import { binding } from '../processing/binding'
import { signalSchema } from '../../../shared/loupist/curation-signals'

it('deduplicates and isolates pending items, retains daily limits across restart and rejects a stale grant', async () => {
  const { directory, close } = fixture()
  const live = () => true
  const scope = 'x'.repeat(64)
  const signal = new AbortController().signal
  const item = { pageId: 'entity/one', kind: 'forecast_due' as const }
  const now = Date.UTC(2026, 1, 5)
  try {
    let storage = await openStorage(directory)
    expect(signalSchema.safeParse({ ...item, notes: 'private' }).success).toBe(false)
    for (let i = 0; i < 2; i++) {
      await storage.signals({ op: 'add', scope, item }, live, signal)
    }
    let policy = curationPolicy(storage, scope, live, signal)
    expect((await policy.read()).revision).toBeNull()
    await policy.configure(0, 'model-stamp')
    const grant = await policy.read()
    expect(await policy.reserve(grant.version, 'one', now)).toBe(true)
    expect(await policy.reserve(grant.version, 'one', now)).toBe(false)
    await retireStorage(directory)
    storage = await openStorage(directory)
    policy = curationPolicy(storage, scope, live, signal)
    expect(await storage.signals({ op: 'list', scope }, live, signal)).toEqual([item])
    expect(await storage.signals({ op: 'list', scope: 'other' }, live, signal)).toEqual([])
    expect(
      await storage.signals(
        { op: 'refresh', scope, items: [], pages: [], drain: [item] },
        live,
        signal
      )
    ).toEqual([])
    const first = { kind: 'contested_claim' as const, revisionId: 'a'.repeat(64) }
    const second = { kind: 'stale_claim' as const, revisionId: 'b'.repeat(64) }
    const refresh = (items: (typeof first | typeof second)[], world: 'overview' | string[]) =>
      storage.signals({ op: 'refresh', scope, items, pages: [], drain: [], world }, live, signal)
    await refresh([first, second], 'overview')
    expect(await refresh([], [first.revisionId])).toEqual([second])
    await storage.signals({ op: 'add', scope, item: first }, live, signal)
    expect(await refresh([], 'overview')).toEqual([first])
    expect(await policy.canReserve('two', now)).toBe(true)
    expect(await policy.reserve(grant.version, 'two', now)).toBe(true)
    expect(await policy.reserve(grant.version, 'three', now)).toBe(true)
    expect(await policy.reserve(grant.version, 'four', now)).toBe(false)
    await policy.configure(grant.version, null)
    await expect(policy.reserve(grant.version, 'four', now + 86400000)).rejects.toThrow()
  } finally {
    await close()
  }
})

nativeTest(
  'admits only a pinned background model and rechecks consent before provider output can be staged',
  async () => {
    const { prepare, start, close } = fixture()
    const route = { provider: 'local', model: 'mini' }
    const processor = createWorldProcessor(
      async () => ({
        stamp: 'b'.repeat(64),
        choices: [route],
        async execute({ beforeSend }) {
          await beforeSend()
          return '{"sentences":[]}'
        }
      }),
      configurationLifetime
    )
    try {
      await prepare()
      const ctx = start()
      await inspectWorld(ctx)
      const bound = binding(ctx, configurationLifetime(ctx.scope.owner))
      const off = await bound.access()
      expect(approved(off, off.revision)).toBe(false)
      const state = await processor.state(ctx)
      await processor.configure(ctx, route, state.revision)
      const snapshot = await bound.access()
      expect(approved(snapshot, null)).toBe(false)
      expect(approved(snapshot, snapshot.revision)).toBe(true)
      expect(approved({ ...snapshot, backgroundGrant: false }, snapshot.revision)).toBe(false)
      expect(approved({ ...snapshot, mode: 'chat' }, snapshot.revision)).toBe(false)
      let output = ''
      const result = await processor.curate(
        ctx,
        snapshot.revision,
        'test',
        async () => {},
        async (text) => {
          output = text
        }
      )
      expect(result.state.status).toBe('completed')
      expect(output).toBe('{"sentences":[]}')
      await processor.configure(ctx, null, (await processor.state(ctx)).revision)
      await expect(
        processor.curate(
          ctx,
          snapshot.revision,
          'test',
          async () => {},
          async () => {}
        )
      ).rejects.toThrow()
    } finally {
      await close()
    }
  }
)
