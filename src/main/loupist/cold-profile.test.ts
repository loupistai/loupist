import {
  addonPath,
  addonSha256,
  fixture,
  nativeTest,
  openStorage
} from './cold-profile.test-fixture'
import Database from '../sqlite/sync-database'
import { sqlitePath } from '../../shared/filesystem/sqlite-path'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from 'vitest'
import { key } from './contract'
import { watchlistScope, worldDestination } from './investment-storage'
import { loadKnowledgeAddon } from './knowledge-addon'
import * as ownership from './storage/ownership.test-fixture'
import { evidence } from './world/history'
import { encode } from './world/upgrade-codec'
import { upgradeKnowledgeStage } from './knowledge-upgrade'
import { closeProfileReceipts } from './receipt-client'
import { authorized, importWorld, initializeWorld } from './world/publisher'
import { worldStorageState } from './knowledge/builtin-processing'
import { builtin } from './knowledge/builtin'
import { importQueue } from './knowledge/ingest'
import { authorizedWorldHits, projectWorld } from './knowledge/world-binding-snapshot'
import { WorldBindingAdapter } from './knowledge/world-binding-adapter'
import { watchEntityRef } from './asset-cache/entity-ref'
import { lensCheck } from '../../shared/loupist/lens-wiki'
import { evaluateCheck } from './lens-wiki/checks'
import { discoverLensSources, upgradeLens } from './lens-wiki/upgrade'
import { openWritableProfileStateDatabase } from '../persistence/profile-state/database/profile-state-database'
import { importProfileStateJson } from '../persistence/profile-state/documents/profile-state-documents'
import {
  encodeWorldHits,
  decodeWorldBundle,
  encodeWorldBundle,
  importWorldBundle,
  listWorldImports
} from './knowledge/world-exchange'
import { retireStorage } from './storage/client'

const desktopCaller = { desktop: true, chat: false } as const

nativeTest(
  'binds verified World witnesses locally without exporting restricted rows or local identities',
  async () => {
    const { start, close, scope } = fixture()
    try {
      const ctx = start()
      const edit = {
        op: 'save',
        requestId: randomUUID(),
        available: true,
        reviewed: true,
        title: 'Supply',
        url: 'https://reports.example.org/공시?rcpNo=20250101#details',
        from: 'Aster',
        relation: 'supplies',
        to: 'Beryl',
        source: 'Private preface. Aster supplies Beryl',
        start: 17,
        end: 37
      } as const
      await authorized(ctx, { scope, purpose: 'editor', ...desktopCaller, edit }, ctx.signal)
      const input = {
        raw: 'symbol,period,metric,unit,currency,basis,scope,lang,scale,value\r\n005930,2024-Q1,매출액,통화,KRW,reported,group,ko,억,7.010\r\n'
      }
      const preview = await importWorld(ctx, { ...desktopCaller, input })
      await importWorld(ctx, { ...desktopCaller, input, review: preview.review })
      const read = (desktop: boolean) =>
        authorizedWorldHits((_view, run) => run(ctx), ctx.signal, desktop)
      const hits = await read(true)
      expect(hits.find((hit) => hit.observation)?.rawRow).toEqual(
        expect.arrayContaining([
          { name: 'symbol', value: '005930' },
          { name: 'scale', value: '억' },
          { name: 'value', value: '7.010' }
        ])
      )
      const adapter = new WorldBindingAdapter(projectWorld(hits, true).subjects)
      const resolved = adapter.resolveEntity({
        key: 'stock',
        name: '삼성전자',
        identifiers: { listing: { mic: 'XKRX', ticker: '005930' } }
      })
      expect(resolved).toMatchObject({ status: 'bound', matchedBy: 'listing' })
      if (resolved.status !== 'bound') {
        throw new Error('unbound')
      }
      expect(adapter.getObservations(resolved.localWorldId)).toMatchObject([
        {
          period: '2024-Q1',
          value: '701000000',
          restricted: true,
          dimension: { currency: 'KRW', shareClass: 'ordinary' }
        }
      ])
      const encoded = encodeWorldHits(await read(false))
      expect(encodeWorldHits(hits)).toEqual(encoded)
      expect(encoded).not.toMatch(/005930|7\.010|Private preface/)
      for (const hit of hits) {
        expect(encoded).not.toContain(hit.revisionId)
        expect(encoded).not.toContain(hit.fromId)
      }
      const imported = decodeWorldBundle(encoded)
      expect(imported.facts).toMatchObject([
        { excerpt: 'Aster supplies Beryl', relation: 'supplies', url: edit.url }
      ])
      expect(imported.observations).toEqual([])
    } finally {
      await close()
    }
  }
)

