import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import Database from '../../sqlite/sync-database'
import { readPrograms } from '../program-view'
import { connect } from './database'

it('rejects a profile write after a peer upgrades the open database', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'upgrade-')))
  const writer = await connect(directory)
  const peer = new Database(join(directory, 'loupist.sqlite'))
  try {
    peer.exec('PRAGMA user_version=4')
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
    items: [{ id: 'one', revision: 'first', status: 'stopped' }]
  }
  const read = (schemaVersion?: number) =>
    readPrograms(Buffer.from(JSON.stringify({ ...record, schemaVersion })))
  expect(read(2)).toEqual(record.items)
  expect(() => read()).toThrow('invalid')
  expect(() => read(1)).toThrow('invalid')
  expect(() => read(3)).toThrow('invalid')
})
