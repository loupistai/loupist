import { lifecycle } from '../../core-desktop/lifecycle-coordinator'
import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { fixture, openStorage } from '../cold-profile.test-fixture'
import { retireStorage } from '../storage/client'
import { draftStore } from './draft-store'

it('ignores an obsolete request only when its draft has expired', async () => {
  const { directory, close } = fixture()
  const current = () => true
  try {
    const storage = await openStorage(directory)
    const record = { family: 'research' as const, scope: 'fixture' }
    const store = draftStore(storage, record.scope, current, new AbortController().signal, () => {})
    const request = { selector: 'id:fixture', requestId: 'valid', action: 'world', verb: 'extract' }
    const valid = { id: 'active', head: 'review', request, expires: Number.MAX_SAFE_INTEGER }
    const obsolete = { ...valid, id: 'older', request: { ...request, verb: 'retired' } }
    const body = (expires: number) => Buffer.from(JSON.stringify([{ ...obsolete, expires }, valid]))
    const written = await storage.write(record, 0, body(1), current)
    expect(await store.list()).toEqual([valid])
    await storage.write(record, written.version, body(Number.MAX_SAFE_INTEGER), current)
    await expect(store.list()).rejects.toThrow('corrupt')
  } finally {
    await retireStorage(directory)
    await close()
  }
})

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
      expect(lifecycle.inspect('unattended-auto').length).toBeGreaterThan(0)
      expect(() => lifecycle.reserve('manual-update')).toThrow()
      await store.remove(id)
      expect(lifecycle.inspect('unattended-auto').length).toBeGreaterThan(0)
    })
    expect(await store.list()).toEqual([])
    expect(lifecycle.inspect('manual-update')).toEqual([])
  } finally {
    await retireStorage(directory)
    await close()
  }
})
