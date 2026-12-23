import type { McpServerWorkspaces } from '../mcp-servers/mcp-servers'
import type { ManagedBotToolInput } from '../rpc-contract/bots-tools-params'
import type { WatchEntry } from '../desktop-assets'
import type { BotRuleRequest, BotRuleView } from './bot-rules'
import type { WorldPage, WorldQuery } from './world-query'
export type { WorldPage, WorldQuery, WorldHit, WorldNode, WorldEdge } from './world-query'
import type { Program, ProgramRequest, ProgramControl } from '../rpc-contract/program-params'
import type { WorldRevision } from '../world-editor'
import type { WorldProcessingQueue, WorldProcessingState } from '../world-processing'
import type {
  KnowledgeRequest,
  LensWorkspaceRequest,
  PortfolioRequest
} from '../rpc-contract/loupist-params'
import type {
  PortfolioSnapshot,
  PortfolioReceipt,
  PortfolioHistory,
  PortfolioSummaryResult
} from './portfolio'
export type Domain = 'knowledge' | 'portfolio'
export type Notice = {
  workspace: string
  domain: Domain | 'programs'
  cursor?: number
  requestId?: string
  revoked?: boolean
  lensAlert?: boolean
  chatKnowledge?: boolean
}
export type ChatKnowledgeRequest =
  | { selector: string; action: 'get'; sessionId?: string }
  | { selector: string; action: 'setWorkspaceDefault'; enabled: boolean; sessionId?: string }
  | { selector: string; action: 'setSessionOverride'; sessionId: string; enabled: boolean | null }
export type ChatKnowledgeState = {
  workspaceDefault: boolean
  sessionOverride: boolean | null
  effective: boolean
}
export type Control = {
  selector: string
  action: 'initializeWorld' | 'promoteWorld' | 'access' | 'accept' | 'reject'
  domain: Domain
  id?: string
}
export type ResearchDraft = {
  operation?: 'configure' | 'extract'
  processingMode?: WorldProcessingState['mode']
  blocked?: 'stale' | 'unavailable'
  id: string
  summary: string
  fact?: {
    from: string
    relation: string
    to: string
    title: string
    url?: string
    excerpt: string
    revision: string
    raw: string
  }
}
export type Access = {
  pending: ResearchDraft[]
}
export type ReadGrantPreview = {
  workspaces: McpServerWorkspaces
  review: string
  bots: {
    id: string
    name: string
    linked: boolean
    orders: boolean
    eligible: boolean
    issue?: 'stale' | 'unavailable' | 'private' | 'collision' | 'publicFeed'
    workspace?: string
    enabled?: boolean
  }[]
}
export type WorkspaceApi = {
  reviewMcp?(id: string, workspace: string): Promise<boolean>
  botRules?(request: BotRuleRequest): Promise<BotRuleView>
  lens?(request: LensWorkspaceRequest): Promise<unknown>
  programListings?(selector: string): Promise<{ chartId: string; asset: WatchEntry['asset'] }[]>
  automationBackground?(input: {
    id: string
    updatedAt: number
    enabled?: boolean
    retryUnavailable?: boolean
    reviewedRunId?: string
  }): Promise<boolean>
  programWorkspaces(): Promise<string[]>
  programs(request: ProgramRequest | ProgramControl): Promise<Program[]>
  portfolio(request: PortfolioRequest & { action: 'list' }): Promise<PortfolioSnapshot>
  portfolio(request: PortfolioRequest & { action: 'history' }): Promise<PortfolioHistory>
  portfolio(request: PortfolioRequest & { action: 'summary' }): Promise<PortfolioSummaryResult>
  portfolio(
    request: Exclude<PortfolioRequest, { action: 'list' | 'history' | 'summary' }>
  ): Promise<PortfolioReceipt>
  portfolio(
    request: PortfolioRequest
  ): Promise<PortfolioSnapshot | PortfolioReceipt | PortfolioHistory | PortfolioSummaryResult>
  worldQuery(request: WorldQuery & { selector: string; requestId: string }): Promise<WorldPage>
  worldQueue(request: { selector: string; cancelRunId?: string }): Promise<WorldProcessingQueue>
  onWorldQueueChanged(listener: (workspace: string) => void): () => void
  knowledge(
    request: KnowledgeRequest & { action: 'world'; verb: 'graph' | 'search' | 'paths' | 'compare' }
  ): Promise<WorldPage>
  knowledge(request: KnowledgeRequest & { action: 'world'; verb: 'list' }): Promise<WorldRevision[]>
  knowledge(
    request: KnowledgeRequest & { action: 'world'; verb: 'models' }
  ): Promise<WorldProcessingState>
  knowledge(request: KnowledgeRequest): Promise<unknown>
  control(request: Control): Promise<Access>
  investmentGrants?(request: {
    profileId: string
    apply?: {
      review: string
      bots: string[]
      workspaces: string[]
      reconnect?: string
      rotate?: ManagedBotToolInput
    }
  }): Promise<ReadGrantPreview>
  chatKnowledge?(request: ChatKnowledgeRequest): Promise<ChatKnowledgeState>
  subscribe(listener: (notice: Notice) => void): () => void
}
