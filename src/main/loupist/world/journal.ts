import { restricted } from '../../../shared/loupist/world-disclosure'
import { completedImport, journalManifest } from './transition'
import { commitArticle } from './article-batch'
import { checkedHistory } from './checkpoint'
import { worldPage } from '../../../shared/loupist/world-query'
import { recordDuplicateChatEdge, resolveDurableReceipt } from './journal-receipts'
import { executeStructured, hasDuplicateEdge } from './structured'
import { isDeepStrictEqual as same } from 'node:util'
import { isMainThread } from 'node:worker_threads'
import { key, requireThat } from '../contract'
import { graphScope } from '../graph/desktop'
import { worldDestination } from '../investment-storage'
import { identity } from '../knowledge-boundary'
import { evidence, header } from './history'
import type { AuthorResult, AuthorTurn, JournalOperation } from './operation'
import { review, verifyProposal } from './proposal'
import { processingTurn } from '../processing/settings'

export async function execute(turn: AuthorTurn): Promise<AuthorResult> {
  const { directory, profileId, value, native, revoked } = turn
  const actor = identity.parse(turn.identity)
  const scope = graphScope.parse(value.scope)
  const { purpose } = value
  const edit = value.edit
  if (edit?.op === 'save') {
    if (edit.previousRevisionId === undefined) {
      delete edit.previousRevisionId
    }
    if (edit.url === undefined) {
      delete edit.url
    }
  }
  const author = actor.principal.viewerId
  const base = { op: 'author' as const, version: 1 as const, identity: actor }
  const live = () => requireThat(Atomics.load(revoked, 0) === 0, 'denied')
  requireThat(
    !isMainThread &&
      typeof profileId === 'string' &&
      profileId.length > 0 &&
      scope.viewer === JSON.stringify([profileId, null, null, null]) &&
      actor.actor === 'user' &&
      /^[a-f0-9]{64}$/.test(author) &&
      (purpose === 'editor' ||
        (purpose === 'graph' && !edit) ||
        (purpose === 'processing' && !edit)) &&
      revoked.buffer instanceof SharedArrayBuffer &&
      revoked.byteOffset === 0 &&
      revoked.byteLength === 4,
    'denied'
  )
  const project = actor.ownerKind === 'project'
  requireThat(
    (scope.kind === 'project') === project &&
      scope.owner ===
        (project
          ? JSON.stringify(['project', actor.principal.projectId])
          : actor.principal.projectId) &&
      scope.workspace === actor.principal.workspaceId &&
      scope.sessionId === actor.sessionId &&
      actor.storeWorkspaceId === key('knowledge.workspace', scope.workspace, scope.instance),
    'denied'
  )
  live()
  const config = header.parse(native.author({ ...base, action: 'inspect' }, revoked))
  if (value.purpose === 'processing') {
    const verify = () => {
      live()
      requireThat(
        same(header.parse(native.author({ ...base, action: 'inspect' }, revoked)), config),
        'stale'
      )
    }
    const processing = await processingTurn(
      directory,
      profileId,
      actor,
      config,
      value.command,
      verify,
      live
    )
    return { revisions: [], processing }
  }
  const destination = worldDestination(actor.principal.hostId, profileId, author, scope)
  const journal = (operation: JournalOperation) => {
    live()
    const result = native.author(
      {
        ...base,
        ...config,
        action: 'journal',
        request: { destination, view: scope.view, operation }
      },
      revoked
    )
    live()
    return result
  }
  const manifest = journalManifest(journal, value, config)
  if (manifest && 'revisions' in manifest) {
    return manifest
  }
  if (!manifest) {
    journal({ kind: 'create' })
  }
  if (purpose === 'graph' || value.retrieval) {
    requireThat(purpose === 'graph' && value.retrieval && !value.structured, 'denied')
    if (value.bindingTerms) {
      const rows = journal({
        kind: 'resolveBindings',
        ...value.retrieval,
        chat: !!value.retrieval.chat,
        terms: value.bindingTerms
      })
      const hits = worldPage.shape.hits.element.array().parse(rows)
      live()
      return { revisions: [], hits }
    }
    const page = worldPage.parse(journal({ kind: 'query', ...value.retrieval }))
    live()
    return { revisions: [], page }
  }
  const head = manifest ?? completedImport.parse(journal({ kind: 'manifest' }))
  if (value.manifestOnly) {
    const hasContent =
      head.seq > 0 && journal({ kind: 'hasContent', chat: value.manifestOnly.chat })
    requireThat(typeof hasContent === 'boolean', 'unavailable')
    return { revisions: [], hasContent }
  }
  const { generation, stamp } = head
  const checkpoint = checkedHistory(turn, destination, head, journal)
  const { history, ids, origins, verify, extend, retain } = checkpoint
  const reviewHead = () => key('world.review.head', destination, config, ids)
  const approvalInput = value.review === undefined ? undefined : review.parse(value.review)
  requireThat(!approvalInput || edit?.op === 'save', 'denied')

  if (value.article) {
    requireThat(
      purpose === 'editor' &&
        !edit &&
        !value.structured &&
        !approvalInput &&
        value.article.length <= 512,
      'invalid'
    )
    return commitArticle(value.article, author, destination, checkpoint, head, journal)
  }
  if (value.structured) {
    requireThat(!edit && !approvalInput, 'denied')
    return executeStructured(
      value.structured,
      generation,
      author,
      destination,
      history,
      journal,
      verify,
      retain
    )
  }
  let receipt: AuthorResult['receipt']
  const previous = edit && history.receipts.get(edit.requestId)
  if (edit) {
    requireThat(!(value.desktop && value.chat), 'denied')
    const cli = !value.desktop && !value.chat
    const intent = key(cli ? 'world.cli.intent' : 'world.intent', destination, edit)
    const canReplay = (id: string) =>
      !value.chat || history.records.get(id)?.revision.audience === 'project'
    // A desktop-only row cannot prove which legacy caller submitted it.
    if (previous && !cli) {
      requireThat(
        same(previous.edit, edit) &&
          previous.proposalId === approvalInput?.proposalId &&
          canReplay(previous.revisionId),
        'conflict'
      )
    } else {
      const durable = resolveDurableReceipt(
        journal,
        history,
        origins,
        reviewHead,
        edit.requestId,
        approvalInput ? undefined : intent,
        live,
        retain
      )
      if (durable) {
        requireThat(durable.receipt && canReplay(durable.receipt.revisionId), 'conflict')
        return durable
      }
      requireThat(
        (edit.op === 'save' && !edit.previousRevisionId) ||
          value.expectedRevision === undefined ||
          value.expectedRevision === history.records.size,
        'stale'
      )
      if (
        value.deduplicate &&
        edit.op === 'save' &&
        hasDuplicateEdge(history, origins, edit, restricted)
      ) {
        retain()
        return { revisions: [] }
      }
      history.check(edit)
      if (value.chat && !value.deduplicate && edit.op === 'save' && !edit.previousRevisionId) {
        const duplicate = recordDuplicateChatEdge(
          journal,
          history,
          origins,
          reviewHead,
          extend,
          destination,
          head,
          edit,
          live,
          retain
        )
        if (duplicate) {
          return duplicate
        }
      }
      const trace = approvalInput?.trace
      if (approvalInput) {
        requireThat(
          trace && trace.proposalId === approvalInput.proposalId && edit.op === 'save',
          'denied'
        )
        const snapshot = await processingTurn(
          directory,
          profileId,
          actor,
          config,
          { op: 'read', runId: trace.runId },
          verify,
          live
        )
        const currentHead = reviewHead()
        if (
          value.freshExtraction &&
          value.expectedRevision === undefined &&
          !edit.previousRevisionId &&
          trace.requestId === edit.requestId &&
          trace.proposalId === edit.requestId
        ) {
          trace.head = currentHead
        }
        verifyProposal(actor, snapshot, trace, edit, currentHead)
        history.checkTrace(trace, edit)
      }
      const fingerprint = trace ? key('world.reviewed.intent', destination, edit, trace) : intent
      let capture
      if (edit.op === 'save') {
        const { object, selection } = evidence(destination, edit, trace)
        capture = { object, selection }
      }
      const change = {
        author,
        recordedAt: new Date().toISOString(),
        edit,
        ...(trace ? { trace } : {})
      }
      const next = completedImport.parse(
        journal({
          kind: 'commit',
          desktop: value.desktop,
          chat: value.chat,
          promote: value.promote,
          restricted: value.restricted === true,
          generation,
          stamp,
          change,
          fingerprint,
          capture
        })
      )
      requireThat(
        next.generation === generation + 1 &&
          next.seq === head.seq + 1 &&
          next.digest === head.digest,
        'conflict'
      )
      extend(next)
    }
    const saved = history.receipts.get(edit.requestId)
    requireThat(saved, 'unavailable')
    receipt = { requestId: edit.requestId, revisionId: saved.revisionId }
  }
  live()
  retain()
  if (value.includeRevisions === false) {
    return { revisions: [], hasContent: history.hasContent(), reviewHead: reviewHead(), receipt }
  }
  return {
    origins,
    structuredRevisions: history.structuredRevisions(),
    reviewHead: reviewHead(),
    revisions: Array.from(history.records.values(), ({ revision }) => revision).toReversed(),
    ...(previous ? { replayed: true } : {}),
    ...(receipt ? { receipt } : {})
  }
}
