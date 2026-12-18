import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { connect } from '../storage/database'
import Database from '../../sqlite/sync-database'

test('a journal snapshot reads committed data while a peer holds the WAL writer', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'loupist-snapshot-')))
  const initial = await connect(directory)
  try {
    const writer = new Database(join(directory, 'loupist.sqlite'))
    try {
      writer.exec('BEGIN IMMEDIATE; DELETE FROM imports')
      const reader = await connect(directory, 'journal')
      try {
        expect(
          reader.processingTransaction(
            false,
            (db) => db.prepare('SELECT count(*) AS n FROM imports').get()?.n
          )
        ).toBeGreaterThan(0)
      } finally {
        reader.close()
      }
    } finally {
      writer.close()
    }
  } finally {
    initial.close()
    await rm(directory, { recursive: true, force: true })
  }
})
