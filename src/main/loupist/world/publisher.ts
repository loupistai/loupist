import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import type { WorldEdit } from '../../../shared/world-editor'
import { key, requireThat } from '../contract'
import type { WorldContext } from '../desktop-knowledge-graph'
import { runDesktopKnowledge } from '../lifetime'
import { freeze } from '../graph/desktop'
import type { KnowledgeSession, Scope } from '../knowledge-operations'
import type { AuthorCommand, AuthorResult } from './operation'
import type { Review, Trace } from './proposal'
import { editSchema } from './validation'

type Lifetime = {
  configuration: AbortController
  visibility: AbortController
  published: WeakMap<WorldContext['client'], string>
}
const lifetimes = new Map<string, Lifetime>()
const committed = new Set<(scope: WorldContext['scope']) => void>()

function lifetime(owner: string) {
  let active = lifetimes.get(owner)
  if (!active) {
    active = {
      configuration: new AbortController(),
      visibility: new AbortController(),
      published: new WeakMap()
    }
    lifetimes.set(owner, active)
  }
  return active
}

export function onKnowledgeCommit(listener: (scope: WorldContext['scope']) => void) {
  committed.add(listener)
  return () => committed.delete(listener)
}

function withdraw(owner: string) {
  const active = lifetime(owner)
  const previous = active.visibility
  active.visibility = new AbortController()
  previous.abort()
}

function supersedes(edit: WorldEdit) {
  return edit.op === 'remove' || !!edit.previousRevisionId
}

export function configurationLifetime(owner: string) {
  return lifetime(owner).configuration.signal
}

function readLifetime(signal: AbortSignal, owner: string) {
  const { visibility, configuration } = lifetime(owner)
  return AbortSignal.any([signal, visibility.signal, configuration.signal])
}

export function worldReadLifetime(signal: AbortSignal, projectId: string) {
  return readLifetime(signal, JSON.stringify(['project', projectId]))
}

export function invalidateWorldConfiguration(heads: Set<string>) {
  return (scope: Scope, revision: number) => {
    if (revision > 0) {
      heads.add(key('knowledge.configured', scope))
    }
    const owner =
      scope.ownerKind === 'project' ? JSON.stringify(['project', scope.projectId]) : scope.projectId
    const previous = lifetimes.get(owner)
    lifetimes.delete(owner)
    previous?.configuration.abort()
  }
}

async function authorizeTurn(context: WorldContext, input: AuthorCommand, signal: AbortSignal) {
  const { identity, scope, profileId, client, check } = context
  if (input.purpose === 'graph' && input.retrieval) {
    signal = readLifetime(signal, scope.owner)
  }
  const value = freeze(structuredClone(input))
  const writing =
    value.purpose === 'editor' &&
    (!!value.transition ||
      !!value.initialize ||
      !!value.edit ||
      !!value.structured?.review ||
      !!value.structured?.immediate)
  const current = () => {
    signal.throwIfAborted()
    check()
    return same(scope, value.scope) && identity.actor === 'user'
  }
  requireThat(current(), 'denied')
  const session: KnowledgeSession = {
    identity,
    profileId,
    signal,
    author: (proposed) => current() && same(proposed, value),
    permissions: {
      canRead: (actor) => current() && same(actor, identity),
      canWrite: (actor) => writing && current() && same(actor, identity)
    }
  }
  const bound = client.bind(() => (current() ? session : undefined), signal)
  let answer: AuthorResult
  try {
    answer = await bound.author(value)
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.message !== 'setup-required' ||
      scope.kind !== 'project' ||
      value.purpose === 'processing' ||
      value.passive ||
      value.initialize ||
      value.transition
    ) {
      throw error
    }
    requireThat(current(), 'denied')
    try {
      await authorized(context, { scope, purpose: 'editor', initialize: true }, signal)
    } catch (setup) {
      // A concurrent first use can win creation. Never auto-restore prior permissions.
      if (!(setup instanceof Error) || setup.message !== 'conflict') {
        throw setup
      }
    }
    requireThat(current(), 'denied')
    answer = await bound.author(value)
  }
  requireThat(current(), 'denied')
  if (
    writing &&
    (answer.receipt ||
      answer.preview?.revisionIds ||
      value.initialize ||
      typeof value.transition === 'object')
  ) {
    const requestId = value.edit?.requestId ?? value.structured?.requestId
    const additive = value.edit ? !supersedes(value.edit) : !!value.structured
    // An unacknowledged commit may still need its first refresh after a lost reply.
    const { published } = lifetime(scope.owner)
    if (additive && answer.replayed && requestId && published.get(client) === requestId) {
      return answer
    }
    if (additive) {
      withdraw(scope.owner)
    }
    for (const listener of committed) {
      listener(scope)
    }
    if (requestId) {
      published.set(client, requestId)
    }
  }
  return answer
}

