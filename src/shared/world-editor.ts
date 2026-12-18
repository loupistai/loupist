export const WORLD_SOURCE_BYTES = 1024
export const WORLD_LABEL_BYTES = 256

export type WorldFact = {
  title: string
  url?: string
  publisher?: string
  source: string
  /** UTF-16 offsets into the unchanged source, end exclusive. */
  start: number
  end: number
  from: string
  relation: string
  to: string
}

export type WorldProposal = {
  from: string
  relation: string
  to: string
  provider: string
  model: string
  runId: string
  edited: boolean
}

export type WorldRevision = WorldFact & {
  proposal?: WorldProposal
  audience?: 'desktop' | 'public' | 'project'
  canReview?: true
  promoted?: true
  revisionId: string
  previousRevisionId?: string
  recordedAt: string
  current: boolean
  available: boolean
}

export type WorldEdit =
  | (WorldFact & {
      op: 'save'
      requestId: string
      previousRevisionId?: string
      proposalId?: string
      reviewed: true
      available: boolean
    })
  | { op: 'remove'; requestId: string; revisionId: string }
