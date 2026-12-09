// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

export type ModelVisibilityUpdateRequest = { model_profile_id: string, visible_in_chat: boolean };

export type ProviderModelsVisibilityRequest = { provider: string, visible_in_chat: boolean };
