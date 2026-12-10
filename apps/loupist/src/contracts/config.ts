import type * as Wire from "./generated";
export type LanguagePreference = "system" | "en" | "ko";
/** Which colour means a rising price; auto follows the interface language. */
export type PriceColorsPreference = "auto" | "red-up" | "green-up";
export type ConfigScope = Wire.ConfigScope;
export type ConfigSource = "default" | "global" | "project";

/** TOML keys intentionally retain their spelling at the file/bridge boundary. */
export type ConfigDocument = Pick<Wire.ConfigDocument, "background_daily_requests" | "world_chat_daily_requests" | "learning_daily_requests" | "learning_program_cap"> & {
  appearance?: { theme?: "light" | "dark" | "system"; language?: LanguagePreference; price_colors?: PriceColorsPreference; display_currency?: string };
  models?: { hidden_model_profile_ids?: string[] };
  connectors?: Record<string, Record<string, string>>;
  chat?: { model_profile_id?: string; thinking_level?: string; run_options?: Record<string, string>; use_memory?: boolean; update_memory?: boolean; deep_research_minutes?: 15 | 30 | 60 };
  world?: { model_profile_id?: string; thinking_level?: string; run_options?: Record<string, string>; fallback_providers?: string[] };
  skills?: Record<string, { enabled?: boolean }>;
  pi?: {
    compaction?: { reserve_tokens?: number; keep_recent_tokens?: number };
    retry?: { enabled?: boolean; max_retries?: number; base_delay_ms?: number; max_agent_delay_ms?: number };
  };
  /** Preset offers the user declined. Not an execution setting. */
  bot?: { declined_offers?: string[] };
};

export type EffectiveConfig = Pick<Wire.ResolvedConfig, "background_daily_requests" | "world_chat_daily_requests" | "learning_daily_requests" | "learning_program_cap"> & {
  appearance: { theme: "light" | "dark" | "system"; language: LanguagePreference; price_colors: PriceColorsPreference; display_currency?: string };
  models: { hidden_model_profile_ids: string[] };
  connectors: Record<string, Record<string, string>>;
  chat: { model_profile_id: string | null; thinking_level: string | null; run_options: Record<string, string>; use_memory: boolean; update_memory: boolean; deep_research_minutes: 15 | 30 | 60 };
  world: { model_profile_id: string | null; thinking_level: string | null; run_options: Record<string, string>; fallback_providers: string[] };
  skills: Record<string, { enabled: boolean }>;
  pi: {
    compaction: { reserve_tokens: number; keep_recent_tokens: number };
    retry: { enabled: boolean; max_retries: number; base_delay_ms: number; max_agent_delay_ms: number };
  };
};

export type ConfigDiagnostic = Wire.ConfigDiagnostic;
export type ConfigSnapshot = {
  modelSelection?: Wire.ResolvedModelSelection;
  defaultModelChange?: Wire.DefaultModelChange;
  userSkillsAvailable?: boolean;
  customConnectionsAvailable?: boolean;
  scope: ConfigScope;
  path: string;
  revision: string;
  explicit: ConfigDocument | null;
  effective: EffectiveConfig;
  sources: Record<string, ConfigSource>;
  diagnostics: ConfigDiagnostic[];
};
export type ConfigUpdateRequest = { scope: ConfigScope; expectedRevision: string; set: ConfigDocument; unset: string[][] };

export type FxDisplayRequest = Wire.FxDisplayRequest;
export type FxDisplay = Wire.FxDisplay;
export type FxUnavailableReason = Wire.FxUnavailableReason;
export type FxChanged = Wire.FxChangedEvent;
