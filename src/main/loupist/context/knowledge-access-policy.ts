import type {
  KnowledgeRequest,
  LensWorkspaceRequest
} from '../../../shared/rpc-contract/loupist-params'

import type { RoomAction } from '../bot-market-read'

export { CHAT_KNOWLEDGE_DISABLED_ERROR } from '../../../shared/rpc-contract/loupist-params'

export function isLensLookup(request: {
  action: string
  input?: Record<string, unknown>
}): boolean {
  return [
    'status',
    'lint',
    'suggestion.list',
    'list',
    'search',
    'page.show',
    'rules.get',
    'backlinks',
    'check.list',
    'forecast.history',
    'check.evaluate',
    'compare'
  ].includes(request.action)
}

export function isKnowledgeLookup(req: KnowledgeRequest | LensWorkspaceRequest): boolean {
  if ('lens' in req) {
    // Project preferences are private to this workspace and its explicit bot link.
    return (
      (!['rules.get', 'suggestion.list', 'status'].includes(req.lens.action) ||
        req.selector === 'id:@source') &&
      isLensLookup(req.lens)
    )
  }
  return (
    req.action === 'world' &&
    ['graph', 'search', 'paths', 'compare', 'list', 'history', 'show'].includes(req.verb)
  )
}

export function lensWriteAction({ action, input, id }: LensWorkspaceRequest['lens']) {
  if (action === 'page.create' || action === 'page.patch') {
    return input?.kind === 'method' || id?.startsWith('method/') ? 'source-update' : 'source-record'
  }
  return [
    'import',
    'world.imports',
    'world.import',
    'page.archive',
    'page.merge',
    'page.split',
    'page.undo',
    'tx.undo',
    'rules.set',
    'rules.toggle',
    'suggestion.resolve',
    'check.upsert',
    'check.remove',
    'evolution.add'
  ].includes(action)
    ? 'source-update'
    : undefined
}

export function linkedKnowledgeAction(
  req: KnowledgeRequest | LensWorkspaceRequest
): RoomAction | undefined {
  if (isKnowledgeLookup(req)) {
    return 'source-lookup'
  }
  if ('lens' in req) {
    return lensWriteAction(req.lens)
  }
  if (req.action === 'ingest' || req.verb === 'propose') {
    return 'source-record'
  }
  if (req.verb === 'status' || req.verb === 'models') {
    return 'source-lookup'
  }
  return [
    'identity.merge',
    'identity.split',
    'identity.undo',
    'identity.list-duplicates',
    'claim.supersede',
    'restore',
    'withdraw',
    'extract',
    'cancel',
    'configure'
  ].includes(req.verb)
    ? 'source-update'
    : undefined
}