nativeTest(
  'binds restricted figures to the cited World node and exact Watchlist or instrument identity after reopening',
  async () => {
    const { directory, scope, start, close } = fixture()
    try {
      const ctx = start()
      const source = '주성엔지니어링 supplies SK하이닉스'
      const edit = {
        op: 'save',
        requestId: randomUUID(),
        available: true,
        reviewed: true,
        title: 'Supply',
        source,
        start: 0,
        end: source.length,
        from: '주성엔지니어링',
        relation: 'supplies',
        to: 'SK하이닉스'
      } as const
      await authorized(ctx, { scope, purpose: 'editor', ...desktopCaller, edit }, ctx.signal)
      const input = {
        raw: `[
          {"entity":"주성엔지니어링","ticker":"036930","venue":"XKOS","quoteCurrency":"KRW","terms":"ordinary","period":"2024","metric":"revenue","unit":"KRW","currency":"KRW","scope":"group","basis":"reported","value":"12"},
          {"instrument":"crypto","entity":"Solana","network":"Solana","period":"2023","metric":"tvl","unit":"USDT","currency":"USDT","scope":"network","basis":"reported","value":"10"},
          {"instrument":"crypto","entity":"Solana","symbol":"SOL","network":"Solana","period":"2024","metric":"tvl","unit":"USDT","currency":"USDT","scope":"network","basis":"reported","value":"13"},
          {"instrument":"crypto","symbol":"BTC","period":"2024","metric":"tvl","unit":"USDT","currency":"USDT","scope":"network","basis":"reported","value":"14"}
        ]`
      }
      const preview = await importWorld(ctx, { ...desktopCaller, input })
      await importWorld(ctx, { ...desktopCaller, input, review: preview.review })
      await closeProfileReceipts(directory)
      const reopened = start()
      const hits = await authorizedWorldHits((_view, run) => run(reopened), reopened.signal, true)
      const world = new WorldBindingAdapter(projectWorld(hits, true).subjects)
      const listing = watchEntityRef({
        id: 'row',
        status: 'manual',
        asset: { name: '036930.KQ', market: 'KOSDAQ', currency: 'KRW' }
      })!
      const edge = hits.find((hit) => hit.relation === 'supplies')!
      for (const ref of [listing, { key: 'supplier', name: '주성엔지니어링' }]) {
        expect(world.resolveEntity(ref)).toMatchObject({
          status: 'bound',
          localWorldId: edge.fromId
        })
      }
      const mismatch = { ...listing.identifiers, isin: 'US0378331005' }
      expect(world.resolveEntity({ ...listing, identifiers: mismatch }).status).toBe('unbound')
      const periodSelector = { mode: 'exact', period: '2024' }
      const base = { unit: 'money', basis: 'reported', periodSelector }
      const check = (entity: typeof listing, dimension: object) => {
        const target = { kind: 'metric', entity, dimension: { ...base, ...dimension } }
        const rule = lensCheck.parse({
          id: 'limit',
          pageId: 'entity/sample',
          label: 'Limit',
          createdBy: 'user',
          createdAt: '2025-01-01T00:00:00Z',
          triggerWhen: { op: '>', decimal: '11' },
          target
        })
        return evaluateCheck(rule, world)
      }
      const revenue = {
        currency: 'KRW',
        metric: 'revenue',
        measurementScope: 'group',
        shareClass: 'ordinary'
      }
      const live = { source: 'live', state: 'triggered', save: false }
      expect(check(listing, revenue)).toMatchObject({ ...live, snapshot: { values: ['12'] } })
      const token = (symbol: string, network?: string) => {
        const instrument = { category: 'crypto' as const, symbol, network }
        return check(
          { key: symbol, name: symbol, identifiers: { instrument } },
          { currency: 'USDT', metric: 'tvl', measurementScope: 'network' }
        )
      }
      expect(token('SOL', 'Solana')).toMatchObject({ ...live, snapshot: { values: ['13'] } })
      expect(token('BTC')).toMatchObject({ ...live, snapshot: { values: ['14'] } })
      expect(token('SOL', 'Other').state).toBe('unbound')
      const reversed = new WorldBindingAdapter(projectWorld(hits.toReversed(), true).subjects)
      const instrument = { category: 'crypto' as const, symbol: 'SOL', network: 'Solana' }
      expect(
        reversed.resolveEntity({ key: 'sol', name: 'Solana', identifiers: { instrument } }).status
      ).toBe('bound')
      expect(encodeWorldHits(hits)).not.toMatch(/036930|USDT|XKOS/)
    } finally {
      await close()
    }
  }
)

