import { profilePathMatches } from './profile-path'
import { createHash, randomUUID } from 'node:crypto'
import { pinKnowledgeFile } from './knowledge-files'
import { createWindowsCredentialStage } from '../../shared/secure-storage/windows-credential-file-io'
import { constants, lstatSync } from 'node:fs'
import { link, lstat, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { isMainThread } from 'node:worker_threads'
import { KnowledgeFailure, type Identity } from './knowledge-boundary'
import type { Provision } from './knowledge-operations'
import { id } from '../../shared/rpc-contract/loupist-execution-params'
import Database from '../sqlite/sync-database'
import { requireThat } from './contract'
import { openKnowledgeNative } from './knowledge-native'

import formats from '../../shared/loupist/upgrade/formats.json'
import manifest from '../../../crates/loupist-knowledge/schema-manifest.json'
export const knowledgeVersion = formats.knowledge
const layouts = new Map(manifest.map((row) => [row.version, row]))

export function requireLayout(db: Database) {
  const version = db.pragma('main.user_version', { simple: true })
  const layout = typeof version === 'number' ? layouts.get(version) : undefined
  if (
    !db.isTransaction ||
    db.pragma('main.application_id', { simple: true }) !== 0x41494531 ||
    typeof version !== 'number' ||
    !layout
  ) {
    throw new KnowledgeFailure('unsupported')
  }
  const rows = db
    .prepare(`SELECT type,name,tbl_name,sql FROM main.sqlite_schema
      WHERE NOT (type='table' AND name=tbl_name AND (
        (name='sqlite_stat1' AND sql IS 'CREATE TABLE sqlite_stat1(tbl,idx,stat)') OR
        (name='sqlite_stat4' AND sql IS 'CREATE TABLE sqlite_stat4(tbl,idx,neq,nlt,ndlt,sample)')
      )) ORDER BY type,name LIMIT ?`)
    .all(layout.count + 1)
    .map(({ type, name, tbl_name, sql }) => [type, name, tbl_name, sql])
  const digest = createHash('sha256')
    .update(JSON.stringify(['aie.knowledge.v1', 'schema', rows]))
    .digest('hex')
  if (rows.length !== layout.count || digest !== layout.digest) {
    throw new KnowledgeFailure('unsupported')
  }
  return version
}

function readLayout(path: string) {
  const db = new Database(path, { fileMustExist: true, readonly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; BEGIN')
    return requireLayout(db)
  } finally {
    db.close()
  }
}

export async function inspectKnowledgeFiles(path: string, uid = process.getuid?.()) {
  const lease = pinKnowledgeFile(path, false, true)
  try {
    if (lease.ino === undefined) {
      return
    }
    const file = await open(
      path,
      process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW
    )
    try {
      const info = await file.stat({ bigint: true })
      requireThat(
        info.ino === lease.ino &&
          (process.platform === 'win32' || (uid !== undefined && info.uid === BigInt(uid))),
        'unavailable'
      )
      const header = Buffer.alloc(100)
      if (
        (await file.read(header, 0, 100, 0)).bytesRead !== 100 ||
        !header.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))
      ) {
        throw new KnowledgeFailure('unsupported')
      }
      lease.check()
      const version = readLayout(path)
      lease.check()
      return { dev: info.dev, ino: info.ino, version }
    } finally {
      await file.close()
    }
  } finally {
    lease.close()
  }
}

async function createPrivate(path: string) {
  if (process.platform === 'win32') {
    requireThat(await createWindowsCredentialStage(path, Buffer.alloc(0), true), 'unavailable')
  } else {
    await (await open(path, 'wx', 0o600)).close()
  }
}

async function openAndClose(storePath: string, provision: Provision) {
  const owner = await openKnowledgeNative({
    addonPath: provision.addonPath,
    addonSha256: provision.addonSha256,
    storePath,
    current: () => undefined
  })
  owner.close()
}

async function prepareStore(
  path: string,
  uid: number | undefined,
  current: () => boolean,
  provision: Provision
) {
  const original = await inspectKnowledgeFiles(path, uid)
  requireThat(current(), 'denied')
  if (!original) {
    const storePath = `${path}.${randomUUID()}`
    await createPrivate(storePath)
    try {
      requireThat(current(), 'denied')
      await openAndClose(storePath, provision)
      const created = await inspectKnowledgeFiles(storePath, uid)
      requireThat(created?.version === knowledgeVersion, 'unavailable')
      requireThat(!(await inspectKnowledgeFiles(path, uid)) && current(), 'unavailable')
      await link(storePath, path)
    } finally {
      await unlink(storePath)
    }
  }
  const before = await inspectKnowledgeFiles(path, uid)
  requireThat(
    before && (!original || (before.dev === original.dev && before.ino === original.ino)),
    'unavailable'
  )
  const addon = await lstat(provision.addonPath, { bigint: true })
  requireThat(current(), 'denied')
  requireThat(before.version === knowledgeVersion, 'unsupported')
  await openAndClose(path, provision)
  const file = await inspectKnowledgeFiles(path, uid)
  requireThat(file && file.dev === before.dev && file.ino === before.ino, 'unavailable')
  return { addon, file, version: knowledgeVersion }
}

