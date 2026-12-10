import type { DeliveryRequest, LearningProgramUndoAllRequest, LearningProgramUpdateRequest, PresetCommand, ResidentRequest, RunNowRequest, TemplatesRequest, BotFocusRequest, ProposalDeclineRequest, ProposalVisitRequest } from "../contracts/generated";
import { MockLegacyHoldings } from "./mock/legacyHoldings";
import type { AttentionDismissRequest, AttentionGuard, AttentionSnapshot, AttentionNotifyRequest } from "../contracts/attention";
import { liveRequestTtlMs, MockAttention, type AttentionSeed } from "./mock/attention";
import { isAttentionObservation } from "../contracts/attention";
import { CURRENT_NOTICE_VERSION } from "./notice";
import type { PrincipleListRequest, PrincipleCreateRequest, PrincipleUpdateRequest, PrincipleArchiveRequest } from "../contracts/knowledge";
import { MockCustomConnections } from "./mock/customConnections";
import { MockAssets } from "./mock/assets";
import type { AssetEntitySetRequest, AssetFollowNameRequest, AssetIdRequest, AssetLookupRequest, AssetOpenRequest, AssetPriceSeriesRequest, AssetUnfollowOutcome, AssetUnfollowRequest, AssetVerdictUndoRequest, AssetsListRequest } from "../contracts/assets";
import { MockFxDisplay } from "./mock/fxDisplay";
import { knowledgeEntityFigures } from "./mock/figures";
import type { CustomConnectionsBridge } from "../contracts/customConnections";
import { MockSharing } from "./mock/sharing";
import type { SharingBridge } from "../contracts/sharing";
import { workspaceFolderName } from "../lib/loupistFolder";
import { AGENT_SKILLS, FIXED_AGENT_SKILLS, visibleSkill } from "../lib/agentSkills";
import { resolveLanguage } from "../i18n/useLanguage";
import type * as Contract from "../types";
import type { BotMemoryListEntry, ClientCheck, ComposerModelRead, ComposerModelSelection, ComposerModelWrite } from "../contracts/generated";
import {
  ASSET_LOOKUP_SOURCE_ID,
  createMockLoupistCapabilityBindings,
  createMockMarketplaceSnapshot,
  isValidMockSetupValue,
} from "./mock/marketplace";
import { MockBrowserTabs, validBrowserUrl } from "./mock/browser";
import * as loupistChat from "./mock/loupistChat";
import * as knowledge from "./mock/knowledge";
import { curatedSeedView, MockWorldSchema } from "./mock/worldSchema";
import { createMockBridgeState, type MockBridgeState } from "./mock/state";
import { MockScheduledTasks } from "./mock/scheduled";
import * as learningPrograms from "./mock/learningPrograms";
import { MockConfig, type MockExtensionFlags } from "./mock/config";
import worldDefaults from "../../world-model-defaults.json";
import { defaultRunOptions } from "../lib/modelSelection";
import { executionModelLock, initialModelCatalog, listProviderModels, mockModelSelection, mockProviderStatus, type MockModelIdentity } from "./mock/models";
import { commandError } from "./mock/commandError";
import { MockBotInbox } from "./mock/botInbox";

/** The host's lowest learning allowance above 0 (a light update's hard budget) and its program cap. */
const MOCK_LEARNING_MINIMUM = 26;
const MOCK_LEARNING_CAP = 150;
import { mockUsageSummary } from "./mock/usage";

/** The bundled Skills' own files, loaded on demand when a detail opens. */
const bundledSkillSources = import.meta.glob<string>("../../agent/skills/*/SKILL.md", { query: "?raw", import: "default" });
/** The SKILL.md body after its front matter, as `skills.rs` returns it. */
const skillBody = (source: string) => source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").replace(/^\n+/, "");

