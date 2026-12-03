// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

export type ClaimCorrectRequest = { loupistId: string, claimId: string, action: ClaimCorrection };

/**
 * `dispute` ("This is wrong"), `keep_current` ("This did not end", offered
 * only on an ending whose basis is `reference`) and `clear`.
 */
export type ClaimCorrection = "dispute" | "keep_current" | "clear";
