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
    peer.exec('PRAGMA user_version=3')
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

it('reads legacy programs but rejects a newer program format before editing', () => {
  const legacy = {
    workspace: 'folder:sample',
    items: [{ id: 'one', revision: 'first', status: 'stopped' }]
  }
  expect(readPrograms(Buffer.from(JSON.stringify(legacy)))).toEqual(legacy.items)
  expect(() => readPrograms(Buffer.from(JSON.stringify({ ...legacy, schemaVersion: 2 })))).toThrow(
    'invalid'
  )
})
