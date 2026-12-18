import { randomUUID } from 'node:crypto'
import { BrowserWindow } from 'electron'
import { assert, expect, vi } from 'vitest'
import type { WorldProcessingQueue } from '../../../shared/world-processing'
import { fixture, nativeTest, openStorage } from '../cold-profile.test-fixture'
import { key } from '../contract'
import type { WorldContext } from '../desktop-knowledge-graph'
import { builtin } from '../knowledge/builtin'
import { enqueueArticle } from '../knowledge/chat-extraction'
import { retireStorage } from '../storage/client'
import { parseProposal } from '../world/proposal'
import { authorized, configurationLifetime, inspectWorld } from '../world/publisher'
import { createWorldProcessor, type Capability } from './processor'

let processor: ReturnType<typeof createWorldProcessor>
vi.mock('../knowledge/desktop-processor', () => ({
  get worldProcessor() {
    return processor
  }
}))
vi.mock('electron', () => ({ BrowserWindow: { fromId: () => ({}) } }))
vi.mock('../world/consent', () => ({ confirmExtraction: async () => true }))

function session(ctx: WorldContext, sessionId: string, projectId = 'project'): WorldContext {
  const epoch = randomUUID()
  return {
    ...ctx,
    scope: { ...ctx.scope, sessionId, owner: JSON.stringify(['project', projectId]) },
    identity: {
      ...ctx.identity,
      epoch,
      sessionId,
      principal: {
        ...ctx.identity.principal,
        projectId,
        callerKey: key('desktop.reader', sessionId, 'world', epoch)
      }
    }
  }
}

const route = { provider: 'local', model: 'mini' }
function model() {
  const sent: string[] = []
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const capability: Capability = {
    choices: [route],
    stamp: 'c'.repeat(64),
    async execute({ beforeSend, signal, prompt }) {
      await beforeSend()
      const lines = prompt.split('\n')
      const { runId } = JSON.parse(lines.at(-2)!)
      const from = JSON.parse(lines.at(-1)!).split(' ')[0]
      sent.push(from)
      if (from === 'Aster') {
        entered.resolve()
        signal.addEventListener('abort', () => release.resolve(), { once: true })
        await release.promise
        signal.throwIfAborted()
      }
      return JSON.stringify({
        type: 'loupist.result',
        version: 1,
        runId,
        result: { from, relation: 'supplies', to: 'Cedar' }
      })
    }
  }
  processor = createWorldProcessor(async () => ({ ...capability }), configurationLifetime)
  return { sent, entered: entered.promise, release: release.resolve, capability }
}

async function selectModel(ctx: WorldContext, service = processor) {
  await inspectWorld(ctx)
  return service.configure(ctx, route, (await service.state(ctx)).revision)
}

function input(from: string, revision: string) {
  const source = `${from} supplies Cedar`
  return { source, start: 0, end: source.length, requestId: randomUUID(), revision }
}

nativeTest(
  'runs extractions FIFO across sessions, leaving another project and chat saves unblocked',
  async () => {
    const { directory, prepare, start, close } = fixture()
    try {
      await prepare()
      const storage = await openStorage(directory)
      const ctx = start()
      const a = session(ctx, 'alpha')
      const b = session(ctx, 'bravo')
      const c = session(ctx, 'charlie')
      const other = session(ctx, 'delta', 'other')
      const { sent, entered, release } = model()
      await selectModel(ctx)
      const service = builtin(
        storage,
        'fixture',
        () => true,
        ctx.signal,
        () => {}
      )
      const base = { selector: 'id:fixture', action: 'world' } as const
      const stage = (context: WorldContext, name: string) =>
        service.run((_view, run) => run(context), {
          ...base,
          verb: 'extract',
          requestId: name,
          input: `${name} supplies Cedar`
        })
      await Promise.all([stage(a, 'Aster'), stage(b, 'Beryl'), stage(c, 'Coral')])
      const pending = await service.pending()
      expect(pending).toHaveLength(3)
      const approve = (context: WorldContext, name: string) => {
        const ref = pending.find((d) => d.summary.startsWith(name))?.id
        assert(ref)
        return service.run(
          (_view, run) => run(context),
          { ...base, verb: 'apply', ref, requestId: randomUUID() },
          BrowserWindow.fromId(1)!
        )
      }
      const first = approve(a, 'Aster')
      await entered
      const second = approve(b, 'Beryl')
      const otherState = await selectModel(other)
      const separate = await processor.run(
        other,
        input('Delta', otherState.revision),
        parseProposal
      )
      expect(separate.state.status).toBe('completed')
      const third = approve(c, 'Coral')
      const saved = await service.run(
        (_view, run) => run(ctx),
        {
          ...base,
          verb: 'propose',
          requestId: 'chat',
          input: JSON.stringify({
            title: 'News',
            source: 'Echo supplies Cedar',
            start: 0,
            end: 19,
            from: 'Echo',
            relation: 'supplies',
            to: 'Cedar'
          })
        },
        undefined,
        false,
        true
      )
      expect(saved).toMatchObject({ status: 'committed' })
      expect(sent).toEqual(['Aster', 'Delta'])
      release()
      for (const result of await Promise.all([first, second, third])) {
        expect(result).toMatchObject({ status: 'committed' })
      }
      expect(sent).toEqual(['Aster', 'Delta', 'Beryl', 'Coral'])
      expect(await service.pending()).toEqual([])
      const { revisions } = await authorized(
        ctx,
        { scope: ctx.scope, purpose: 'editor' },
        ctx.signal
      )
      expect(revisions.map((r) => r.from)).toEqual(['Coral', 'Beryl', 'Aster', 'Echo'])
    } finally {
      await retireStorage(directory)
      await close()
    }
  }
)

