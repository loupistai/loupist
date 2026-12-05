// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { SourcePresentationDto } from "../commands/knowledge/source_presentation";
import type { CustomOrigin } from "../custom_connections/taint";
import type { SourceProcessing } from "../knowledge";
import type { GraphPublicSettings } from "../knowledge/graph_jobs";
import type { LensKind } from "../knowledge/lens_page";
import type { GraphCoverage, GraphEdge, IndexingState, JournalSourceInput, ProvidedOrigin, QueryScan, RecordKind, TimePoint, WorldAsOfReport } from "../knowledge/model";
import type { GraphNodeView } from "../knowledge/world_entity_corrections";
import type { SourceWorldClaim, WorldSourceTarget } from "../knowledge/world_source";

export type JournalSourceReadDto = {
  mediaType: string,
  byteLength: number,
  text: string | null,
  pinned: JournalSourceInput,
};

export type KnowledgeCatalogDto = {
  loupistId: string,
  /** Opaque token for the expensive Map projection, apart from queue status. */
  mapContentVersion?: string,
  worlds: Array<KnowledgeRecordSummaryDto>,
  lenses: Array<KnowledgeRecordSummaryDto>,
  sources: Array<KnowledgeRecordSummaryDto>,
};

export type KnowledgeCatalogRequest = { loupistId: string };

export type KnowledgeConnectionRequest = { loupistId: string, connectionId: string };

export type KnowledgeGraphJobRequest = { loupistId: string, jobId: string };

export type KnowledgeGraphLoupistRequest = { loupistId: string };

export type KnowledgeGraphPauseRequest = { loupistId: string, paused: boolean };

export type KnowledgeGraphRetrySourceRequest = { loupistId: string, recordId: string };

/**
 * "Continue all": the Sources the user's confirmation counted and the
 * request allowance it named for each.
 */
export type KnowledgeGraphRetrySourcesRequest = {
  loupistId: string,
  recordIds: Array<string>,
  maxLlmCalls: number,
};

export type KnowledgeGraphSettingsRequest = { loupistId: string, settings: GraphPublicSettings };

export type KnowledgeJournalReadRequest = { loupistId: string, journalId: string };

export type KnowledgeJournalSourceReadRequest = {
  loupistId: string,
  journalId: string,
  receiptId: string,
};

export type KnowledgeLensPagesForNodeRequest = {
  loupistId: string,
  nodeId: string,
  /**
   * The notes as they stood at the end of this day (`YYYY-MM-DD`), as the
   * World query's `asOf` reads World; a later day fails with `as_of_future`.
   */
  asOf?: string,
};

export type KnowledgeLensReadRequest = {
  loupistId: string,
  recordId: string,
  revisionId?: string | null,
};

export type KnowledgeLensSearchRequest = {
  loupistId: string,
  query: string,
  kinds?: Array<LensKind>,
};

export type KnowledgeObjectRefDto = {
  origin?: CustomOrigin,
  /** A table Source's row count and the span of its leading period column. */
  table?: KnowledgeTablePreviewDto,
  summary: string | null,
  originLabel: string | null,
  acquiredAt: TimePoint | null,
  publicationTime: TimePoint | null,
  processing: SourceProcessing | null,
  id: string,
  title: string,
  /** A Source the host wrote keeps an English title; the interface shows this key. */
  titleKey?: string,
  /** Material the user pasted into a Chat (`SourceClass::UserProvided`). */
  userProvided?: boolean,
};

export type KnowledgePinDto = {
  kind: string,
  loupistId: string,
  recordId: string | null,
  revisionId: string | null,
  objectId: string,
  spanId: string | null,
  label: string,
};

export type KnowledgeRecordSummaryDto = {
  titleKey?: string,
  summary?: string,
  lensKind: LensKind | null,
  recordId: string,
  kind: RecordKind,
  title: string,
  revisionId: string,
  revisionDigest: string,
  learned: boolean,
  readOnly: boolean,
  indexingState: string,
  objects: Array<KnowledgeObjectRefDto>,
  updatedAtMs?: number,
  archived?: boolean,
};

