import type { LocalHint } from '../asset-cache/store'
import type { GraphDestination } from './desktop'
import type { Identity } from '../knowledge-boundary'
import type { KnowledgeSession } from '../knowledge-operations'
import type { registerProfileKnowledge } from '../receipt-client'

export type Client = ReturnType<typeof registerProfileKnowledge<() => KnowledgeSession | undefined>>
export type WorldContext = {
  identity: Identity
  profileId: string
  projectName?: string
  hints?: () => Promise<LocalHint[]>
  scope: GraphDestination
  client: Client
  signal: AbortSignal
  check(): void
}