nativeTest(
  'cancels a queued or active request only for its caller and drops aborted waiters',
  async () => {
    const { prepare, start, close } = fixture()
    try {
      await prepare()
      const ctx = start()
      const { sent, entered } = model()
      const { revision } = await selectModel(ctx)
      const run = (name: string, context: WorldContext) => {
        const request = input(name, revision)
        return { id: request.requestId, result: processor.run(context, request, parseProposal) }
      }
      const a = session(ctx, 'alpha')
      const b = session(ctx, 'bravo')
      const first = run('Aster', a)
      await entered
      const second = run('Beryl', b)
      const stop = new AbortController()
      const third = run('Coral', { ...ctx, signal: stop.signal })
      const fourth = run('Delta', b)
      await expect(processor.cancel(a, second.id)).rejects.toThrow('stale')
      stop.abort(new Error('session closed'))
      await expect(third.result).rejects.toThrow('session closed')
      await processor.cancel(session(ctx, 'bravo'), second.id)
      expect((await second.result).state.status).toBe('cancelled')
      expect(await processor.state(a)).toMatchObject({ status: 'running', requestId: first.id })
      await processor.cancel(a, first.id)
      expect((await first.result).state.status).toBe('cancelled')
      expect((await fourth.result).state.status).toBe('completed')
      expect(sent).toEqual(['Aster', 'Delta'])
    } finally {
      await close()
    }
  }
)

nativeTest(
  'publishes project queue transitions and limits previews and single-use cancellation to the submitting workspace',
  async () => {
    const { prepare, start, close } = fixture()
    const finish = Promise.withResolvers<void>()
    try {
      await prepare()
      const ctx = start()
      const { entered, sent } = model()
      const { revision } = await selectModel(ctx)
      const a = session(ctx, 'alpha')
      const b = session(ctx, 'bravo')
      const other = session(ctx, 'other', 'other')
      let latest: Promise<WorldProcessingQueue> | undefined
      const unsubscribe = processor.onQueueChanged((owner) => {
        if (owner === a.scope.owner) {
          latest = processor.activity(session(ctx, 'alpha'))
        }
      })
      const first = processor.run(a, input('Aster', revision), parseProposal)
      await entered
      const request = input('Beryl', revision)
      const second = processor.run(a, request, parseProposal)
      const snapshot = await latest
      assert(snapshot?.active && snapshot.queued[0])
      const active = snapshot.active.runId
      const queued = snapshot.queued[0].runId
      expect(snapshot).toEqual({
        recent: [],
        active: { runId: active, preview: 'Aster supplies Cedar', cancellable: true },
        queued: [{ runId: queued, preview: 'Beryl supplies Cedar', cancellable: true }]
      })
      expect(await processor.activity(other)).toEqual({ active: null, queued: [], recent: [] })
      expect(await processor.activity(b)).toEqual({
        recent: [],
        active: { runId: 'other-0', cancellable: false },
        queued: [{ runId: 'other-1', cancellable: false }]
      })
      await expect(processor.activity(b, active)).rejects.toThrow('stale')
      await expect(processor.activity(other, queued)).rejects.toThrow('stale')
      await processor.activity(session(ctx, 'alpha'), queued)
      expect((await second).state.status).toBe('cancelled')
      expect((await latest)?.queued).toEqual([])

      const committing = Promise.withResolvers<void>()
      const retry = processor.run(a, request, parseProposal, undefined, async () => {
        committing.resolve()
        await finish.promise
      })
      await expect(processor.activity(a, queued)).rejects.toThrow('stale')
      await processor.activity(a, active)
      expect((await first).state.status).toBe('cancelled')
      await committing.promise
      const promoted = await latest
      assert(promoted?.active)
      expect(promoted.active).toMatchObject({ preview: 'Beryl supplies Cedar', cancellable: false })
      await expect(processor.activity(a, promoted.active.runId)).rejects.toThrow('stale')
      finish.resolve()
      expect((await retry).state.status).toBe('completed')
      expect(await latest).toEqual({ active: null, queued: [], recent: [] })
      expect(sent).toEqual(['Aster', 'Beryl'])
      unsubscribe()
    } finally {
      finish.resolve()
      await close()
    }
  }
)