export async function authorized(context: WorldContext, input: AuthorCommand, signal: AbortSignal) {
  const { replayed: _, ...result } = await authorizeTurn(context, input, signal)
  return result
}

export type HistorySummary = Pick<
  NonNullable<AuthorResult['transition']>,
  'seq' | 'configRevision' | 'scopeEpoch'
>

function focusedContext(context: WorldContext, assertFocused: () => void) {
  return {
    ...context,
    check() {
      context.check()
      assertFocused()
    }
  }
}

export async function initializeWorld(
  context: WorldContext,
  assertFocused: () => void,
  confirm?: (detail: HistorySummary[]) => Promise<boolean>
) {
  const checked = focusedContext(context, assertFocused)
  const { scope, signal } = context
  await runDesktopKnowledge(context.scope.owner, async () => {
    try {
      await authorized(checked, { purpose: 'editor', scope, initialize: true }, signal)
      return
    } catch (error) {
      if (!confirm || !(error instanceof Error) || error.message !== 'conflict') {
        throw error
      }
    }
    const { transition } = await authorized(
      checked,
      { purpose: 'editor', scope, transition: 'inspect' },
      signal
    )
    requireThat(transition, 'conflict')
    const { seq, configRevision, scopeEpoch, review } = transition
    if (await confirm([{ seq, configRevision, scopeEpoch }])) {
      await authorized(checked, { purpose: 'editor', scope, transition: { review } }, signal)
    }
  })
}

export async function importWorld(
  context: WorldContext,
  structured: NonNullable<Extract<AuthorCommand, { purpose: 'editor' | 'graph' }>['structured']>
) {
  return runDesktopKnowledge(context.scope.owner, async () => {
    const answer = await authorizeTurn(
      context,
      { scope: context.scope, purpose: 'editor', structured },
      context.signal
    )
    requireThat(answer.preview, 'unavailable')
    return answer.replayed ? { ...answer.preview, replayed: answer.replayed } : answer.preview
  })
}

export async function inspectWorld(context: WorldContext) {
  const { reviewHead } = await authorized(
    context,
    { scope: context.scope, purpose: 'editor' },
    context.signal
  )
  requireThat(reviewHead, 'unavailable')
  return reviewHead
}

export async function promoteWorld(context: WorldContext, id: string, assertFocused: () => void) {
  const checked = focusedContext(context, assertFocused)
  const { scope, signal } = context
  const { revisions } = await authorized(checked, { scope, purpose: 'editor' }, signal)
  const row = revisions.find((candidate) => candidate.revisionId === id)
  requireThat(row?.legacyPrivate && row.current && row.available, 'stale')
  const { source, start, end, title, url, publisher, from, relation, to } = row
  const edit = editSchema.parse({
    op: 'save',
    requestId: randomUUID(),
    previousRevisionId: id,
    reviewed: true,
    available: true,
    source,
    start,
    end,
    title,
    ...(url && { url }),
    ...(publisher && { publisher }),
    from,
    relation,
    to
  })
  return editWorld(checked, edit, true, { promote: true })
}

type EditOptions = {
  promote?: true
  review?: Review
  recheck?: (context: WorldContext, trace: Trace) => Promise<void>
  chat?: boolean
  expectedRevision?: number
  freshExtraction?: true
}

export function editWorld(
  context: WorldContext,
  edit: WorldEdit,
  restricted: boolean,
  options: EditOptions = {}
) {
  const { review, recheck, chat, expectedRevision, freshExtraction } = options
  return runDesktopKnowledge(context.scope.owner, async () => {
    context.check()
    if (review?.trace) {
      requireThat(recheck, 'denied')
      await recheck(context, review.trace)
    }
    const replaces = supersedes(edit)
    if (replaces) {
      withdraw(context.scope.owner)
    }
    try {
      const signal = AbortSignal.any([context.signal, configurationLifetime(context.scope.owner)])
      const { receipt } = await authorized(
        context,
        {
          scope: context.scope,
          purpose: 'editor',
          edit,
          restricted,
          expectedRevision,
          freshExtraction,
          promote: options.promote,
          ...(chat && { chat }),
          ...(review ? { review } : {})
        },
        signal
      )
      requireThat(
        receipt?.requestId === edit.requestId &&
          (edit.op === 'save' || receipt.revisionId === edit.revisionId),
        'unavailable'
      )
      return receipt
    } finally {
      if (replaces) {
        withdraw(context.scope.owner)
      }
    }
  })
}
