import { DEFAULT_AGENT_SKILL_IDS } from "../../lib/agentSkills";
import type { ConfigDocument, ConfigScope, ConfigSnapshot, ConfigSource, ConfigUpdateRequest, EffectiveConfig } from "../../contracts/config";

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): value is ObjectValue => value !== null && typeof value === "object" && !Array.isArray(value);

function merge(target: ObjectValue, patch: ObjectValue, source?: ConfigSource, sources: Record<string, ConfigSource> = {}, prefix = "") {
  for (const [key, value] of Object.entries(patch)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (object(value)) {
      if (!object(target[key])) target[key] = {};
      merge(target[key] as ObjectValue, value, source, sources, path);
    } else {
      target[key] = structuredClone(value);
      if (source) sources[path] = source;
    }
  }
}

export const MOCK_DAILY_ALLOWANCE_DEFAULTS = { background_daily_requests: 2_000, world_chat_daily_requests: 2_000 };

const defaults = (userSkills: boolean): EffectiveConfig => ({
  ...MOCK_DAILY_ALLOWANCE_DEFAULTS, learning_daily_requests: 1_000, learning_program_cap: 80,
  appearance: { theme: "system", language: "system", price_colors: "auto" }, models: { hidden_model_profile_ids: [] }, connectors: {},
  chat: { model_profile_id: null, thinking_level: null, run_options: {}, use_memory: true, update_memory: true, deep_research_minutes: 30 },
  world: { model_profile_id: null, thinking_level: null, run_options: {}, fallback_providers: [] },
  skills: Object.fromEntries([...DEFAULT_AGENT_SKILL_IDS, ...(userSkills ? ["skill-creator"] : [])].map(id => [id, { enabled: id !== "skill-creator" }])),
  pi: { compaction: { reserve_tokens: 16384, keep_recent_tokens: 20000 }, retry: { enabled: true, max_retries: 3, base_delay_ms: 2000, max_agent_delay_ms: 60000 } },
});

export type MockExtensionFlags = Pick<ConfigSnapshot, "userSkillsAvailable" | "customConnectionsAvailable">;

export class MockConfig {
  constructor(private readonly extensions: MockExtensionFlags) {}
  private documents = new Map<string, ConfigDocument>();
  private revisions = new Map<string, number>();

  read(scope: ConfigScope, workspace?: string): ConfigSnapshot {
    const key = scope.kind === "global" ? "global" : scope.loupistId;
    const effective = {} as EffectiveConfig;
    const sources: Record<string, ConfigSource> = {};
    merge(effective, defaults(this.extensions.userSkillsAvailable === true), "default", sources);
    merge(effective, this.documents.get("global") ?? {}, "global", sources);
    if (scope.kind === "project") merge(effective, this.documents.get(key) ?? {}, "project", sources);
    for (const [id, skill] of Object.entries(effective.skills)) {
      if (skill.enabled === undefined) { skill.enabled = true; sources[`skills.${id}.enabled`] = "default"; }
    }
    return { ...this.extensions, scope, path: scope.kind === "global" ? "/Users/preview/.loupist/config.toml" : `${workspace}/.loupist/config.toml`, revision: String(this.revisions.get(key) ?? 0), explicit: structuredClone(this.documents.get(key) ?? {}), effective, sources, diagnostics: [] };
  }

  update(request: ConfigUpdateRequest, workspace?: string) {
    const snapshot = this.read(request.scope, workspace);
    if (snapshot.revision !== request.expectedRevision) throw new Error("Configuration changed on disk. Reload before saving again.");
    if (request.scope.kind === "project" && ["appearance", "models", "connectors", "world"].some((key) => key in request.set || request.unset.some((path) => path[0] === key))) throw new Error("This setting is only available globally.");
    for (const [id, skill] of Object.entries(request.set.skills ?? {})) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || ["world", "lens", "journal", "visualize"].includes(id) || skill.enabled !== undefined && typeof skill.enabled !== "boolean") throw new Error("Unknown or fixed app skill.");
    }
    const currency = request.set.appearance?.display_currency;
    if (currency !== undefined && (typeof currency !== "string" || currency.length !== 3 || !/^[A-Z]{3}$/.test(currency))) {
      throw new Error("appearance.display_currency must be three uppercase ASCII letters");
    }
    const document = snapshot.explicit ?? {};
    for (const path of request.unset) {
      let parent: ObjectValue = document;
      for (const key of path.slice(0, -1)) {
        if (!object(parent[key])) break;
        parent = parent[key] as ObjectValue;
      }
      delete parent[path.at(-1) ?? ""];
    }
    merge(document, request.set);
    for (const [key, value] of Object.entries(document.pi?.compaction ?? {})) {
      if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${key} must be a nonnegative safe integer.`);
    }
    for (const [key, value] of Object.entries(document.pi?.retry ?? {})) {
      if (key !== "enabled" && (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > (key === "max_retries" ? 10 : 300000))) throw new Error(`${key} is outside the supported range.`);
    }
    const key = request.scope.kind === "global" ? "global" : request.scope.loupistId;
    this.documents.set(key, document);
    this.revisions.set(key, Number(snapshot.revision) + 1);
    return this.read(request.scope, workspace);
  }
}