nativeTest(
  'initializes an empty profile on first use without restoring revoked or changed access',
  async () => {
    const { scope, start, close, directory } = fixture()
    try {
      const missing = start(true)
      expect(await worldStorageState((_view, run) => run(missing))).toEqual({
        world: 'missing-binary',
        storage: { reason: 'storage_unavailable', stage: 'knowledge_addon' }
      })
      await closeProfileReceipts(directory)
      const ctx = start()
      const status = async () => (await worldStorageState((_view, run) => run(ctx))).world
      expect(existsSync(join(directory, 'loupist', 'knowledge-v1.sqlite'))).toBe(false)
      const editor = { purpose: 'editor', scope } as const
      await expect(authorized(ctx, { ...editor, passive: true }, ctx.signal)).rejects.toThrow(
        'setup-required'
      )
      expect(existsSync(join(directory, 'loupist', 'knowledge-v1.sqlite'))).toBe(false)
      await expect(
        initializeWorld({
          ...ctx,
          check() {
            throw new Error('denied')
          }
        })
      ).rejects.toThrow('denied')
      expect(await Promise.all([status(), status()])).toEqual(['empty', 'empty'])
      expect(existsSync(join(directory, 'loupist', 'knowledge-v1.sqlite'))).toBe(true)
      await expect(initializeWorld(ctx)).rejects.toThrow('conflict')
      const edit = {
        op: 'save',
        requestId: randomUUID(),
        reviewed: true,
        available: true,
        title: 'Products',
        source: 'X makes Y',
        start: 0,
        end: 9,
        from: 'X',
        relation: 'makes',
        to: 'Y'
      } as const
      expect(
        (await authorized(ctx, { ...editor, ...desktopCaller, edit }, ctx.signal)).receipt
          ?.requestId
      ).toBe(edit.requestId)
      const input = {
        raw: 'symbol,period,metric,unit,currency,basis,scope,lang,scale,value\r\n005930,2024-Q1,매출액,통화,KRW,reported,group,ko,억,7.010\r\n'
      }
      const preview = await importWorld(ctx, { ...desktopCaller, input })
      expect(preview.batch.figures).toHaveLength(1)
      await importWorld(ctx, { ...desktopCaller, input, review: preview.review })
      expect(await status()).toBe('ready')
      await closeProfileReceipts(directory)
      const next = start()
      const result = await authorized(next, editor, next.signal)
      expect(result.revisions.map((row) => row.from)).toEqual(['005930', 'X'])
      expect(result.revisions[0].source).toContain('7.010')
      expect(result.revisions[1].source).toBe('X makes Y')
      const change = async (sql: string) => {
        await closeProfileReceipts(directory)
        const db = new Database(join(directory, 'loupist', 'knowledge-v1.sqlite'))
        try {
          db.exec(sql)
        } finally {
          db.close()
        }
        return start()
      }
      const revised = await change(
        "INSERT INTO config(scope,revision,parent,document,rollback_from,preview_hash,approved_by,request_id) SELECT scope,2,1,document,NULL,preview_hash,approved_by,'second' FROM config"
      )
      await expect(authorized(revised, editor, revised.signal)).rejects.toThrow('setup-required')
      await initializeWorld(revised, async () => true)
      expect((await authorized(revised, editor, revised.signal)).revisions).toEqual(
        result.revisions
      )
      const revoked = await change('UPDATE scope_access SET enabled=0,epoch=2')
      await expect(initializeWorld(revoked, async () => true)).rejects.toThrow('denied')
      const granted = await change('UPDATE scope_access SET enabled=1,epoch=3')
      await initializeWorld(granted, async () => false)
      await expect(authorized(granted, editor, granted.signal)).rejects.toThrow('setup-required')
      await initializeWorld(granted, async () => true)
      expect((await authorized(granted, editor, granted.signal)).revisions).toEqual(
        result.revisions
      )
    } finally {
      await close()
    }
  }
)

