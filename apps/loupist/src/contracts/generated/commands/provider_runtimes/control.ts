// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { OfficialClient } from "../../commands/provider_runtimes";

export type ClientCheck =
  | "missing"
  | "unsupported_version"
  | "verified_version"
  | "verified_offline_protocol"
  | "failed"
  | "busy";

export type ClientCheckRequest = { client: OfficialClient };
