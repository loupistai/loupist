// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

export type WorldCheckpoint = {
  seq: number,
  takenAtMs: number,
  reason: string,
  counts: WorldCheckpointCounts,
};

export type WorldCheckpointCounts = {
  nodes: number,
  claims: number,
  endpoints: number,
  evidence: number,
};

export type WorldCheckpoints = { checkpoints: Array<WorldCheckpoint> };

export type WorldRestorePreview = {
  claimsRemoved: number,
  claimsReturned: number,
  nodesRemoved: number,
  nodesReturned: number,
  sourcesReadSince: Array<string>,
  lensSectionsAffected: number,
  revisionId?: string,
};
