// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { CalcInputUnitKind } from "../domain/answer_checks";
import type { WorldSourceTarget } from "../knowledge/world_source";

export type EntityFigures = {
  /** The cutoff the projection read at, or null for the current World. */
  asOf: string | null,
  rows: Array<FigureRow>,
};

/**
 * `knowledge_entity_figures`: one entity's figures, by its World node or by
 * an asset page, as World stood at the end of `asOf` (the World query's
 * date) or now.
 */
export type EntityFiguresRequest = {
  loupistId: string,
  nodeId?: string,
  assetId?: string,
  asOf?: string,
};

/** Whether a figure is reported, or the company's or others' expectation. */
export type FigureBasis = "actual" | "forecast" | "guidance" | "estimate" | "unknown";

export type FigureCell = {
  claimId: string,
  /** Decimal digits as the Source states them. */
  value: string,
  /** The power of ten `value` is stated in. */
  scale: number,
  period: string,
  periodKind: FigurePeriodKind,
  periodEnd: string | null,
  passage: WorldSourceTarget | null,
  /** Present when the claim has ended as World knows it. */
  ended: FigureEnded | null,
  figureCheck: FigureCellCheck,
};

/** Whether the support the cell cites printed its figures in its passage. */
export type FigureCellCheck = "found" | "not_found" | "unchecked";

export type FigureEnded = {
  /** The claim that ended it, when World names one. */
  replacedBy: FigureReplacement | null,
};

/** How the Source frames the period a figure covers. */
export type FigurePeriodKind =
  | "fiscal_year"
  | "half"
  | "quarter"
  | "month"
  | "point"
  | "range"
  | "unknown";

export type FigureReplacement = {
  claimId: string,
  /** Its structured figure, or the one figure with a known unit in its proposition. */
  value: string | null,
  scale: number | null,
  unitKind?: CalcInputUnitKind,
  currency?: string,
};

/**
 * One metric: every cell shares its folded label, unit kind, currency,
 * scope and basis. Two spellings of one metric are two rows.
 */
export type FigureRow = {
  key: string,
  /** The label as stated by the row's first cell. */
  metric: string,
  unitKind: CalcInputUnitKind,
  /** A unit the host cannot place; the host places every unit it keeps. */
  unit: string | null,
  currency: string | null,
  scope: FigureScope,
  basis: FigureBasis,
  /** In `periodEnd` order; a cell with no period end comes last. */
  cells: Array<FigureCell>,
};

/** The reporting entity a figure covers. */
export type FigureScope = "consolidated" | "separate" | "unknown";
