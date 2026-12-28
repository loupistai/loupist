import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import Database from '../../sqlite/sync-database'
import { requireOfflineKnowledge, entry, list } from '../../../shared/loupist/upgrade/inventory'
import { verify, scopeKey } from '../../../shared/loupist/upgrade/compatibility'
import { id } from '../../../shared/rpc-contract/loupist-execution-params'
import { verifyInvestmentSource } from '../upgrade/investment'
import { readPredecessor } from '../upgrade/investment-predecessor'
import { worldDestination } from '../investment-storage'
import { pinKnowledgeFile } from '../knowledge-files'
import type { Identity } from '../knowledge-boundary'
import { verifyJournal } from './upgrade-codec'

const limit = 512 * 1024

function predecessors(directory: string, accept: (destination: string, bytes: Buffer) => void) {
  const path = join(directory, 'loupist.sqlite')
  const checked = new Map<string, string>()
  function processSource(destination: string, bytes: Buffer) {
    if (bytes[0] !== 0x7b) {
      return
    }
    verify(scopeKey.test(destination) && bytes.length <= limit)
    const digest = createHash('sha256').update(bytes).digest('hex')
    const prior = checked.get(destination)
    if (prior) {
      verify(prior === digest)
      return
    }
    accept(destination, bytes)
    checked.set(destination, digest)
  }
  if (entry(path)?.size) {
    const lease = pinKnowledgeFile(path)
    try {
      const db = new Database(path, { readonly: true, fileMustExist: true })
      try {
        db.exec('PRAGMA trusted_schema=OFF; BEGIN')
        if (verifyInvestmentSource(db).has('records')) {
          for (const row of db
            .prepare(
              "SELECT scope,body FROM records WHERE family='journal' AND substr(body,1,1)=x'7b'"
            )
            .iterate()) {
            verify(typeof row.scope === 'string' && row.body instanceof Uint8Array)
            processSource(row.scope, Buffer.from(row.body))
          }
        }
        lease.check()
      } finally {
        db.close()
      }
    } finally {
      lease.close()
    }
  }
  const data = join(directory, 'loupist')
  for (const name of list(data)) {
    if (!/^world-[a-f0-9]{64}$/.test(name)) {
      continue
    }
    const folder = join(data, name)
    verify(entry(folder, true))
    const path = join(folder, 'changes.sqlite')
    if (entry(path)) {
      processSource(name.slice(6), readPredecessor(path))
    }
  }
}

export function assertNoOrphanJournals(directory: string) {
  predecessors(directory, () => verify(false))
}

type Owner = {
  identity: Identity
  scope: string
  config: { scopeEpoch: string; configRevision: string }
  view: 'world' | 'lens'
}

function owners(db: Database, profile: string) {
  const result = new Map<string, Owner>()
  const schema = z.strictObject({
    hostId: id,
    owner: z.union([z.strictObject({ project: id }), z.strictObject({ standaloneBot: id })])
  })
  for (const row of db
    .prepare(`SELECT scope,viewer,CAST(epoch AS TEXT) AS epoch,
    CAST((SELECT MAX(revision) FROM config c WHERE c.scope=a.scope) AS TEXT) AS revision FROM scope_access a`)
    .iterate()) {
    verify(
      typeof row.scope === 'string' &&
        typeof row.viewer === 'string' &&
        typeof row.epoch === 'string'
    )
    const { hostId, owner } = schema.parse(JSON.parse(row.scope))
    const project = 'project' in owner
    const projectId = project ? owner.project : owner.standaloneBot
    const viewerId = row.viewer
    const identity: Identity = {
      actor: 'user',
      ownerKind: project ? 'project' : 'standaloneBot',
      sessionId: 'maintenance',
      storeWorkspaceId: 'maintenance',
      epoch: row.epoch,
      principal: {
        hostId,
        projectId,
        viewerId,
        workspaceId: 'maintenance',
        callerKey: 'maintenance'
      }
    }
    for (const view of ['world', 'lens'] as const) {
      const destination = worldDestination(hostId, profile, viewerId, {
        kind: project ? 'project' : 'bot',
        host: 'local',
        owner: project ? JSON.stringify(['project', projectId]) : projectId,
        view
      })
      verify(!result.has(destination))
      result.set(destination, {
        identity,
        scope: row.scope,
        view,
        config: { scopeEpoch: row.epoch, configRevision: String(row.revision) }
      })
    }
  }
  return result
}

type Adoption = {
  identity: Identity
  destination: string
  source: string
  digest: string
  view: 'world' | 'lens'
}
function readStage<T>(path: string, read: (db: Database) => T) {
  requireOfflineKnowledge(path)
  const db = new Database(path, { readonly: true, fileMustExist: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN')
    return read(db)
  } finally {
    db.close()
  }
}

// Keep only digests between phases. No staged SQLite statement may span a native session.
export function planAdoptions(path: string, directory: string, profile: string, version: number) {
  const pending = new Map<
    string,
    { identity: Identity; view: Owner['view']; digest: string; count: number }
  >()
  readStage(path, (db) => {
    const scopes = owners(db, profile)
    const proof =
      version < 5
        ? undefined
        : db.prepare(`SELECT scope,viewer,view,source_digest,source_body FROM world_head
        JOIN journal_import USING(destination) WHERE destination=?`)
    predecessors(directory, (destination, bytes) => {
      const owner = scopes.get(destination)
      verify(owner)
      const { identity, view, scope, config } = owner
      const digest = createHash('sha256').update(bytes).digest('hex')
      const prior = proof?.get(destination)
      if (prior) {
        verify(
          prior.scope === scope &&
            prior.viewer === identity.principal.viewerId &&
            prior.view === view &&
            prior.source_body instanceof Uint8Array &&
            Buffer.from(prior.source_body).equals(bytes) &&
            prior.source_digest === digest
        )
        return
      }
      const count = verifyJournal(bytes, destination, config, view, identity.principal.viewerId)
      pending.set(destination, { identity, view, digest, count })
    })
  })
  return {
    run(adopt: (value: Adoption) => void) {
      if (!pending.size) {
        return
      }
      let imported = 0
      predecessors(directory, (destination, bytes) => {
        const row = pending.get(destination)
        if (row) {
          const { identity, view, digest } = row
          verify(createHash('sha256').update(bytes).digest('hex') === digest)
          adopt({ identity, destination, view, source: bytes.toString('utf8'), digest })
          imported++
        }
      })
      verify(imported === pending.size)
    },
    check() {
      readStage(path, (db) => {
        const proof = db.prepare(
          'SELECT source_digest,imported_seq FROM journal_import WHERE destination=?'
        )
        for (const [destination, { digest, count }] of pending) {
          const next = proof.get(destination)
          verify(next?.source_digest === digest && next.imported_seq === count)
        }
      })
    }
  }
}