nativeTest(
  'migrates 64 interrupted saves and reopens without the retired source',
  async () => {
    const { directory, scope, start, close } = fixture()
    try {
      let ctx = start()
      const destination = worldDestination('local', 'test', 'a'.repeat(64), scope)
      const root = join(directory, 'loupist', `world-${destination}`)
      mkdirSync(root, { recursive: true, mode: 0o700 })
      const path = join(root, 'changes.sqlite')
      const pending = Array.from({ length: 64 }, () => ({
        requestId: randomUUID(),
        fingerprint: 'f'.repeat(64)
      }))
      const legacy = new Database(path)
      try {
        legacy.exec(
          'PRAGMA application_id=0x574c4431; PRAGMA user_version=1; CREATE TABLE journal(singleton INTEGER PRIMARY KEY CHECK(singleton=1), body BLOB NOT NULL) STRICT'
        )
        legacy
          .prepare('INSERT INTO journal VALUES(1,?)')
          .run(encode(destination, { scopeEpoch: '1', configRevision: '1' }, [], pending))
      } finally {
        legacy.close()
      }
      chmodSync(path, 0o600)
      await initializeWorld(ctx)
      await closeProfileReceipts(directory)
      const store = join(directory, 'loupist', 'knowledge-v1.sqlite')
      const prior = new Database(store)
      try {
        prior.exec(
          'DELETE FROM journal_import; DELETE FROM world_head; DROP INDEX world_predecessor; DROP TABLE revision_access; PRAGMA user_version=5'
        )
      } finally {
        prior.close()
      }
      await upgradeKnowledgeStage(
        store,
        directory,
        {
          addonPath,
          addonSha256: addonSha256()
        },
        'test'
      )
      ctx = start()
      const editor = { purpose: 'editor', scope } as const
      const edit = {
        op: 'save',
        requestId: randomUUID(),
        reviewed: true,
        available: true,
        title: 'Fixture',
        source: 'X makes Y',
        start: 0,
        end: 9,
        from: 'X',
        relation: 'makes',
        to: 'Y'
      } as const
      const first = await authorized(ctx, { ...editor, ...desktopCaller, edit }, ctx.signal)
      expect(first.revisions).toHaveLength(1)
      const divergent = new Database(path)
      try {
        divergent.exec("UPDATE journal SET body=x'01'")
      } finally {
        divergent.close()
      }
      expect((await authorized(ctx, editor, ctx.signal)).revisions).toEqual(first.revisions)
      await closeProfileReceipts(directory)
      rmSync(path)
      const fresh = start()
      expect(await authorized(fresh, { ...editor, ...desktopCaller, edit }, fresh.signal)).toEqual(
        first
      )
      await closeProfileReceipts(directory)
      const db = new Database(join(directory, 'loupist', 'knowledge-v1.sqlite'))
      try {
        expect(
          db.prepare('SELECT count(*) AS n FROM world_receipt WHERE seq IS NULL').get()?.n
        ).toBe(64)
        db.exec('UPDATE route_access SET enabled=0')
      } finally {
        db.close()
      }
      const resumed = start()
      await expect(authorized(resumed, editor, resumed.signal)).rejects.toThrow()
    } finally {
      await close()
    }
  },
  { macOnly: true }
)

test('reopens imported World evidence at reduced trust without creating the native or Lens stores', async () => {
  const { directory, close } = fixture()
  const owner = { directory, project: 'a'.repeat(64), current: () => true }
  const signal = new AbortController().signal
  const bundle = encodeWorldBundle({
    entities: [{ key: 'a', name: 'Aster' }],
    facts: [
      {
        from: 'a',
        relation: 'supplies',
        object: 'Beryl',
        title: 'Report',
        excerpt: 'Aster supplies Beryl',
        recordedAt: '2026-01-01T00:00:00Z'
      }
    ],
    observations: []
  })
  try {
    await openStorage(directory)
    expect(await importWorldBundle(owner, signal, bundle)).toEqual({ imported: true })
    await retireStorage(directory)
    await openStorage(directory)
    expect(await importWorldBundle(owner, signal, bundle)).toEqual({ imported: false })
    expect(await listWorldImports(owner, signal)).toMatchObject([
      { authorityRank: 10, origin: 'imported_bundle', facts: [{ excerpt: 'Aster supplies Beryl' }] }
    ])
    expect(await listWorldImports({ ...owner, project: 'b'.repeat(64) }, signal)).toEqual([])
    expect(existsSync(join(directory, 'loupist', 'knowledge-v1.sqlite'))).toBe(false)
    expect(existsSync(join(directory, 'loupist', 'lens'))).toBe(false)
  } finally {
    await retireStorage(directory)
    await close()
  }
})

