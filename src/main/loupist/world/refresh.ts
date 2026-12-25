import { worldAssetAliases } from '../../../shared/asset-catalog'
import { runInvestmentRequest } from '../watchlist-control'
import type { RetrievalRequest } from './operation'
import type { WorldFact } from '../../../shared/world-editor'
import type { WorldContext } from '../desktop-knowledge-graph'
import { setTimeout as delay } from 'node:timers/promises'
import { lifetime, notifyKnowledgeCommit } from './lifetime'
import { authorized } from './publisher'
import { journalRequestId } from './structured'

export async function readWorldPage(
  context: WorldContext,
  retrieval: { desktop: boolean; request: RetrievalRequest; chat: boolean },
  passive?: true
) {
  const { scope, signal } = context
  const { configuration } = lifetime(scope.owner)
  if (
    retrieval.desktop &&
    scope.kind === 'project' &&
    !retrieval.request.asOf &&
    !retrieval.request.validAt
  ) {
    context.check()
    const entries = await runInvestmentRequest({
      action: 'list',
      selector: `id:${scope.workspace}`
    }).then(
      (result) => result.entries,
      () => undefined
    )
    context.check()
    configuration.signal.throwIfAborted()
    if (entries?.length) {
      retrieval = {
        ...retrieval,
        request: { ...retrieval.request, workspaceAliases: worldAssetAliases(entries) }
      }
    }
  }
  if (!passive && !retrieval.request.asOf && !retrieval.request.validAt && context.hints) {
    const { aliasHints } = await import('../asset-cache/identity-hints')
    const publicAliases = aliasHints(await context.hints())
    context.check()
    retrieval = { ...retrieval, request: { ...retrieval.request, publicAliases } }
  }
  const read = () =>
    authorized(context, { scope, purpose: 'graph', retrieval, ...(passive && { passive }) }, signal)
  for (let attempt = 0; ; attempt++) {
    const { revocation } = lifetime(scope.owner)
    configuration.signal.throwIfAborted()
    try {
      return (await read()).page
    } catch (error) {
      if (
        attempt >= 3 ||
        !revocation.signal.aborted ||
        configuration.signal.aborted ||
        signal.aborted
      ) {
        throw error
      }
      context.check()
      await delay(5 * 2 ** attempt, undefined, {
        signal: AbortSignal.any([signal, configuration.signal])
      })
    }
  }
}

export async function publishArticleFacts(
  context: WorldContext,
  facts: WorldFact[],
  requestId: string,
  progress: { added: number },
  check: () => void
) {
  check()
  const article = facts.map((fact, index) => ({
    ...fact,
    op: 'save' as const,
    available: true,
    reviewed: true as const,
    requestId: journalRequestId('article.fact', requestId, index)
  }))
  const { added } = await authorized(
    {
      ...context,
      check() {
        context.check()
        check()
      }
    },
    { scope: context.scope, purpose: 'editor', article, includeRevisions: false },
    context.signal,
    () => {}
  )
  if (added) {
    progress.added += added
    notifyKnowledgeCommit(context.scope)
  }
}
