import { identityPolicy } from './identity-policy'
import { restricted, discloseWorldPage } from './disclosure'
import type { Draft } from './builtin-processing'
import { requireThat } from '../contract'
import { journalRequestId } from '../world/structured'
import { authorized, editWorld } from '../world/publisher'
import { readWorldPage } from '../world/refresh'
import { parseInput } from '../../../shared/loupist/input-issue'
import { editSchema } from '../world/validation'
import type { desktopReader } from '../workspace-access'
import type { StorageClient } from '../storage/client'

export function curation(
  storage: StorageClient,
  scope: string,
  current: () => boolean,
  signal: AbortSignal,
  notify: () => void,
  session?: string
) {
  return (
    reader: ReturnType<typeof desktopReader>,
    request: Draft['request'],
    desktop: boolean,
    chat: boolean,
    passive?: true
  ) => {
    const { verb: operation, ref } = request
    if (
      operation === 'identity.merge' ||
      operation === 'identity.split' ||
      operation === 'identity.undo' ||
      operation === 'identity.list-duplicates' ||
      operation === 'claim.supersede' ||
      operation === 'restore'
    ) {
      requireThat(!passive, 'denied')
      return reader('world', async (context) => {
        const snapshot = await authorized(
          context,
          { scope: context.scope, purpose: 'editor' },
          context.signal
        )
        context.check()
        if (operation === 'restore') {
          const row = snapshot.revisions.find((r) => r.revisionId === ref)
          requireThat(
            row &&
              !snapshot.structuredRevisions?.includes(row.revisionId) &&
              row.current &&
              !row.available &&
              !row.proposal &&
              (desktop ||
                (chat && row.audience === 'project') ||
                (!chat &&
                  row.audience === 'public' &&
                  !restricted(snapshot.origins?.[row.revisionId]))),
            'stale'
          )
          const { title, source, start, end, from, relation, to, url, publisher } = row
          const id = journalRequestId(scope, desktop, `restore-${row.revisionId}`)
          const edit = editSchema.parse({
            op: 'save',
            reviewed: true,
            available: true,
            requestId: id,
            previousRevisionId: row.revisionId,
            title,
            source,
            start,
            end,
            from,
            relation,
            to,
            url,
            publisher
          })
          // Only the exact retained public revision can be restored by a direct CLI caller.
          const project = row.audience === 'project'
          const result = await editWorld(
            context,
            edit,
            project || restricted(snapshot.origins?.[row.revisionId]),
            {
              desktop: !project,
              chat: project,
              expectedRevision: request.expectedRevision
            }
          )
          return {
            status: 'committed',
            op: 'restore',
            restoredFrom: ref,
            revisionId: result.revisionId
          }
        }
        const result = await identityPolicy(storage, scope, current, signal).change(
          operation,
          request.requestId,
          parseInput(() => JSON.parse(request.input ?? '{}')),
          snapshot,
          desktop,
          chat
        )
        context.check()
        if (operation !== 'identity.list-duplicates') {
          notify()
        }
        return result
      })
    }
    if (
      operation === 'graph' ||
      operation === 'search' ||
      operation === 'paths' ||
      operation === 'compare'
    ) {
      return (async () => {
        const { query, from, to, asOf, validAt, communityId, hops, limit, cursor, generation } =
          request
        const mode = operation === 'graph' ? (request.mode ?? 'neighborhood') : operation
        requireThat(
          (mode !== 'search' || query) &&
            (mode !== 'ppr' || query || from) &&
            (!['paths', 'compare'].includes(mode) || (from && to)),
          'invalid_request'
        )
        const decisions = passive
          ? {}
          : await identityPolicy(storage, scope, current, signal).read(asOf, validAt)
        const pageOptions = {
          asOf,
          validAt,
          communityId,
          hops,
          limit,
          cursor,
          generation,
          ...decisions
        }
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
            passive || request.recall
          )
          context.check()
          requireThat(page, 'unavailable')
          return discloseWorldPage(page, desktop, project ? asOf : undefined)
        })
      })()
    }
    return undefined
  }
}
