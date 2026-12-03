// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

export type Principle = {
  recordId: string,
  revisionId: string,
  loupistId: string,
  statement: string,
  kind?: PrincipleKind,
  title?: string,
  why?: string,
  example?: string,
  origin: string,
  originChatId?: string,
  originMessageId?: string,
  createdAtMs: number,
  updatedAtMs: number,
  archived: boolean,
};

export type PrincipleKind = "principle";
