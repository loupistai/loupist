// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

export type EntityCorrectRequest = {
  loupistId: string,
  nodeId: string,
  action: EntityCorrection,
  otherNodeId?: string,
  alias?: string,
};

export type EntityCorrection =
  | "add_alias"
  | "remove_alias"
  | "merge"
  | "split"
  | "keep_apart"
  | "clear_keep_apart";
