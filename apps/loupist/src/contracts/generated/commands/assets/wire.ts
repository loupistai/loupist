// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { DatasetRef } from "../../datasets";
import type { LineView, MapCounts, MoveView, ReadView, ReasonView } from "../../knowledge/assets";

export type AssetFollowNameRequest = {
  loupistId: string,
  name: string,
  reference?: AssetReferenceFields | null,
};

export type AssetIdRequest = { loupistId: string, assetId: string };

export type AssetLookupCandidate = {
  figi: string,
  name: string,
  ticker: string | null,
  exchange: string | null,
  exchangeName?: string | null,
  securityType: string | null,
  marketSector: string | null,
};

export type AssetLookupRequest = { loupistId: string, query: string };

/**
 * One listing search. The key is optional: a saved key that could not be
 * read leaves the public route, and `saved_key_unread` says so.
 */
export type AssetLookupResult = { candidates: Array<AssetLookupCandidate>, savedKeyUnread: boolean };

export type AssetOpenRequest = {
  loupistId: string,
  assetId?: string | null,
  ticker?: string | null,
  entityId?: string | null,
  storedOnly?: boolean | null,
  /**
   * With `entityId` only: the page as it stood at the end of this day
   * (`YYYY-MM-DD`), as the World query's `asOf` reads World.
   */
  asOf?: string | null,
};

export type AssetPricePoint = {
  /** A close returned for this listing session, independent of the last observed price. */
  close?: number,
  value: number,
  date: string,
};

export type AssetPriceSeriesRequest = { loupistId: string, assetId: string, storedOnly?: boolean };

export type AssetQuoteKind =
  | "open"
  | "high"
  | "low"
  | "close"
  | "adjusted_close"
  | "last"
  | "bid"
  | "ask";

export type AssetReference = {
  /** Earlier names for this same listing, retained after the host resolves a canonical name. */
  aliases?: Array<string>,
  origin: AssetReferenceOrigin,
  figi?: string | null,
  ticker?: string | null,
  exchange?: string | null,
  exchangeName?: string | null,
  securityType?: string | null,
};

export type AssetReferenceFields = {
  figi?: string | null,
  ticker?: string | null,
  exchange?: string | null,
  exchangeName?: string | null,
  securityType?: string | null,
};

export type AssetReferenceOrigin = "user" | "agent" | "openfigi" | "imported";

export type AssetRow = {
  assetId: string,
  name: string,
  reference: AssetReference | null,
  /** When the requesting Loupist followed the asset; null when it does not follow it. */
  followedAtMs: number | null,
  createdAtMs: number,
};

export type AssetStoredPrice = {
  kind?: AssetQuoteKind | null,
  value: number,
  date: string,
  currency: string | null,
  currencySource: CurrencySource,
  provider: string,
  sourceUrl: string | null,
  dataset: DatasetRef,
};

export type AssetUnfollowIssue =
  | "not_followed"
  | "task_changed"
  | "not_track_daily"
  | "pause_failed"
  | "unfollow_failed";

export type AssetUnfollowOutcome = {
  unfollowed: boolean,
  taskPaused: boolean,
  issue?: AssetUnfollowIssue,
};

export type AssetUnfollowRequest = { loupistId: string, assetId: string, pause?: TrackDailyPause };

export type AssetsListRequest = { loupistId: string };

/**
 * Where a stored price's currency came from: the provider's result (the read
 * itself, or a quote for the same symbol in the reply that saved it), the
 * listing the asset is bound to, or nowhere, when the currency is unknown.
 */
export type CurrencySource = "result" | "listing" | "none";

export type PriceFields = {
  value: string,
  date: string,
  currency?: string | null,
  rows?: string | null,
};

export type PriceReadState = "none" | "ready" | "failed" | "needs_connection";

export type RollingDates = { fromArg: string, toArg: string, days: number };

export type SavedPriceRead = {
  state: PriceReadState,
  current: SavedReadCall,
  history: SavedReadCall | null,
  /**
   * The currency a quote for the same symbol stated in the reply that saved
   * this read, kept for repeats of a read whose own result states none.
   */
  quotedCurrency?: string,
};

export type SavedReadCall = {
  tool: string,
  server: string | null,
  arguments: Record<string, unknown>,
  fields: PriceFields,
  rolling: RollingDates | null,
};

/** Counts and at most eight rows, the same feed as `world_changes` about this asset. */
export type SinceReadBlock = {
  /** Counts for the whole window, not only the rows shown. */
  counts: { [key in string]: number },
  changes: unknown [],
  lens: unknown [],
  pending: number,
  failed: number,
  capped: boolean,
  next: string,
};

export type StoredAssetQuote = { assetId: string, price: AssetStoredPrice };

export type ThinAssetPageView = {
  asset: AssetRow,
  priceSetupRunning: boolean,
  currentPrice: AssetStoredPrice | null,
  savedRead: SavedPriceRead | null,
  entityId: string | null,
  reasons: Array<ReasonView>,
  lines: Array<LineView>,
  read: ReadView | null,
  history: Array<MoveView>,
  map: MapCounts | null,
  revision: number,
  /** Changes about this asset since its latest move. Omitted under an as-of date. */
  sinceRead?: SinceReadBlock,
};

export type TrackDailyPause = { taskId: string, expectedRevision: number };
