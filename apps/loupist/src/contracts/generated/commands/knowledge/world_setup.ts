// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { RecommendedWorldModel } from "../../knowledge/graph_jobs";

export type GlobalWorldDefaultsSetRequest = {
  modelProfileId?: string,
  thinkingLevel?: string,
  runOptions?: { [key in string]: string },
  fallbackProviders?: Array<string>,
};

export type GlobalWorldDefaultsView = {
  primaryProvider?: string,
  modelProfileId: string | null,
  thinkingLevel: string | null,
  runOptions: { [key in string]: string },
  fallbackProviders: Array<string>,
  resolved: RecommendedWorldModel | null,
  fallbackFromProvider?: string,
  fallbackFromLabel?: string,
};
