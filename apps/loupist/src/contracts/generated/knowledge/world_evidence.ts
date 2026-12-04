// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

export type CheckKind = "rebuild" | "round_trip" | "replay";

export type CheckResult = "equal" | "mismatch" | "unreadable" | "unstamped";

export type Checks = {
  equal: number,
  mismatch: number,
  unreadable: number,
  roundTripEqual: number,
  roundTripMismatch: number,
  replayEqual: number,
  replayMismatch: number,
};

export type Conversion = { state: ConversionState, atMs: number, reason: HeldReason };

export type ConversionState = "snapshot" | "tables" | "held";

export type FailureKind = "sqlite" | "json" | "invalid";

export type HeldReason =
  | ""
  | "unreadable"
  | "evidence"
  | "round_trip"
  | "checkpoint"
  | "digest"
  | "soak";

export type LastCheck = { atMs: number, revisionId: string, result: CheckResult };

export type LastFailure = { atMs: number, kind: FailureKind, revisionId: string };

export type LastMismatch = {
  atMs: number,
  check: CheckKind,
  revisionId: string,
  tables: { [key in string]: number },
};

export type Publications = { applied: number, rebuilt: number, failed: number };

export type Soak = { firstCompleteAtMs: number | null, roundTripDays: Array<string> };

export type Starts = { stamped: number, unstamped: number };

export type WorldEvidence = {
  v: number,
  deltaVersion: number,
  sinceMs: number,
  publications: Publications,
  starts: Starts,
  checks: Checks,
  cleanStreak: number,
  projectionVersion: number,
  soak: Soak,
  lastFailure: LastFailure | null,
  lastMismatch: LastMismatch | null,
  lastCheck: LastCheck | null,
  conversion: Conversion,
};
