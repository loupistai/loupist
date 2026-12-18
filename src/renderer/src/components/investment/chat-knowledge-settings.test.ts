import { expect, it } from 'vitest'
import type { ChatKnowledgeState, Notice } from '../../../../shared/loupist/bridge'
import { watchKnowledgeSettings, type KnowledgeSettings } from './chat-knowledge-settings'

it('publishes the save reply before reconciling change notices and invalidates it on revocation', async () => {
  const off = { workspaceDefault: false, effective: false, sessionOverride: null }
  const on = { ...off, workspaceDefault: true, effective: true }
  const pending = Promise.withResolvers<ChatKnowledgeState>()
  const reread = Promise.withResolvers<ChatKnowledgeState>()
  const revoked = Promise.withResolvers<ChatKnowledgeState>()
  let notify!: (notice: Notice) => void
  let read: Promise<ChatKnowledgeState> = Promise.resolve(off)
  let write = pending.promise
  const events: KnowledgeSettings[] = []
  const settings = watchKnowledgeSettings(
    'a',
    {
      chatKnowledge: (request) => (request.action === 'get' ? read : write),
      subscribe(listener) {
        notify = listener
        return () => {}
      }
    },
    (value) => events.push(value)
  )!
  await read
  read = reread.promise
  const save = settings.save(true)
  const change = { domain: 'knowledge', workspace: 'a', chatKnowledge: true } as const
  notify(change)
  expect(events.at(-1)).toMatchObject({ busy: true, state: off })
  pending.resolve(on)
  await save
  expect(events.at(-1)).toEqual({ busy: false, failed: false, state: on })
  reread.reject(new Error('unavailable'))
  await reread.promise.catch(() => {})
  expect(events.at(-1)?.state).toEqual(on)

  const rejected = Promise.withResolvers<ChatKnowledgeState>()
  write = rejected.promise
  read = Promise.resolve(on)
  const failed = settings.save(false)
  notify(change)
  rejected.reject(new Error('denied'))
  await failed
  await read
  expect(events.at(-1)).toEqual({ busy: false, failed: true, state: on })

  read = reread.promise
  write = revoked.promise
  const later = settings.save(false)
  notify({ ...change, revoked: true })
  revoked.resolve(off)
  await later
  expect(events.at(-1)?.state).toBeUndefined()
  settings.dispose()
})
