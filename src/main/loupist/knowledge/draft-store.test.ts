import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { fixture, openStorage } from '../cold-profile.test-fixture'
import { retireStorage } from '../storage/client'
import { drainForRestart, restartBlocked } from '../updates/drain'
import { draftStore } from './draft-store'

it('blocks restart across draft confirmation and removal of the committed proposal', async () => {
  const { directory, close } = fixture()
  const id = randomUUID()
  const selector = 'id:folder:synthetic'
  try {
    const store = draftStore(
      await openStorage(directory),
      'fixture',
      () => true,
      new AbortController().signal,
      () => {}
    )
    await store.stage({
      id,
      request: { selector, action: 'world', verb: 'extract', requestId: id, input: 'Aster' },
      head: 'review',
      expires: Number.MAX_SAFE_INTEGER
    })
    await store.approve(id, async () => {
      expect(restartBlocked()).toBe(true)
      await expect(drainForRestart()).rejects.toThrow()
      await store.remove(id)
      expect(restartBlocked()).toBe(true)
    })
    expect(await store.list()).toEqual([])
    expect(restartBlocked()).toBe(false)
  } finally {
    await retireStorage(directory)
    await close()
  }
})
