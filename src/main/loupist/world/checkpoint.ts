import { isDeepStrictEqual as same } from 'node:util'
import { key, requireThat } from '../contract'
import { journalPage, replay } from './history'
import type { AuthorTurn, JournalOperation } from './operation'
import type { Manifest } from './transition'

type Checkpoint = {
  manifest: Manifest
  ids: string[]
  origins: Record<string, string[]>
  history: ReturnType<typeof replay>
}

// SQLite stamps are comparable only within one open native handle.
const checkpoints = new WeakMap<object, Map<string, Checkpoint>>()

export function checkedHistory(
  turn: AuthorTurn,
  destination: string,
  head: Manifest,
  journal: (operation: JournalOperation) => unknown
) {
  const session = turn.native
  const cache = checkpoints.get(session) ?? new Map<string, Checkpoint>()
  checkpoints.set(session, cache)
  const { identity } = turn
  const id = key('world.checkpoint', destination, identity)
  const prior = cache.get(id)
  cache.delete(id)
  const state: Checkpoint =
    prior && same(prior.manifest, head)
      ? prior
      : {
          manifest: head,
          ids: [],
          origins: {},
          history: replay(destination, identity.principal.viewerId, [])
        }
  const { ids, history, origins } = state
  function verify() {
    requireThat(same(journal({ kind: 'manifest' }), state.manifest), 'stale')
  }
  function extend(next: Manifest) {
    const { generation, seq, digest } = next
    while (ids.length < seq) {
      const page = journalPage.parse(journal({ kind: 'page', after: ids.length, generation }))
      requireThat(
        page &&
          page.generation === generation &&
          page.seq === seq &&
          page.sourceDigest === digest &&
          page.changes.length &&
          ids.length + page.changes.length <= seq &&
          page.origins.length === page.changes.length,
        'conflict'
      )
      for (const [index, change] of page.changes.entries()) {
        history.apply(change)
        if (change.pin) {
          origins[change.pin.object.revision] = page.origins[index]
        }
        ids.push(change.pin?.object.revision ?? change.edit.requestId)
      }
    }
    state.manifest = next
    verify()
  }
  extend(head)
  function retain() {
    if (cache.size >= 16) {
      cache.delete(cache.keys().next().value!)
    }
    cache.set(id, state)
  }
  return { history, ids, origins, verify, extend, retain }
}