nativeTest(
  'opens authorized v5 conditions without writing to the journal and hides them on revocation',
  async () => {
    const { directory, start, close } = fixture()
    try {
      const { storage, opens } = ownership.observedStorage(directory)
      const ctx = start()
      const profile = { id: 'test', createdAt: 1 }
      const project = { id: 'project', createdAt: 2 }
      ctx.identity.principal.viewerId = key(
        'knowledge.local.viewer',
        profile.id,
        profile.createdAt,
        'local'
      )
      const corePath = join(directory, 'profile-state.db')
      const { db: core } = openWritableProfileStateDatabase(corePath, profile.id)
      try {
        importProfileStateJson(core, JSON.stringify({ projects: [project] }))
      } finally {
        core.close()
      }
      await initializeWorld(ctx)
      await closeProfileReceipts(directory)
      const path = join(directory, 'loupist', 'knowledge-v1.sqlite')
      const viewer = ctx.identity.principal.viewerId
      const destination = worldDestination('local', 'test', viewer, { ...ctx.scope, view: 'lens' })
      const scopeKey = watchlistScope('local', profile, 'project', project)
      const source = {
        scopeKey,
        scope: JSON.stringify({ hostId: 'local', owner: { project: 'project' } }),
        viewer,
        destination
      }
      const edit = {
        op: 'save',
        requestId: randomUUID(),
        reviewed: true,
        available: true,
        title: 'Rate',
        source: '2.00 %',
        start: 0,
        end: 4,
        from: 'X',
        relation: 'reports',
        to: 'Rate',
        lens: { measurement: 'Rate', unit: '%', support: '>1', requires: [], when: 'supported' }
      } as const
      const { object, selection } = evidence(destination, edit)
      const ref = object.revision
      const addon = await loadKnowledgeAddon(addonPath, addonSha256())
      const session = randomUUID()
      const word = new Int32Array(new SharedArrayBuffer(4))
      const invoke = (command: object) => {
        const response = JSON.parse(
          addon.dispatch(
            JSON.stringify({ session, command }),
            ...('action' in command ? [word] : [])
          )
        )
        if (response.Err) {
          throw new Error(String(response.Err))
        }
        return response.Ok
      }
      const journal = (operation: object) =>
        invoke({
          op: 'author',
          identity: ctx.identity,
          version: 1,
          scopeEpoch: '1',
          configRevision: '1',
          action: 'journal',
          request: { destination, view: 'lens', operation }
        })
      invoke({ op: 'open', path: sqlitePath(path) })
      try {
        journal({ kind: 'create' })
        const { generation, stamp } = journal({ kind: 'manifest' })
        journal({
          kind: 'commit',
          ...desktopCaller,
          generation,
          stamp,
          restricted: false,
          fingerprint: key('world.intent', destination, edit),
          change: {
            author: viewer,
            recordedAt: '2026-01-01T00:00:00Z',
            edit
          },
          capture: { object, selection }
        })
      } finally {
        invoke({ op: 'close' })
      }
      const predecessor = new Database(path)
      try {
        const row = predecessor
          .prepare('SELECT body FROM world_revision WHERE destination=?')
          .get(destination)
        const body = JSON.stringify({
          ...JSON.parse(String(row?.body)),
          provenance: { origin: 'user-entered', unitBasis: 'user-declared-literal' }
        })
        predecessor.exec(
          'DROP INDEX world_predecessor; DROP TABLE revision_access; PRAGMA user_version=5'
        )
        predecessor
          .prepare('UPDATE world_revision SET body=?, checksum=? WHERE destination=?')
          .run(body, createHash('sha256').update(body).digest('hex'), destination)
      } finally {
        predecessor.close()
      }
      const adopt = await ownership.stageAdoption(
        directory,
        path,
        worldDestination('local', 'test', viewer, ctx.scope)
      )
      invoke({ op: 'upgrade', path: sqlitePath(path) })
      invoke({ op: 'close' })
      const original = readFileSync(path)
      const sources = discoverLensSources(path, profile, corePath)
      expect(sources.get(scopeKey)).toEqual(source)
      const root = join(directory, 'loupist', 'lens', scopeKey)
      expect(upgradeLens(root, 1, path, source)).toEqual({ rebuilt: true })
      expect(upgradeLens(root, 1, path, source)).toEqual({ rebuilt: false })
      const show = (actor: 'user' | 'agent') =>
        storage.lens(
          {
            scopeKey,
            actor,
            source,
            request: { action: 'page.show', id: ref }
          },
          () => true,
          ctx.signal
        )
      const resumed = start()
      resumed.identity.principal.viewerId = viewer
      const migrated = await show('user')
      expect(migrated).toMatchObject({
        readOnly: true,
        page: { revision: 1, restricted: true, body: expect.stringContaining('2.00 %') },
        citations: [{ quote: '2.00 %' }],
        checks: [
          {
            enabled: false,
            triggerWhen: { op: '>', decimal: '1' },
            lastSnapshot: { values: ['2.00'] }
          }
        ]
      })
      expect(await show('user')).toEqual(migrated)
      await expect(show('agent')).rejects.toThrow('page_not_found')

      await closeProfileReceipts(directory)
      const unchanged = readFileSync(path)
      expect(unchanged.length).toBe(original.length)
      expect(unchanged.equals(original)).toBe(true)
      const active = start()
      active.identity.principal.viewerId = viewer
      const editor = { scope: active.scope, purpose: 'editor' } as const
      const save = { ...edit, requestId: randomUUID(), lens: undefined }
      await authorized(active, { ...editor, ...desktopCaller, edit: save }, active.signal)
      await ownership.exerciseOwnership(
        active,
        directory,
        opens,
        () => show('user'),
        migrated,
        () => adopt({ addonPath, addonSha256: addonSha256() })
      )
      start()
      await expect(show('user')).rejects.toThrow('page_not_found')
      ownership.omitEvidencePin(root)
      await expect(show('user')).rejects.toThrow('page_not_found')
    } finally {
      await close()
    }
  },
  { timeout: 30000 }
)

