import {
  createInitialProfileIndex,
  buildActiveOrcaProfileState
} from '../../orca-profiles/profile-index-state'
import { missingKnowledgeClient, recordRegistrationFailure } from '../desktop-knowledge-graph'
import { readDesktopModelsOrStatus, describeProcessing } from '../knowledge/builtin-processing'
import * as sqliteRuntime from '../../sqlite/sync-database-runtime'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { expect, it, vi } from 'vitest'
import Database from '../../sqlite/sync-database'
import { connect } from './database'
import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { mapRuntimeError } from '../../runtime/rpc/responses/rpc-response'
import { workerPaths } from '../test-workers.test-fixture'
import { workerDirectory } from '../worker-directory.test-fixture'
import { StorageClient } from './client'
import { storageFailure, fromStorageFailure } from './failure'
import { prepareSqliteDatabase } from './secure-sqlite-files'

const privateText = '/Users/private-name/session-487 SELECT token FROM secret'
const row = { family: 'project_data', scope: privateText } as const
const current = () => true

async function failure(work: Promise<unknown>) {
  const error: unknown = await work.then(
    () => undefined,
    (reason: unknown) => reason
  )
  expect(error).toBeInstanceOf(LoupistDomainError)
  return mapRuntimeError('test', { runtimeId: 'host' }, error).error
}

const expected = (stage: string) => ({
  code: 'runtime_error',
  message: 'Storage unavailable',
  data: { reason: 'storage_unavailable', stage }
})

it('carries only the failing storage stage from actual worker opens through the RPC boundary', async () => {
  const root = workerDirectory('private-name-')
  const path = join(root, 'loupist.sqlite')
  const alias = join(root, 'redirect')
  const viaWorker = async (directory: string, queryMalformedRow = false) => {
    const storage = new StorageClient(
      () => new Worker(workerPaths.storage, { workerData: { directory } })
    )
    try {
      if (queryMalformedRow) {
        await storage.write(
          { family: 'programs', scope: privateText },
          0,
          Buffer.from(privateText),
          current
        )
        return await failure(storage.programWorkspaces(current))
      }
      return await failure(storage.read(row, current))
    } finally {
      await storage.close()
    }
  }
  try {
    const target = join(root, 'target')
    await mkdir(target)
    await symlink(target, alias, 'junction')
    expect(await viaWorker(alias)).toEqual(expected('profile_path'))
    await mkdir(path)
    expect(await viaWorker(root)).toEqual(expected('file_identity'))
    await rm(path, { recursive: true })
    await writeFile(`${path}-wal`, privateText)
    expect(await viaWorker(root)).toEqual(expected('sidecar'))
    await rm(`${path}-wal`)
    expect(await viaWorker(root, true)).toEqual(expected('sqlite_query'))
    await writeFile(path, privateText)
    expect(await viaWorker(root)).toEqual(expected('sqlite_format'))
    const creation = await prepareSqliteDatabase(join(root, 'missing', 'test.sqlite')).catch(
      (error: unknown) => storageFailure('read', error)
    )
    expect(creation).toEqual({
      code: 'storage_unavailable',
      message: 'Storage unavailable',
      stage: 'file_creation'
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('distinguishes failed startup, crashes, queued work drained after a crash loop, and missing replies without forwarding worker errors', async () => {
  const missing = new StorageClient(() => {
    throw new Error(privateText)
  })
  const crashing = new StorageClient(
    () => new Worker(`throw new Error(${JSON.stringify(privateText)})`, { eval: true })
  )
  const empty = new StorageClient(
    () =>
      new Worker(
        `
    const { parentPort } = require('node:worker_threads')
    parentPort.on('message', ({id}) => parentPort.postMessage({id}))
  `,
        { eval: true }
      )
  )
  try {
    expect(await failure(missing.read(row, current))).toEqual(expected('worker_unavailable'))
    const results = await Promise.all([1, 2, 3].map(() => failure(crashing.read(row, current))))
    expect(results).toEqual([
      expected('worker_crashed'),
      expected('worker_crashed'),
      expected('worker_drained')
    ])
    expect(await failure(empty.read(row, current))).toEqual(expected('worker_reply'))
    expect(await failure(missing.read(row, () => false))).toEqual({
      code: 'runtime_error',
      message: 'denied'
    })
  } finally {
    await Promise.all([missing.close(), crashing.close(), empty.close()])
  }
})

it('never reflects unknown stages, exception classes, or mismatched failure data', async () => {
  const raw = Object.assign(new Error(privateText), {
    name: privateText,
    stage: privateText,
    code: privateText
  })
  expect(storageFailure('lens', raw)).toEqual({
    code: 'storage_unavailable',
    message: 'Storage unavailable',
    stage: 'lens'
  })
  expect(storageFailure('knowledge', raw)).toEqual({
    code: 'unavailable',
    message: 'unavailable',
    stage: 'operation'
  })
  expect(
    storageFailure('read', new LoupistDomainError(privateText, 'storage_unavailable'))
  ).toEqual({
    code: 'storage_unavailable',
    message: 'Storage unavailable',
    stage: 'operation'
  })
  const malformed = fromStorageFailure({
    code: 'storage_unavailable',
    message: privateText,
    stage: privateText
  })
  expect(await failure(Promise.reject(malformed))).toEqual(expected('operation'))
})

it('keeps a WAL refusal distinct from a damaged schema and can reopen after failure', async () => {
  const directory = workerDirectory('wal-failure-')
  const original = Database.prototype.pragma
  const pragma = vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
    this: Database,
    sql,
    options
  ) {
    if (sql === 'journal_mode=WAL') {
      throw new Error(privateText)
    }
    return original.call(this, sql, options)
  })
  try {
    const result = await connect(directory).catch((error: unknown) => storageFailure('read', error))
    expect(result).toEqual({
      code: 'storage_unavailable',
      message: 'Storage unavailable',
      stage: 'sqlite_wal'
    })
    pragma.mockRestore()
    const db = await connect(directory)
    db.close()
  } finally {
    pragma.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

it('distinguishes SQLite open failure from formatting errors without exporting an exception', async () => {
  const directory = workerDirectory('sqlite-open-')
  const open = vi.spyOn(sqliteRuntime, 'loadDatabaseSync').mockImplementation(() => {
    throw new Error(privateText)
  })
  try {
    const result = await connect(directory).catch((error: unknown) => storageFailure('read', error))
    expect(result).toEqual({
      code: 'storage_unavailable',
      message: 'Storage unavailable',
      stage: 'sqlite_open'
    })
  } finally {
    open.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

it('preserves a failed registration only for its original profile and omits it on revocation', async () => {
  const root = workerDirectory('registration-')
  try {
    const index = createInitialProfileIndex()
    const active = buildActiveOrcaProfileState(index, index.profiles[0], root)
    recordRegistrationFailure(active, 'registration')
    const status = async (error: Error) =>
      describeProcessing(
        await readDesktopModelsOrStatus(async () => {
          throw error
        }),
        'status'
      )
    expect(await status(missingKnowledgeClient(active.profile))).toMatchObject({
      world: 'missing-binary',
      storage: { reason: 'storage_unavailable', stage: 'registration' }
    })
    expect(await status(missingKnowledgeClient({ ...active.profile }))).not.toHaveProperty(
      'storage'
    )
    expect(await status(new LoupistDomainError('denied'))).not.toHaveProperty('storage')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
