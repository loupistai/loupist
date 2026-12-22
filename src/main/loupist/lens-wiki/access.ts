import { createHash } from 'node:crypto'
import { z } from 'zod'
import { isReservedLensId, pageId } from '../../../shared/loupist/lens-id'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import Database from '../../sqlite/sync-database'
import { requireThat } from '../contract'
import { pinKnowledgeFile } from '../knowledge-files'
import { requireLayout } from '../knowledge-provision'
import formats from '../../../shared/loupist/upgrade/formats.json'
import { digest } from './files'
import type { LensSource } from './source'
import type { LensLibrary } from './store'

export const lensAccess = lazyZodSchema(() => {
  const hash = z.string().regex(/^[a-f0-9]{64}$/)
  return z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('held') }),
    z.strictObject({
      state: z.literal('ready'),
      owner: hash,
      epoch: z.int().positive(),
      configRevision: z.int().positive(),
      configHash: hash,
      contentHash: hash,
      aliases: z.array(z.tuple([hash, pageId.refine(isReservedLensId)])),
      proofs: z
        .array(
          z.strictObject({
            checksum: hash,
            pin: z
              .strictObject({
                route: z.string(),
                source: hash,
                object: z.string(),
                digest: hash
              })
              .optional()
          })
        )
        .min(1)
    })
  ])
})
export type LensAccess = z.infer<typeof lensAccess>
type Access = Extract<LensAccess, { state: 'ready' }>

export function withLensKnowledge<T>(path: string, fn: (db: Database) => T): T {
  const lease = pinKnowledgeFile(path)
  try {
    const db = new Database(path, { readonly: true, fileMustExist: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; BEGIN')
      requireThat(requireLayout(db) === formats.knowledge, 'upgrade_required')
      const result = fn(db)
      lease.check()
      return result
    } finally {
      db.close()
    }
  } finally {
    lease.close()
  }
}

export function sourceHead(db: Database, { scope, viewer, destination }: LensSource) {
  const head = db
    .prepare(`SELECT h.seq,h.epoch,h.config_revision,c.document FROM world_head h
 JOIN scope_access a USING(scope,viewer)
 JOIN config c ON c.scope=h.scope AND c.revision=h.config_revision
 WHERE h.destination=? AND h.view='lens' AND h.scope=? AND h.viewer=?
 AND a.enabled=1 AND a.epoch=h.epoch AND a.epoch>0
 AND h.config_revision=(SELECT MAX(revision) FROM config WHERE scope=h.scope)`)
    .get(destination, scope, viewer)
  requireThat(
    head &&
      typeof head.document === 'string' &&
      typeof head.epoch === 'number' &&
      typeof head.config_revision === 'number',
    'denied'
  )
  return {
    seq: head.seq,
    document: head.document,
    epoch: head.epoch,
    configRevision: head.config_revision,
    configHash: digest(head.document)
  }
}

export function verifySource(
  db: Database,
  { scope, viewer, destination }: LensSource,
  access: Access
) {
  const pin = db.prepare(`SELECT p.payload FROM binding b
 JOIN route_access a USING(scope,route,generation)
 JOIN acquisition q USING(scope,route,viewer,epoch)
 JOIN passage p USING(object_key)
 WHERE b.scope=? AND b.route=? AND b.generation=1 AND b.source=?
 AND a.scope_epoch=? AND a.viewer=? AND a.enabled=1 AND a.epoch=1 AND p.digest=? AND q.object_key=?
 AND (SELECT count(*) FROM route_access WHERE scope=b.scope AND route=b.route)=1
 AND (SELECT count(*) FROM acquisition WHERE scope=b.scope AND route=b.route)=1`)
  let count = 0
  for (const row of db
    .prepare(`SELECT r.seq,r.body,r.checksum,a.projection_checksum,a.audience,a.reviewable,a.payload
      FROM world_revision r JOIN revision_access a USING(destination,seq)
      WHERE r.destination=? AND a.source_checksum=r.checksum AND a.policy_version=1 ORDER BY r.seq`)
    .iterate(destination)) {
    const proof = access.proofs[count++]
    requireThat(
      row.seq === count &&
        proof?.checksum === row.checksum &&
        typeof row.body === 'string' &&
        digest(row.body) === row.checksum &&
        row.projection_checksum ===
          digest(
            JSON.stringify([
              'aie.knowledge.v1',
              'revision_access',
              [
                1,
                destination,
                row.seq,
                row.checksum,
                row.audience,
                Boolean(row.reviewable),
                row.payload
              ]
            ])
          ),
      'denied'
    )
    if (proof.pin) {
      const p = proof.pin
      const evidence = pin.get(scope, p.route, p.source, access.epoch, viewer, p.digest, p.object)
      requireThat(
        evidence?.payload instanceof Uint8Array &&
          createHash('sha256').update(evidence.payload).digest('hex') === p.digest,
        'denied'
      )
    }
  }
  requireThat(count === access.proofs.length, 'denied')
}

export function protectedContentHash(lib: LensLibrary) {
  const rows = [
    lib.pages.filter((p) => isReservedLensId(p.id)),
    lib.revisions.filter((p) => isReservedLensId(p.id)),
    lib.citations.filter((c) => c.pageIds.some(isReservedLensId)),
    lib.checks.filter((c) => isReservedLensId(c.pageId)),
    lib.evolution.filter((e) => isReservedLensId(e.pageId))
  ]
  return digest(
    JSON.stringify(rows.map((group) => group.map((row) => digest(JSON.stringify(row))).sort()))
  )
}

export function sourceOwner({ scope, viewer, destination, scopeKey }: LensSource) {
  return digest(JSON.stringify([scope, viewer, destination, scopeKey]))
}

export function authorizedPages(path: string, lib: LensLibrary, source?: LensSource) {
  const { access } = lib
  if (
    !source ||
    access?.state !== 'ready' ||
    access.owner !== sourceOwner(source) ||
    access.contentHash !== protectedContentHash(lib)
  ) {
    return
  }
  try {
    return withLensKnowledge(path, (db) => {
      const head = sourceHead(db, source)
      requireThat(
        head.seq === access.proofs.length &&
          head.epoch === access.epoch &&
          head.configRevision === access.configRevision &&
          head.configHash === access.configHash,
        'denied'
      )
      verifySource(db, source, access)
      return new Map(access.aliases)
    })
  } catch {
    return undefined
  }
}