nativeTest(
  'rejects CLI overwrite and withdrawal of a desktop World paste at the same rank',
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
      const run = (request: Parameters<typeof service.run>[1], desktop = false) =>
        service.run(
          (view, fn) => fn({ ...ctx, scope: { ...ctx.scope, view } }),
          request,
          undefined,
          desktop
        )
      const fact = {
        title: 'Rate',
        source: '2.00 %',
        start: 0,
        end: 4,
        from: 'X',
        relation: 'reports',
        to: 'Rate'
      }
      const base = { selector: 'id:fixture', action: 'world' as const }
      const proposal = {
        ...base,
        requestId: 'paste',
        verb: 'propose',
        input: JSON.stringify(fact)
      } as const
      const saved = await run(proposal, true)
      if (
        !saved ||
        typeof saved !== 'object' ||
        !('revisionId' in saved) ||
        typeof saved.revisionId !== 'string'
      ) {
        throw new Error('missing revision')
      }
      const ref = saved.revisionId
      await expect(
        run({
          ...proposal,
          requestId: 'replace',
          input: JSON.stringify({ ...fact, source: '3.00 %', previousRevisionId: ref })
        })
      ).rejects.toThrow('denied')
      await expect(run({ ...base, requestId: 'remove', verb: 'withdraw', ref })).rejects.toThrow(
        'denied'
      )
      expect(await run({ ...base, requestId: 'list', verb: 'list' })).toEqual([
        expect.objectContaining({ revisionId: ref, data: expect.stringContaining('2.00 %') })
      ])
    } finally {
      await retireStorage(directory)
      await close()
    }
  }
)

