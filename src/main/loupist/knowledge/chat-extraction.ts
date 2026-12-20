import type { KnowledgeRequest } from '../../../shared/rpc-contract/loupist-params'
import { parseInput } from '../../../shared/loupist/input-issue'
import { key, requireThat } from '../contract'
import { runDesktopKnowledge } from '../lifetime'
import { prepareArticle } from '../processing/article'
import { journalRequestId } from '../world/structured'
import { publishArticleFacts } from '../world/refresh'
import type { desktopReader } from '../workspace-access'
import { worldProcessor } from './desktop-processor'

type Request = Extract<KnowledgeRequest, { action: 'world' }>

export function enqueueArticle(
  reader: ReturnType<typeof desktopReader>,
  request: Request,
  session: string,
  settled: () => void
) {
  const admission = Promise.withResolvers<string>()
  const work = reader('world', async (context) => {
    requireThat(
      request.verb === 'extract' && request.expectedRevision === undefined,
      'invalid_request'
    )
    const article = parseInput(() => prepareArticle(request))
    const origin = key('world.chat', session)
    const requestId = journalRequestId(
      'article',
      context.scope.workspace,
      origin,
      request.requestId
    )
    const progress = { origin, accepted: admission.resolve, added: 0 }
    await worldProcessor.processArticle(context, article, requestId, progress, (facts, check) =>
      runDesktopKnowledge(context.scope.owner, () =>
        publishArticleFacts(context, facts, requestId, progress, check)
      )
    )
  })
  // The reader and its revocation subscription outlive the submitting RPC.
  void work.finally(settled).catch(admission.reject)
  return admission.promise.then((runId) => ({
    status: 'queued',
    requestId: request.requestId,
    runId
  }))
}
