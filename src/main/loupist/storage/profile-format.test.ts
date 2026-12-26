import { mkdtemp, realpath, rm, symlink, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import Database from '../../sqlite/sync-database'
import { readProgramLibrary } from '../program-view'
import { connect } from './database'

it('refuses a linked profile before database creation without misreporting schema damage', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'profile-')))
  try {
    const directory = await mkdtemp(join(root, 'private-'))
    const alias = join(root, 'alias')
    await symlink(directory, alias, 'junction')
    await expect(connect(alias, 'journal')).rejects.toMatchObject({ code: 'storage_unavailable' })
    expect(await readdir(directory)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('rejects a profile write after a peer upgrades the open database', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'upgrade-')))
  const writer = await connect(directory)
  const peer = new Database(join(directory, 'loupist.sqlite'))
  try {
    peer.exec('PRAGMA user_version=7')
    expect(() =>
      writer.run({
        id: 1,
        op: 'write',
        family: 'programs',
        scope: 'test',
        expected: 0,
        body: Buffer.from('{"items":[]}')
      })
    ).toThrow('Unsupported or damaged database')
    expect(
      peer.prepare("SELECT version FROM records WHERE family='programs'").get()
    ).toBeUndefined()
  } finally {
    peer.close()
    writer.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('only reads the upgraded program format and refuses older or newer records', () => {
  const record = {
    workspace: 'folder:sample',
    items: [
      {
        id: 'one',
        revision: 'first',
        status: 'stopped',
        name: 'Prices',
        command: 'python',
        args: ['feed.py'],
        kind: 'daemon',
        cwd: '.'
      }
    ]
  }
  const read = (schemaVersion?: number) =>
    readProgramLibrary(Buffer.from(JSON.stringify({ ...record, schemaVersion })))
  expect(read(2).items).toEqual(record.items)
  const invalid = (item: object) =>
    readProgramLibrary(
      Buffer.from(
        JSON.stringify({ ...record, schemaVersion: 2, items: [{ ...record.items[0], ...item }] })
      )
    )
  expect(() => invalid({ approvedDigest: true })).toThrow('invalid')
  expect(() => invalid({ args: [null] })).toThrow('invalid')
  expect(() => read()).toThrow('invalid')
  expect(() => read(1)).toThrow('invalid')
  expect(() => read(3)).toThrow('invalid')
})