// Private worker hook for an expressly authorized first setup. The native handle must be closed.
export async function provisionKnowledgeScope(
  directory: string,
  actor: Identity,
  current: () => boolean,
  provision: Provision,
  live: () => boolean
): Promise<void> {
  requireThat(
    !isMainThread &&
      ['darwin', 'win32'].includes(process.platform) &&
      provision.desktopSetup === true &&
      (actor.actor === 'agent' || (actor.actor === 'user' && actor.ownerKind === 'project')) &&
      current(),
    'denied'
  )
  const { hostId, projectId, viewerId } = actor.principal
  const scope = JSON.stringify({
    hostId: id.parse(hostId),
    owner: { [actor.ownerKind]: id.parse(projectId) }
  })
  id.parse(viewerId)
  id.parse(actor.principal.callerKey)
  id.parse(actor.sessionId)
  id.parse(actor.storeWorkspaceId)
  const folder = join(directory, 'loupist')
  const base = await lstat(folder)
  const uid = process.getuid?.()
  requireThat(
    base.isDirectory() &&
      (process.platform === 'win32' ||
        (uid !== undefined && base.uid === uid && (base.mode & 0o7777) === 0o700)) &&
      (await profilePathMatches(folder, 'knowledge-provision')),
    'unavailable'
  )
  const path = join(folder, 'knowledge-v1.sqlite')
  const prepared = await prepareStore(path, uid, current, provision)
  requireThat(current(), 'denied')
  // The final policy round trip may outlive the verified addon or the profile file.
  const addon = lstatSync(provision.addonPath, { bigint: true })
  const file = lstatSync(path, { bigint: true })
  requireThat(
    addon.isFile() &&
      addon.nlink === 1n &&
      addon.dev === prepared.addon.dev &&
      addon.ino === prepared.addon.ino &&
      addon.ctimeNs === prepared.addon.ctimeNs &&
      file.isFile() &&
      file.nlink === 1n &&
      file.dev === prepared.file.dev &&
      file.ino === prepared.file.ino &&
      (process.platform === 'win32' ||
        (uid !== undefined && file.uid === BigInt(uid) && (file.mode & 0o7777n) === 0o600n)),
    'unavailable'
  )
  const lease = pinKnowledgeFile(path)
  try {
    requireThat(lease.ino === prepared.file.ino, 'unavailable')
    const db = new Database(path, { fileMustExist: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
      if (requireLayout(db) !== prepared.version) {
        throw new KnowledgeFailure('unsupported')
      }
      requireThat(!db.prepare('SELECT 1 FROM config WHERE scope=? LIMIT 1').get(scope), 'conflict')
      // Only create the initial viewer. Never re-enable a revoked row or add a viewer to another scope.
      db.prepare(`INSERT INTO scope_access(scope,viewer,epoch,enabled)
      SELECT ?,?,1,1 WHERE NOT EXISTS(SELECT 1 FROM scope_access WHERE scope=?)`).run(
        scope,
        viewerId,
        scope
      )
      requireThat(
        db
          .prepare(
            'SELECT 1 FROM scope_access WHERE scope=? AND viewer=? AND enabled=1 AND epoch>0'
          )
          .get(scope, viewerId) && live(),
        'denied'
      )
      if (actor.actor === 'user') {
        const document = JSON.stringify({
          settings: {
            fields: {
              version: 1,
              fields: [{ id: 'item', label: 'Item', kind: 'text' }],
              view: null,
              operations: []
            }
          },
          pins: []
        })
        const audience = JSON.stringify([viewerId, actor.storeWorkspaceId, actor.sessionId])
        const principal = JSON.stringify([audience, actor.actor, actor.principal.callerKey])
        const digest = createHash('sha256')
          .update(JSON.stringify([scope, principal, document]))
          .digest('hex')
        db.prepare(`INSERT INTO config(scope,revision,parent,document,preview_hash,approved_by,request_id)
          VALUES (?,1,0,?,?,?,?)`).run(scope, document, digest, principal, randomUUID())
      }
      lease.check()
      requireThat(live(), 'denied')
      db.exec('COMMIT')
    } finally {
      db.close()
    }
  } finally {
    lease.close()
  }
}
