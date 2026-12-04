// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

export type WorldRereadSourcesRequest = {
  loupistId: string,
  restoredRevisionId: string,
  recordIds: Array<string>,
  maxLlmCalls: number,
};

export type WorldRestoreRequest = {
  loupistId: string,
  checkpointSeq: number,
  preview: boolean,
  revision: string,
};
