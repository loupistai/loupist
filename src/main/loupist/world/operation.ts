import type { WorldPage, WorldQuery } from '../../../shared/loupist/world-query'
import type { StructuredInput, ImportPreview, ReplayedImport } from '../../../shared/loupist/import'
import type { Change, PassagePin } from './history'
import type { WorldEdit, WorldRevision } from '../../../shared/world-editor'
import type { GraphDestination } from '../graph/desktop'
import type { Identity } from '../knowledge-boundary'
import type { ProcessingCommand, ProcessingSnapshot } from '../processing/settings'
import type { Review } from './proposal'
import { execute } from './journal'

export type JournalOperation =
  | { kind: 'manifest' }
  | { kind: 'transition'; review: string }
  | { kind: 'query'; request: WorldQuery; desktop: boolean; chat?: boolean }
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
      chat?: boolean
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
  | { kind: 'import'; source: string; digest: string }
  | {
      kind: 'commit'
      chat?: boolean
      promote?: true
      restricted: boolean
      generation: number
      stamp: string
      change: Omit<Change, 'pin' | 'chatAuthored' | 'legacyPrivate' | 'promoted'>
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
  | {
      purpose: 'editor' | 'graph'
      passive?: true
      initialize?: true
      transition?: 'inspect' | { review: string }
      chat?: boolean
      retrieval?: { request: WorldQuery; desktop: boolean; chat?: boolean }
      structured?: {
        input: StructuredInput
        review?: string
        requestId?: string
        chat?: boolean
        immediate?: true
      }
      edit?: WorldEdit
      expectedRevision?: number
      deduplicate?: true
      freshExtraction?: true
      review?: Review
      promote?: true
      restricted?: boolean
    }
  | { purpose: 'processing'; edit?: never; command: ProcessingCommand }
)
export type AuthorResult = {
  replayed?: true
  transition?: Header & { review: string; seq: number }
  page?: WorldPage
  preview?: ImportPreview & { revisionIds?: string[] }
  replayedImport?: ReplayedImport
  origins?: Record<string, string[]>
  processing?: ProcessingSnapshot
  reviewHead?: string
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
  allowed(): boolean
}

export function runAuthor(turn: AuthorTurn): Promise<AuthorResult> {
  return execute(turn)
}
