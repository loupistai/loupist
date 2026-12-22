import { fixture, nativeTest } from '../cold-profile.test-fixture'
import { importWorld } from '../world/publisher'
import { builtin } from '../knowledge/builtin'
import { createRequire } from 'node:module'
import Database from '../../sqlite/sync-database'
import { importQueue } from '../knowledge/ingest'
import { WorldBindingAdapter } from '../knowledge/world-binding-adapter'
import { encodeWorldBundle, importWorldBundle, listWorldImports } from '../knowledge/world-exchange'
import { importPreview } from '../../../shared/loupist/import'
import { worldPage, type WorldQuery } from '../../../shared/loupist/world-query'
import { authorizedWorldHits, projectWorld } from '../knowledge/world-binding-snapshot'
import { replay } from '../world/history'
import { reviewedChanges } from '../world/structured'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { build } from 'esbuild'
import { beforeAll, afterAll, it, expect } from 'vitest'
import { workerDirectory } from '../worker-directory.test-fixture'
import { profileStorage, retireStorage } from './client'
let root: string
const live = () => true
const scope = 'b'.repeat(64)
beforeAll(async () => {
  root = workerDirectory('loupist-profile-')
  await build({
    entryPoints: {
      worker: join(__dirname, 'loupist-worker-entry.ts')
    },
    outdir: root,
    outExtension: { '.js': '.cjs' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent'
  })
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})
function open(directory: string) {
  return profileStorage(
    directory,
    () => new Worker(join(root, 'worker.cjs'), { workerData: { directory } })
  )
}

it('rejects a fence hiding private notes with the specific error and keeps the user revision', async () => {
  const directory = await mkdtemp(join(root, 'sections-'))
  const storage = open(directory)
  const signal = new AbortController().signal
  const id = 'note/supply'
  const body = '## Analysis\nFirst\n## My Notes\nPrivate\n'
  try {
    await storage.lens(
      {
        scopeKey: scope,
        actor: 'user',
        request: { action: 'page.create', input: { id, kind: 'note', title: 'Supply', body } }
      },
      live,
      signal
    )
    await expect(
      storage.lens(
        {
          scopeKey: scope,
          actor: 'agent',
          direct: true,
          request: {
            action: 'page.patch',
            id,
            expectedRevision: 1,
            input: { body: '## Analysis\n~~~md\nunclosed\n' }
          }
        },
        live,
        signal
      )
    ).rejects.toMatchObject({
      code: 'user_owned_section_protected',
      message: 'user_owned_section_protected'
    })
    expect(
      await storage.lens(
        { scopeKey: scope, actor: 'user', request: { action: 'page.show', id } },
        live,
        signal
      )
    ).toMatchObject({ page: { revision: 1, body } })
  } finally {
    await retireStorage(directory)
  }
})

it('keeps imported World collections private, untrusted and isolated across retries and project switches', async () => {
  const directory = await mkdtemp(join(root, 'import-'))
  const owner = { directory, project: scope, current: live }
  const signal = new AbortController().signal
  const issuer = {
    key: 'a',
    name: 'Aster',
    aliases: ['별'],
    identifiers: {
      listing: { mic: 'XKRX', ticker: '001234' },
      figi: { level: 'trading_venue' as const, value: 'BBG000BCY388' }
    }
  }
  const value = '+9007199254740993.0200'
  const witness = {
    from: 'a',
    title: '별',
    recordedAt: '2026-01-01T00:00:00Z',
    excerpt: value,
    value,
    dimension: {
      metric: 'units',
      unit: 'shares',
      basis: 'reported',
      measurementScope: 'group',
      periodSelector: { mode: 'exact', period: '2025-Q4' } as const
    }
  }
  const payload = {
    entities: [issuer, { key: 'b', name: 'Beryl', aliases: ['별'] }],
    facts: [],
    observations: [witness]
  }
  const bundle = encodeWorldBundle(payload)
  try {
    open(directory)
    const attempts = await Promise.all([
      importWorldBundle(owner, signal, bundle),
      importWorldBundle(owner, signal, bundle)
    ])
    expect(attempts.map((a) => a.imported).sort()).toEqual([false, true])
    await retireStorage(directory)
    open(directory)
    await expect(importWorldBundle(owner, signal, bundle)).resolves.toEqual({ imported: false })
    for (const invalid of [
      bundle.replace('"from":"a"', '"from":"b"'),
      bundle.replace('"name":"Aster"', '"name":"other","name":"Aster"'),
      bundle.replace('"name":"Aster"', '"name":"Aster","authorityRank":50')
    ]) {
      await expect(importWorldBundle(owner, signal, invalid)).rejects.toThrow()
    }
    expect(() =>
      encodeWorldBundle({ ...payload, observations: [{ ...witness, from: 'missing' }] })
    ).toThrow('unknown_entity')
    expect(() =>
      encodeWorldBundle({ ...payload, entities: [{ ...issuer, name: '/Users/private/profile' }] })
    ).toThrow('private_world_content')
    expect(await listWorldImports({ ...owner, project: 'other' }, signal)).toEqual([])
    const worlds = await listWorldImports(owner, signal)
    expect(worlds).toMatchObject([{ origin: 'imported_bundle', authorityRank: 10 }])
    const adapter = new WorldBindingAdapter([], worlds)
    expect(adapter.resolveEntity({ key: 'x', name: '별' }).status).toBe('ambiguous')
    expect(
      adapter.resolveEntity({
        ...issuer,
        identifiers: { listing: { mic: 'XKRX', ticker: '1234' } }
      }).status
    ).toBe('unbound')
    const binding = adapter.resolveEntity(issuer)
    expect(binding).toMatchObject({ status: 'bound', matchedBy: 'figi' })
    if (binding.status !== 'bound') {
      throw new Error('unbound')
    }
    expect(adapter.getObservations(binding.localWorldId)).toMatchObject([
      { value, imported: true, restricted: true }
    ])
    await expect(listWorldImports({ ...owner, current: () => false }, signal)).rejects.toThrow(
      'denied'
    )
    const more = ['Cedar', 'Delta', 'Cedar'].map((name) =>
      encodeWorldBundle({ entities: [{ key: 'a', name }], facts: [], observations: [] })
    )
    const results = await Promise.all(more.map((text) => importWorldBundle(owner, signal, text)))
    expect(results.map((r) => r.imported)).toEqual([true, true, false])
    expect((await listWorldImports(owner, signal)).map((w) => w.entities[0].name)).toEqual([
      'Aster',
      'Cedar',
      'Delta'
    ])
  } finally {
    await retireStorage(directory)
  }
})

const binary = process.env.LOUPIST_TEST_KNOWLEDGE_ADDON
it.skipIf(!binary)(
  'retains contested witnesses in an exact Lens comparison from a multilingual CSV',
  async () => {
    const directory = await mkdtemp(join(root, 'offline-'))
    const storage = open(directory)
    const addon = createRequire(import.meta.url)(binary!)
    const session = randomUUID()
    const path = join(directory, 'knowledge-v1.sqlite')
    const word = new Int32Array(new SharedArrayBuffer(4))
    const invoke = (command: object) => {
      const result = JSON.parse(
        addon.knowledgeV1(
          JSON.stringify({ session, command }),
          ...('action' in command ? [word] : [])
        )
      )
      if (result.Err) {
        throw new Error(String(result.Err))
      }
      return result.Ok
    }
    const identity = {
      ownerKind: 'project',
      storeWorkspaceId: 'store',
      principal: {
        hostId: 'local',
        projectId: 'fixture',
        workspaceId: 'folder:one',
        viewerId: 'viewer',
        callerKey: 'caller'
      },
      sessionId: 'session',
      epoch: 'epoch',
      actor: 'user'
    }
    const owner = JSON.stringify({ hostId: 'local', owner: { project: 'fixture' } })
    try {
      invoke({ op: 'open', path })
      const db = new Database(path)
      try {
        db.prepare('INSERT INTO scope_access VALUES(?,?,1,1)').run(owner, 'viewer')
        const doc = {
          settings: {
            fields: {
              version: 1,
              fields: [{ id: 'item', kind: 'text', label: 'Item' }],
              view: null,
              operations: []
            }
          },
          pins: []
        }
        db.prepare(
          "INSERT INTO config(scope,revision,parent,document,preview_hash,approved_by,request_id) VALUES(?,1,0,?,'a','b','c')"
        ).run(owner, JSON.stringify(doc))
      } finally {
        db.close()
      }
      const journal = (operation: object) =>
        invoke({
          op: 'author',
          identity,
          version: 1,
          scopeEpoch: '1',
          configRevision: '1',
          action: 'journal',
          request: { destination: scope, view: 'world', operation }
        })
      let generation = journal({ kind: 'create' })
      const queue = importQueue(storage, scope, () => {})
      const csv = async (...rows: string[]) => {
        const raw = ['symbol,period,metric,unit,currency,basis,scope,lang,value', ...rows].join(
          '\r\n'
        )
        const result = await queue.run(
          { selector: 'id:fixture', requestId: randomUUID(), action: 'ingest', input: raw },
          false,
          async ({ input, desktop, chat }) => {
            const op = { kind: 'structured', desktop, chat, generation, input }
            const preview = importPreview.parse(journal(op))
            const changes = reviewedChanges(
              input,
              preview,
              'viewer',
              scope,
              replay(scope, 'viewer', [])
            )
            generation = journal({ ...op, approval: { review: preview.review, changes } })
            return { ...preview, revisionIds: changes.map(({ object }) => object.revision) }
          },
          () => true
        )
        expect(result).toMatchObject({
          status: 'committed',
          saved: rows.length
        })
      }
      await csv(
        '005930,2024,매출액,USD,USD,GAAP,group,ko,12.50',
        '7203.T,2024,売上高,USD,USD,GAAP,group,ja,10',
        '005930,2024,조정 매출액,USD,USD,GAAP,group,ko,15',
        '7203.T,2024,Non-GAAP Revenue,USD,USD,GAAP,group,en,20',
        '7203.T,2024,Adjusted Revenue,USD,USD,GAAP,group,en,14'
      )
      const query = async (request: WorldQuery) =>
        worldPage.parse(journal({ kind: 'query', desktop: true, request }))
      await csv('005930,2024,Revenue,USD,USD,GAAP,group,en,9.25')
      const { hits } = await query({ mode: 'neighborhood' })
      const original = hits.find((hit) => hit.excerpt === '12.50')!
      const peer = hits.find((hit) => hit.excerpt === '10')!
      const { subjects } = projectWorld(hits, true)
      const left = subjects.find((row) => row.localWorldId === original.fromId)!
      const right = subjects.find((row) => row.localWorldId === peer.fromId)!
      const dimension = left.observations.find((row) => row.excerpt === '12.50')!.dimension
      const matrix = await storage.lens(
        {
          scopeKey: scope,
          actor: 'user',
          world: [subjects],
          request: {
            action: 'compare',
            input: { peers: [left.ref, right.ref], dimensions: [dimension] }
          }
        },
        live,
        new AbortController().signal
      )
      expect(matrix).toMatchObject([
        {
          cells: [
            { source: 'live', contested: true, values: ['9.25', '12.50'] },
            { source: 'live', contested: false, values: ['10'] }
          ]
        }
      ])
      expect(original.citation.cell).toMatchObject({ label: '매출액', shareClass: 'ordinary' })
    } finally {
      invoke({ op: 'close' })
      await retireStorage(directory)
    }
  }
)

const selector = 'id:folder:synthetic'
const notify = () => {}
nativeTest(
  'keeps native price imports out of World and replays the saved chart receipt',
  async () => {
    const { directory, start, prepare, close } = fixture()
    try {
      await prepare()
      const ctx = start()
      const storage = open(directory)
      const queue = importQueue(storage, scope, notify)
      const run = (input: string, requestId: string) =>
        queue.run(
          { selector, requestId, action: 'ingest', input },
          false,
          (structured) => importWorld(ctx, structured),
          live
        )
      for (const input of [
        'symbol,date,close\nABC,2025-01-01,42',
        '[{"symbol":"ABC","date":"2025-01-01","last":42}]'
      ]) {
        const requestId = randomUUID()
        const ticket = await run(input, requestId)
        expect(await run(input, requestId)).toEqual(ticket)
        await expect(run('other', requestId)).rejects.toThrow('request_conflict')
        if (!('chartId' in ticket) || typeof ticket.chartId !== 'string') {
          throw new Error('missing chart receipt')
        }
        const saved = await storage.chart(
          scope,
          { selector, objectId: ticket.chartId, command: { action: 'open' } },
          'user',
          live
        )
        expect(saved.state?.bars).toEqual([{ timestamp: 1735689600000, close: 42 }])
      }
      expect(await authorizedWorldHits((_view, fn) => fn(ctx), ctx.signal, true)).toEqual([])
    } finally {
      await retireStorage(directory)
      await close()
    }
  }
)

it('rejects a cancelled discard before writing the research queue', async () => {
  const directory = await mkdtemp(join(root, 'discard-'))
  try {
    const storage = open(directory)
    const row = { family: 'research' as const, scope }
    const ref = randomUUID()
    const raw = Buffer.from(
      JSON.stringify([{ id: ref, request: { action: 'world' }, expires: Number.MAX_SAFE_INTEGER }])
    )
    await storage.write(row, 0, raw, live)
    const stop = new AbortController()
    const service = builtin(storage, scope, live, stop.signal, notify)
    const result = service.run(
      async () => {
        throw new Error('unexpected reader')
      },
      { selector, requestId: randomUUID(), action: 'world', verb: 'discard', ref }
    )
    stop.abort()
    await expect(result).rejects.toThrow('denied')
    expect((await storage.read(row, live)).body).toEqual(raw)
  } finally {
    await retireStorage(directory)
  }
})
