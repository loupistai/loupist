import {
  PortfolioParams,
  KnowledgeParams,
  LensParams,
  type LensWorkspaceRequest,
  type PortfolioRequest,
  type KnowledgeRequest
} from '../../shared/rpc-contract/loupist-params'
import type { McpServerAddRequest } from '../../shared/rpc-contract/mcp-servers-params'
import { ProgramParams, type ProgramRequest } from '../../shared/rpc-contract/program-params'
import { getActiveRpcAgentSessionId } from '../runtime/rpc/callers/active-call'
import { defineMethod, type RpcContext } from '../runtime/rpc/core'

type Service = (
  request:
    | KnowledgeRequest
    | LensWorkspaceRequest
    | PortfolioRequest
    | ProgramRequest
    | McpServerAddRequest,
  ctx: RpcContext
) => Promise<unknown>
let service: Service | undefined
export function registerWorkspaceService(run: Service) {
  if (service) {
    throw new Error('Workspace service already registered')
  }
  service = run
  return () => {
    if (service === run) {
      service = undefined
    }
  }
}
export const runWorkspaceRequest: Service = async (request, ctx) => {
  if (
    ctx.plugin ||
    ctx.caller?.kind !== 'local-cli' ||
    ctx.pairedDeviceId !== undefined ||
    (ctx.callerScope && ctx.callerScope.kind !== 'owner') ||
    ctx.orchestrationCaller?.kind === 'peer'
  ) {
    throw new Error('denied')
  }
  if (
    'audience' in request &&
    request.audience &&
    (ctx.orchestrationCaller ||
      ctx.structuredAgentCliSourceEvidence ||
      ctx.orchestrationCompatibilityEvidence?.structuredSession ||
      ctx.orchestrationCompatibilityEvidence?.sessionCallerToken ||
      getActiveRpcAgentSessionId() ||
      request.selector === 'id:@source' ||
      !request.asOf ||
      !['search', 'graph', 'compare', 'paths'].includes(request.verb))
  ) {
    throw new Error('Project backtests require a local owner script and an explicit --as-of time.')
  }
  if (!service) {
    throw new Error('unsupported_host')
  }
  return service(request, ctx)
}
export const workspaceMethods = [
  defineMethod({
    name: 'investment.lens',
    permission: 'workspace',
    share: 'not-shared',
    params: LensParams,
    handler: runWorkspaceRequest
  }),
  defineMethod({
    name: 'investment.programs',
    permission: 'workspace',
    share: 'not-shared',
    params: ProgramParams,
    handler: runWorkspaceRequest
  }),
  defineMethod({
    name: 'investment.portfolio',
    permission: 'workspace',
    share: 'not-shared',
    params: PortfolioParams,
    handler: runWorkspaceRequest
  }),
  defineMethod({
    name: 'investment.knowledge',
    permission: 'workspace',
    share: 'not-shared',
    params: KnowledgeParams,
    handler: runWorkspaceRequest
  })
]
