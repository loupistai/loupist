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
  return (
    [
      'status',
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
    ].includes(request.action) && !request.input?.userInstructed
  )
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

export function linkedKnowledgeAction(
  req: KnowledgeRequest | LensWorkspaceRequest
): RoomAction | undefined {
  if (isKnowledgeLookup(req)) {
    return 'source-lookup'
  }
  if ('lens' in req) {
    const { action, input, id } = req.lens
    if (['rules.toggle', 'rules.set'].includes(action) && input?.userInstructed === true) {
      return 'source-update'
    }
    if (input?.userInstructed || input?.kind === 'method' || id?.startsWith('method/')) {
      return
    }
    if (['page.create', 'page.patch', 'evolution.add'].includes(action)) {
      return 'source-record'
    }
    if (action === 'check.upsert') {
      return 'lens-check'
    }
    if (['page.archive', 'check.remove', 'suggestion.resolve'].includes(action)) {
      return 'source-update'
    }
    return
  }
  if (req.action === 'ingest' || req.verb === 'propose') {
    return 'source-record'
  }
  if (req.verb === 'status' || req.verb === 'models') {
    return 'source-lookup'
  }
  return ['withdraw', 'extract', 'cancel', 'configure'].includes(req.verb)
    ? 'source-update'
    : undefined
}
