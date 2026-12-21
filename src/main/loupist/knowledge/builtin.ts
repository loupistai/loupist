import { worldProcessor } from './desktop-processor'
import { draftStore } from './draft-store'
import { discloseRevisions, discloseWorldPage } from './disclosure'
import {
  describeProcessing,
  pendingDrafts,
  type Draft,
  readDesktopModelsOrStatus,
  resolveProcessingChoice
} from './builtin-processing'
import { randomUUID } from 'node:crypto'
import type { BrowserWindow } from 'electron'
import { requireThat } from '../contract'
import { journalRequestId } from '../world/structured'
import { authorized, editWorld, inspectWorld } from '../world/publisher'
import { readWorldPage } from '../world/refresh'
import { validateWorldFact } from '../../../shared/loupist/world-relationship'
import { parseInput } from '../../../shared/loupist/input-issue'
import { editSchema } from '../world/validation'
import { confirmExtraction } from '../world/consent'
import { parseProposal, checkCompletion, sourceRevision, type Trace } from '../world/proposal'
import { source } from '../../../shared/loupist/world-fields'
import type { desktopReader } from '../workspace-access'
import type { StorageClient } from '../storage/client'

type Engine = Draft['request']
export function builtin(
  storage: StorageClient,
  scope: string,
  current: () => boolean,
  signal: AbortSignal,
  notify: () => void,
  session?: string
) {
  const store = draftStore(storage, scope, current, signal, notify, session)
  const pending = async (reader?: ReturnType<typeof desktopReader>) => {
    const drafts = await store.list(true)
    const result = await pendingDrafts(drafts, reader)
    requireThat(current() && !signal.aborted, 'denied')
    return result
  }
  async function run(
    reader: ReturnType<typeof desktopReader>,
    request: Engine,
    window?: BrowserWindow,
    desktop = false,
    chat = false,
    passive?: true
  ) {
    const { verb: operation, ref } = request
    if (
      operation === 'graph' ||
      operation === 'search' ||
      operation === 'paths' ||
      operation === 'compare'
    ) {
      const { query, from, to, asOf, validAt, communityId, hops, limit, cursor, generation } =
        request
      const mode = operation === 'graph' ? (request.mode ?? 'neighborhood') : operation
      requireThat(
        (mode !== 'search' || query) &&
          (mode !== 'ppr' || query || from) &&
          (!['paths', 'compare'].includes(mode) || (from && to)),
        'invalid_request'
      )
      const pageOptions = { asOf, validAt, communityId, hops, limit, cursor, generation }
      const options = {
        mode,
        query,
        from,
        to,
        viewMode: request.viewMode,
        canvasLimit: request.canvasLimit,
        ...pageOptions
      } as const
      return reader('world', async (context) => {
        const project = request.audience === 'project'
        requireThat(!project || (!desktop && !chat && !session && !passive && asOf), 'denied')
        const page = await readWorldPage(
          context,
          { desktop, request: options, chat: chat || project },
          passive
        )
        context.check()
        requireThat(page, 'unavailable')
        return discloseWorldPage(page, desktop, project ? asOf : undefined)
      })
    }
    if (operation === 'history' || operation === 'list' || operation === 'show') {
      return reader('world', async (context) => {
        const snapshot = await authorized(
          context,
          {
            scope: context.scope,
            purpose: 'editor',
            passive
          },
          context.signal
        )
        context.check()
        return discloseRevisions(snapshot, desktop, operation, request.ref, chat)
      })
    }
    if (operation === 'models' || operation === 'status') {
      const state = await readDesktopModelsOrStatus(reader, chat, operation === 'models')
      return desktop ? state : describeProcessing(state, operation)
    }
    const drafts = await store.list(desktop || !!window)
    if (operation === 'cancel') {
      requireThat(ref, 'invalid_request')
      const target = drafts.find((d) => d.id === request.ref && d.request.verb === 'extract')
      if (target && request.selector !== 'id:@source') {
        return reader('world', (context) => worldProcessor.cancel(context, ref))
      }
      requireThat(chat && session, 'stale')
      return reader('world', (context) => worldProcessor.cancelChat(context, session, ref))
    }
    const draft =
      operation === 'apply' || operation === 'discard'
        ? drafts.find((d) => d.id === request.ref)
        : undefined
    if (request.verb === 'discard') {
      requireThat(draft && draft.request.action === request.action, 'unknown_proposal')
      await store.remove(draft.id, true)
      return { status: 'discarded' }
    }
    const approve = request.verb === 'apply'
    if (approve) {
      requireThat(draft && draft.request.action === request.action, 'unknown_proposal')
      if (!window) {
        return { status: 'approval_required', proposalId: draft.id }
      }
    }
    const req = approve && draft ? draft.request : request
    const { verb, action: view } = req
    const execute = () =>
      reader(view, async (context): Promise<unknown> => {
        const { check, scope, signal: live } = context
        const direct =
          operation === 'propose' &&
          !desktop &&
          !drafts.length &&
          req.expectedRevision === undefined
        const snapshot = direct
          ? undefined
          : await authorized(context, { scope, purpose: 'editor' }, live)
        check()
        const reviewHead = snapshot?.reviewHead
        requireThat(
          direct ||
            (reviewHead &&
              (!approve ||
                draft?.head === reviewHead ||
                (verb === 'extract' && !draft?.trace && req.expectedRevision === undefined)) &&
              (req.expectedRevision === undefined ||
                req.expectedRevision === snapshot.revisions.length)),
          'stale'
        )
        const id =
          draft?.id ??
          (verb === 'propose' || verb === 'withdraw'
            ? journalRequestId(scope.workspace, desktop, req.requestId)
            : randomUUID())
        const fromDesktop = approve ? draft?.desktop : desktop
        if (!approve) {
          const existing = drafts.find((d) => d.request.requestId === req.requestId)
          if (existing) {
            requireThat(JSON.stringify(existing.request) === JSON.stringify(req), 'conflict')
            return { status: 'approval_required', proposalId: existing.id }
          }
        }
        if (verb === 'configure' || verb === 'extract') {
          requireThat(reviewHead, 'stale')
          const item: Draft = {
            desktop: fromDesktop,
            id,
            request: req,
            head: reviewHead,
            expires: Date.now() + 900000
          }
          check()
          const catalog = verb === 'extract' ? 'selected' : 'saved'
          const state = await worldProcessor.state(context, undefined, catalog)
          if (verb === 'configure') {
            const choice = resolveProcessingChoice(state.choices, req.agent, req.model, req.effort)
            if (!approve && !desktop) {
              return store.stage(item)
            }
            const result = await worldProcessor.configure(context, choice, state.revision)
            if (approve) {
              await store.remove(id)
            }
            return result
          }
          const text = source.parse(req.input)
          const route = state.preference
          requireThat(
            route && state.status !== 'unavailable',
            state.mode === 'model' ? 'unavailable' : 'choose_model'
          )
          if (!draft || !window) {
            return store.stage(item)
          }
          const input = {
            source: text,
            start: 0,
            end: text.length,
            revision: state.revision,
            requestId: id
          }
          requireThat(await confirmExtraction(window, context, route, input, live), 'cancelled')
          let head = reviewHead
          let committed: Awaited<ReturnType<typeof save>> | undefined
          const result = await worldProcessor.run(
            context,
            input,
            parseProposal,
            async () => {
              head = await inspectWorld(context)
              requireThat(
                draft.expires > Date.now() &&
                  (req.expectedRevision === undefined || head === reviewHead),
                'stale'
              )
            },
            async (labels, completed) => {
              requireThat(completed.runId, 'stale')
              const fact = {
                source: text,
                start: 0,
                end: text.length,
                title: 'Extracted passage',
                ...labels
              }
              committed = await save(fact, {
                proposalId: id,
                requestId: id,
                runId: completed.runId,
                revision: completed.revision,
                route,
                labels,
                head,
                sourceRevision: sourceRevision(fact)
              })
            }
          )
          if (!result.draft) {
            await store.remove(id)
            return result.state
          }
          return committed
        }
        if (verb === 'withdraw') {
          return save({ op: 'remove', requestId: id, revisionId: req.ref })
        }
        requireThat(verb === 'propose', 'invalid_request')
        return save(
          parseInput(() => JSON.parse(req.input ?? 'null')),
          draft?.trace
        )

        async function save(body: unknown, trace?: Trace) {
          requireThat(body && typeof body === 'object', 'invalid_proposal')
          if (verb !== 'withdraw') {
            requireThat(
              !('reviewed' in body) && !('op' in body) && !('requestId' in body),
              'invalid_proposal'
            )
          }
          const agent = !fromDesktop || !!trace
          const edit = parseInput(() => {
            const parsed = editSchema.parse(
              verb === 'withdraw'
                ? body
                : { ...body, op: 'save', requestId: id, reviewed: true, available: true }
            )
            if (parsed.op === 'save' && agent) {
              validateWorldFact(parsed, { requireMentions: chat || !!trace })
            }
            return parsed
          })
          const receipt = await editWorld(context, edit, agent, {
            review: trace ? { proposalId: id, trace } : undefined,
            async recheck(ctx, t) {
              checkCompletion(await worldProcessor.state(ctx, t.runId), t)
              requireThat(draft && draft.expires > Date.now(), 'stale')
            },
            desktop,
            chat,
            expectedRevision: req.expectedRevision,
            freshExtraction: verb === 'extract' && !draft?.trace ? true : undefined
          })
          if (approve) {
            await store.remove(id)
          }
          return { status: 'committed', requestId: req.requestId, revisionId: receipt.revisionId }
        }
      })
    return draft ? store.approve(draft.id, execute) : execute()
  }
  return { pending, run }
}
