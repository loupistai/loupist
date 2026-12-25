import type { Projection } from '../knowledge/identity-policy'
import type { WorldPage, WorldQuery, WorldHit } from '../../../shared/loupist/world-query'
import type { StructuredInput, ImportPreview, ReplayedImport } from '../../../shared/loupist/import'
import type { Change, PassagePin } from './history'
import type { WorldEdit, WorldRevision } from '../../../shared/world-editor'
import type { GraphDestination } from '../graph/desktop'
import type { Identity } from '../knowledge-boundary'
import type { ProcessingCommand, ProcessingSnapshot } from '../processing/settings'
import type { Review } from './proposal'
import { execute } from './journal'

export type RetrievalRequest = WorldQuery &
  Partial<Projection> & {
    workspaceAliases?: string[][]
    publicAliases?: string[][]
  }

export type JournalOperation =
  | { kind: 'manifest' }
  | { kind: 'hasContent'; chat: boolean }
  | { kind: 'transition'; review: string }
  | {
      kind: 'resolveBindings'
      request: RetrievalRequest
      desktop: boolean
      chat: boolean
      terms: string[]
    }
  | { kind: 'query'; request: RetrievalRequest; desktop: boolean; chat?: boolean }
  | { kind: 'receipt'; request: string }
  | {
      kind: 'deduplicate'
      generation: number
      stamp: string
      request: string
      fingerprint: string
      revisionId: string
    }
  | {
      kind: 'structured'
      desktop: boolean
      chat: boolean
      requestId?: string
      generation: number
      input: StructuredInput
      approval?: {
        review: string
        changes: {
          object: PassagePin['object']
          author: string
          recordedAt: string
          edit: WorldEdit
        }[]
      }
    }
  | { kind: 'page'; after: number; generation?: number }
  | { kind: 'create' }
  | {
      kind: 'commitBatch'
      generation: number
      stamp: string
      items: {
        change: Pick<Change, 'author' | 'edit' | 'recordedAt'>
        fingerprint: string
        capture: Pick<PassagePin, 'object' | 'selection'>
      }[]
    }
  | {
      kind: 'commit'
      desktop: boolean
      chat: boolean
      promote?: true
      restricted: boolean
      generation: number
      stamp: string
      change: Omit<Change, 'pin' | 'audience' | 'canReview' | 'promoted'>
      fingerprint: string
      capture?: {
        object: PassagePin['object']
        selection: PassagePin['selection']
      }
    }

type Header = { scopeEpoch: string; configRevision: string }
export type AuthorNativeCommand = { op: 'author'; version: 1; identity: Identity } & (
  | { action: 'inspect' }
  | (Header & {
      action: 'journal'
      request: { destination: string; view: 'world'; operation: JournalOperation }
    })
)
export type AuthorCommand = { scope: GraphDestination } & (
  | ({
      purpose: 'editor' | 'graph'
      passive?: true
      initialize?: true
      transition?: 'inspect' | { review: string }
      bindingTerms?: string[]
      retrieval?: { request: RetrievalRequest; desktop: boolean; chat?: boolean }
      structured?: {
        input: StructuredInput
        review?: string
        requestId?: string
        desktop: boolean
        chat: boolean
        immediate?: true
      }
      includeRevisions?: boolean
      manifestOnly?: { chat: boolean }
      article?: Extract<WorldEdit, { op: 'save' }>[]
      expectedRevision?: number
      deduplicate?: true
      freshExtraction?: true
      review?: Review
      promote?: true
      restricted?: boolean
    } & (
      | { edit: WorldEdit; desktop: boolean; chat: boolean }
      | { edit?: never; desktop?: never; chat?: never }
    ))
  | { purpose: 'processing'; edit?: never; command: ProcessingCommand }
)
export type AuthorResult = {
  added?: number
  hasContent?: boolean
  replayed?: true
  transition?: Header & { review: string; seq: number }
  hits?: WorldHit[]
  page?: WorldPage
  preview?: ImportPreview & { revisionIds?: string[] }
  replayedImport?: ReplayedImport
  origins?: Record<string, string[]>
  processing?: ProcessingSnapshot
  reviewHead?: string
  structuredRevisions?: string[]
  revisions: WorldRevision[]
  receipt?: { requestId: string; revisionId: string }
}
export type AuthorTurn = {
  directory: string
  profileId: string
  identity: Identity
  native: { author(command: AuthorNativeCommand, revoked: Int32Array): unknown }
  value: AuthorCommand
  revoked: Int32Array
}

export function runAuthor(turn: AuthorTurn): Promise<AuthorResult> {
  return execute(turn)
}
