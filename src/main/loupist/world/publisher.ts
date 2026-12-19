import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import type { ImportPreview, ReplayedImport } from '../../../shared/loupist/import'
import type { WorldEdit } from '../../../shared/world-editor'
import { restricted as restrictedOrigins } from '../../../shared/loupist/world-disclosure'
import { requireThat } from '../contract'
import type { WorldContext } from '../desktop-knowledge-graph'
import { runDesktopKnowledge } from '../lifetime'
import { freeze } from '../graph/desktop'
import type { KnowledgeSession } from '../knowledge-operations'
import {
  configurationLifetime,
  invalidateWorldConfiguration,
  lifetime,
  notifyKnowledgeCommit,
  onKnowledgeCommit,
  readLifetime,
  withdraw,
  worldReadLifetime
} from './lifetime'
import type { AuthorCommand, AuthorResult } from './operation'
import type { Review, Trace } from './proposal'
import { editSchema } from './validation'

export { configurationLifetime, invalidateWorldConfiguration, onKnowledgeCommit, worldReadLifetime }

function supersedes(edit: WorldEdit) {
  return edit.op === 'remove' || !!edit.previousRevisionId
}

function publicSave(input: AuthorCommand, result: AuthorResult) {
  if (
    input.purpose !== 'editor' ||
    input.edit?.op !== 'save' ||
    !input.desktop ||
    input.chat ||
    input.restricted !== false ||
    input.review ||
    input.promote ||
    result.replayed ||
    result.receipt?.requestId !== input.edit.requestId
  ) {
    return
  }
  const id = result.receipt.revisionId
  const row = result.revisions.find((entry) => entry.revisionId === id)
  if (
    row?.audience !== 'public' ||
    !row.current ||
    !row.available ||
    restrictedOrigins(result.origins?.[id])
  ) {
    return
  }
  return { id, at: Date.parse(row.recordedAt) }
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
      answer.replayedImport ||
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
    notifyKnowledgeCommit(scope, publicSave(value, answer))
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

export function importWorld(
  context: WorldContext,
  structured: NonNullable<Extract<AuthorCommand, { purpose: 'editor' | 'graph' }>['structured']> & {
    requestId: string
  }
): Promise<(ImportPreview & { revisionIds?: string[]; replayed?: true }) | ReplayedImport>
export function importWorld(
  context: WorldContext,
  structured: NonNullable<Extract<AuthorCommand, { purpose: 'editor' | 'graph' }>['structured']> & {
    requestId?: undefined
  }
): Promise<ImportPreview & { revisionIds?: string[]; replayed?: true }>
export async function importWorld(
  context: WorldContext,
  structured: NonNullable<Extract<AuthorCommand, { purpose: 'editor' | 'graph' }>['structured']>
): Promise<(ImportPreview & { revisionIds?: string[]; replayed?: true }) | ReplayedImport> {
  return runDesktopKnowledge(context.scope.owner, async () => {
    const answer = await authorizeTurn(
      context,
      { scope: context.scope, purpose: 'editor', structured },
      context.signal
    )
    if (answer.replayedImport) {
      return answer.replayedImport
    }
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
  requireThat(row?.canReview && row.current && row.available, 'stale')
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
  return editWorld(checked, edit, true, { desktop: true, chat: false, promote: true })
}

type EditOptions = {
  promote?: true
  review?: Review
  recheck?: (context: WorldContext, trace: Trace) => Promise<void>
  desktop: boolean
  chat: boolean
  expectedRevision?: number
  freshExtraction?: true
}

export function editWorld(
  context: WorldContext,
  edit: WorldEdit,
  restricted: boolean,
  options: EditOptions
) {
  const { review, recheck, desktop, chat, expectedRevision, freshExtraction } = options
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
          desktop,
          chat,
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
