import { restricted } from '../../../shared/loupist/world-disclosure'
import { normalize } from '../../../shared/loupist/world-fields'
import { completedImport, journalManifest } from './transition'
import { checkedHistory } from './checkpoint'
import { worldPage } from '../../../shared/loupist/world-query'
import { importPreview } from '../../../shared/loupist/import'
import { reviewedChanges } from './structured'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { isMainThread } from 'node:worker_threads'
import { key, requireThat } from '../contract'
import { graphScope } from '../graph/desktop'
import { worldDestination } from '../investment-storage'
import { identity } from '../knowledge-boundary'
import { decode, evidence, header, replay } from './history'
import type { AuthorResult, AuthorTurn, JournalOperation } from './operation'
import { withLegacySnapshot } from './storage'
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
  function authorize() {
    live()
    requireThat(turn.allowed() === true, 'denied')
    live()
  }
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
  authorize()
  const config = header.parse(native.author({ ...base, action: 'inspect' }, revoked))
  if (value.purpose === 'processing') {
    const verify = () => {
      authorize()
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
    authorize()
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
  await withLegacySnapshot(
    directory,
    destination,
    (bytes) => {
      if (manifest && !bytes) {
        return
      }
      const digest = createHash('sha256')
        .update(bytes ?? '')
        .digest('hex')
      if (manifest) {
        requireThat(manifest.digest === digest, 'conflict')
        return
      }
      const legacy = decode(bytes, destination, config)
      replay(destination, author, legacy.changes)
      journal({ kind: 'import', source: bytes?.toString('utf8') ?? '', digest })
    },
    !!manifest
  )
  if (purpose === 'graph' || value.retrieval) {
    requireThat(purpose === 'graph' && value.retrieval && !value.structured, 'denied')
    const page = worldPage.parse(journal({ kind: 'query', ...value.retrieval }))
    authorize()
    return { revisions: [], page }
  }
  const head = manifest ?? completedImport.parse(journal({ kind: 'manifest' }))
  const { generation, stamp } = head
  const { history, ids, origins, verify, extend, retain } = checkedHistory(
    turn,
    destination,
    head,
    journal
  )
  const reviewHead = () => key('world.review.head', destination, config, ids)
  const approvalInput = value.review === undefined ? undefined : review.parse(value.review)
  requireThat(!approvalInput || edit?.op === 'save', 'denied')

  if (value.structured) {
    requireThat(!edit && !approvalInput, 'denied')
    const { input, requestId, chat, immediate } = value.structured
    let { review } = value.structured
    const operation = { kind: 'structured' as const, generation, input, chat }
    const preview = importPreview.parse(journal(operation))
    const { batch } = preview
    // Automatic CLI imports preview and approve one generation in the same worker turn.
    if (immediate) {
      requireThat(
        requestId &&
          review === undefined &&
          input.connector === undefined &&
          input.rank === undefined,
        'denied'
      )
      requireThat(batch.digest === createHash('sha256').update(input.raw).digest('hex'), 'stale')
      if (!batch.chart && !batch.issues?.length && batch.figures.length) {
        review = preview.review
      }
    }
    if (review !== undefined) {
      requireThat(review === preview.review && batch.figures.length > 0, 'stale')
      const changes = reviewedChanges(input, preview, author, destination, history, requestId)
      verify()
      const replayed = changes.every(({ edit }) => history.receipts.has(edit.requestId))
      if (replayed) {
        retain()
      } else {
        requireThat(
          journal({ ...operation, approval: { review, changes } }) === generation + 1,
          'conflict'
        )
      }
      return {
        revisions: [],
        ...(replayed ? { replayed } : {}),
        preview: { ...preview, revisionIds: changes.map(({ object }) => object.revision) }
      }
    }
    retain()
    return { revisions: [], preview }
  }
  let receipt: AuthorResult['receipt']
  const previous = edit && history.receipts.get(edit.requestId)
  if (edit) {
    if (previous) {
      requireThat(
        same(previous.edit, edit) && previous.proposalId === approvalInput?.proposalId,
        'conflict'
      )
    } else {
      requireThat(
        value.expectedRevision === undefined || value.expectedRevision === history.records.size,
        'stale'
      )
      if (value.deduplicate && edit.op === 'save') {
        for (const { revision } of history.records.values()) {
          if (
            (revision.chatAuthored || !restricted(origins[revision.revisionId])) &&
            revision.current &&
            revision.available &&
            normalize(revision.from) === normalize(edit.from) &&
            normalize(revision.to) === normalize(edit.to) &&
            normalize(revision.relation) === normalize(edit.relation)
          ) {
            retain()
            return { revisions: [] }
          }
        }
      }
      history.check(edit)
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
      const fingerprint = trace
        ? key('world.reviewed.intent', destination, edit, trace)
        : key('world.intent', destination, edit)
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
  authorize()
  retain()
  return {
    origins,
    reviewHead: reviewHead(),
    revisions: Array.from(history.records.values(), ({ revision }) => revision).toReversed(),
    ...(previous ? { replayed: true } : {}),
    ...(receipt ? { receipt } : {})
  }
}
