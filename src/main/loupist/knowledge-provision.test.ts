import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import Database from '../sqlite/sync-database'
import { inspectKnowledgeFiles } from './knowledge-provision'

test.skipIf(process.platform !== 'darwin')(
  'an orphan SQLite sidecar prevents first setup without consuming its contents',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'knowledge-orphan-'))
    const path = join(folder, 'knowledge-v1.sqlite')
    try {
      const uid = process.getuid!()
      expect(await inspectKnowledgeFiles(path, uid)).toBeUndefined()
      for (const suffix of ['-journal', '-wal', '-shm']) {
        const file = path + suffix
        await writeFile(file, 'unrecovered', { mode: 0o600 })
        await expect(inspectKnowledgeFiles(path, uid)).rejects.toThrow('unavailable')
        expect(await readFile(file, 'utf8')).toBe('unrecovered')
        await rm(file)
      }
    } finally {
      await rm(folder, { force: true, recursive: true })
    }
  }
)

test.skipIf(process.platform !== 'darwin')(
  'the live schema admits analyzed legacy stores but rejects same-version drift in the WAL',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'knowledge-layout-'))
    const path = join(folder, 'knowledge-v1.sqlite')
    try {
      await writeFile(path, '', { mode: 0o600 })
      const db = new Database(path)
      try {
        db.exec(
          'PRAGMA application_id=0x41494531; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0'
        )
        const inspect = () => inspectKnowledgeFiles(path, process.getuid!())
        for (const version of ['0001', '0002', '0003', '0004', '0005', '0006', '0007']) {
          const script = new URL(
            `../../../crates/loupist-knowledge/migrations/${version}.sql`,
            import.meta.url
          )
          db.exec(await readFile(script, 'utf8'))
          db.exec('ANALYZE; PRAGMA wal_checkpoint(TRUNCATE)')
          await expect(inspect()).resolves.toMatchObject({ version: Number(version) })
        }
        const primary = await readFile(path)
        db.exec('CREATE TRIGGER extra AFTER INSERT ON scope_access BEGIN SELECT 1; END')
        await expect(inspect()).rejects.toThrow('unsupported')
        db.exec('DROP TRIGGER extra; DROP TABLE confirmation')
        await expect(inspect()).rejects.toThrow('unsupported')
        const after = await readFile(path)
        expect(after.length).toBe(primary.length)
        expect(after.equals(primary)).toBe(true)
      } finally {
        db.close()
      }
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  }
)
