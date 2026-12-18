import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from 'vitest'
import Database from '../sqlite/sync-database'
import { addonPath, fixture, nativeTest, openStorage } from './cold-profile.test-fixture'
import { key } from './contract'
import { builtin } from './knowledge/builtin'
import { upgradeKnowledgeStage } from './knowledge-upgrade'
import { closeProfileReceipts } from './receipt-client'
import { retireStorage } from './storage/client'
import { importWorld, promoteWorld } from './world/publisher'

nativeTest(
  'upgrading scoped chat evidence preserves both original markers privately until explicit review',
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
      const run = (request: Parameters<typeof service.run>[1], desktop = false) =>
        service.run((_view, fn) => fn(ctx), request, undefined, desktop, !desktop)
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
      await run({ ...base, verb: 'propose', requestId: 'Aster', input })
      const table = {
        input: {
          raw: 'symbol,period,metric,value,unit,currency,scope,basis\nGOOG,2024,revenue,11,USD,USD,group,reported'
        },
        chat: true
      }
      const { review } = await importWorld(ctx, table)
      await importWorld(ctx, { ...table, review })
      await closeProfileReceipts(directory)
      await retireStorage(directory)
      const path = join(directory, 'loupist', 'knowledge-v1.sqlite')
      const db = new Database(path)
      const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
      const rows = db.prepare('SELECT seq,body FROM world_revision ORDER BY seq').all()
      try {
        expect(rows).toHaveLength(2)
        db.exec('DROP TABLE revision_access; PRAGMA user_version=5')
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
        { addonPath, addonSha256: digest(readFileSync(addonPath)) },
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
      await promoteWorld(ctx, ref, () => {})
      expect(await run({ ...base, verb: 'list' })).toEqual([
        expect.objectContaining({ data: expect.stringContaining('11') })
      ])
      expect(JSON.stringify(await run(graph))).not.toContain('Aster')
    } finally {
      await retireStorage(directory)
      await close()
    }
  }
)
