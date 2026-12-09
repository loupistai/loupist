// Generated from Rust by ts-rs; do not edit. Regenerate with:
// LOUPIST_WRITE_CONTRACTS=1 cargo test --manifest-path apps/loupist/src-tauri/Cargo.toml --lib bridge_contract

import type { DefaultModelChange, ResolvedModelSelection } from "./providers/selection";

export type AppearanceConfig = {
  theme?: string,
  language?: string,
  price_colors?: string,
  display_currency?: string,
};

export type BotConfig = { declined_offers?: Array<string> };

export type ChatConfig = {
  model_profile_id?: string,
  thinking_level?: string,
  run_options?: { [key in string]: string },
  use_memory?: boolean,
  update_memory?: boolean,
  deep_research_minutes?: number,
};

export type ConfigDiagnostic = {
  path: string,
  message: string,
  line: number | null,
  column: number | null,
};

export type ConfigDocument = {
  background_daily_requests?: number,
  world_chat_daily_requests?: number,
  learning_daily_requests?: number,
  learning_program_cap?: number,
  appearance?: AppearanceConfig,
  models?: ModelsConfig,
  connectors?: { [key in string]: { [key in string]: string } },
  chat?: ChatConfig,
  world?: WorldConfig,
  skills?: { [key in string]: SkillConfig },
  pi?: PartialPiConfig,
  bot?: BotConfig,
};

export type ConfigReadRequest = { scope: ConfigScope };

export type ConfigScope = { "kind": "global" } | { "kind": "project", loupistId: string };

export type ConfigSnapshot = {
  modelSelection?: ResolvedModelSelection,
  defaultModelChange?: DefaultModelChange,
  userSkillsAvailable?: boolean,
  customConnectionsAvailable?: boolean,
  scope: ConfigScope,
  path: string,
  revision: string,
  explicit: ConfigDocument | null,
  effective: ResolvedConfig,
  sources: { [key in string]: string },
  /**
   * Errors: the file is malformed or a known key has an invalid value. Any
   * error blocks dependent runs and settings saves until the file is fixed.
   */
  diagnostics: Array<ConfigDiagnostic>,
  /**
   * Settings this version ignores because its bundled catalog no longer
   * has that connector or connector field, or keeps that Skill always on.
   * The text stays in the file; nothing is blocked.
   */
  warnings?: Array<ConfigDiagnostic>,
};

export type ConfigUpdateRequest = {
  scope: ConfigScope,
  expectedRevision: string,
  set?: ConfigDocument,
  unset?: Array<Array<string>>,
};

export type ModelsConfig = { hidden_model_profile_ids?: Array<string> };

export type PartialPiCompactionConfig = { reserve_tokens?: number, keep_recent_tokens?: number };

export type PartialPiConfig = {
  compaction?: PartialPiCompactionConfig,
  retry?: PartialPiRetryConfig,
};

export type PartialPiRetryConfig = {
  enabled?: boolean,
  max_retries?: number,
  base_delay_ms?: number,
  max_agent_delay_ms?: number,
};

export type PiCompactionConfig = { reserve_tokens: number, keep_recent_tokens: number };

export type PiConfig = { compaction: PiCompactionConfig, retry: PiRetryConfig };

export type PiRetryConfig = {
  enabled: boolean,
  max_retries: number,
  base_delay_ms: number,
  max_agent_delay_ms: number,
};

export type ResolvedAppearanceConfig = {
  theme: string,
  language: string,
  /** Which colour means a rising price: `auto` follows the interface language. */
  price_colors: string,
  display_currency?: string,
};

export type ResolvedChatConfig = {
  model_profile_id: string | null,
  thinking_level: string | null,
  run_options: { [key in string]: string },
  use_memory: boolean,
  update_memory: boolean,
  /** A deep research reply's time limit when its request names none: 15, 30 or 60. */
  deep_research_minutes: number,
};

export type ResolvedConfig = {
  background_daily_requests: number,
  world_chat_daily_requests: number,
  /**
   * This Loupist's daily requests for automatic learning runs, inside
   * `background_daily_requests`. 0 turns learning runs off.
   */
  learning_daily_requests: number,
  /** How many learning programs this Loupist may have active. */
  learning_program_cap: number,
  appearance: ResolvedAppearanceConfig,
  models: ResolvedModelsConfig,
  connectors: { [key in string]: { [key in string]: string } },
  chat: ResolvedChatConfig,
  world: ResolvedWorldConfig,
  skills: { [key in string]: ResolvedSkillConfig },
  pi: PiConfig,
};

export type ResolvedModelsConfig = { hidden_model_profile_ids: Array<string> };

export type ResolvedSkillConfig = {
  /** Missing on a custom Skill only. Included Skills are filled from the catalog first. */
  enabled: boolean,
};

export type ResolvedWorldConfig = {
  model_profile_id: string | null,
  thinking_level: string | null,
  run_options: { [key in string]: string },
  fallback_providers: Array<string>,
};

export type SkillConfig = { enabled?: boolean };

export type WorldConfig = {
  model_profile_id?: string,
  thinking_level?: string,
  run_options?: { [key in string]: string },
  fallback_providers?: Array<string>,
};
