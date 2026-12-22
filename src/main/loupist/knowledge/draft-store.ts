import { key, requireThat } from '../contract'
import { ProjectQueue } from '../project-queue'
import type { StorageClient } from '../storage/client'
import { lifecycle } from '../../core-desktop/lifecycle-coordinator'
import { admitOperation } from '../write-barrier'
import type { Draft } from './builtin-processing'

const mutations = new ProjectQueue(512)
const approving = new Set<string>()
lifecycle.register({
  inspect: () => (approving.size ? [{ severity: 'hard-safety', code: 'draft-commit' }] : [])
})

export function draftStore(
  storage: StorageClient,
  scope: string,
  current: () => boolean,
  signal: AbortSignal,
  notify: () => void,
  session?: string
) {
  const origin = session && key('world.draft.origin', scope, session)
  const claim = (id: string) => JSON.stringify([scope, id])
  const record = { family: 'research' as const, scope }
  async function load() {
    const { body, version } = await storage.read(record, current)
    requireThat(current() && !signal.aborted, 'denied')
    const drafts: Draft[] = body ? JSON.parse(body.toString()) : []
    return {
      version,
      drafts: drafts.filter((d) => d.request.action === 'world' && d.expires > Date.now())
    }
  }

  async function list(owner = false) {
    const { drafts } = await load()
    return owner ? drafts : drafts.filter((d) => d.origin === origin)
  }

  async function save(version: number, drafts: Draft[]) {
    requireThat(drafts.length <= 256, 'too_many_pending')
    await storage.write(record, version, Buffer.from(JSON.stringify(drafts)), current, { signal })
    notify()
  }

  function stage(item: Draft) {
    return mutations.run(scope, signal, async () => {
      const { drafts, version } = await load()
      const existing = drafts.find(
        (d) => d.origin === origin && d.request.requestId === item.request.requestId
      )
      if (existing) {
        requireThat(JSON.stringify(existing.request) === JSON.stringify(item.request), 'conflict')
      } else {
        await save(version, [...drafts, { ...item, origin }])
      }
      return {
        status: 'approval_required',
        proposalId: existing?.id ?? item.id,
        requestId: item.request.requestId
      }
    })
  }

  function remove(id: string, discard = false) {
    return mutations.run(scope, signal, async () => {
      const { drafts, version } = await load()
      requireThat(!discard || !approving.has(claim(id)), 'busy')
      const remaining = drafts.filter((d) => d.id !== id)
      if (remaining.length !== drafts.length) {
        await save(version, remaining)
      } else {
        requireThat(!discard, 'unknown_proposal')
      }
    })
  }

  function approve<T>(id: string, run: () => Promise<T>) {
    return admitOperation(async () => {
      const token = claim(id)
      requireThat(!approving.has(token), 'busy')
      approving.add(token)
      try {
        const { drafts } = await mutations.run(scope, signal, load)
        requireThat(
          drafts.some((d) => d.id === id),
          'unknown_proposal'
        )
        return await run()
      } finally {
        approving.delete(token)
      }
    })
  }

  return { list, stage, remove, approve }
}
