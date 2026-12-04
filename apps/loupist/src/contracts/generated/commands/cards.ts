// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

export type AskAnswerRequest = {
  snapshot_epoch?: string,
  snapshot_revision?: number,
  loupistId: string,
  askId: string,
  choice: number,
};

export type OfferRequest = {
  snapshot_epoch?: string,
  snapshot_revision?: number,
  loupistId: string,
  offerId: string,
};
