import type {
  KnowledgeRequest,
  LensWorkspaceRequest
} from '../../../shared/rpc-contract/loupist-params'

export { CHAT_KNOWLEDGE_DISABLED_ERROR } from '../../../shared/rpc-contract/loupist-params'

export function isLensLookup(request: {
  action: string
  input?: Record<string, unknown>
}): boolean {
  return (
    [
      'list',
      'search',
      'page.show',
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
    return isLensLookup(req.lens)
  }
  return (
    req.action === 'world' &&
    ['graph', 'search', 'paths', 'compare', 'list', 'history', 'show'].includes(req.verb)
  )
}
