import { worldAssetAliases } from '../../../shared/asset-catalog'
import { runInvestmentRequest } from '../watchlist-control'
import type { RetrievalRequest } from './operation'
import type { WorldFact } from '../../../shared/world-editor'
import type { WorldContext } from '../desktop-knowledge-graph'
import { lifetime, notifyKnowledgeCommit } from './lifetime'
import { authorized } from './publisher'
import { journalRequestId } from './structured'

export async function readWorldPage(
  context: WorldContext,
  retrieval: { desktop: boolean; request: RetrievalRequest; chat: boolean },
  passive?: true
) {
  const { scope, signal } = context
  const { configuration, visibility } = lifetime(scope.owner)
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
  const read = () =>
    authorized(context, { scope, purpose: 'graph', retrieval, ...(passive && { passive }) }, signal)
  try {
    return (await read()).page
  } catch (error) {
    // A concurrent save can supersede a desktop refresh. Reauthorize once against the new graph.
    if (
      !retrieval.desktop ||
      !visibility.signal.aborted ||
      configuration.signal.aborted ||
      signal.aborted
    ) {
      throw error
    }
    context.check()
    return (await read()).page
  }
}

export async function publishArticleFacts(
  context: WorldContext,
  facts: WorldFact[],
  requestId: string,
  progress: { added: number },
  check: () => void
) {
  // Revoke stale reads per fact, but refresh views once, even after a partial commit.
  let changed = false
  const onCommit = () => {
    changed = true
  }
  try {
    for (const [index, fact] of facts.entries()) {
      check()
      const { receipt } = await authorized(
        context,
        {
          scope: context.scope,
          purpose: 'editor',
          desktop: false,
          chat: true,
          restricted: true,
          deduplicate: true,
          edit: {
            ...fact,
            op: 'save',
            available: true,
            reviewed: true,
            requestId: journalRequestId('article.fact', requestId, index)
          }
        },
        context.signal,
        onCommit
      )
      if (receipt) {
        progress.added++
      }
    }
  } finally {
    if (changed) {
      notifyKnowledgeCommit(context.scope)
    }
  }
}