export type KnowledgeResearchPageDto = { loupistId: string, records: Array<ResearchRecordDto> };

export type KnowledgeResearchSearchRequest = {
  loupistId: string,
  query?: string | null,
  claimId?: string | null,
  notesOnly?: boolean | null,
};

export type KnowledgeSourceFile = { mediaType: string, fileName: string, bytesBase64: string };

export type KnowledgeSourceReadRequest = {
  loupistId: string,
  recordId: string,
  revisionId: string,
  sourceId?: string | null,
  spanId?: string | null,
  purpose: string,
  worldRecordId?: string | null,
  worldRevisionId?: string | null,
  figure?: SourceFigureRequest | null,
};

export type KnowledgeSourceRetainRequest = {
  loupistId: string,
  title: string,
  originLocator: string,
  coverage: string,
  publicationTime?: TimePoint | null,
  text: string,
  file?: KnowledgeSourceFile | null,
};

/**
 * Row count and the first and last period of a table Source. Absent unless
 * the object's leading column is a date or a fiscal period. Nothing here is stored.
 */
export type KnowledgeTablePreviewDto = { rows: number, first: string, last: string };

export type LearningPublicationRequest = { loupistId: string, recordId: string };

export type LensSearchHitDto = {
  recordId: string,
  revisionId: string,
  kind: LensKind,
  title: string,
  summary: string,
  snippet: string,
};

export type MemoryLearnedRequest = { loupistId: string, messageIds: Array<string> };

export type MemoryMessageUndoRequest = { loupistId: string, messageId: string };

export type MemoryOpUndoRequest = { loupistId: string, opId: string };

export type MemorySectionForgetRequest = { loupistId: string, recordId: string, key: string };

export type ResearchJournalDto = {
  sectionId: string,
  conclusion: string,
  uncertainty: string | null,
};

export type ResearchRecordDto = {
  id: string,
  chatId: string | null,
  title: string,
  summary: string | null,
  recordedAt: string,
  journal: ResearchJournalDto | null,
  inputs: Array<KnowledgePinDto>,
};

export type SourceDetailDto = {
  figureFailure?: SourceFigureFailure,
  origin?: CustomOrigin,
  relatedClaims: Array<SourceWorldClaim>,
  processing: SourceProcessing | null,
  sourceId: string,
  recordId: string,
  revisionId: string,
  title: string,
  titleKey?: string,
  sourceClass: string,
  originLabel: string,
  coverage: string,
  material: string,
  verification: string,
  derivation: string | null,
  spans: Array<SourceSpanViewDto>,
  selectedSpanId: string | null,
  publicationTime: TimePoint | null,
  acquiredAt: TimePoint | null,
  /** Where a user-provided Source was pasted and what the user stated about it. */
  provided?: ProvidedOrigin,
};

export type SourceFigureFailure = "answer_unavailable" | "evidence_mismatch" | "mark_unavailable";

export type SourceFigureRequest = {
  threadId: string,
  messageId: string,
  evidenceId: string,
  /** Zero-based index among the answer's evidence links. */
  linkIndex: number,
};

export type SourceSpanViewDto = {
  spanId: string,
  selector: string,
  contextNote: string,
  mediaType: string,
  text: string | null,
  presentation?: SourcePresentationDto,
};

export type WorldQueryDto = {
  originLabel: string,
  appliedCursor: string | null,
  /** What the query's `asOf` left out; absent without one. */
  asOfReport?: WorldAsOfReport,
  sourceTargets: { [key in string]: WorldSourceTarget },
  recordId: string,
  revisionId: string,
  revisionDigest: string,
  nodes: Array<GraphNodeView>,
  edges: Array<GraphEdge>,
  nextCursor: string | null,
  coverage: GraphCoverage,
  indexingState: IndexingState,
  truncated: boolean,
  scan: QueryScan,
};