nativeTest(
  'drains only validated configuration changes and rejects stale queued account grants',
  async () => {
    const { prepare, start, close } = fixture()
    try {
      await prepare()
      const ctx = start()
      const { sent, entered, capability } = model()
      const { revision } = await selectModel(ctx)
      const first = processor.run(ctx, input('Aster', revision), parseProposal)
      const second = processor.run(ctx, input('Beryl', revision), parseProposal)
      await entered
      await expect(processor.configure(ctx, null, 'd'.repeat(64))).rejects.toThrow('stale')
      const updated = await processor.configure(ctx, route, revision)
      expect(updated.revision).not.toBe(revision)
      expect((await Promise.all([first, second])).map((r) => r.state.status)).toEqual([
        'cancelled',
        'cancelled'
      ])
      const next = (name: string) =>
        processor.run(ctx, input(name, updated.revision), parseProposal)
      expect((await next('Coral')).state.status).toBe('completed')
      const changing = processor.run(
        ctx,
        input('Delta', updated.revision),
        parseProposal,
        undefined,
        async () => {
          capability.stamp = 'e'.repeat(64)
        }
      )
      const stale = next('Echo')
      expect((await changing).state.status).toBe('completed')
      await expect(stale).rejects.toThrow('stale')
      expect(sent).toEqual(['Aster', 'Coral', 'Delta'])
    } finally {
      await close()
    }
  }
)

nativeTest(
  'keeps cancellation and duplicate proposal IDs scoped to the chat that requested extraction',
  async () => {
    const { prepare, start, close, directory } = fixture()
    try {
      await prepare()
      const storage = await openStorage(directory)
      const ctx = start()
      const { entered } = model()
      await selectModel(ctx)
      const service = (sessionId?: string) =>
        builtin(
          storage,
          'fixture',
          () => true,
          ctx.signal,
          () => {},
          sessionId
        )
      const reader: Parameters<ReturnType<typeof builtin>['run']>[0] = (_view, run) =>
        run(session(ctx, 'shared-desktop'))
      const base = { selector: 'id:fixture', action: 'world', requestId: 'same' } as const
      const request = { ...base, verb: 'extract', input: 'Aster supplies Cedar' } as const
      const [first, other] = await Promise.all([
        service('alpha').run(reader, request),
        service('bravo').run(reader, request)
      ])
      assert(
        first &&
          typeof first === 'object' &&
          'proposalId' in first &&
          typeof first.proposalId === 'string'
      )
      const ref = first.proposalId
      expect(other).not.toMatchObject({ proposalId: ref })
      const approval = service().run(
        reader,
        { ...base, verb: 'apply', ref },
        BrowserWindow.fromId(1)!
      )
      await entered
      const cancel = { ...base, requestId: 'cancel', verb: 'cancel', ref } as const
      await expect(service('bravo').run(reader, cancel)).rejects.toThrow('stale')
      await expect(service('alpha').run(reader, cancel)).resolves.toMatchObject({
        status: 'cancelled'
      })
      expect(await approval).toMatchObject({ status: 'cancelled' })
      expect(await service().pending()).toHaveLength(1)
    } finally {
      await retireStorage(directory)
      await close()
    }
  }
)

nativeTest('does not acknowledge a late cancel after the provider lost a reply', async () => {
  const { prepare, start, close } = fixture()
  const finish = Promise.withResolvers<void>()
  try {
    await prepare()
    const ctx = start()
    const recorded = Promise.withResolvers<void>()
    let lost = false
    const service = createWorldProcessor(async () => {
      if (lost) {
        recorded.resolve()
        await finish.promise
      }
      return {
        choices: [route],
        stamp: 'c'.repeat(64),
        async execute({ beforeSend }) {
          await beforeSend()
          lost = true
          throw new Error('lost reply')
        }
      }
    }, configurationLifetime)
    const request = input('Aster', (await selectModel(ctx, service)).revision)
    const run = service.run(ctx, request, parseProposal)
    await recorded.promise
    const late = service.cancel(ctx, request.requestId)
    finish.resolve()
    await expect(late).rejects.toThrow('stale')
    expect((await run).state.status).toBe('unknown')
  } finally {
    finish.resolve()
    await close()
  }
})

