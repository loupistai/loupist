import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { expect } from 'vitest'
import Database from '../sqlite/sync-database'
import {
  addonPath,
  addonSha256,
  fixture,
  nativeTest,
  openStorage
} from './cold-profile.test-fixture'
import { key } from './contract'
import { builtin } from './knowledge/builtin'
import { upgradeKnowledgeStage } from './knowledge-upgrade'
import { closeProfileReceipts } from './receipt-client'
import { retireStorage } from './storage/client'
import { importWorld, promoteWorld } from './world/publisher'

nativeTest(
  'upgrading scoped chat evidence preserves both original markers privately until explicit review',
  async () => {
    const { directory, start, close } = fixture()
    try {
      let ctx = start()
      const connect = async () =>
        builtin(
          await openStorage(directory),
          'fixture',
          () => true,
          ctx.signal,
          () => {}
        )
      let service = await connect()
      const run = (request: Parameters<typeof service.run>[1], desktop = false, chat = !desktop) =>
        service.run((_view, fn) => fn(ctx), request, undefined, desktop, chat)
      const base = { selector: 'id:fixture', action: 'world', requestId: 'read' } as const
      const source = 'Aster supplies Cedar'
      const input = JSON.stringify({
        title: 'Supply',
        source,
        start: 0,
        end: source.length,
        from: 'Aster',
        relation: 'supplies',
        to: 'Cedar'
      })
      const fact = { ...base, verb: 'propose', requestId: 'Aster', input } as const
      await run(fact)
      const table = {
        input: {
          raw: 'symbol,period,metric,value,unit,currency,scope,basis\nGOOG,2024,revenue,11,USD,USD,group,reported'
        },
        requestId: 'legacy-figures',
        desktop: false,
        chat: true
      }
      await importWorld(ctx, { ...table, immediate: true })
      await closeProfileReceipts(directory)
      await retireStorage(directory)
      const path = join(directory, 'loupist', 'knowledge-v1.sqlite')
      const db = new Database(path)
      const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
      const rows = db.prepare('SELECT seq,body FROM world_revision ORDER BY seq').all()
      try {
        expect(rows).toHaveLength(2)
        db.exec('DROP INDEX world_predecessor; DROP TABLE revision_access; PRAGMA user_version=5')
        db.prepare('DELETE FROM world_receipt WHERE request=?').run(table.requestId)
        for (const row of rows) {
          const value = JSON.parse(String(row.body))
          const target = value.figure ?? value
          target.chatScope = 'a'.repeat(64)
          row.body = JSON.stringify(value)
          db.prepare('UPDATE world_revision SET body=?,checksum=? WHERE seq=?').run(
            row.body,
            digest(String(row.body)),
            row.seq
          )
        }
      } finally {
        db.close()
      }
      await upgradeKnowledgeStage(
        path,
        directory,
        { addonPath, addonSha256: addonSha256() },
        ctx.profileId
      )
      const checked = new Database(path, { readonly: true })
      try {
        expect(checked.prepare('SELECT seq,body FROM world_revision ORDER BY seq').all()).toEqual(
          rows
        )
        expect(
          checked.prepare('SELECT audience,reviewable FROM revision_access ORDER BY seq').all()
        ).toEqual([
          { audience: 'desktop', reviewable: 1 },
          { audience: 'desktop', reviewable: 1 }
        ])
      } finally {
        checked.close()
      }
      ctx = start()
      service = await connect()
      const cli = (request: Parameters<typeof service.run>[1]) => run(request, false, false)
      await expect(cli(fact)).rejects.toThrow('conflict')
      await expect(importWorld(ctx, { ...table, chat: false, immediate: true })).rejects.toThrow(
        'conflict'
      )
      const workspace = 'folder:sibling'
      ctx.scope = { ...ctx.scope, workspace, sessionId: 'other' }
      ctx.identity = {
        ...ctx.identity,
        principal: { ...ctx.identity.principal, workspaceId: workspace },
        sessionId: 'other',
        storeWorkspaceId: key('knowledge.workspace', workspace, undefined)
      }
      const graph = { ...base, verb: 'graph' } as const
      expect(await run(graph)).toMatchObject({ entityCount: 0, hits: [], restrictedRefs: [] })
      expect(await run({ ...base, verb: 'history' })).toEqual([])
      const desktop = await run({ ...base, verb: 'list' }, true)
      expect(desktop).toMatchObject([
        { canReview: true, audience: 'desktop' },
        { canReview: true, audience: 'desktop' }
      ])
      expect(JSON.stringify(desktop)).not.toContain('chatScope')
      if (!Array.isArray(desktop) || typeof desktop[0]?.revisionId !== 'string') {
        throw new Error('Missing reviewable revision')
      }
      const ref: string = desktop[0].revisionId
      const previousRevisionId: string = desktop[1].revisionId
      for (const id of [ref, previousRevisionId]) {
        await expect(cli({ ...base, verb: 'withdraw', ref: id })).rejects.toThrow('denied')
      }
      await expect(
        cli({
          ...base,
          verb: 'propose',
          input: JSON.stringify({ ...JSON.parse(input), previousRevisionId })
        })
      ).rejects.toThrow('denied')

      const conflicts = async (desktop: boolean, chat: boolean) =>
        (
          await importWorld(ctx, {
            desktop,
            chat,
            input: { raw: table.input.raw.replace(',11,', ',22,') }
          })
        ).conflicts
      expect(await conflicts(false, false)).toEqual([null])
      expect(await conflicts(false, true)).toEqual([null])
      expect(await conflicts(true, false)).toEqual(['contested'])
      const promoted = await promoteWorld(ctx, ref)
      expect(await conflicts(false, false)).toEqual([null])
      expect(await conflicts(false, true)).toEqual(['contested'])
      expect(await conflicts(true, false)).toEqual(['contested'])
      expect(await run({ ...base, verb: 'list' })).toEqual([
        expect.objectContaining({ data: expect.stringContaining('11') })
      ])
      expect(JSON.stringify(await run(graph))).not.toContain('Aster')
      const search = { ...base, verb: 'search', query: 'GOOG' } as const
      expect(await run(search, true)).toMatchObject({
        hits: [{ revisionId: promoted.revisionId, promoted: true }]
      })
      await closeProfileReceipts(directory)
      const changed = new Database(path)
      try {
        changed
          .prepare('UPDATE world_revision SET authority_rank=40 WHERE revision=?')
          .run(promoted.revisionId)
      } finally {
        changed.close()
      }
      const resumed = start()
      ctx = { ...resumed, scope: ctx.scope, identity: ctx.identity }
      const downgraded = await run(search, true)
      expect(downgraded).toMatchObject({ hits: [{ revisionId: promoted.revisionId }] })
      expect(downgraded).not.toHaveProperty('hits.0.promoted')
      expect(await run(search)).toMatchObject({ hits: [] })
      const submitted = await cli(fact)
      expect(await cli(fact)).toEqual(submitted)
    } finally {
      await retireStorage(directory)
      await close()
    }
  }
)