nativeTest(
  'replays direct CLI facts and imports once and restricts replacement or retraction by rank',
  async () => {
    const { directory, scope, start, close } = fixture()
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
      const selector = 'id:fixture'
      const proposal = {
        selector,
        action: 'world',
        verb: 'propose',
        requestId: 'req-cli',
        input: JSON.stringify({
          title: 'Products',
          source: 'X makes Y',
          start: 0,
          end: 9,
          from: 'X',
          relation: 'makes',
          to: 'Y'
        })
      } as const
      const run = (request: Parameters<typeof service.run>[1], desktop = false) => {
        return service.run((_view, fn) => fn(ctx), request, undefined, desktop, !desktop)
      }
      const receipt = await run(proposal)
      expect(receipt).toMatchObject({ status: 'committed' })
      const raw =
        'symbol,period,metric,unit,currency,basis,scope,lang,value\n005930,2024,Revenue,USD,USD,GAAP,group,en,12.50'
      const trusted = {
        raw: raw.replace('12.50', '11.00'),
        connector: 'mcp:verified',
        rank: 40 as const
      }
      const preview = await importWorld(ctx, { ...desktopCaller, input: trusted })
      const imported = await importWorld(ctx, {
        ...desktopCaller,
        input: trusted,
        review: preview.review
      })
      const ref = imported.revisionIds![0]
      const replace = {
        ...proposal,
        requestId: 'replace',
        input: JSON.stringify({ ...JSON.parse(proposal.input), previousRevisionId: ref })
      }
      await expect(run(replace)).rejects.toThrow('denied')
      await expect(run(replace, true)).rejects.toThrow('denied')
      await expect(
        run({ selector, action: 'world', verb: 'withdraw', requestId: 'remove', ref })
      ).rejects.toThrow('denied')
      const ingest = (input: string) =>
        importQueue(storage, 'fixture', () => {}).run(
          { selector, action: 'ingest', requestId: 'batch', input },
          false,
          (structured) => importWorld(ctx, structured),
          () => true
        )
      const invalid = raw.replace('symbol,', 'symbol,venue,').replace('005930,', '036930.KQ,XKRX,')
      const issues = [{ row: 2, reason: expect.stringMatching(/venue/) }]
      expect(await ingest(invalid)).toMatchObject({ status: 'incomplete', unresolved: 1, issues })
      const batch = await ingest(raw)
      expect(batch).toMatchObject({
        status: 'committed',
        saved: 1,
        revisionIds: [expect.any(String)]
      })
      await closeProfileReceipts(directory)
      ctx = start()
      expect(await run(proposal)).toEqual(receipt)
      const hits = async (chat: boolean) => {
        const request = { mode: 'neighborhood' } as const
        const retrieval = { desktop: false, chat, request }
        return (await authorized(ctx, { scope, purpose: 'graph', retrieval }, ctx.signal)).page
          ?.hits
      }
      expect(await hits(true)).toContainEqual(
        expect.objectContaining({ originTaintJson: ['chat_authored'], excerpt: 'X makes Y' })
      )
      expect(await hits(false)).not.toContainEqual(
        expect.objectContaining({ excerpt: 'X makes Y' })
      )
      expect(await ingest(raw)).toEqual(batch)
      await expect(ingest(raw.replace('12.50', '14.50'))).rejects.toThrow('conflict')
      const editor = { purpose: 'editor', scope } as const
      const result = await authorized(ctx, editor, ctx.signal)
      expect(result.revisions).toHaveLength(3)
      expect(result.origins?.[result.revisions[2].revisionId]).toEqual(['custom_connection'])
      await run({
        selector,
        action: 'world',
        verb: 'withdraw',
        requestId: 'undo',
        ref: result.revisions[2].revisionId
      })
      const history = await authorized(ctx, editor, ctx.signal)
      expect(history.revisions.map(({ available }) => available)).toEqual([true, true, false])
      const previousRevisionId = result.revisions[2].revisionId
      await run(
        {
          ...proposal,
          requestId: 'restore',
          input: JSON.stringify({ ...JSON.parse(proposal.input), previousRevisionId })
        },
        true
      )
      const restored = await authorized(ctx, editor, ctx.signal)
      expect(restored.origins?.[restored.revisions[0].revisionId]).toContain('custom_connection')
      await expect(
        run({ selector, action: 'world', verb: 'withdraw', requestId: 'remove', ref }, true)
      ).resolves.toMatchObject({ status: 'committed', revisionId: ref })
    } finally {
      await retireStorage(directory)
      await close()
    }
  }
)
