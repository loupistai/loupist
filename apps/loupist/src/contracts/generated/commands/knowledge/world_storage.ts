// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { HeldReason, WorldEvidence } from "../../knowledge/world_evidence";

export type WorldStorageHealth = { worlds: Array<WorldStorageStatus> };

export type WorldStorageHealthRequest = { loupistId: string, check?: boolean };

export type WorldStorageState = "matched" | "unchecked" | "rebuilding" | "held";

export type WorldStorageStatus = {
  recordId: string,
  store: WorldStorageStore,
  state: WorldStorageState,
  heldReason?: HeldReason,
  lastCheckedAtMs?: number,
  evidence: WorldEvidence | null,
};

export type WorldStorageStore = "snapshot" | "tables";