/** Mirrors the host's util/credential_text.rs for preview Memory edits. */
function containsCredentialText(text: string): boolean {
  const lower = text.replace(/[A-Z]/g, letter => letter.toLowerCase());
  if (lower.includes("-----begin")) return true;

  const assignedNames = /(?<![a-z0-9])(?:access_token|api[_-]?key|app_?key|appsecret|authorization|client_secret|credentials?|crtfc_key|passwd|password|private_key|refresh_token|secret|token)/g;
  for (const name of lower.matchAll(assignedNames)) {
    const rest = lower.slice(name.index + name[0].length);
    if (/^["']*\p{White_Space}*[:=]["'\p{White_Space}]*[^"'\p{White_Space},}\]]/u.test(rest)) return true;
  }

  const authSchemes = /(?<![a-z0-9])(?:bearer|basic)/gi;
  for (const scheme of text.matchAll(authSchemes)) {
    const rest = text.slice(scheme.index + scheme[0].length);
    const token = /^\p{White_Space}+([^\p{White_Space}"',;]+)/u.exec(rest)?.[1];
    if (token && /^[a-zA-Z0-9._~+/=-]{12,}$/.test(token) &&
        (/[0-9+/=]/.test(token) || (/[A-Z]/.test(token) && /[a-z]/.test(token)))) return true;
  }

  const secretQuery = /[?&](?:key|token|apikey|api_key|access_token|secret|sig|signature|password)=/;
  const keyPrefix = /(?<![a-z0-9])(?:sk-[a-z0-9_-]{6}|(?:gh[pos]_|github_pat_)[a-z0-9_-]{20}|xox[bp]-[a-z0-9_-]{10}|akia[a-z0-9_-]{16}|aiza[a-z0-9_-]{30})/;
  const urlUserinfo = /:\/\/[^\p{White_Space}/?#]*@/u;
  return secretQuery.test(lower) || keyPrefix.test(lower) || urlUserinfo.test(lower);
}

export class MockLoupistBridge implements Contract.LoupistBridge {
  private scripts = new Map<string, import("../contracts/generated").ScriptVersion[]>();

  async scriptsList({ loupistId, query }: Parameters<Contract.LoupistBridge["scriptsList"]>[0]) {
    return [...this.scripts.entries()].filter(([key]) => key.startsWith(`${loupistId}\n`)).flatMap(([, entries]) => {
      const summary = entries[0]?.summary;
      return summary && (!query || `${summary.name} ${summary.metadata.title} ${summary.metadata.summary}`.toLowerCase().includes(query.toLowerCase())) ? [summary] : [];
    });
  }

  async scriptGet({ loupistId, name, version }: Parameters<Contract.LoupistBridge["scriptGet"]>[0]) {
    const entries = this.scripts.get(`${loupistId}\n${name}`) ?? [];
    const script = version === undefined ? entries[0] : entries.find(item => item.summary.version === version);
    if (!script) throw new Error("The saved script could not be found.");
    return { ...script, versions: entries.map(item => item.summary.version) };
  }

  async scriptSave({ loupistId, draft }: Parameters<Contract.LoupistBridge["scriptSave"]>[0]) {
    const key = `${loupistId}\n${draft.name}`;
    const entries = this.scripts.get(key) ?? [];
    const version = (entries[0]?.summary.version ?? 0) + 1;
    const script: import("../contracts/generated").ScriptVersion = {
      code: draft.code, versions: [],
      summary: { name: draft.name, version, sha256: "", createdAtMs: Date.now(), usedBy: [],
        metadata: { title: draft.title ?? draft.name, summary: draft.summary, args: draft.args ?? {},
          origin: { kind: "user" }, afterOutsideText: false, reads: [] } },
    };
    this.scripts.set(key, [script, ...entries]);
    return this.scriptGet({ loupistId, name: draft.name, version });
  }

  async scriptDelete({ loupistId, name, version }: Parameters<Contract.LoupistBridge["scriptDelete"]>[0]) {
    const key = `${loupistId}\n${name}`;
    if (version === undefined) this.scripts.delete(key);
    else this.scripts.set(key, (this.scripts.get(key) ?? []).filter(item => item.summary.version !== version));
    return null;
  }

  async scriptTest(_: Parameters<Contract.LoupistBridge["scriptTest"]>[0]): ReturnType<Contract.LoupistBridge["scriptTest"]> {
    throw new Error("Python tests require the desktop app.");
  }

  async pythonStepReplay(_: Parameters<Contract.LoupistBridge["pythonStepReplay"]>[0]): ReturnType<Contract.LoupistBridge["pythonStepReplay"]> {
    throw new Error("Python replay requires the desktop app.");
  }

  private noticeVersion = CURRENT_NOTICE_VERSION;
  async noticeSettingsGet() { return { notice_acknowledged_version: this.noticeVersion }; }
  async noticeAcknowledge() { this.noticeVersion = Math.max(this.noticeVersion, CURRENT_NOTICE_VERSION); return this.noticeSettingsGet(); }
  private customConnections = new MockCustomConnections();
  private readonly loupistWorldSchema = new MockWorldSchema();
  customConnectionAddUrl(request: Parameters<CustomConnectionsBridge["customConnectionAddUrl"]>[0]) { return this.customConnections.customConnectionAddUrl(request); }
  customConnectionAddJson(request: Parameters<CustomConnectionsBridge["customConnectionAddJson"]>[0]) { return this.customConnections.customConnectionAddJson(request); }
  customConnectionAddCommand(request: Parameters<CustomConnectionsBridge["customConnectionAddCommand"]>[0]) { return this.customConnections.customConnectionAddCommand(request); }
  customConnectionConfirm(request: Parameters<CustomConnectionsBridge["customConnectionConfirm"]>[0]) { return this.customConnections.customConnectionConfirm(request); }
  customConnectionList(request: Parameters<CustomConnectionsBridge["customConnectionList"]>[0] = {}) { return this.customConnections.customConnectionList(request); }
  customConnectionRemove(request: Parameters<CustomConnectionsBridge["customConnectionRemove"]>[0]) { return this.customConnections.customConnectionRemove(request); }
  customConnectionSetMemory(request: Parameters<CustomConnectionsBridge["customConnectionSetMemory"]>[0]) { return this.customConnections.customConnectionSetMemory(request); }
  customConnectionSetEnabled(request: Parameters<CustomConnectionsBridge["customConnectionSetEnabled"]>[0]) { return this.customConnections.customConnectionSetEnabled(request); }
  customConnectionAuthorize(request: Parameters<CustomConnectionsBridge["customConnectionAuthorize"]>[0]) { return this.customConnections.customConnectionAuthorize(request); }
  customConnectionSignIn(request: Parameters<CustomConnectionsBridge["customConnectionSignIn"]>[0]) { return this.customConnections.customConnectionSignIn(request); }
  customConnectionSignInCancel(request: Parameters<CustomConnectionsBridge["customConnectionSignInCancel"]>[0]) { return this.customConnections.customConnectionSignInCancel(request); }
  async customToolApprove(request: Parameters<CustomConnectionsBridge["customToolApprove"]>[0]) {
    this.attention.guard(request);
    const connection = await this.customConnections.customToolApprove(request);
    this.attentionItems = this.attentionItems.filter(row => row.kind !== "approval" || row.loupistId !== request.loupist_id
      || row.connectionId !== request.connection_id || row.toolName !== request.tool_name);
    return connection;
  }
  /** Sharing fixtures; previews and tests adjust its public fields. */
  readonly sharing = new MockSharing({
    createLoupist: async (name, tone) => (await this.loupistCreate({ name, tone })).id,
    loupistName: id => this.state.loupists.find(item => item.id === id)?.name,
    delay: () => this.state.delay_ms,
  });
  shareSummary(request: Parameters<SharingBridge["shareSummary"]>[0]) { return this.sharing.shareSummary(request); }
  shareExport(request: Parameters<SharingBridge["shareExport"]>[0]) { return this.sharing.shareExport(request); }
  shareCopyText(request: Parameters<SharingBridge["shareCopyText"]>[0]) { return this.sharing.shareCopyText(request); }
  shareReveal(request: Parameters<SharingBridge["shareReveal"]>[0]) { return this.sharing.shareReveal(request); }
  sharePublish(request: Parameters<SharingBridge["sharePublish"]>[0], observer: Parameters<SharingBridge["sharePublish"]>[1]) { return this.sharing.sharePublish(request, observer); }
  githubAccount() { return this.sharing.githubAccount(); }
  githubSignIn(observer: Parameters<SharingBridge["githubSignIn"]>[0]) { return this.sharing.githubSignIn(observer); }
  githubSignInOpen() { return this.sharing.githubSignInOpen(); }
  githubSignInCancel() { return this.sharing.githubSignInCancel(); }
  githubSignOut() { return this.sharing.githubSignOut(); }
  packOpen(request: Parameters<SharingBridge["packOpen"]>[0]) { return this.sharing.packOpen(request); }
  packAdd(request: Parameters<SharingBridge["packAdd"]>[0], observer: Parameters<SharingBridge["packAdd"]>[1]) { return this.sharing.packAdd(request, observer); }
  packList(request: Parameters<SharingBridge["packList"]>[0]) { return this.sharing.packList(request); }
  packSuggestions(request: Parameters<SharingBridge["packSuggestions"]>[0]) { return this.sharing.packSuggestions(request); }
  packItemRead(request: Parameters<SharingBridge["packItemRead"]>[0]) { return this.sharing.packItemRead(request); }
  packDecide(request: Parameters<SharingBridge["packDecide"]>[0]) { return this.sharing.packDecide(request); }
  packRemove(request: Parameters<SharingBridge["packRemove"]>[0]) { return this.sharing.packRemove(request); }
  packReport(request: Parameters<SharingBridge["packReport"]>[0]) { return this.sharing.packReport(request); }
  packOrigin(request: Parameters<SharingBridge["packOrigin"]>[0]) { return this.sharing.packOrigin(request); }
  packCheckUpdate(request: Parameters<SharingBridge["packCheckUpdate"]>[0]) { return this.sharing.packCheckUpdate(request); }
  packChooseNewer(request: Parameters<SharingBridge["packChooseNewer"]>[0]) { return this.sharing.packChooseNewer(request); }
  packApplyUpdate(request: Parameters<SharingBridge["packApplyUpdate"]>[0]) { return this.sharing.packApplyUpdate(request); }
  galleryIndex(request: Parameters<SharingBridge["galleryIndex"]>[0]) { return this.sharing.galleryIndex(request); }
  galleryImage(request: Parameters<SharingBridge["galleryImage"]>[0]) { return this.sharing.galleryImage(request); }
  galleryListingStatus(request: Parameters<SharingBridge["galleryListingStatus"]>[0]) { return this.sharing.galleryListingStatus(request); }
  galleryListingRequest(request: Parameters<SharingBridge["galleryListingRequest"]>[0]) { return this.sharing.galleryListingRequest(request); }
  deepLinkPending() { return this.sharing.deepLinkPending(); }
  deepLinkDismiss() { return this.sharing.deepLinkDismiss(); }
  onDeepLinkImport(handler: Parameters<SharingBridge["onDeepLinkImport"]>[0]) { return this.sharing.onDeepLinkImport(handler); }
  private menuHandlers = new Set<(action: string) => void>();
  async appMenuUpdate(_request: Parameters<Contract.LoupistBridge["appMenuUpdate"]>[0]) {}
  onMenuAction(handler: (action: string) => void): () => void {
    this.menuHandlers.add(handler);
    return () => { this.menuHandlers.delete(handler); };
  }
  emitMenuAction(action: string) { this.menuHandlers.forEach(handler => handler(action)); }

  async exportSave(request: Parameters<Contract.LoupistBridge["exportSave"]>[0]): Promise<string | null> { return `/mock/${request.suggestedName}`; }
  async pickFile(_request: { title: string; filters: { name: string; extensions: string[] }[] }): Promise<string | null> { return "/mock/holdings.csv"; }
  async providerRuntimeFiles(): Promise<string[]> { return []; }
  async providerCheckClient(): Promise<ClientCheck> { return "missing"; }
  async clipboardReadImage(): ReturnType<Contract.LoupistBridge["clipboardReadImage"]> { return { status: "unavailable" }; }

  private admitLoupist(loupistId: string) {
    if (!this.state.loupists.some(item => item.id === loupistId && item.availability.status === "available")) {
      throw commandError("loupist_storage_unavailable", "Loupist storage is unavailable.");
    }
  }

  /** The asset catalog, pages and stored prices; previews and tests install fixtures here. */
  readonly assets = new MockAssets(
    loupistId => (this.state.knowledgeStores[loupistId] as { journals?: Contract.JournalRecord[] } | undefined)?.journals ?? [],
    loupistId => this.admitLoupist(loupistId),
    () => this.state.loupists.map(loupist => loupist.id),
  );
  assetsList(request: AssetsListRequest) { return this.assets.assetsList(request); }
  assetLookup(request: AssetLookupRequest) { return this.assets.assetLookup(request); }
  assetFollowName(request: AssetFollowNameRequest) { return this.assets.assetFollowName(request); }
  assetFollow(request: AssetIdRequest) { return this.assets.assetFollow(request); }
  assetUnfollow(request: AssetIdRequest) { return this.assets.assetUnfollow(request); }
  async assetUnfollowWithTrackDaily(request: AssetUnfollowRequest): Promise<AssetUnfollowOutcome> {
    const followed = (await this.assets.assetsList({ loupistId: request.loupistId })).some(row => row.assetId === request.assetId);
    if (!followed) return { unfollowed: false, taskPaused: false, issue: "not_followed" };
    let taskPaused = false;
    if (request.pause) {
      const tasks = await this.scheduledTasksList({ loupist_id: request.loupistId });
      const task = tasks.find(item => item.id === request.pause!.taskId);
      const isTrackDaily = Boolean(
        task
        && task.kind === "learning"
        && task.preset === "asset-daily"
        && task.subjects?.length === 1
        && "asset" in task.subjects[0]!
        && task.subjects[0]!.asset === request.assetId,
      );
      if (!task) return { unfollowed: false, taskPaused: false, issue: "task_changed" };
      if (!isTrackDaily) return { unfollowed: false, taskPaused: false, issue: "not_track_daily" };
      if (task.status !== "active" || task.awaiting_confirmation || task.revision !== request.pause.expectedRevision) {
        return { unfollowed: false, taskPaused: false, issue: "task_changed" };
      }
      try {
        await this.scheduledTaskSetStatus({
          loupist_id: request.loupistId,
          task_id: task.id,
          expected_revision: request.pause.expectedRevision,
          status: "paused",
        });
        taskPaused = true;
      } catch {
        return { unfollowed: false, taskPaused: false, issue: "pause_failed" };
      }
    }
    try {
      await this.assets.assetUnfollow({ loupistId: request.loupistId, assetId: request.assetId });
      return { unfollowed: true, taskPaused };
    } catch {
      return { unfollowed: false, taskPaused, issue: "unfollow_failed" };
    }
  }
  assetPageGet(request: AssetOpenRequest) { return this.assets.assetPageGet(request); }
  assetPriceCheck(request: AssetIdRequest) { return this.assets.assetPriceCheck(request); }
  assetPriceSeries(request: AssetPriceSeriesRequest) { return this.assets.assetPriceSeries(request); }
  watchlistQuotes(request: AssetsListRequest) { return this.assets.watchlistQuotes(request); }
  async assetPageSeen(request: AssetIdRequest) {
    await this.assets.assetPageSeen(request);
    this.attentionItems = this.attentionItems.filter(row => row.loupistId !== request.loupistId || row.kind !== "lineCrossed" || row.recordId !== request.assetId);
    this.emitInbox(request.loupistId);
  }
  assetEntitySet(request: AssetEntitySetRequest) { return this.assets.assetEntitySet(request); }
  assetVerdictUndo(request: AssetVerdictUndoRequest) { return this.assets.assetVerdictUndo(request); }
  onAssetsChanged(handler: () => void) { return this.assets.onAssetsChanged(handler); }

  /** Legacy export notice previews configure status and retry outcomes here. */
  readonly legacyHoldings = new MockLegacyHoldings();
  legacyHoldingsStatus() { return this.legacyHoldings.legacyHoldingsStatus(); }
  legacyHoldingsRetry() { return this.legacyHoldings.legacyHoldingsRetry(); }
  legacyHoldingsReveal() { return this.legacyHoldings.legacyHoldingsReveal(); }
  legacyHoldingsSaveCopy() { return this.legacyHoldings.legacyHoldingsSaveCopy(); }
  legacyHoldingsDismiss() { return this.legacyHoldings.legacyHoldingsDismiss(); }
  onLegacyHoldingsChanged(...args: Parameters<Contract.LoupistBridge["onLegacyHoldingsChanged"]>) { return this.legacyHoldings.onLegacyHoldingsChanged(...args); }

  /** Shared FX fixtures and an invalidation publisher for tests and previews. */
  readonly fxDisplayControl = new MockFxDisplay();
  async fxDisplay({ loupistId }: Contract.FxDisplayRequest): Promise<Contract.FxDisplay> {
    this.admitLoupist(loupistId);
    const { display_currency: currency } = this.configuration.read({ kind: "global" }).effective.appearance;
    if (!currency) return { state: "unset" };
    const bindings = await this.loupistCapabilityList(loupistId);
    const granted = bindings.some(binding => binding.entry_id === "openbb.platform"
      && binding.enabled && binding.available && binding.granted_permissions.includes("execute"));
    return this.fxDisplayControl.read(currency, granted);
  }
  onFxChanged(handler: (event: Contract.FxChanged) => void, onListening?: () => void) {
    return this.fxDisplayControl.subscribe(handler, onListening);
  }

  readonly extensionFlags: MockExtensionFlags;
  private readonly configuration: MockConfig;
  async configRead({ scope }: { scope: Contract.ConfigScope }): Promise<Contract.ConfigSnapshot> {
    const workspace = scope.kind === "project" ? this.state.loupists.find((loupist) => loupist.id === scope.loupistId)?.workspace_path : undefined;
    if (scope.kind === "project" && !workspace) throw new Error("Loupist not found.");
    const snapshot = this.configuration.read(scope, workspace);
    return { ...snapshot, modelSelection: mockModelSelection(this.modelCatalog, snapshot.effective.chat, this.unlistedModels),
      defaultModelChange: scope.kind === "project" ? this.modelChanges.get(scope.loupistId) : undefined };
  }
  async configUpdate(request: Contract.ConfigUpdateRequest) {
    const scope = request.scope;
    // The host's learning limits (`scheduled_tasks::learning::check_settings`).
    const requests = request.set.learning_daily_requests;
    if (requests !== undefined && requests > 0 && requests < MOCK_LEARNING_MINIMUM) {
      throw commandError("invalid_configuration", `learning_daily_requests must be zero or at least ${MOCK_LEARNING_MINIMUM}, not ${requests}`, { reason: "below_learning_update", minimum: MOCK_LEARNING_MINIMUM });
    }
    const cap = request.set.learning_program_cap;
    if (cap !== undefined && (cap < 1 || cap > MOCK_LEARNING_CAP)) {
      throw commandError("invalid_configuration", `learning_program_cap must be between 1 and ${MOCK_LEARNING_CAP}, not ${cap}`, { reason: "learning_program_cap", minimum: 1, maximum: MOCK_LEARNING_CAP });
    }
    // The host's per-source floor (`commands::configuration::update_config`).
    if (scope.kind === "global") {
      const allowances = [request.set.background_daily_requests, request.set.world_chat_daily_requests];
      if (allowances.some((limit) => limit !== undefined && limit > 0)) {
        const minimum = knowledge.maxSourceCallLimit(this.state);
        if (allowances.some((limit) => limit !== undefined && limit > 0 && limit < minimum)) {
          throw commandError(
            "invalid_configuration",
            `A daily allowance must be zero or at least ${minimum}.`,
            { reason: "below_source_call_limit", minimum },
          );
        }
      }
    }
    const workspace = scope.kind === "project" ? this.state.loupists.find((loupist) => loupist.id === scope.loupistId)?.workspace_path : undefined;
    if (scope.kind === "project" && !workspace) throw new Error("Loupist not found.");
    const previousCurrency = this.configuration.read(scope, workspace).effective.appearance.display_currency;
    const result = this.configuration.update(request, workspace);
    if (scope.kind === "global" && result.effective.appearance.display_currency !== previousCurrency) {
      this.fxDisplayControl.invalidate();
    }
    this.modelCatalog.hidden_model_profile_ids = result.effective.models.hidden_model_profile_ids;
    for (const loupist of this.state.loupists) {
      const config = this.configuration.read({ kind: "project", loupistId: loupist.id }, loupist.workspace_path).effective;
      loupist.enabled_skill_ids = AGENT_SKILLS.filter(skill => visibleSkill(skill, this.extensionFlags.userSkillsAvailable === true) && config.skills[skill.id]?.enabled).map(({ id }) => id);
    }
    if (request.scope.kind === "global" && (request.set.connectors || request.unset.some((path) => path[0] === "connectors"))) {
      for (const [entry_id, config] of Object.entries(result.effective.connectors)) await this.applyConnectorConfiguration({ entry_id, config });
    }
    return this.configRead({ scope });
  }
  async runLogsReveal(_request: { loupist_id: string | null }) {}
  async runLogsLastError(_request: { loupist_id: string | null }): Promise<string | null> { return null; }
  async configReveal({ scope }: { scope: Contract.ConfigScope }) { await this.configRead({ scope }); }
  private readonly inboxListeners = new Set<(event: Contract.InboxChangedEvent) => void>();
  onInboxChanged(handler: (event: Contract.InboxChangedEvent) => void) { this.inboxListeners.add(handler); return () => { this.inboxListeners.delete(handler); }; }
  onInboxOpen(_handler: (event: Contract.InboxOpenEvent) => void) { return () => {}; }
  private homeOffer(owner: string, id: string) {
    return this.state.threads[owner]?.flatMap(thread => thread.messages).flatMap(message => message.offers ?? []).find(offer => offer.id === id)
      ?? this.attentionItems.find(item => item.loupistId === owner && item.kind === "offer" && item.recordId === id)?.offer;
  }
  async botOfferAccept(request: Partial<AttentionGuard> & { loupistId: string; offerId: string }) {
    this.attention.guard(request);
    const offer = this.homeOffer(request.loupistId, request.offerId);
    if (!offer || offer.dismissed || offer.dismissalPending || Math.min(offer.expiresAtMs, offer.runAtMs ?? Infinity) <= Date.now() || offer.taskId) throw new Error("This offer is no longer waiting.");
    return this.attention.commitTogether(async () => {
      const task = await this.scheduled.fromPreset({ loupistId: request.loupistId, preset: offer.preset, subjects: [{ asset: offer.assetId }],
        params: offer.resultsDate ? { results_date: offer.resultsDate } : undefined });
      offer.taskId = task.id;
      offer.resolvedAtMs = Date.now();
      this.emitInbox(request.loupistId);
      return task;
    });
  }
  async botAskAnswer(request: Partial<AttentionGuard> & { loupistId: string; askId: string; choice: number }) {
    this.attention.guard(request);
    const ask = this.state.threads[request.loupistId]?.flatMap(thread => thread.messages).find(row => row.ask?.id === request.askId)?.ask
      ?? this.attentionItems.find(item => item.loupistId === request.loupistId && item.kind === "ask" && item.recordId === request.askId)?.ask;
    if (!ask || ask.dismissed || ask.choice !== undefined || ask.expiresAtMs <= Date.now() || !ask.options[request.choice]) throw new Error("This question is no longer waiting.");
    ask.choice = request.choice;
    ask.resolvedAtMs = Date.now();
    this.emitInbox(request.loupistId);
  }
  // The fixture already has a schedule, so the automatic default has turned menu-bar residence on.
  resident: Contract.BriefingResidentSettings = { keepRunning: true, notificationPermissionAsked: false, keepRunningChoice: null, loginItem: "unavailable", loginItemTurnedOff: false };
  async briefingResidentSettingsGet() { return { ...this.resident, loginItemTurnedOff: false }; }
  async briefingResidentSettingsSet({ keepRunning, notifications }: ResidentRequest) {
    if (notifications) {
      this.resident = { ...this.resident, notifications };
      return { ...this.resident };
    }
    if (keepRunning == null) throw new Error("Choose a desktop setting to update.");
    const turnedOff = !keepRunning && this.resident.loginItem === "on";
    this.resident = { ...this.resident, keepRunning, keepRunningChoice: keepRunning, loginItem: turnedOff ? "off" : this.resident.loginItem };
    return { ...this.resident, loginItemTurnedOff: turnedOff };
  }
  async loginItemSet({ enabled }: { enabled: boolean }) {
    if (this.resident.loginItem === "unavailable") throw commandError("login_item_unavailable", "Login items require an installed release bundle");
    this.resident = { ...this.resident, loginItem: enabled ? "on" : "off", ...(enabled && { keepRunning: true, keepRunningChoice: true, loginHintDismissed: true }) };
    return { ...this.resident };
  }
  async loginItemHintDismiss() { this.resident.loginHintDismissed = true; return { ...this.resident }; }
  async loginItemOpenSettings() {}
  inboxList(request: Contract.InboxRequest) { return this.scheduled.inboxList(request); }
  inboxRunGet(request: import("../contracts/generated").InboxRunRequest) { return this.scheduled.inboxRunGet(request); }
  inboxMarkRead(request: { loupistId: string; runIds: string[] }) { return this.scheduled.inboxMarkRead(request); }
  inboxUnreadCounts() { return this.scheduled.inboxUnreadCounts(); }
  private readonly attention: MockAttention;
  private emitInbox(loupistId: string) {
    this.attention.read();
    for (const handler of this.inboxListeners) handler({ loupistId });
  }
  get attentionItems() { return this.attention.seeds; }
  set attentionItems(rows: AttentionSeed[]) { this.attention.seeds = rows; this.attention.read(); }
  /** Stream fixture lifecycle; the committed projection also works before the message mounts. */
  setLiveAttention(request: Pick<Contract.ChatSendRequest, "loupist_id" | "thread_id" | "run_id">, card: Contract.ChatApproval | Contract.ChatQuestion) {
    const common = { loupistId: request.loupist_id, loupistName: this.state.loupists.find(owner => owner.id === request.loupist_id)?.name ?? "",
      recordId: card.requestId, chatId: request.thread_id, runId: request.run_id, atMs: card.requestedAtMs,
      expiresAtMs: card.requestedAtMs + liveRequestTtlMs };
    const row: AttentionSeed = "question" in card
      ? { ...common, kind: "question", title: card.question, question: structuredClone(card) }
      : { ...common, kind: "interactiveApproval", title: card.connectionName + " · " + card.toolName, approval: structuredClone(card),
        connectionId: card.connectionId, connectionName: card.connectionName, toolName: card.toolName };
    this.attentionItems = [...this.attentionItems.filter(seed => seed.loupistId !== row.loupistId || seed.kind !== row.kind || seed.recordId !== row.recordId), row];
  }
  expireRunAttention(runId: string) {
    for (const item of this.attentionItems) {
      if (item.runId !== runId) continue;
      if (item.approval?.state === "waiting") item.approval.state = "expired";
      if (item.question?.state === "waiting") item.question.state = "expired";
    }
    this.attention.read();
  }
  async attentionList() { return this.attention.read(); }
  onAttentionChanged(handler: (snapshot: AttentionSnapshot) => void, ready: () => void) {
    return this.attention.subscribe(handler, ready);
  }
  async attentionItemDismiss(request: AttentionDismissRequest) {
    this.attention.guard(request);
    const { loupist_id, kind, record_id, expected_revision, visit } = request;
    if (visit != null) this.requireVisit(loupist_id, visit);
    const matches = (item: AttentionSeed) => item.loupistId === loupist_id && item.kind === kind && item.recordId === record_id;
    const item = this.attention.read().items.find(matches);
    if (item && isAttentionObservation(item)) {
      if (request.occurrence_at_ms !== item.atMs || request.due_date !== item.dueDate) throw new Error("The waiting item changed.");
      this.attention.acknowledge(item);
      return this.attention.read();
    }
    if (kind === "handoffQuestion") {
      const explicit = this.handoffResolutions.get(`${loupist_id}\0${record_id}`);
      if (explicit ? explicit.outcome !== "pending" || (explicit.expires_at_ms ?? Infinity) <= Date.now() : !this.attentionItems.some(matches)) {
        throw new Error("The waiting item changed. Reload and try again.");
      }
      this.setHandoffResolution(loupist_id, { handoff_id: record_id, post_id: record_id, ...explicit, outcome: "declined" });
      return this.attention.read();
    }
    if (kind === "offer" || kind === "ask") {
      const home = this.state.threads[loupist_id]?.find(thread => thread.id === `home-${loupist_id}`);
      const message = home?.messages.find(row => kind === "ask" ? row.ask?.id === record_id : row.offers?.some(offer => offer.id === record_id));
      const seed = this.attentionItems.find(matches);
      const card = kind === "ask" ? message?.ask ?? seed?.ask : message?.offers?.find(row => row.id === record_id) ?? seed?.offer;
      if (!item) throw new Error("The waiting item changed. Reload and try again.");
      if (card) {
        card.dismissed = true;
        card.resolvedAtMs = Date.now();
        if ("dismissalPending" in card) card.dismissalPending = false;
        if (home && message) this.emitChatSave({ loupist_id, thread_id: home.id, message_id: message.id, run_id: "", message });
        this.emitInbox(loupist_id);
        return this.attention.read();
      }
    } else {
      await this.scheduled.dismissAttentionTask(kind, { loupist_id, task_id: record_id }, expected_revision ?? undefined, visit ?? undefined);
    }
    this.attention.seeds = this.attention.seeds.filter(row => !matches(row));
    this.emitInbox(loupist_id);
    return this.attention.read();
  }
  notifications: AttentionNotifyRequest[] = [];
  async attentionNotify(request: AttentionNotifyRequest) { this.notifications.push(request); return true; }
  private readonly scheduled: MockScheduledTasks;
  async scheduledTasksList(request: { loupist_id: string }): Promise<Contract.ScheduledTaskListItem[]> {
    return this.scheduled.list(request);
  }
  scheduledTaskSetStatus(request: Contract.ScheduledTaskIdentity & Partial<AttentionGuard> & { expected_revision: number; status: "active" | "paused" }) { this.attention.guard(request); return this.scheduled.setStatus(request); }
  scheduledTaskDelete(request: Contract.ScheduledTaskIdentity & { expected_revision: number }) { return this.scheduled.delete(request); }
  scheduledTaskRuns(request: Contract.ScheduledTaskIdentity) { return this.scheduled.taskRuns(request); }
  scheduledTaskSetDelivery(request: DeliveryRequest) { return this.scheduled.setDelivery(request); }
  async scheduledTaskFromPreset(request: PresetCommand) {
    const task = await this.scheduled.fromPreset(request);
    if (request.preset !== "morning-summary" && task.status === "active" && task.schedule.kind !== "once" && task.last_run_at_ms === null && !task.trigger) {
      await this.scheduledTaskRunNow({ loupist_id: task.loupist_id, task_id: task.id });
    }
    return this.scheduled.get({ loupist_id: task.loupist_id, task_id: task.id }).then(current => current ?? task);
  }
  async notificationPermissionSettingsOpen() {}
  async notificationBotFocusSet(_request: BotFocusRequest) {}
  async notificationTemplatesSet(_request: TemplatesRequest) {}
  scheduledTaskRunNow(request: RunNowRequest) { return this.scheduled.runNow(request, (input, observer) => this.chatSend(input, observer)); }
  /** Preview and test helper: a task the Loupist proposed in conversation, waiting for the user's OK. */
  proposeScheduledTask(request: Contract.ScheduledTaskCreateRequest) { return this.scheduled.propose(request); }
  /** Preview and test helper for reading historical briefing results. */
  installLegacyBriefing(loupistId: string) { return this.scheduled.installLegacyBriefing(loupistId); }
  /** Preview and test helper: a task Rust created by itself (the results task) and its runs. */
  installScheduledTask(task: Contract.ScheduledTask, runs: Contract.ScheduledRun[] = []) { this.scheduled.installTask(task, runs); }
  scheduledTaskGet(request: Contract.ScheduledTaskIdentity) { return this.scheduled.get(request); }
  scheduledTaskConfirm(request: Contract.ScheduledTaskIdentity & Partial<AttentionGuard> & { expected_revision: number }) { this.attention.guard(request); return this.scheduled.confirm(request); }
  scheduledTriggerGet(request: import("../contracts/generated").TriggerGetRequest) { return this.scheduled.triggerGet(request); }
  scheduledTriggerApprove(request: Partial<AttentionGuard> & import("../contracts/generated").TriggerReviewRequest) { this.attention.guard(request); return this.scheduled.triggerApprove(request); }
  scheduledTriggerRevert(request: Partial<AttentionGuard> & import("../contracts/generated").TriggerRevertRequest) { this.attention.guard(request); return this.scheduled.triggerRevert(request); }
  scheduledTriggerTest(request: Partial<AttentionGuard> & import("../contracts/generated").TriggerReviewRequest) { this.attention.guard(request); return this.scheduled.triggerTest(request); }
  scheduledTriggerEvaluations(request: Contract.ScheduledTaskIdentity) { return this.scheduled.triggerEvaluations(request); }
  private readonly visits = new Map<number, string>();
  private requireVisit(owner: string, visit: number) {
    if (this.visits.get(visit) !== owner) throw commandError("stale_revision", "This visit has ended.");
  }
  async scheduledProposalSetDeclined(request: ProposalDeclineRequest & Partial<AttentionGuard>) {
    this.attention.guard(request);
    this.requireVisit(request.loupist_id, request.visit);
    return this.scheduled.setDeclined(request);
  }
  async scheduledProposalVisitStart({ loupist_id, visit }: ProposalVisitRequest) {
    if (this.visits.has(visit)) this.requireVisit(loupist_id, visit);
    this.visits.set(visit, loupist_id);
  }
  async scheduledProposalVisitEnd(request: ProposalVisitRequest) {
    this.requireVisit(request.loupist_id, request.visit);
    await this.scheduled.endVisit(request);
    this.visits.delete(request.visit);
  }
  private readonly handoffResolutions = new Map<string, import("../contracts/generated").HandoffResolution>();
  /** Preview and test helper: set or update an owner-scoped handoff resolution and emit inbox-changed. */
  setHandoffResolution(loupistId: string, resolution: import("../contracts/generated").HandoffResolution) {
    this.handoffResolutions.set(`${loupistId}\0${resolution.handoff_id}`, structuredClone(resolution));
    this.emitInbox(loupistId);
  }
  scheduledTaskDiscard(request: Contract.ScheduledTaskIdentity) { return this.scheduled.discard(request); }
  scheduledTasksActivity(request: { loupist_id: string }) { return this.scheduled.activity(request); }
  scheduledTaskWatch(request: Contract.ScheduledRunIdentity, observer: Contract.StreamObserver<Contract.ChatStreamEvent>) { return this.scheduled.watch(request, observer); }
  learningProgramUpdate(request: LearningProgramUpdateRequest) { return learningPrograms.learningProgramUpdate(this.scheduled, request); }
  learningProgramUndoAll(request: LearningProgramUndoAllRequest) { return learningPrograms.learningProgramUndoAll(this.state, this.scheduled, request); }
  private readonly state: MockBridgeState;
  private readonly botInbox: MockBotInbox;
  private chatDisposed = false;
  private readonly composerModels = new Map<string, Map<string, ComposerModelSelection>>();
  private lastComposerModel: ComposerModelSelection | null = null;
  private workspaceUi: Contract.WorkspaceUiState | null = null;
  private modelCatalog: Contract.ModelCatalog = initialModelCatalog();
  private readonly disabledCapabilities = new Map<string, Set<string>>();
  private readonly enabledCapabilities = new Map<string, Set<string>>();
  private readonly financeCredentials = new Set<string>();
  private readonly pendingFinanceCredentials = new Set<string>();
  private readonly financeCredentialFields = new Map<string, Set<string>>();
  private readonly pendingFinanceCredentialFields = new Map<
    string,
    Set<string>
  >();
  private readonly capabilityConfigs = new Map<
    string,
    Record<string, string>
  >();
  private readonly browserTabs = new MockBrowserTabs();

  constructor(options: { delay_ms?: number; notice_acknowledged_version?: number } & MockExtensionFlags = {}) {
    const { delay_ms, notice_acknowledged_version, ...extensions } = options;
    this.extensionFlags = extensions;
    this.configuration = new MockConfig(this.extensionFlags);
    this.noticeVersion = notice_acknowledged_version ?? CURRENT_NOTICE_VERSION;
    this.state = createMockBridgeState(delay_ms ?? 110);
    this.botInbox = new MockBotInbox(
      this.state,
      async (request, observer) => {
        const started = await this.chatSend(request, observer);
        const answer_id = this.state.chat_runs.get(started.run_id)?.answer_id ?? null;
        return { run_id: started.run_id, answer_id };
      },
      async (owner) => {
        const workspace = await this.loupistSelect(owner);
        return workspace.threads.find((thread) => thread.id === `home-${owner}` || thread.home);
      },
    );
    this.scheduled = new MockScheduledTasks(this.state, this.assets, loupistId => this.emitInbox(loupistId),
      () => resolveLanguage(this.configuration.read({ kind: "global" }).effective.appearance.language),
      task => mockModelSelection(this.modelCatalog, task));
    this.attention = new MockAttention(this.state, this.scheduled, this.handoffResolutions);
  }

  /** Adjusts pacing of future mock stream chunks; use pauseChatStreams for lifecycle control. */
  setStreamDelay(delay_ms: number): void {
    this.state.delay_ms = delay_ms;
  }

  /** Ends test-owned Chat work even if the test failed before it released a paused reply. */
  async disposeChatForTest() {
    this.chatDisposed = true;
    this.botInbox.dispose();
    const runs = [...this.state.chat_runs];
    this.state.chat_runs.clear();
    delete this.state.chat_stream_gate;
    for (const [id, { controller }] of runs) {
      this.state.run_activities.delete(id);
      controller.abort();
    }
    await Promise.all(this.state.chat_streams);
  }

  /** Hold newly started Chat streams until released; Stop remains active. */
  pauseChatStreams(): () => void {
    if (this.state.chat_stream_gate) throw new Error("Mock Chat streams are already paused.");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.state.chat_stream_gate = gate;
    return () => {
      if (this.state.chat_stream_gate === gate) delete this.state.chat_stream_gate;
      release();
    };
  }

  async modelCatalogGet(): Promise<Contract.ModelCatalog> {
    return { ...structuredClone(this.modelCatalog), default_selection: mockModelSelection(this.modelCatalog) };
  }

  async modelVisibilityUpdate(
    request: Contract.ModelVisibilityUpdateRequest,
  ): Promise<Contract.ModelCatalog> {
    const modelExists = this.modelCatalog.models.some(
      (model) => model.id === request.model_profile_id,
    );
    if (!modelExists) throw new Error("The selected model profile was not found.");
    const hidden = new Set(this.modelCatalog.hidden_model_profile_ids);
    if (request.visible_in_chat) hidden.delete(request.model_profile_id);
    else hidden.add(request.model_profile_id);
    const current = await this.configRead({ scope: { kind: "global" } });
    await this.configUpdate({ scope: current.scope, expectedRevision: current.revision, set: { models: { hidden_model_profile_ids: [...hidden].sort() } }, unset: [] });
    return structuredClone(this.modelCatalog);
  }

  async setProviderModelsVisibility(
    request: Contract.ProviderModelsVisibilityRequest,
  ): Promise<Contract.ModelCatalog> {
    const providerIds = this.modelCatalog.models
      .filter((model) => model.provider === request.provider)
      .map((model) => model.id);
    const hidden = new Set(this.modelCatalog.hidden_model_profile_ids);
    for (const id of providerIds) {
      if (request.visible_in_chat) hidden.delete(id);
      else hidden.add(id);
    }
    const current = await this.configRead({ scope: { kind: "global" } });
    await this.configUpdate({ scope: current.scope, expectedRevision: current.revision, set: { models: { hidden_model_profile_ids: [...hidden].sort() } }, unset: [] });
    return structuredClone(this.modelCatalog);
  }

  private executionModelLock(model_profile_id: string, thinking_level: string, run_options: Record<string, string>) {
    return executionModelLock(this.modelCatalog, model_profile_id, thinking_level, run_options);
  }

  async providerQuotaRead(_provider: string) {
    return null;
  }

  async providerModels(provider: string): Promise<Contract.ModelCatalog> {
    listProviderModels(this.modelCatalog, provider);
    return structuredClone(this.modelCatalog);
  }

  /** Preview and test helper: replaces one provider's Rust status and notifies `provider-status` listeners. */
  setProviderStatus(provider: string, status: Partial<Contract.ProviderStatusView>) {
    const option = this.modelCatalog.providers.find((item) => item.id === provider);
    const custom = this.modelCatalog.custom_providers.find((item) => item.id === provider);
    const current = option?.status ?? custom?.status ?? mockProviderStatus("none");
    const next = { ...current, ...status };
    if (option) option.status = next;
    if (custom) custom.status = next;
    for (const handler of this.providerStatusListeners) handler({ provider, status: structuredClone(next) });
  }

  private readonly modelChanges = new Map<string, NonNullable<Contract.ConfigSnapshot["defaultModelChange"]>>();
  setDefaultModelChange(loupistId: string, change: NonNullable<Contract.ConfigSnapshot["defaultModelChange"]>) {
    this.modelChanges.set(loupistId, change);
  }

  private readonly providerStatusListeners = new Set<(event: Contract.ProviderStatusEvent) => void>();
  onProviderStatus(handler: (event: Contract.ProviderStatusEvent) => void, ready?: () => void) {
    this.providerStatusListeners.add(handler);
    ready?.();
    return () => { this.providerStatusListeners.delete(handler); };
  }

  private markConnected(provider: string, credential_kind: Contract.ProviderCredentialKind) {
    const option = this.modelCatalog.providers.find((item) => item.id === provider);
    if (!option) return;
    option.credential_source = "saved";
    option.status = mockProviderStatus(credential_kind, { connected_at_ms: Date.now() });
  }

  async providerConfigure(request: Contract.ProviderConfigureRequest) {
    const option = this.modelCatalog.providers.find(
      (item) => item.id === request.provider,
    );
    if (option && request.clear_saved_key) {
      option.credential_source = "missing";
      option.status = mockProviderStatus("none");
    } else if (option) this.markConnected(option.id, "api_key");
    return this.providerModels(request.provider);
  }

  /** The scripted sign-in a preview or test drives; by default the browser comes back at once. */
  connectScript: (provider: string, observer: Contract.StreamObserver<Contract.ProviderConnectionEvent>) => Promise<void> = async (provider, observer) => {
    const option = this.modelCatalog.providers.find((item) => item.id === provider);
    if (option?.sign_in_flow === "device") {
      observer({ type: "device_code", browser_opened: true, user_code: "WDJB-MJHT", verification_uri: "https://accounts.x.ai/oauth2/device", expires_in_s: 900 });
    } else {
      observer({ type: "opening_browser", message: "Continue in your browser to finish signing in.", opened: true, url: null });
      observer({ type: "manual_entry" });
    }
    observer({ type: "connected", message: `${option?.label ?? "Provider"} is connected.` });
  };

  async providerConnect(
    provider: string,
    observer: Contract.StreamObserver<Contract.ProviderConnectionEvent>,
  ) {
    await this.connectScript(provider, observer);
    this.markConnected(provider, "plan");
    return this.providerModels(provider);
  }

  async providerConnectCancel() {}

  async providerConnectOpenBrowser() {}

  async providerConnectSubmitCode(request: { value: string }) {
    const value = request.value.trim();
    // ChatGPT's loopback address.
    const callback = /^http:\/\/127\.0\.0\.1:1455\/auth\/callback\?/u.test(value);
    const redirect = callback && /[?&]code=/u.test(value) && /[?&]state=/u.test(value);
    const code = /^[^\s#]+#[^\s#]+$/u.test(value) && value.length <= 2048;
    if (!redirect && !code) throw commandError("paste_invalid", "That isn't the sign-in address.");
  }

  /** Preview and test knob for `providerLocalDiscover`. */
  localDiscovery: Contract.LocalDiscovery = {
    engines: [
      { engine: "ollama", label: "Ollama", base_url: "http://localhost:11434/v1", running: true, models: [
        { id: "qwen3:32b", name: "qwen3:32b", context_tokens: 40_960 },
        { id: "llama3.2:3b", name: "llama3.2:3b", context_tokens: 4_096 },
      ] },
      { engine: "lm_studio", label: "LM Studio", base_url: "http://localhost:1234/v1", running: false, models: [] },
      { engine: "llama_cpp", label: "llama.cpp", base_url: "http://localhost:8080/v1", running: false, models: [] },
    ],
  };

  async providerLocalDiscover() {
    return structuredClone(this.localDiscovery);
  }

  /** Preview and test knob for `providerCustomTest`. */
  customTestResult: Contract.ProviderCustomTestResult = { outcome: "ok", models: ["qwen2.5-72b-instruct", "llama-3.3-70b-instruct", "mistral-small-3.2"] };

  async providerCustomTest(request: Contract.ProviderCustomTestRequest): Promise<Contract.ProviderCustomTestResult> {
    const address = request.base_url.trim();
    if (!/^https:\/\//u.test(address) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/u.test(address)) return { outcome: "invalid", models: [] };
    return structuredClone(this.customTestResult);
  }

  async providerOpenConsole(_request: { provider: string }) {}

  async providerOpenUsage(_request: { provider: string }) {}
  async usageSummary(request: Parameters<Contract.LoupistBridge["usageSummary"]>[0]) {
    const loupist = (await this.loupistList())[0];
    const limits = this.configuration.read({ kind: "global" }).effective;
    return mockUsageSummary(request, loupist, this.scheduled.learningRunning(), limits);
  }
  readonly botMemory = new Map<string, BotMemoryListEntry[]>();

  private readBotMemory(loupistId: string) {
    this.admitLoupist(loupistId);
    return structuredClone(this.botMemory.get(loupistId) ?? []);
  }
  async botMemoryList({ loupistId }: Parameters<Contract.LoupistBridge["botMemoryList"]>[0]) {
    return this.readBotMemory(loupistId);
  }
  async botMemoryForget({ loupistId, id }: Parameters<Contract.LoupistBridge["botMemoryForget"]>[0]) {
    const list = this.readBotMemory(loupistId);
    const forgotten = list.find(entry => entry.id === id);
    if (!forgotten) throw commandError("not_found", "Entry not found.");
    const entries = list.filter(entry => entry.id !== id);
    this.botMemory.set(loupistId, entries);
    const fold = (text: string) => text.trim().replace(/\s+/gu, " ").toLowerCase();
    const principles = (await this.principleList({ loupistId }))
      .filter(principle => fold(principle.statement) === fold(forgotten.text))
      .map(principle => ({ recordId: principle.recordId, title: principle.title ?? [...principle.statement.replace(/\s+/gu, " ")].slice(0, 80).join("") }));
    return { entries: structuredClone(entries), principles };
  }
  async botMemoryUpdate({ loupistId, id, text }: Parameters<Contract.LoupistBridge["botMemoryUpdate"]>[0]) {
    const trimmed = text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
    if (containsCredentialText(trimmed)) {
      throw commandError("invalid_request", "This looks like a credential, token or other secret, and Memory never keeps those.");
    }
    const entries = this.readBotMemory(loupistId);
    const entry = entries.find(item => item.id === id);
    if (!entry) throw commandError("not_found", "Entry not found.");
    if (!trimmed || [...trimmed].length > 300 || trimmed.includes("\0")) {
      throw commandError("invalid_request", "text must be 1–300 characters without surrounding spaces");
    }
    entry.text = trimmed;
    entry.updatedMs = Math.max(Date.now(), entry.updatedMs + 1);
    this.botMemory.set(loupistId, entries);
    return structuredClone(entries);
  }

  async providerPresetSave(request: Contract.ProviderPresetRequest) {
    if (!request.api_key.trim()) throw commandError("key_rejected", "Upstage didn't accept this key.");
    const next = await this.providerCustomSave({ name: "Upstage Solar", base_url: "https://api.upstage.ai/v1", api: "openai-completions", api_key: request.api_key, model_ids: ["solar-pro2", "solar-mini"] });
    const custom = next.custom_providers.find((item) => item.name === "Upstage Solar");
    if (custom) custom.status = mockProviderStatus("custom", { connected_at_ms: Date.now() });
    return structuredClone(this.modelCatalog);
  }

  async modelNoticeAck(request: { id: string }) {
    for (const [id, change] of this.modelChanges) if (change.id === request.id) this.modelChanges.delete(id);
    if (this.modelCatalog.model_notice?.id === request.id) this.modelCatalog.model_notice = null;
    return structuredClone(this.modelCatalog);
  }

  /** Names of models the catalog dropped, as Rust keeps them for Chat defaults. */
  private readonly unlistedModels = new Map<string, MockModelIdentity>();
  private unlistProviderModels(provider: string) {
    for (const model of this.modelCatalog.models) {
      if (model.provider === provider) this.unlistedModels.set(model.id, { id: model.id, name: model.name, provider: model.provider, model: model.model });
    }
    this.modelCatalog.models = this.modelCatalog.models.filter((model) => model.provider !== provider);
  }

  async providerDisconnect(provider: string) {
    const option = this.modelCatalog.providers.find(
      (item) => item.id === provider,
    );
    if (option) {
      option.credential_source = "missing";
      option.status = mockProviderStatus("none");
    }
    this.unlistProviderModels(provider);
    return structuredClone(this.modelCatalog);
  }

  async providerCustomSave(request: Contract.CustomProviderRequest) {
    const providers = this.modelCatalog.custom_providers;
    const id = request.provider ?? `custom-${request.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "provider"}`;
    const base_url = request.base_url.trim().replace(/\/+$/, "");
    const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/u.test(base_url);
    const provider: Contract.CustomModelProvider = { id, name: request.name.trim(), base_url, api: request.api, model_ids: request.model_ids.map(item => item.trim()).filter(Boolean), credential_source: "saved", status: mockProviderStatus(local ? "local" : "custom") };
    this.modelCatalog.custom_providers = [...providers.filter(item => item.id !== id), provider];
    this.modelCatalog.models = [
      ...this.modelCatalog.models.filter(model => model.provider !== id),
      ...provider.model_ids.map(model => ({ id: `${id}/${model}`, name: model, provider: id, model, input: ["text"], reasoning: false, context_window: 128_000, max_tokens: 16_384, thinking_levels: ["off"], thinking_level_map: {}, run_controls: [], credential_source: "saved" as const })),
    ];
    return structuredClone(this.modelCatalog);
  }

  async providerCustomRemove(provider: string) {
    this.modelCatalog.custom_providers = this.modelCatalog.custom_providers.filter(item => item.id !== provider);
    this.unlistProviderModels(provider);
    return structuredClone(this.modelCatalog);
  }

  async marketplaceSnapshot(): Promise<Contract.MarketplaceSnapshot> {
    return createMockMarketplaceSnapshot(
      this.financeCredentials,
      this.pendingFinanceCredentials,
      this.capabilityConfigs,
      this.financeCredentialFields,
      this.pendingFinanceCredentialFields,
    );
  }

  async loupistCapabilityList(
    loupist_id: string,
  ): Promise<Contract.LoupistCapabilityBinding[]> {
    return createMockLoupistCapabilityBindings(
      this.disabledCapabilities.get(loupist_id) ?? new Set(),
      this.enabledCapabilities.get(loupist_id) ?? new Set(),
      await this.marketplaceSnapshot(),
    );
  }

  private readonly customSkills = new Map<string, { owner: string; document: Contract.SkillDocument }>();
  async skillsList({ scope }: { scope: Contract.ConfigScope }): Promise<Contract.SkillCatalog> {
    const configuration = await this.configRead({ scope });
    const owner = scope.kind === "global" ? "global" : scope.loupistId;
    const skills: Contract.ManagedSkill[] = [...FIXED_AGENT_SKILLS, ...AGENT_SKILLS].filter(skill => visibleSkill(skill, this.extensionFlags.userSkillsAvailable === true)).map((skill) => ({ ...skill, path: null, source: "bundled", fixed: Boolean(skill.fixed), editable: false, shadowed: false, revision: `bundled-${skill.id}`, error: null, enabled: Boolean(skill.fixed) || (configuration.effective.skills[skill.id]?.enabled ?? true) }));
    const names = new Set(skills.map((s) => s.id));
    const custom = [...this.customSkills.values()].filter((s) => s.owner === "global" || s.owner === owner).sort((a, b) => Number(a.owner === "global") - Number(b.owner === "global"));
    for (const entry of this.extensionFlags.userSkillsAvailable ? custom : []) {
      const skill = structuredClone(entry.document.skill);
      skill.shadowed = names.has(skill.id); names.add(skill.id);
      skill.editable = entry.owner === owner && !skill.shadowed;
      skill.enabled = !skill.shadowed && (configuration.effective.skills[skill.id]?.enabled ?? true);
      skills.push(skill);
    }
    return { skills, configuration };
  }
  async skillsRead(request: Contract.SkillReadRequest): Promise<Contract.SkillDocument> {
    const entry = (await this.skillsList(request)).skills.find((s) => (s.path ?? s.id) === request.key);
    if (!entry) throw new Error("Skill not found.");
    const stored = entry.path ? this.customSkills.get(entry.path) : undefined;
    if (stored) return { ...structuredClone(stored.document), skill: entry };
    // A bundled Skill reads its real SKILL.md body, as the host does: the description lives only in the front matter.
    const source = entry.source === "bundled" ? await bundledSkillSources[`../../agent/skills/${entry.id}/SKILL.md`]?.() : undefined;
    return { skill: entry, instructions: source ? skillBody(source) : entry.description, files: ["SKILL.md"] };
  }
  async skillsCreate(request: Contract.SkillCreateRequest): Promise<Contract.SkillCatalog> {
    const configuration = await this.configRead(request);
    const id = request.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `skill-${crypto.randomUUID().slice(0, 8)}`;
    if (!request.name.trim() || !request.description.trim() || !request.instructions.trim()) throw new Error("Enter a name, description and instructions.");
    const owner = request.scope.kind === "global" ? "global" : request.scope.loupistId;
    const path = `${configuration.path.slice(0, -"config.toml".length)}skills/${id}/SKILL.md`;
    if ([...AGENT_SKILLS, ...FIXED_AGENT_SKILLS].some((s) => s.id === id) || this.customSkills.has(path)) throw new Error("A skill with that name already exists.");
    const skill: Contract.ManagedSkill = { id, name: request.name, description: request.description, path, source: owner === "global" ? "personal" : "loupist", enabled: true, fixed: false, editable: true, shadowed: false, revision: crypto.randomUUID(), error: null };
    this.customSkills.set(path, { owner, document: { skill, instructions: request.instructions, files: ["SKILL.md", "agents/openai.yaml"] } });
    return this.skillsList(request);
  }
  async skillsSave(request: Contract.SkillSaveRequest): Promise<Contract.SkillCatalog> {
    const current = await this.skillsRead(request);
    if (!current.skill.editable) throw new Error("This skill is read-only here.");
    if (current.skill.revision !== request.expectedRevision) throw new Error("Skill changed outside this view; reload before saving.");
    current.skill.description = request.description;
    current.skill.revision = crypto.randomUUID();
    current.instructions = request.instructions;
    this.customSkills.get(request.key)!.document = current;
    return this.skillsList(request);
  }
  async skillsDelete(request: Contract.SkillDeleteRequest): Promise<Contract.SkillCatalog> {
    const current = await this.skillsRead(request);
    if (!current.skill.editable || current.skill.revision !== request.expectedRevision) throw new Error("Reload this skill in its original scope before deleting.");
    this.customSkills.delete(request.key);
    return this.skillsList(request);
  }
  async skillsImport(request: Contract.SkillImportRequest): Promise<Contract.SkillCatalog | null> {
    if (request.kind === "github") throw new Error("GitHub downloads are available in the desktop app.");
    return null;
  }
  async skillsReveal(request: Contract.SkillReadRequest) { await this.skillsRead(request); }
  async agentSkillCatalog(loupist_id: string): Promise<Contract.AgentSkillSummary[]> {
    const catalog = await this.skillsList({ scope: { kind: "project", loupistId: loupist_id } });
    return catalog.skills.filter((skill) => !skill.shadowed && !skill.error).map(({ id, name, description, enabled, fixed }) => ({ id, name, description, enabled, fixed }));
  }

  async loupistCapabilityEnable(request: Contract.LoupistCapabilityRequest) {
    const fxChanged = request.entry_id === "openbb.platform"
      && this.disabledCapabilities.get(request.loupist_id)?.has(request.entry_id);
    this.disabledCapabilities.get(request.loupist_id)?.delete(request.entry_id);
    const enabled =
      this.enabledCapabilities.get(request.loupist_id) ?? new Set<string>();
    enabled.add(request.entry_id);
    this.enabledCapabilities.set(request.loupist_id, enabled);
    if (fxChanged) this.fxDisplayControl.invalidate();
    const binding = (await this.loupistCapabilityList(request.loupist_id)).find(
      (candidate) => candidate.entry_id === request.entry_id,
    );
    if (!binding) throw new Error("Capability binding is unavailable.");
    return binding;
  }

  async marketplaceConnectorConfigure(
    request: Contract.MarketplaceConnectorConfigureRequest,
  ) {
    const current = await this.configRead({ scope: { kind: "global" } });
    await this.applyConnectorConfiguration(request);
    await this.configUpdate({ scope: current.scope, expectedRevision: current.revision, set: { connectors: { [request.entry_id]: request.config } }, unset: [["connectors", request.entry_id]] });
  }

  private async applyConnectorConfiguration(request: Contract.MarketplaceConnectorConfigureRequest) {
    const entry = createMockMarketplaceSnapshot().catalog.entries.find(
      (candidate) => candidate.id === request.entry_id,
    );
    const fields = entry?.setup?.config_fields ?? [];
    if (
      Object.keys(request.config).some(
        (fieldId) => !fields.some((field) => field.id === fieldId),
      ) ||
      fields.some((field) => {
        const value = request.config[field.id];
        return value === undefined
          ? field.required
          : !isValidMockSetupValue(field, value);
      })
    ) {
      throw new Error(
        "Configuration does not match the connector setup contract.",
      );
    }
    const wasReady = await this.connectorIsReady(request.entry_id);
    const scopeFields = entry?.setup?.credential_scope_fields ?? [];
    if (
      scopeFields.some(
        (fieldId) =>
          this.capabilityConfigs.get(request.entry_id)?.[fieldId] !==
          request.config[fieldId],
      )
    ) {
      this.financeCredentials.delete(request.entry_id);
      this.pendingFinanceCredentials.delete(request.entry_id);
      this.financeCredentialFields.delete(request.entry_id);
      this.pendingFinanceCredentialFields.delete(request.entry_id);
      for (const [loupistId, enabled] of this.enabledCapabilities) {
        enabled.delete(request.entry_id);
        const disabled =
          this.disabledCapabilities.get(loupistId) ?? new Set<string>();
        disabled.add(request.entry_id);
        this.disabledCapabilities.set(loupistId, disabled);
      }
    }
    this.capabilityConfigs.set(
      request.entry_id,
      structuredClone(request.config),
    );
    if (!wasReady && (await this.connectorIsReady(request.entry_id))) {
      this.enableReadyConnectorForAllLoupists(request.entry_id);
    }
  }

  async loupistCapabilityDisable(request: Contract.LoupistCapabilityRequest) {
    const disabled =
      this.disabledCapabilities.get(request.loupist_id) ?? new Set<string>();
    const fxChanged = request.entry_id === "openbb.platform" && !disabled.has(request.entry_id);
    disabled.add(request.entry_id);
    this.disabledCapabilities.set(request.loupist_id, disabled);
    this.enabledCapabilities.get(request.loupist_id)?.delete(request.entry_id);
    if (fxChanged) this.fxDisplayControl.invalidate();
    const binding = (await this.loupistCapabilityList(request.loupist_id)).find(
      (candidate) => candidate.entry_id === request.entry_id,
    );
    if (!binding) throw new Error("Capability binding is unavailable.");
    return binding;
  }

  async marketplaceCredentialSave(
    request: Contract.MarketplaceCredentialSaveRequest,
  ) {
    const entry = createMockMarketplaceSnapshot().catalog.entries.find(
      (candidate) => candidate.id === request.entry_id,
    );
    const fields = entry?.setup?.credential_fields ?? [];
    const submittedIds = Object.keys(request.secrets).sort();
    const declaredIds = new Set(fields.map((field) => field.id));
    const existingFields = new Set([
      ...(this.financeCredentialFields.get(request.entry_id) ?? []),
      ...(this.pendingFinanceCredentialFields.get(request.entry_id) ?? []),
    ]);
    const mergedFields = new Set([...existingFields, ...submittedIds]);
    if (
      !fields.length ||
      !submittedIds.length ||
      submittedIds.some((credentialId) => !declaredIds.has(credentialId)) ||
      submittedIds.some((credentialId) => {
        const field = fields.find((candidate) => candidate.id === credentialId);
        return !field || !isValidMockSetupValue(field, request.secrets[credentialId] ?? "");
      }) ||
      fields.some((field) => field.required && !mergedFields.has(field.id))
    ) {
      throw new Error("Credentials do not match the connector setup contract.");
    }
    if (request.entry_id === ASSET_LOOKUP_SOURCE_ID) {
      this.financeCredentials.add(request.entry_id);
      this.financeCredentialFields.set(request.entry_id, new Set(submittedIds));
    } else {
      this.pendingFinanceCredentials.add(request.entry_id);
      this.pendingFinanceCredentialFields.set(request.entry_id, mergedFields);
    }
    return (await this.marketplaceSnapshot()).connectors.find(
      (connector) => connector.entry_id === request.entry_id,
    )!
      .credentials;
  }

  async marketplaceCredentialVerify(
    request: Contract.MarketplaceCredentialRequest,
  ) {
    if (request.entry_id === ASSET_LOOKUP_SOURCE_ID) {
      throw new Error("The optional OpenFIGI key is used when you search for a listing.");
    }
    if (
      !this.pendingFinanceCredentials.has(request.entry_id) &&
      !this.financeCredentials.has(request.entry_id)
    ) {
      throw new Error("Credential is missing.");
    }
    const wasReady = await this.connectorIsReady(request.entry_id);
    const pendingFields = this.pendingFinanceCredentialFields.get(
      request.entry_id,
    );
    if (pendingFields) {
      this.financeCredentialFields.set(
        request.entry_id,
        new Set(pendingFields),
      );
    }
    this.pendingFinanceCredentials.delete(request.entry_id);
    this.pendingFinanceCredentialFields.delete(request.entry_id);
    this.financeCredentials.add(request.entry_id);
    if (!wasReady && (await this.connectorIsReady(request.entry_id))) {
      this.enableReadyConnectorForAllLoupists(request.entry_id);
    }
    return (await this.marketplaceSnapshot()).connectors.find(
      (connector) => connector.entry_id === request.entry_id,
    )!
      .credentials;
  }

  /** The preview keeps keys in memory, so macOS never refuses one: Try again just reports them. */
  async marketplaceCredentialUnlock(
    request: Contract.MarketplaceCredentialRequest,
  ) {
    return (await this.marketplaceSnapshot()).connectors.find(
      (connector) => connector.entry_id === request.entry_id,
    )!
      .credentials;
  }

  async marketplaceCredentialsAllowAccess(
    _request: string,
    _observer: Parameters<Contract.LoupistBridge["marketplaceCredentialsAllowAccess"]>[1],
  ) {
    this.attentionItems = this.attentionItems.filter(row => row.kind !== "savedKeyPermission");
  }
  async marketplaceCredentialsCancelAccess(_request: string) {}

  async marketplaceCredentialDelete(
    request: Contract.MarketplaceCredentialRequest,
  ) {
    this.financeCredentials.delete(request.entry_id);
    this.pendingFinanceCredentials.delete(request.entry_id);
    this.financeCredentialFields.delete(request.entry_id);
    this.pendingFinanceCredentialFields.delete(request.entry_id);
    if (request.entry_id !== ASSET_LOOKUP_SOURCE_ID) {
      for (const [loupistId, enabled] of this.enabledCapabilities) {
        enabled.delete(request.entry_id);
        const disabled =
          this.disabledCapabilities.get(loupistId) ?? new Set<string>();
        disabled.add(request.entry_id);
        this.disabledCapabilities.set(loupistId, disabled);
      }
    }
    return (await this.marketplaceSnapshot()).connectors.find(
      (connector) => connector.entry_id === request.entry_id,
    )!
      .credentials;
  }

  async siteFavicon(_url: string): Promise<string | null> {
    return null;
  }

  async openExternalUrl(url: string) {
    window.open(validBrowserUrl(url).href, "_blank", "noopener,noreferrer");
  }

  browserTabOpen(request: Contract.BrowserTabOpenRequest, observer: Contract.StreamObserver<Contract.BrowserTabEvent>) { return this.browserTabs.open(request, observer); }
  browserTabNavigate(tab_id: string, url: string) { return this.browserTabs.navigate(tab_id, url); }
  browserTabHistory(tab_id: string, direction: Contract.BrowserHistoryDirection) { return this.browserTabs.history(tab_id, direction); }
  browserTabReload(tab_id: string) { return this.browserTabs.reload(tab_id); }
  browserTabSetBounds(request: Contract.BrowserTabBoundsRequest) { return this.browserTabs.setBounds(request); }
  browserTabClose(tab_id: string) { return this.browserTabs.close(tab_id); }
  browserTabsReset() { return this.browserTabs.reset(); }

  async updateStatus(): Promise<Contract.UpdateState> {
    return {
      supported: true,
      current_version: "0.0.1",
      phase: "idle",
      offer: null,
      downloaded_bytes: 0,
      total_bytes: null,
      last_checked_at_ms: null,
      next_auto_check_at_ms: null,
      error: null,
      blockers: [],
    };
  }

  updateCheck(): Promise<Contract.UpdateState> {
    return this.updateStatus();
  }

  async updateInstall(
    _request: Contract.UpdateInstallRequest,
  ): Promise<Contract.UpdateInstallResult> {
    return { outcome: "cancelled", blockers: [] };
  }

  loupistList(): Promise<Contract.LoupistSummary[]> {
    return loupistChat.loupistList(this.state);
  }

  loupistSelect(loupist_id: string): Promise<Contract.LoupistWorkspace> {
    return loupistChat.loupistSelect(this.state, loupist_id);
  }

  async loupistChooseFolder(): Promise<string | null> { return "/Users/research/new-research"; }
  async loupistReconnect(request: Contract.LoupistReconnectRequest) {
    const loupist = this.state.loupists.find((item) => item.id === request.loupist_id);
    if (!loupist) throw new Error("Loupist not found.");
    loupist.workspace_path = request.workspace_path;
    loupist.availability = { status: "available" };
    return structuredClone(loupist);
  }
  async workspaceList(request: Contract.WorkspacePathRequest): Promise<Contract.WorkspaceDirectory> {
    if (!this.state.loupists.some((item) => item.id === request.loupist_id)) throw new Error("Loupist not found.");
    return { path: request.path ?? "", entries: [], truncated: false };
  }
  async workspaceRead(_request: Contract.WorkspacePathRequest & { path: string }): Promise<Contract.WorkspaceFile> { throw new Error("File not found."); }
  async workspaceWorkbookRead(_request: Contract.WorkbookRequest, _observer: Contract.StreamObserver<Contract.WorkbookProgress>): Promise<Contract.WorkbookRead> { return { status: "worker_unavailable" }; }
  async workspaceDocumentHandler(): Promise<Contract.WorkspaceDocumentHandler> { return { status: "allowed", application_name: null }; }
  async workspaceDocumentOpen(): Promise<Contract.WorkspaceDocumentOpen> { return { status: "handler_unavailable" }; }
  async workspaceReveal(_request: Contract.WorkspacePathRequest) {}
  async chatActivityRead(_request: Contract.ChatActivityRequest): Promise<Contract.ChatActivityDetail> { throw new Error("Activity not found."); }
  private draftFiles = new Map<string, import("../contracts/workspace").DraftAttachment[]>();
  async chatDraftFilesRead(request: { loupist_id: string; thread_id: string }) { return structuredClone(this.draftFiles.get(JSON.stringify(request)) ?? []); }
  async chatDraftFilesWrite(request: { loupist_id: string; thread_id: string }, files: import("../contracts/workspace").DraftAttachment[]) { this.draftFiles.set(JSON.stringify(request), structuredClone(files)); }
  private draftText = new Map<string, Contract.StoredChatDraft>();
  async chatDraftRead(request: { loupist_id: string; thread_id: string }) { return structuredClone(this.draftText.get(JSON.stringify(request)) ?? null); }
  async chatDraftWrite(request: { loupist_id: string; thread_id: string }, draft: Contract.StoredChatDraft) { this.draftText.set(JSON.stringify(request), structuredClone(draft)); }
  async workspaceUiRead(): Promise<Contract.WorkspaceUiState | null> { return structuredClone(this.workspaceUi); }
  async workspaceUiWrite(state: Contract.WorkspaceUiState): Promise<Contract.WorkspaceUiState> {
    this.workspaceUi = structuredClone(state);
    return structuredClone(this.workspaceUi);
  }

  /** Mirrors Rust's recommendation in the list's order over the connected accounts; a hidden model is never recommended. */
  private async worldDefaultModel() {
    const all = await this.modelCatalogGet();
    const catalog = { ...all, models: all.models.filter((model) => worldDefaults.some((entry) => entry.provider === model.provider) && model.input.includes("text") && model.credential_source !== "missing" && all.providers.some((provider) => provider.id === model.provider && provider.credential_source !== "missing")) };
    const selection = worldDefaults.flatMap((entry) => entry.models.map((candidate) => {
      const model = catalog.models.find((item) => item.provider === entry.provider && item.model === candidate.id && (item.thinking_levels.includes(candidate.thinking_level) || (item.provider === "google-antigravity" && item.thinking_levels.length > 0)) && !catalog.hidden_model_profile_ids?.includes(item.id));
      return model ? { model_profile_id: model.id, thinking_level: model.thinking_levels.includes(candidate.thinking_level) ? candidate.thinking_level : model.thinking_levels[0]!, run_options: defaultRunOptions(model) } : null;
    })).find(Boolean) ?? null;
    return { catalog, selection };
  }

  private async recommendedWorldModel(): Promise<Contract.RecommendedWorldModel | null> {
    const { selection } = await this.worldDefaultModel();
    return selection ? { modelProfileId: selection.model_profile_id, thinkingLevel: selection.thinking_level, runOptions: selection.run_options } : null;
  }

  private async worldView(loupistId: string, settings: Contract.GraphProcessingSettings) {
    return knowledge.graphProcessingView(settings, await this.modelCatalogGet(), await knowledge.knowledgeGraphJobs(this.state, { loupistId }), await this.recommendedWorldModel());
  }

  loupistProfileUpdate(request: Contract.LoupistProfileUpdateRequest) { return loupistChat.loupistProfileUpdate(this.state, request); }

  async loupistImport(request: Contract.LoupistImportRequest): Promise<Contract.LoupistSummary> {
    const existing = this.state.loupists.find(loupist => loupist.workspace_path === request.workspace_path);
    if (existing) return structuredClone(existing);
    const loupist = await loupistChat.loupistCreate(this.state, { name: workspaceFolderName(request.workspace_path) });
    this.state.loupists.find(item => item.id === loupist.id)!.workspace_path = request.workspace_path;
    return { ...loupist, workspace_path: request.workspace_path };
  }

  async loupistCreate(
    request: Contract.LoupistCreateRequest,
  ): Promise<Contract.LoupistSummary> {
    const { catalog, selection } = await this.worldDefaultModel();
    if (selection && !catalog.models.some((model) => model.id === selection.model_profile_id)) throw new Error("The World model is no longer connected or supported. Choose another model.");
    const loupist = await loupistChat.loupistCreate(this.state, request);
    const settings = await knowledge.knowledgeGraphSettingsGet(this.state, { loupistId: loupist.id });
    await knowledge.knowledgeGraphSettingsSet(this.state, { loupistId: loupist.id, settings: { ...settings, enrichmentEnabled: true, worldModelChoice: "recommended", helperModelProfileId: selection?.model_profile_id ?? null, thinkingLevel: selection?.thinking_level ?? "off", runOptions: selection?.run_options ?? {}, researchFocus: request.focus ?? "" } });
    const seeded = curatedSeedView(request.template);
    if (seeded) this.loupistWorldSchema.install(loupist.id, seeded);
    loupist.enabled_skill_ids = (await this.agentSkillCatalog(loupist.id)).filter((skill) => !skill.fixed && skill.enabled).map((skill) => skill.id);
    this.state.loupists.find((item) => item.id === loupist.id)!.enabled_skill_ids = [...loupist.enabled_skill_ids];
    return loupist;
  }

  async loupistDelete(request: Contract.LoupistDeleteRequest) {
    await loupistChat.loupistDelete(this.state, request);
    this.botInbox.remove(request.loupist_id);
    this.composerModels.delete(request.loupist_id);
    this.disabledCapabilities.delete(request.loupist_id);
    this.assets.forgetLoupist(request.loupist_id);
    this.attention.forgetOwner(request.loupist_id);
  }

  async chatCreate(request: Contract.ChatCreateRequest): Promise<Contract.ChatThread> {
    const defaults = (await this.configRead({ scope: { kind: "project", loupistId: request.loupist_id } })).effective.chat;
    const thread = await loupistChat.chatCreate(this.state, request);
    thread.use_memory = defaults.use_memory;
    thread.update_memory = defaults.update_memory;
    const stored = this.state.threads[request.loupist_id].find((candidate) => candidate.id === thread.id)!;
    stored.use_memory = thread.use_memory;
    stored.update_memory = thread.update_memory;
    return thread;
  }

  async chatComposerModelRead({ chat }: ComposerModelRead): Promise<ComposerModelSelection | null> {
    if (!chat) return structuredClone(this.lastComposerModel);
    return structuredClone(this.composerModels.get(chat.loupist_id)?.get(chat.thread_id) ?? null);
  }

  protected async composerModelChatExists(loupistId: string, threadId: string): Promise<boolean> {
    return this.state.threads[loupistId]?.some((thread) => thread.id === threadId) ?? false;
  }

  async chatComposerModelWrite(request: ComposerModelWrite): Promise<void> {
    if (request.kind === "reset") {
      if (request.loupistId) this.composerModels.delete(request.loupistId);
      else this.composerModels.clear();
      this.lastComposerModel = null;
      return;
    }
    const { loupist_id, thread_id } = request.chat;
    if (!(await this.composerModelChatExists(loupist_id, thread_id))) throw commandError("not_found", "Chat not found.");
    const choices = this.composerModels.get(loupist_id) ?? new Map<string, ComposerModelSelection>();
    if (request.selection) choices.set(thread_id, structuredClone(request.selection));
    else choices.delete(thread_id);
    this.composerModels.set(loupist_id, choices);
    if (request.lastSent) this.lastComposerModel = structuredClone(request.lastSent);
  }

  async chatFeedbackSet(request: Contract.ChatFeedbackRequest): Promise<Contract.ChatFeedback> {
    const thread = this.state.threads[request.loupist_id]?.find((item) => item.id === request.thread_id);
    const message = thread?.messages.find((item) => item.id === request.message_id);
    if (!message || message.role !== "assistant" || message.status !== "complete") throw new Error("Feedback requires a completed assistant message in this Loupist.");
    const correction = request.correction?.trim() || null;
    if (correction && [...correction].length > 4000) throw new Error("Correction exceeds 4000 characters.");
    const feedback = { rating: request.rating, correction, updatedAt: Date.now() };
    message.feedback = feedback;
    return structuredClone(feedback);
  }

  chatRename(
    request: Contract.ChatRenameRequest,
  ): Promise<Contract.ChatThread> {
    return loupistChat.chatRename(this.state, request);
  }

  /** Mock of the Rust version store: tails set aside per version id. */
  private chatVersionMessages = new Map<string, Contract.ChatMessage[]>();

  private keepChatVersion(thread: Contract.ChatThread, position: number, tail: Contract.ChatMessage[]) {
    if (!tail.length) return;
    const id = `version-${crypto.randomUUID()}`;
    this.chatVersionMessages.set(id, tail);
    thread.versions = [...(thread.versions ?? []), {
      id,
      after_message_id: position > 0 ? thread.messages[position - 1]!.id : null,
      first_message_at_ms: Date.parse(tail[0]!.created_at),
      message_count: tail.length,
    }];
  }

  async chatBranch(request: Contract.ChatBranchRequest): Promise<Contract.ChatThread> {

    const thread = this.state.threads[request.loupist_id]?.find((item) => item.id === request.thread_id);
    if (!thread) throw new Error("Chat not found.");
    const byId = thread.messages.findIndex((message) => message.id === request.message_id);
    const byPlace = request.position !== undefined && thread.messages[request.position]?.role === "user" && thread.messages[request.position]?.content === request.content ? request.position : -1;
    const position = byId >= 0 ? byId : byPlace;
    if (position < 0 || thread.messages[position]!.role !== "user") throw new Error("Only a message you sent can be edited.");
    const tail = thread.messages.slice(position);
    thread.messages = thread.messages.slice(0, position);
    this.keepChatVersion(thread, position, tail);
    return structuredClone(thread);
  }

  async chatVersionSwitch(request: Contract.ChatVersionSwitchRequest): Promise<Contract.ChatThread> {

    const thread = this.state.threads[request.loupist_id]?.find((item) => item.id === request.thread_id);
    const version = thread?.versions?.find((item) => item.id === request.version_id);
    const messages = version ? this.chatVersionMessages.get(version.id) : undefined;
    if (!thread || !version || !messages) throw new Error("Chat version not found.");
    const position = version.after_message_id === null ? 0 : thread.messages.findIndex((message) => message.id === version.after_message_id) + 1;
    if (position === 0 && version.after_message_id !== null) throw new Error("This version no longer follows the chat as it is now.");
    thread.versions = thread.versions!.filter((item) => item.id !== version.id);
    this.chatVersionMessages.delete(version.id);
    const shown = thread.messages.slice(position);
    thread.messages = thread.messages.slice(0, position);
    this.keepChatVersion(thread, position, shown);
    thread.messages = [...thread.messages, ...messages];
    return structuredClone(thread);
  }

  async chatMemorySetAside(request: Contract.ChatMemorySetAsideRequest): Promise<Contract.ChatThread> {
    const thread = this.state.threads[request.loupist_id]?.find((item) => item.id === request.thread_id);
    if (!thread) throw new Error("Chat not found");
    const current = new Set(thread.set_aside_memory ?? []);
    if (request.set_aside) current.add(request.record_id); else current.delete(request.record_id);
    thread.set_aside_memory = [...current];
    return structuredClone(thread);
  }

  /** Mock decision: settles the waiting card in the stored reply, as the host's next progress patch would.
   * Like Rust, "always" counts as once for every kind but a custom connection's tool and a command. */
  async chatApprovalDecide(request: Partial<AttentionGuard> & { loupist_id: string; request_id: string; decision: Contract.ChatApprovalDecision }): Promise<void> {
    this.attention.guard(request);
    if (!this.attention.read().items.some(row => row.kind === "interactiveApproval" && row.loupistId === request.loupist_id && row.recordId === request.request_id)) {
      throw new Error("This approval is no longer waiting");
    }
    const approval = this.state.threads[request.loupist_id]?.flatMap(thread => thread.messages)
      .flatMap(message => message.progress?.approvals ?? []).find(item => item.requestId === request.request_id)
      ?? this.attentionItems.find(item => item.kind === "interactiveApproval" && item.loupistId === request.loupist_id && item.recordId === request.request_id)?.approval;
    if (approval?.state === "waiting") {
      approval.state = request.decision === "deny" ? "declined" : request.decision === "always" ? "always_allowed" : "allowed_once";
      this.emitInbox(request.loupist_id);
      return;
    }
    throw new Error("This approval is no longer waiting");
  }

  /** Mock answer: settles the waiting question in the stored reply, as the host's next progress patch would. */
  async chatQuestionAnswer(request: Partial<AttentionGuard> & { loupist_id: string; request_id: string; choice?: number; text?: string }): Promise<void> {
    this.attention.guard(request);
    if (!this.attention.read().items.some(row => row.kind === "question" && row.loupistId === request.loupist_id && row.recordId === request.request_id)) {
      throw new Error("This question is no longer waiting");
    }
    if ((request.choice === undefined) === (request.text === undefined)) throw new Error("Send exactly one of choice and text");
    const question = this.state.threads[request.loupist_id]?.flatMap(thread => thread.messages)
      .flatMap(message => message.progress?.questions ?? []).find(item => item.requestId === request.request_id)
      ?? this.attentionItems.find(item => item.kind === "question" && item.loupistId === request.loupist_id && item.recordId === request.request_id)?.question;
    if (question?.state === "waiting") {
      if (request.choice !== undefined && !question.options[request.choice]) throw new Error("choice is not one of the options");
      const text = request.text?.trim();
      if (request.text !== undefined && (!text || text.length > 500)) throw new Error("text must be 1-500 characters");
      question.state = "answered";
      question.answer = request.choice !== undefined ? { choice: request.choice } : { text: text! };
      this.emitInbox(request.loupist_id);
      return;
    }
    throw new Error("This question is no longer waiting");
  }

  async chatDelete(request: Contract.ChatDeleteRequest): Promise<void> {
    await loupistChat.chatDelete(this.state, request);
    this.composerModels.get(request.loupist_id)?.delete(request.thread_id);
    this.emitInbox(request.loupist_id);
  }

  chatAttachmentRead(
    loupist_id: string,
    thread_id: string,
    message_id: string,
    attachment_id: string,
  ) {
    return loupistChat.chatAttachmentRead(
      this.state,
      loupist_id,
      thread_id,
      message_id,
      attachment_id,
    );
  }

  chatArtifactList(loupist_id: string, thread_id: string) {
    return loupistChat.chatArtifactList(this.state, loupist_id, thread_id);
  }
  loupistArtifactList(request: { loupist_id: string; limit?: number }) {
    return loupistChat.loupistArtifactList(this.state, request);
  }

  chatArtifactRead(
    loupist_id: string,
    thread_id: string,
    artifact_id: string,
    revision_id?: number,
  ) {
    return loupistChat.chatArtifactRead(this.state, loupist_id, thread_id, artifact_id, revision_id);
  }

  chatArtifactVersions(loupist_id: string, thread_id: string, artifact_id: string) {
    return loupistChat.chatArtifactVersions(this.state, loupist_id, thread_id, artifact_id);
  }

  chatArtifactRestore(request: Contract.ChatArtifactRestoreRequest) {
    return loupistChat.chatArtifactRestore(this.state, request);
  }

  async researchHandoffStart(request: Contract.ResearchHandoffRequest) {
    const receipt = await loupistChat.researchHandoffStart(this.state, request, this.modelCatalog, () => {
      const profile = this.state.loupists.find((item) => item.id === request.loupistId);
      return this.configuration.read({ kind: "project", loupistId: request.loupistId }, profile?.workspace_path).effective.chat;
    }, (chatId, execution) => {
      const choices = this.composerModels.get(request.loupistId);
      const home = this.state.threads[request.loupistId]?.find((thread) => thread.home);
      const choice = home && choices?.get(home.id);
      if (choice && request.modelProfileId === choice.modelProfileId
          && execution.profile_id === choice.modelProfileId
          && (!choice.thinkingLevel || execution.thinking_level === choice.thinkingLevel)
          && Object.entries(choice.runOptions).every(([key, value]) => execution.run_options[key] === value)) {
        choices?.set(chatId, structuredClone(choice));
      }
    });
    for (const handler of this.inboxListeners) handler({ loupistId: request.loupistId });
    return receipt;
  }
  async knowledgeConnectionDismiss(request: { loupistId: string; connectionId: string }) {
    return loupistChat.dismissHandoffLink(this.state, request.loupistId, request.connectionId);
  }
  async botSubmit(request: Contract.BotInboxSubmitRequest) {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      this.botInbox.setOnline(false);
    }
    return this.botInbox.submit(request);
  }
  async botInboxSnapshot(request: Contract.BotInboxRequest) { return this.botInbox.snapshot(request.loupist_id); }
  async botInboxEdit(request: Contract.BotInboxEditRequest) { return this.botInbox.edit(request); }
  async botInboxWithdraw(request: Contract.BotInboxEntryRequest) { return this.botInbox.withdraw(request); }
  async botInboxResume(request: Contract.BotInboxRequest) { return this.botInbox.resume(request.loupist_id); }
  async botInboxConnectivity(request: Contract.BotInboxConnectivityRequest) { this.botInbox.setOnline(request.online); }
  /** Test helper mirroring Rust `bot_inbox::recover` across an app restart. */
  simulateBotInboxRestart() { this.botInbox.recoverForRestart(); }
  onBotInboxChanged(handler: (event: Contract.BotInboxChanged) => void, ready?: () => void) {
    return this.botInbox.subscribe(handler, ready);
  }

  async chatWatch(request: Contract.ChatWatchRequest, observer: Contract.StreamObserver<Contract.ChatStreamEvent>): Promise<Contract.ChatWatchSnapshot | null> {
    return this.botInbox.watch(request, observer);
  }
  async chatUnwatch(request: Contract.ChatWatchRequest): Promise<void> { this.botInbox.unwatch(request); }
  chatSend(
    request: Contract.ChatSendRequest,
    observer: Contract.StreamObserver<Contract.ChatStreamEvent>,
  ): Promise<{ run_id: string }> {
    if (this.chatDisposed) return Promise.reject(new Error("Mock Chat was disposed"));
    return this.sendMockChat(request, observer).then(({ run_id }) => ({ run_id }));
  }

  private async sendMockChat(request: Contract.ChatSendRequest, observer: Contract.StreamObserver<Contract.ChatStreamEvent>) {
    const capabilities = createMockLoupistCapabilityBindings(
      this.disabledCapabilities.get(request.loupist_id) ?? new Set(),
      this.enabledCapabilities.get(request.loupist_id) ?? new Set(),
      createMockMarketplaceSnapshot(
        this.financeCredentials,
        this.pendingFinanceCredentials,
        this.capabilityConfigs,
        this.financeCredentialFields,
        this.pendingFinanceCredentialFields,
      ),
    ).flatMap((binding) => (binding.enabled ? [binding.entry_id] : []));
    return loupistChat.chatSend(
      this.state,
      request,
      (event) => {
        observer(event);
        if (request.thread_id === `home-${request.loupist_id}`) {
          this.botInbox.observe(request.loupist_id, event);
        }
      },
      capabilities,
      this.executionModelLock(
        request.model_profile_id,
        request.thinking_level,
        request.run_options,
      ),
      (thread, position, tail) => this.keepChatVersion(thread, position, tail),
    );
  }

  chatDeepResearchContinue(
    request: Contract.ChatDeepResearchContinueRequest,
    observer: Contract.StreamObserver<Contract.ChatStreamEvent>,
  ): Promise<{ run_id: string }> {
    return this.chatSend(loupistChat.deepResearchContinueRequest(this.state, request), observer);
  }

  chatSteer(request: Contract.ChatControlRequest) {
    return loupistChat.chatSteer(this.state, request);
  }

  chatRetryLast(request: { loupist_id: string; thread_id: string }) {
    return Promise.resolve(loupistChat.chatRetryLast(this.state, request));
  }

  async chatAbort(run_id: string): Promise<void> {
    this.botInbox.pauseForStop(run_id);
    await loupistChat.chatAbort(this.state, run_id);
    this.expireRunAttention(run_id);
  }

  private readonly saveListeners = new Set<(event: Contract.ChatSaveChangedEvent) => void>();
  /** Replies whose saves wait on their own, by Loupist, as Rust lists them. */
  private readonly pendingSaves = new Map<string, Contract.ChatSaveState[]>();

  async chatSaves(request: { loupist_id: string }): Promise<Contract.ChatSaveState[]> {
    return structuredClone(this.pendingSaves.get(request.loupist_id) ?? []);
  }

  private saveThread(request: Contract.ChatSaveRequest) {
    return this.state.threads[request.loupist_id]?.find(item => item.id === request.thread_id);
  }

  private storedSave(request: Contract.ChatSaveRequest) {
    const reply = this.saveThread(request)?.messages.find(item => item.id === request.message_id && item.role === "assistant");
    if (!reply) throw commandError("not_found", "Reply not found");
    return reply;
  }

  private hasActiveSave({ loupist_id, thread_id, message_id }: Contract.ChatSaveRequest) {
    return this.pendingSaves.get(loupist_id)?.some(save => save.thread_id === thread_id && save.message_id === message_id);
  }

  async chatSaveRetry(request: Contract.ChatSaveRequest) {
    if (this.hasActiveSave(request)) return;
    const message = this.storedSave(request);
    if (message.pendingSaveReason === "reset") throw commandError("pending_save_reset", "Memory was reset after this answer.");
    if (message.pendingSave !== "pending") throw commandError("conflict", "No pending save");
    const generation = (message.saveGeneration ?? 0) + 1;
    const run_id = crypto.randomUUID();
    const { thread_id, message_id } = request;
    this.emitChatSave({ ...request, generation, run_id, pending: {
      thread_id, message_id, run_id, generation, waiting_for_other_chat: false,
      save_activity: { startedAtMs: Date.now(), finishedAtMs: null, waitedMs: 0 },
    } });
    await Promise.resolve();
    message.saveGeneration = generation + 1;
    delete message.pendingSave;
    delete message.pendingSaveReason;
    message.memory_update = { status: "no_change", changes: [], commitId: null };
    this.emitChatSave({ ...request, generation: message.saveGeneration, run_id, message });
  }

  async chatSaveDiscard(request: Contract.ChatSaveRequest) {
    if (this.hasActiveSave(request)) throw commandError("conflict", "Memory save is active");
    const message = this.storedSave(request);
    if (message.pendingSaveReason === "discarded") return;
    if (message.pendingSave !== "pending") throw commandError("conflict", "No pending save");
    message.saveGeneration = (message.saveGeneration ?? 0) + 1;
    delete message.pendingSave;
    message.pendingSaveReason = "discarded";
    message.memory_update = { status: "no_change", changes: [], commitId: null, skipReason: "user" };
    this.emitChatSave({ ...request, generation: message.saveGeneration, run_id: crypto.randomUUID(), message });
  }

  onChatSaveChanged(handler: (event: Contract.ChatSaveChangedEvent) => void, ready?: () => void) {
    this.saveListeners.add(handler);
    ready?.();
    return () => { this.saveListeners.delete(handler); };
  }

  /** What Rust emits when a reply's own save waits or resolves (tests and previews). */
  emitChatSave(event: Contract.ChatSaveChangedEvent) {
    const thread = this.saveThread(event);
    const reply = thread?.messages.findIndex(item => item.id === event.message_id && item.role === "assistant") ?? -1;
    const listed = this.pendingSaves.get(event.loupist_id) ?? [];
    const sameReply = (save: Contract.ChatSaveState) => save.thread_id === event.thread_id && save.message_id === event.message_id;
    const active = listed.find(sameReply);
    const generation = event.generation ?? event.pending?.generation ?? event.message?.saveGeneration ?? (active?.run_id === event.run_id ? active.generation : undefined);
    const current = Math.max(active?.generation ?? -1, thread?.messages[reply]?.saveGeneration ?? -1);
    if (!event.run_id && !event.pending && event.message?.id === event.message_id && thread && reply >= 0) {
      thread.messages[reply] = { ...thread.messages[reply], offers: event.message.offers, ask: event.message.ask };
      this.attention.read();
    } else if ((generation ?? -1) >= current) {
      if (thread && reply >= 0 && event.message?.id === event.message_id && event.message.role === "assistant") {
        thread.messages[reply] = structuredClone({ ...event.message, saveGeneration: generation });
        this.attention.read();
      }
      const others = listed.filter(save => !sameReply(save));
      this.pendingSaves.set(event.loupist_id, event.pending ? [...others, { ...event.pending, generation }] : others);
    }
    for (const handler of this.saveListeners) handler(structuredClone(event));
  }

  async runActivityList(): Promise<Contract.RunActivity[]> {
    return structuredClone(
      [...this.state.run_activities.values()].sort(
        (left, right) => left.started_at_ms - right.started_at_ms,
      ),
    );
  }

  knowledgeCatalog(request: Contract.KnowledgeCatalogRequest) {
    return knowledge.knowledgeCatalog(this.state, request);
  }

  knowledgeWorldClaimCorrect(request: Contract.ClaimCorrectRequest) {
    return knowledge.knowledgeWorldClaimCorrect(this.state, request);
  }

  knowledgeWorldEntityCorrect(request: Contract.EntityCorrectRequest) {
    return knowledge.knowledgeWorldEntityCorrect(this.state, request);
  }

  knowledgeWorldQuery(request: Contract.WorldGraphQuery) {
    return knowledge.knowledgeWorldQuery(this.state, request);
  }

  knowledgeWorldChanges(request: Contract.WorldChangesRequest) {
    return knowledge.knowledgeWorldChanges(this.state, request);
  }

  knowledgeWorldClaimHistory(request: Contract.ClaimHistoryRequest) {
    return knowledge.knowledgeWorldClaimHistory(request);
  }

  knowledgeMap(request: Contract.KnowledgeMapQuery) {
    return knowledge.knowledgeMap(this.state, request);
  }

  async knowledgeSourceExport(request: Contract.KnowledgeSourceReadRequest) {
    const detail = await knowledge.knowledgeSourceRead(this.state, request);
    if (!request.spanId || !detail.spans.some((span) => span.spanId === request.spanId)) throw new Error("Choose a retained source span to export.");
    return `/exports/${detail.title}`;
  }

  async knowledgeSourceSelectionResolve(request: Contract.KnowledgeSourceSelectionRequest): Promise<Contract.KnowledgePin> {
    const detail = await this.knowledgeSourceRead(request.source);
    const span = detail.spans.find(item => item.spanId === request.source.spanId);
    const text = span?.presentation?.text ?? span?.text;
    const { startUtf16, endUtf16, text: selected } = request.selection;
    if (!span || !text || startUtf16 < 0 || endUtf16 <= startUtf16 || text.slice(startUtf16, endUtf16) !== selected) throw new Error("Source selection is no longer available.");
    return { kind: "source", loupistId: request.source.loupistId, recordId: detail.recordId, revisionId: detail.revisionId, objectId: detail.sourceId, spanId: span.spanId, label: detail.title, selection: { ...request.selection } };
  }

  knowledgeSourceRead(request: Contract.KnowledgeSourceReadRequest) {
    return knowledge.knowledgeSourceRead(this.state, request);
  }

  private readonly learningReviewListeners = new Set<(event: import("../contracts/knowledge").LearningReviewFinishedEvent) => void>();
  learningReviewList(request: import("../contracts/knowledge").LearningReviewQuery) { return knowledge.learningReviewList(this.state, request); }
  async knowledgeLearningPublication(request: import("../contracts/generated").LearningPublicationRequest): Promise<import("../contracts/generated").LearningPublication | null> {
    if (this.state.learningReviews?.[request.loupistId]) {
      return knowledge.knowledgeLearningPublication(this.state, request);
    }
    const reviews = await this.learningReviewList({ loupistId: request.loupistId, limit: 200 });
    const latest = reviews
      .filter((item) => item.lensRecordId === request.recordId && (item.status === "created" || item.status === "refined"))
      .sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
    if (!latest) return null;
    return {
      reviewId: latest.reviewId,
      recordId: request.recordId,
      finishedAtMs: latest.createdAtMs,
      rationale: latest.rationale ?? "",
      evidenceCount: latest.evidenceCount,
    };
  }
  memoryLearningSettingsGet(request: { loupistId: string }) { return knowledge.memoryLearningSettingsGet(this.state, request); }
  knowledgeLearningState(request: { loupistId: string }) { return knowledge.knowledgeLearningState(this.state, request); }
  memoryLearningSettingsSet(request: { loupistId: string; learnMethods: boolean }) { return knowledge.memoryLearningSettingsSet(this.state, request); }
  onLearningReviewFinished(handler: (event: import("../contracts/knowledge").LearningReviewFinishedEvent) => void): () => void {
    this.learningReviewListeners.add(handler);
    return () => { this.learningReviewListeners.delete(handler); };
  }
  emitLearningReviewFinished(event: import("../contracts/knowledge").LearningReviewFinishedEvent) {
    for (const listener of [...this.learningReviewListeners]) listener(event);
  }
  async worldSchemaGet(request: { loupistId: string }) { return this.loupistWorldSchema.get(request.loupistId); }
  async worldSchemaUndo(request: { loupistId: string; changeId: string }) { return this.loupistWorldSchema.undo(request.loupistId, request.changeId); }
  async worldSchemaRemove(request: { loupistId: string; kind: "type" | "relation"; name: string }) { return this.loupistWorldSchema.remove(request.loupistId, request.kind, request.name); }
  onWorldSchemaChanged(handler: (event: { loupistId: string }) => void) { return this.loupistWorldSchema.subscribe(handler); }
  principleList(request: PrincipleListRequest) {
    return knowledge.principleList(this.state, request);
  }

  principleCreate(request: PrincipleCreateRequest) {
    return knowledge.principleCreate(this.state, request);
  }

  principleUpdate(request: PrincipleUpdateRequest) {
    return knowledge.principleUpdate(this.state, request);
  }

  principleArchive(request: PrincipleArchiveRequest) {
    return knowledge.principleArchive(this.state, request);
  }

  knowledgeMemoryControls(request: { loupistId: string }) { return knowledge.knowledgeMemoryControls(this.state, request); }
  knowledgeLensPause(request: { loupistId: string; recordId: string; paused: boolean }) { return knowledge.knowledgeLensPause(this.state, request); }
  knowledgeMemoryResetPreview(request: { loupistId: string }) { return knowledge.knowledgeMemoryResetPreview(this.state, request); }
  knowledgeMemoryReset(request: { loupistId: string; confirm: boolean; expected: import("../contracts/knowledge").MemoryResetCounts }) { return knowledge.knowledgeMemoryReset(this.state, request); }
  knowledgeMemoryUsage(request: { loupistId: string }) { return knowledge.knowledgeMemoryUsage(this.state, request); }
  knowledgeLensArchive(request: { loupistId: string; recordId: string; archived: boolean }) {
    return knowledge.knowledgeLensArchive(this.state, request);
  }

  knowledgeLensRead(request: Contract.KnowledgeLensReadRequest) {
    return knowledge.knowledgeLensRead(this.state, request).then(page => learningPrograms.withLearnedMarks(this.state, this.scheduled, request.loupistId, page));
  }

  private workingNotes = new Map<string, Contract.WorkingNote[]>();

  async knowledgeWorkingNoteRead(request: Contract.WorkingNoteReadRequest): Promise<Contract.WorkingNote> {
    for (const [key, notes] of this.workingNotes) {
      if (!key.startsWith(`${request.loupistId}:`)) continue;
      const found = notes.find((note) => note.researchId === request.noteId);
      if (found) return structuredClone(found);
    }
    throw new Error("Working note not found.");
  }

  async knowledgeWorkingNotes(request: Contract.WorkingNotesRequest): Promise<Contract.WorkingNotesPage> {
    const notes = this.workingNotes.get(`${request.loupistId}:${request.chatId}`) ?? [];
    return { current: notes[0] ? structuredClone(notes[0]) : null };
  }

  knowledgeGrowthEvents(request: Contract.GrowthEventsQuery) {
    return knowledge.knowledgeGrowthEvents(this.state, request);
  }

  knowledgeLensSearch(request: { loupistId: string; query: string; kinds?: import("../contracts/lens").LensKind[] }) {
    return knowledge.knowledgeLensSearch(this.state, request);
  }

  knowledgeLensPagesForNode(request: { loupistId: string; nodeId: string }) {
    return knowledge.knowledgeLensPagesForNode(this.state, request);
  }

  memorySectionForget(request: { loupistId: string; recordId: string; key: string }) {
    return knowledge.memorySectionForget(this.state, request);
  }

  memoryOpUndo(request: { loupistId: string; opId: string }) {
    return knowledge.memoryOpUndo(this.state, request);
  }

  memoryMessageUndo(request: { loupistId: string; messageId: string }) {
    return knowledge.memoryMessageUndo(this.state, request);
  }

  memoryLearned(request: { loupistId: string; messageIds: string[] }) {
    return knowledge.memoryLearned(this.state, request);
  }

  knowledgeResearchSearch(request: Contract.KnowledgeResearchSearchRequest) {
    return knowledge.knowledgeResearchSearch(this.state, request);
  }

  knowledgeSourceRetain(request: Contract.KnowledgeSourceRetainRequest) {
    return knowledge.knowledgeSourceRetain(this.state, request);
  }

  knowledgeGraphJob(request: { loupistId: string; jobId: string }) {
    return knowledge.knowledgeGraphJob(this.state, request);
  }

  /** The mock Map is static, so a followed list counts as read once World processing can run. */
  async knowledgeFollowedStatus(request: { loupistId: string }): Promise<Contract.FollowedStatus> {
    const [watchlist, view] = await Promise.all([this.assetsList(request), this.knowledgeGraphSettingsGet(request)]);
    if (!watchlist.length) return { state: "none", assets: 0 };
    const state = view.readiness.status === "ready" ? "done" : view.readiness.status === "disabled" || view.readiness.status === "paused" ? "off" : "waiting";
    return { state, assets: watchlist.length };
  }



  async knowledgeGraphRecover(request: { loupistId: string }) {
    return this.worldView(request.loupistId, await knowledge.knowledgeGraphRecover(this.state, request));
  }

  knowledgeGraphRetrySource(request: { loupistId: string; recordId: string }) {
    return knowledge.knowledgeGraphRetrySource(this.state, request);
  }

  knowledgeGraphRetrySources(request: { loupistId: string; recordIds: string[]; maxLlmCalls: number }) {
    return knowledge.knowledgeGraphRetrySources(this.state, request);
  }

  async knowledgeGraphPause(request: { loupistId: string; paused: boolean }) {
    return this.worldView(request.loupistId, await knowledge.knowledgeGraphPause(this.state, request));
  }

  async knowledgeGraphSettingsGet(request: { loupistId: string }) {
    const saved = await knowledge.knowledgeGraphSettingsGet(this.state, request);
    const followed = knowledge.followRecommended(saved, await this.recommendedWorldModel());
    if (JSON.stringify(followed) !== JSON.stringify(saved)) await knowledge.knowledgeGraphSettingsSet(this.state, { loupistId: request.loupistId, settings: followed });
    return this.worldView(request.loupistId, followed);
  }

  async knowledgeGraphSettingsSet(request: {
    loupistId: string;
    settings: Contract.GraphProcessingSettings;
  }) {
    const settings = knowledge.followRecommended(request.settings, await this.recommendedWorldModel());
    return this.worldView(request.loupistId, await knowledge.knowledgeGraphSettingsSet(this.state, { ...request, settings }));
  }

  async worldDefaultsGet(): Promise<Contract.GlobalWorldDefaultsView> {
    const config = await this.configRead({ scope: { kind: "global" } });
    const world = config.effective.world;
    return {
      primaryProvider: (await this.modelCatalogGet()).models.find(model => model.id === world.model_profile_id)?.provider
        ?? world.model_profile_id?.split("/")[0],
      modelProfileId: world.model_profile_id,
      thinkingLevel: world.thinking_level,
      runOptions: { ...world.run_options },
      fallbackProviders: [...world.fallback_providers],
      resolved: await this.recommendedWorldModel(),
    };
  }

  async worldDefaultsSet(request: Contract.GlobalWorldDefaultsSetRequest): Promise<Contract.GlobalWorldDefaultsView> {
    const current = await this.configRead({ scope: { kind: "global" } });
    const unset: string[][] = [];
    const modelId = request.modelProfileId?.trim() || null;
    const thinking = request.thinkingLevel?.trim() || null;
    const updatesModel = request.modelProfileId !== undefined || request.thinkingLevel !== undefined || request.runOptions !== undefined;
    if (updatesModel) {
      if (!modelId) unset.push(["world", "model_profile_id"]);
      if (!thinking) unset.push(["world", "thinking_level"]);
      unset.push(["world", "run_options"]);
    }
    await this.configUpdate({
      scope: current.scope,
      expectedRevision: current.revision,
      set: {
        world: {
          ...(modelId ? { model_profile_id: modelId } : {}),
          ...(thinking ? { thinking_level: thinking } : {}),
          ...(updatesModel ? { run_options: request.runOptions ?? {} } : {}),
          ...(request.fallbackProviders ? { fallback_providers: request.fallbackProviders } : {}),
        },
      },
      unset,
    });
    return this.worldDefaultsGet();
  }

  worldKeepAwakeGet() {
    return knowledge.worldKeepAwakeGet(this.state);
  }

  worldKeepAwakeSet(request: { enabled: boolean }) {
    return knowledge.worldKeepAwakeSet(this.state, request);
  }

  journalList(request: Contract.JournalListRequest) {
    return knowledge.journalList(this.state, request);
  }
  async journalCreate(request: Contract.JournalCreateRequest) {
    const record = await knowledge.journalCreate(this.state, request);
    this.attention.read();
    return record;
  }
  async journalUpdate(request: Contract.JournalUpdateRequest) {
    const record = await knowledge.journalUpdate(this.state, request);
    this.attention.read();
    return record;
  }
  async journalArchive(request: Contract.JournalArchiveRequest) {
    const record = await knowledge.journalArchive(this.state, request);
    this.attention.read();
    return record;
  }
  knowledgeJournalRead(request: Contract.KnowledgeJournalReadRequest) {
    return knowledge.knowledgeJournalRead(this.state, request);
  }

  knowledgeJournalSourceRead(request: Contract.KnowledgeJournalSourceReadRequest) {
    return knowledge.knowledgeJournalSourceRead(this.state, request);
  }

  lensSectionEdit(request: import("../contracts/lens").LensSectionEditRequest) {
    return knowledge.lensSectionEdit(this.state, request);
  }

  private async connectorIsReady(entryId: string) {
    const snapshot = await this.marketplaceSnapshot();
    return (
      snapshot.connectors.find((connector) => connector.entry_id === entryId)
        ?.readiness === "ready"
    );
  }

  private enableReadyConnectorForAllLoupists(entryId: string) {
    for (const loupist of this.state.loupists) {
      const wasDisabled = this.disabledCapabilities.get(loupist.id)?.delete(entryId);
      const enabled =
        this.enabledCapabilities.get(loupist.id) ?? new Set<string>();
      enabled.add(entryId);
      this.enabledCapabilities.set(loupist.id, enabled);
      if (entryId === "openbb.platform" && wasDisabled) this.fxDisplayControl.invalidate();
    }
  }

  knowledgeEntityFigures(request: Contract.EntityFiguresRequest) {
    return knowledgeEntityFigures(request);
  }

  knowledgeWorldStorageHealth(request: Contract.WorldStorageHealthRequest) {
    return knowledge.knowledgeWorldStorageHealth(this.state, request);
  }
  knowledgeWorldCheckpoints(request: Contract.KnowledgeCatalogRequest) {
    return knowledge.knowledgeWorldCheckpoints(this.state, request);
  }
  knowledgeWorldRestore(request: Contract.WorldRestoreRequest) {
    return knowledge.knowledgeWorldRestore(this.state, request);
  }

  knowledgeWorldRereadSources(request: Contract.WorldRereadSourcesRequest) {
    return knowledge.knowledgeWorldRereadSources(this.state, request);
  }
  knowledgeWorldExport(request: Contract.KnowledgeCatalogRequest) {
    return knowledge.knowledgeWorldExport(this.state, request);
  }
}
