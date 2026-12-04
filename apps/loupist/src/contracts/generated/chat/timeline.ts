// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

export type ChatTimelineItem =
  | { "kind": "message", message_id: string }
  | { "kind": "answer", message_id: string, start_byte: number, end_byte: number };
