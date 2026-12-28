import { requireOfflineKnowledge } from '../../../shared/loupist/upgrade/inventory'
import { createHash } from 'node:crypto'
import Database from '../../sqlite/sync-database'
import { requireThat } from '../contract'
import { pinKnowledgeFile } from '../knowledge-files'
import { requireLayout } from './knowledge-layout'
import formats from '../../../shared/loupist/upgrade/formats.json'
import { digest } from '../lens-wiki/files'
import type { LensSource } from '../lens-wiki/source'
import type { LensAccess } from '../lens-wiki/access'
type Access = Extract<LensAccess, { state: 'ready' }>

export function withLensKnowledge<T>(path: string, fn: (db: Database) => T): T {
  requireOfflineKnowledge(path)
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
