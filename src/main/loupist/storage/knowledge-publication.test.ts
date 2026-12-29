import { storageFailure } from './failure'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from 'vitest'
import { sqlitePath } from '../../../shared/filesystem/sqlite-path'
import { addonPath, addonSha256, nativeTest } from '../cold-profile.test-fixture'
import { decodeKnowledgeReply, loadKnowledgeAddon } from '../knowledge-addon'
import { publishKnowledgeFile } from '../knowledge-provision'
import { ensureProfileFolder } from '../profile-folders'
import { workerDirectory } from '../worker-directory.test-fixture'

nativeTest(
  'publishes only one private Knowledge file and cleans up a losing or cancelled stage',
  async () => {
    const root = workerDirectory('publish-')
    const directory =
      process.platform === 'win32' ? join(root, 'a'.repeat(110), 'b'.repeat(110)) : root
    try {
      await mkdir(directory, { recursive: true })
      const folder = await ensureProfileFolder(directory)
      const path = join(folder, 'knowledge-v1.sqlite')
      const provision = { profileId: 'test', addonPath, addonSha256: addonSha256() }
      let live = true
      const publish = (bytes: string) =>
        publishKnowledgeFile(
          path,
          provision,
          () => live,
          async (stage) => {
            await writeFile(stage, bytes)
          }
        )
      await expect(
        publishKnowledgeFile(
          path,
          provision,
          () => live,
          async (stage) => {
            await writeFile(stage, 'cancelled')
            live = false
          }
        )
      ).rejects.toThrow('denied')
      expect(await readdir(folder)).toEqual([])
      live = true
      const first = await publish('first')
      const collision = await publish('second').catch((error: unknown) => error)
      expect(collision).toMatchObject({ code: 'EEXIST' })
      expect(storageFailure('knowledge', collision)).toEqual({
        code: 'unavailable',
        message: 'unavailable',
        stage: 'publication'
      })
      expect(await readdir(folder)).toEqual(['knowledge-v1.sqlite'])
      expect(await stat(path, { bigint: true })).toMatchObject({
        ino: first.ino,
        dev: first.dev,
        nlink: 1n
      })
      if (process.platform === 'win32') {
        // Exercise the kernel collision after the host's absence check.
        const { dispatch } = await loadKnowledgeAddon(addonPath, addonSha256())
        const session = randomUUID()
        const stage = `${path}.${session}`
        await writeFile(stage, 'racing writer')
        const move = () =>
          decodeKnowledgeReply(
            dispatch(
              JSON.stringify({
                session,
                command: { op: 'publish', path: sqlitePath(path) }
              })
            )
          )
        expect(move()).toBe('EEXIST')
        expect(await readFile(stage, 'utf8')).toBe('racing writer')
        expect(await readFile(path, 'utf8')).toBe('first')
        await rm(path)
        expect(move()).toBeNull()
        expect(await readdir(folder)).toEqual(['knowledge-v1.sqlite'])
        expect((await stat(path)).nlink).toBe(1)
        expect(await readFile(path, 'utf8')).toBe('racing writer')
      } else {
        expect(await readFile(path, 'utf8')).toBe('first')
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
)
