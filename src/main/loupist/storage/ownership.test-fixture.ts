import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { sqlitePath } from '../../../shared/filesystem/sqlite-path'
import { digest } from '../lens-wiki/files'
import { accessFile, manifestFile } from '../lens-wiki/probe'
import { databaseVersion } from '../../../shared/loupist/upgrade/inventory'
import type { WorldContext } from '../graph/context'
import { authorized, initializeWorld } from '../world/publisher'
import { closeProfileReceipts } from '../receipt-client'
import { randomUUID } from 'node:crypto'
import { copyFileSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnWorkerThread } from '../../worker-threads/worker-thread-spawn'
import { expect } from 'vitest'
import Database from '../../sqlite/sync-database'
import { profileWorkerData } from '../profile-path'
import { workerPaths } from '../test-workers.test-fixture'
import { secureDirectory, secureFile } from '../upgrade/snapshot'
import { upgradeKnowledgeStage } from '../knowledge-upgrade'
import { encode } from '../world/upgrade-codec'
import { profileStorage } from './client'
import { ensureDatabaseFile } from './secure-sqlite-files'

export function observedStorage(directory: string) {
  const opens = new Int32Array(new SharedArrayBuffer(8))
  const storage = profileStorage(directory, () =>
    spawnWorkerThread(
      `
    const { workerData } = require('node:worker_threads')
    const sqlite = require('node:sqlite')
    const { basename } = require('node:path')
    sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
      constructor(path, ...args) {
        Atomics.add(workerData.opens, basename(String(path)) === 'knowledge-v1.sqlite' ? 0 : 1, 1)
        super(path, ...args)
      }
    }
    require(workerData.entry)
  `,
      {
        eval: true,
        name: 'loupist-storage',
        workerData: { ...profileWorkerData(directory), opens, entry: workerPaths.storage }
      }
    )
  )
  return { storage, opens }
}

function checkMapping(path: string) {
  const shm = `${path}-shm`
  const before = statSync(shm, { bigint: true })
  expect(before.size).toBeGreaterThanOrEqual(32768n)
  return () => {
    const file = statSync(shm, { bigint: true })
    expect(file.ino).toBe(before.ino)
    expect(file.size).toBeGreaterThanOrEqual(before.size)
  }
}

export async function stageAdoption(directory: string, path: string, destination: string) {
  const stage = join(directory, 'stage')
  const folder = join(stage, 'loupist')
  await secureDirectory(stage)
  await secureDirectory(folder)
  const store = join(folder, 'knowledge-v1.sqlite')
  copyFileSync(path, store)
  await secureFile(store, 'database')
  const db = new Database(store)
  try {
    db.prepare('DELETE FROM journal_import WHERE destination=?').run(destination)
    db.prepare('DELETE FROM world_head WHERE destination=?').run(destination)
  } finally {
    db.close()
  }
  const world = join(folder, `world-${destination}`)
  await secureDirectory(world)
  const legacy = join(world, 'changes.sqlite')
  await ensureDatabaseFile(legacy)
  const old = new Database(legacy)
  const pending = { requestId: randomUUID(), fingerprint: 'f'.repeat(64) }
  try {
    old.exec(
      'PRAGMA application_id=0x574c4431; PRAGMA user_version=1; CREATE TABLE journal(singleton INTEGER PRIMARY KEY CHECK(singleton=1), body BLOB NOT NULL) STRICT'
    )
    old
      .prepare('INSERT INTO journal VALUES(1,?)')
      .run(encode(destination, { scopeEpoch: '1', configRevision: '1' }, [], [pending]))
  } finally {
    old.close()
  }
  return async (addon: { addonPath: string; addonSha256: string }) => {
    await upgradeKnowledgeStage(store, stage, addon, 'test')
    const checked = new Database(store, { readonly: true })
    try {
      expect(checked.pragma('integrity_check', { simple: true })).toBe('ok')
      expect(checked.prepare('SELECT request FROM world_receipt WHERE seq IS NULL').all()).toEqual([
        { request: pending.requestId }
      ])
    } finally {
      checked.close()
    }
  }
}

async function checkIndependentReader(path: string) {
  const program = `
    const { DatabaseSync } = require('node:sqlite')
    for (let i = 0; i < 12; i++) {
      const db = new DatabaseSync(process.argv[1], { readOnly: true })
      try {
        db.exec('PRAGMA busy_timeout=500; PRAGMA trusted_schema=OFF; BEGIN')
        if (db.prepare('PRAGMA user_version').get().user_version !== 7 ||
            db.prepare('PRAGMA application_id').get().application_id !== 0x41494531) {
          throw new Error('invalid Knowledge header')
        }
      } finally { db.close() }
    }
  `
  await promisify(execFile)(process.execPath, ['-e', program, sqlitePath(path)], {
    windowsHide: true
  })
}

export function omitEvidencePin(root: string) {
  const path = join(root, accessFile)
  const manifest = join(root, manifestFile)
  const access = JSON.parse(readFileSync(path, 'utf8'))
  expect(access.proofs[0].pin).toBeDefined()
  delete access.proofs[0].pin
  const text = JSON.stringify(access)
  writeFileSync(path, text)
  const fields = JSON.parse(readFileSync(manifest, 'utf8'))
  writeFileSync(manifest, JSON.stringify({ ...fields, accessHash: digest(text) }))
}

export async function exerciseOwnership(
  active: WorldContext,
  directory: string,
  opens: Int32Array,
  show: () => Promise<unknown>,
  migrated: unknown,
  adopt: () => Promise<void>
) {
  const path = join(directory, 'loupist', 'knowledge-v1.sqlite')
  const mapping = checkMapping(path)
  expect(() => databaseVersion(path, 'knowledge')).toThrow()
  const editor = { scope: active.scope, purpose: 'editor' } as const
  const read = async (i: number) => {
    // A different authenticated generation forces a real history page instead of a cache hit.
    const identity = { ...active.identity, epoch: String(i) }
    const other = { ...identity, principal: { ...identity.principal, viewerId: 'b'.repeat(64) } }
    const [result, page] = await Promise.all([
      authorized({ ...active, identity }, editor, active.signal),
      show(),
      expect(authorized({ ...active, identity: other }, editor, active.signal)).rejects.toThrow(
        'denied'
      )
    ])
    expect(result.revisions[0].source).toBe('2.00 %')
    expect(page).toEqual(migrated)
    mapping()
  }
  await Promise.all([
    checkIndependentReader(path),
    ...Array.from({ length: 48 }, (_, i) => read(i)),
    adopt()
  ])
  await Promise.all([
    expect(initializeWorld(active)).rejects.toThrow('conflict'),
    ...Array.from({ length: 12 }, async () => expect(await show()).toEqual(migrated))
  ])
  expect(Atomics.load(opens, 1)).toBeGreaterThan(0)
  expect(Atomics.load(opens, 0)).toBe(0)
  await closeProfileReceipts(directory)
  expect(databaseVersion(path, 'knowledge')).toBe(7)
  const db = new Database(path)
  try {
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    db.exec('UPDATE route_access SET enabled=0')
  } finally {
    db.close()
  }
}
