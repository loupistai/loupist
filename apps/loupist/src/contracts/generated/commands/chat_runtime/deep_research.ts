// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

/** The composer's current choices; the host supplies the message itself. */
export type ChatDeepResearchContinueRequest = {
  plan_provider?: string,
  run_id: string,
  loupist_id: string,
  thread_id: string,
  use_memory: boolean,
  update_memory: boolean,
  model_profile_id: string,
  thinking_level: string,
  run_options: { [key in string]: string },
};