nativeTest(
  'an aborted session frees its active turn and all waiting slots at capacity',
  async () => {
    const { prepare, start, close } = fixture()
    try {
      await prepare()
      const ctx = start()
      const { entered, sent } = model()
      const { revision } = await selectModel(ctx)
      const stop = new AbortController()
      const caller = { ...ctx, signal: stop.signal }
      const startRun = (name: string) => processor.run(caller, input(name, revision), parseProposal)
      const active = startRun('Aster')
      await entered
      const turns = Promise.allSettled([
        active,
        ...Array.from({ length: 31 }, () => startRun('Beryl'))
      ])
      await expect(startRun('Coral')).rejects.toThrow('queue_unavailable')
      stop.abort(new Error('session closed'))
      const results = await turns
      expect(
        results.every((r) => r.status === 'rejected' && r.reason.message === 'session closed')
      ).toBe(true)
      const next = await processor.run(ctx, input('Delta', revision), parseProposal)
      expect(next.state.status).toBe('completed')
      expect(sent).toEqual(['Aster', 'Delta'])
    } finally {
      await close()
    }
  }
)

nativeTest(
  'pins only grounded, new article relationships to chat evidence across queue turns',
  async () => {
    const { prepare, start, close } = fixture()
    const release = Promise.withResolvers<void>()
    try {
      await prepare()
      const ctx = session(start(), 'alpha')
      const { capability } = model()
      const first = 'We supply Aster.'
      const second = 'Aster partners with Beryl.'
      const source = [first, second, 'Aster did not acquire Beryl.'].join('\n')
      capability.execute = async ({ beforeSend }) => {
        await beforeSend()
        await release.promise
        const partnership = { sentence: 2, from: 'Aster', relation: 'partners with', to: 'Beryl' }
        return JSON.stringify({
          result: [
            { sentence: 1, from: 'Cedar', relation: 'supply', to: 'Aster' },
            { ...partnership, sentence: 1 },
            { ...partnership, relation: 'acquires' },
            { ...partnership, sentence: 3, relation: 'acquire' },
            { ...partnership, from: 'Beryl', to: 'Aster' },
            { ...partnership, to: 'Echo' },
            { ...partnership, to: 'x'.repeat(257) },
            partnership,
            partnership
          ]
        })
      }
      const run = async (requestId: string) => {
        const finished = Promise.withResolvers<void>()
        const receipt = await enqueueArticle(
          (_view, read) => read(ctx),
          {
            selector: 'id:fixture',
            requestId,
            action: 'world',
            verb: 'extract',
            title: 'Agreement',
            url: 'https://example.org/news',
            publisher: 'Cedar',
            date: '2025-02-01',
            input: source
          },
          'owner',
          finished.resolve
        )
        return { receipt, done: finished.promise }
      }
      await inspectWorld(ctx)
      await expect(run('default')).rejects.toThrow('unset')
      const chat = await processor.configure(ctx, null, (await processor.state(ctx)).revision)
      expect(chat.mode).toBe('chat')
      await expect(run('direct')).rejects.toThrow('chat')
      expect((await processor.configure(ctx, 'unset', chat.revision)).mode).toBe('unset')
      await selectModel(ctx)
      const a = await run('one')
      const b = await run('two')
      await expect(processor.cancelChat(ctx, 'sibling', b.receipt.runId)).rejects.toThrow('stale')
      expect((await processor.activity(ctx)).active?.runId).toBe(a.receipt.runId)
      release.resolve()
      await Promise.all([a.done, b.done])
      expect((await processor.activity(ctx)).recent.map((row) => row.added)).toEqual([0, 2])
      const { revisions } = await authorized(
        ctx,
        { scope: ctx.scope, purpose: 'editor' },
        ctx.signal
      )
      expect(
        revisions.map((row) => [
          row.from,
          row.to,
          row.source.slice(row.start, row.end),
          row.audience === 'project'
        ])
      ).toEqual([
        ['Aster', 'Beryl', second, true],
        ['Cedar', 'Aster', first, true]
      ])
    } finally {
      release.resolve()
      await close()
    }
  }
)
