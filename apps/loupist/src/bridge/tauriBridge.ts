import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { LoupistBridge, StreamObserver } from "../types";
import type { BridgeCommands } from "../contracts/generated";
import { BRIDGE_EVENTS, type BridgeEventName } from "./events";

/** Rust names the streaming channel argument of every observed command `on_event`. */
const STREAM_CHANNEL_ARGUMENT = "on_event";

const call = <T>(command: string, args?: Record<string, unknown>) => invoke<T>(command, args);

/** Commands whose one argument is `request`, typed from the Rust command (`BridgeCommands`). */
type RequestCommand = { [C in keyof BridgeCommands]: [BridgeCommands[C]["request"]] extends [never] ? never : C }[keyof BridgeCommands];
const request = <T, C extends RequestCommand = RequestCommand>(command: C) =>
  (body: BridgeCommands[C]["request"]) => call<T>(command, { request: body });

/** Follow can still save locally while network-backed price setup is unavailable. */
const priceRequest = <T>(command: "asset_follow" | "asset_follow_name" | "asset_price_check") =>
  (body: BridgeCommands[typeof command]["request"]) => call<T>(command, {
    request: navigator.onLine === false ? { ...body, storedOnly: true } : body,
  });

const stream = <T, E>(command: string, args: Record<string, unknown>, observer: StreamObserver<E>) => {
  const channel = new Channel<E>();
  channel.onmessage = observer;
  return call<T>(command, { ...args, [STREAM_CHANNEL_ARGUMENT]: channel });
};

/**
 * `listen()` attaches the handler only when its promise resolves, and events
 * before that are not replayed. `ready`, when given, runs once the handler is
 * attached (or attaching failed when `retryOnFailure` is not set). Durable
 * streams pass `{ retryOnFailure: true }` so failed attachments retry with
 * bounded backoff and never fire `ready` until confirmed attached.
 */
const subscribe = <T>(
  event: BridgeEventName,
  handler: (payload: T) => void,
  ready?: () => void,
  options?: { retryOnFailure?: boolean; baseRetryMs?: number },
) => {
  let disposed = false;
  let stop: (() => void) | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  const retryOnFailure = Boolean(options?.retryOnFailure);
  const baseRetryMs = options?.baseRetryMs ?? 50;

  const attach = () => {
    if (disposed) return;
    void listen<T>(event, (message) => {
      if (!disposed) handler(message.payload);
    }).then(
      (unlisten) => {
        if (disposed) {
          unlisten();
          return;
        }
        stop = unlisten;
        ready?.();
      },
      () => {
        if (disposed) return;
        if (!retryOnFailure) {
          ready?.();
          return;
        }
        const delay = Math.min(baseRetryMs * (2 ** attempt), 1000);
        attempt += 1;
        retryTimer = setTimeout(attach, delay);
      },
    );
  };

  attach();
  return () => {
    disposed = true;
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    stop?.();
  };
};

const updateBotConnectivity = request<void>("bot_inbox_connectivity");
let tracksBotConnectivity = false;

function trackBotConnectivity() {
  if (tracksBotConnectivity) return;
  tracksBotConnectivity = true;
  const report = () => {
    void Promise.resolve(updateBotConnectivity({ online: navigator.onLine })).catch(() => {});
  };
  // The renderer can leave Home while its accepted submissions are waiting.
  window.addEventListener("online", report);
  window.addEventListener("offline", report);
  report();
}

/**
 * Native bridge. Each method names the registered Rust command
 * (`src-tauri/src/lib.rs`) and passes its request envelope unchanged.
 */
/**
 * Property-typed, so each method's request is checked against the generated
 * Rust request contravariantly (interface methods compare bivariantly).
 */
type StrictBridge = { [K in keyof LoupistBridge]: LoupistBridge[K] };

export const createLoupistBridge = (): LoupistBridge => bridge();

const bridge = (): StrictBridge => ({
  legacyHoldingsStatus: () => call("legacy_holdings_status"),
  legacyHoldingsRetry: () => call("legacy_holdings_retry"),
  legacyHoldingsReveal: () => call("legacy_holdings_reveal"),
  legacyHoldingsSaveCopy: () => call("legacy_holdings_save_copy"),
  legacyHoldingsDismiss: () => call("legacy_holdings_dismiss"),
  onLegacyHoldingsChanged: (handler, onListening) => subscribe(BRIDGE_EVENTS.legacyHoldingsChanged, handler, onListening),
  noticeSettingsGet: () => call("notice_settings_get"),
  noticeAcknowledge: () => call("notice_acknowledge"),
  appMenuUpdate: request("app_menu_update"),
  onMenuAction: (handler) => subscribe(BRIDGE_EVENTS.menuAction, handler),
  exportSave: request("export_save"),
  scriptsList: request("scripts_list"),
  scriptGet: request("script_get"),
  scriptSave: request("script_save"),
  scriptDelete: request("script_delete"),
  scriptTest: request("script_test"),
  pythonStepReplay: request("python_step_replay"),
  pickFile: request("pick_file"),
  providerRuntimeFiles: () => call("provider_runtime_files"),
  providerCheckClient: request("provider_check_client"),
  clipboardReadImage: () => call("clipboard_read_image"),

  customConnectionAddUrl: request("custom_connection_add_url"),
  customConnectionAddJson: request("custom_connection_add_json"),
  customConnectionAddCommand: request("custom_connection_add_command"),
  customConnectionConfirm: request("custom_connection_confirm"),
  customConnectionList: (body = {}) => call("custom_connection_list", { request: body }),
  customConnectionRemove: request("custom_connection_remove"),
  customConnectionSetMemory: request("custom_connection_set_memory"),
  customConnectionSetEnabled: request("custom_connection_set_enabled"),
  customConnectionAuthorize: request("custom_connection_authorize"),
  customConnectionSignIn: request("custom_connection_sign_in"),
  customConnectionSignInCancel: request("custom_connection_sign_in_cancel"),
  customToolApprove: request("custom_tool_approve"),

  configRead: request("config_read"),
  configUpdate: request("config_update"),
  configReveal: request("config_reveal"),
  runLogsReveal: request("run_logs_reveal"),
  runLogsLastError: request("run_logs_last_error"),

  botOfferAccept: request("bot_offer_accept"),
  botAskAnswer: request("bot_ask_answer"),
  loginItemSet: request("login_item_set"),
  loginItemHintDismiss: () => call("login_item_hint_dismiss"),
  loginItemOpenSettings: () => call("login_item_open_settings"),
  briefingResidentSettingsGet: () => call("briefing_resident_settings_get"),
  briefingResidentSettingsSet: request("briefing_resident_settings_set"),
  inboxList: request("inbox_list"),
  inboxRunGet: request("inbox_run_get"),
  inboxMarkRead: request("inbox_mark_read"),
  inboxUnreadCounts: () => call("inbox_unread_counts"),
  onInboxChanged: (handler) => subscribe(BRIDGE_EVENTS.inboxChanged, handler),
  onInboxOpen: (handler) => subscribe(BRIDGE_EVENTS.inboxOpen, handler),
  attentionList: () => call("attention_list"),
  onAttentionChanged: (handler, ready) => subscribe(BRIDGE_EVENTS.attentionChanged, handler, ready, { retryOnFailure: true }),
  attentionItemDismiss: request("attention_item_dismiss"),
  attentionNotify: request("attention_notify"),
  scheduledTaskFromPreset: request("scheduled_task_from_preset"),
  scheduledTriggerGet: request("scheduled_trigger_get"),
  scheduledTriggerApprove: request("scheduled_trigger_approve"),
  scheduledTriggerRevert: request("scheduled_trigger_revert"),
  scheduledTriggerTest: request("scheduled_trigger_test"),
  scheduledTriggerEvaluations: request("scheduled_trigger_evaluations"),
  scheduledTaskSetDelivery: request("scheduled_task_set_delivery"),
  learningProgramUpdate: request("learning_program_update"),
  learningProgramUndoAll: request("learning_program_undo_all"),
  notificationPermissionSettingsOpen: () => call("notification_permission_settings_open"),
  notificationBotFocusSet: request("notification_bot_focus_set"),
  notificationTemplatesSet: request("notification_templates_set"),
  scheduledTaskRunNow: request("scheduled_task_run_now"),
  scheduledTasksList: request("scheduled_tasks_list"),
  scheduledTaskSetStatus: request("scheduled_task_set_status"),
  scheduledTaskDelete: request("scheduled_task_delete"),
  scheduledTaskRuns: request("scheduled_task_runs"),
  scheduledTaskGet: request("scheduled_task_get"),
  scheduledTaskConfirm: request("scheduled_task_confirm"),
  scheduledProposalSetDeclined: request("scheduled_proposal_set_declined"),
  scheduledProposalVisitStart: request("scheduled_proposal_visit_start"),
  scheduledProposalVisitEnd: request("scheduled_proposal_visit_end"),
  scheduledTaskDiscard: request("scheduled_task_discard"),
  scheduledTasksActivity: request("scheduled_tasks_activity"),
  scheduledTaskWatch: (body, observer) => stream("scheduled_task_watch", { request: body }, observer),

  modelCatalogGet: () => call("model_catalog_get"),
  onModelCatalogChanged: (handler, onListening) => subscribe(BRIDGE_EVENTS.modelCatalogChanged, handler, onListening),
  modelVisibilityUpdate: request("model_visibility_update"),
  setProviderModelsVisibility: request("set_provider_models_visibility"),
  providerModels: (provider) => call("provider_models", { request: { provider } }),
  providerQuotaRead: (provider) => call("provider_quota_read", { request: { provider } }),
  providerConfigure: request("provider_configure"),
  providerConnect: (provider, observer, attemptId) => stream("provider_connect", { request: { provider }, attempt_id: attemptId }, observer),
  providerConnectCancel: attemptId => call("provider_connect_cancel", { attempt_id: attemptId }),
  providerConnectOpenBrowser: attemptId => call("provider_connect_open_browser", { attempt_id: attemptId }),
  providerConnectSubmitCode: (request, attemptId) => call("provider_connect_submit_code", { request, attempt_id: attemptId }),
  providerLocalDiscover: () => call("provider_local_discover"),
  providerCustomTest: request("provider_custom_test"),
  providerOpenConsole: request("provider_open_console"),
  providerOpenUsage: request("provider_open_usage"),
  usageSummary: request("usage_summary"),
  botMemoryList: request("bot_memory_list"),
  botMemoryForget: request("bot_memory_forget"),
  botMemoryUpdate: request("bot_memory_update"),
  providerPresetSave: request("provider_preset_save"),
  providerDisconnect: (provider) => call("provider_disconnect", { request: { provider } }),
  providerCustomSave: request("provider_custom_save"),
  providerCustomRemove: (provider) => call("provider_custom_remove", { request: { provider } }),
  modelNoticeAck: request("model_notice_ack"),
  onProviderStatus: (handler, ready) => subscribe(BRIDGE_EVENTS.providerStatus, handler, ready, { retryOnFailure: true }),

  marketplaceSnapshot: () => call("marketplace_snapshot"),
  loupistCapabilityList: (loupist_id) => call("loupist_capability_list", { loupist_id }),
  loupistCapabilityEnable: request("loupist_capability_enable"),
  loupistCapabilityDisable: request("loupist_capability_disable"),
  marketplaceConnectorConfigure: request("marketplace_connector_configure"),
  marketplaceCredentialSave: request("marketplace_credential_save"),
  marketplaceCredentialVerify: request("marketplace_credential_verify"),
  marketplaceCredentialDelete: request("marketplace_credential_delete"),
  marketplaceCredentialUnlock: (body: BridgeCommands["marketplace_credential_unlock"]["request"], presence_only) =>
    call("marketplace_credential_unlock", { request: body, presence_only }),
  marketplaceCredentialsAllowAccess: (request, observer) => stream("marketplace_credentials_allow_access", { request }, observer),
  marketplaceCredentialsCancelAccess: request("marketplace_credentials_cancel_access"),
  agentSkillCatalog: (loupist_id) => call("agent_skill_catalog", { loupist_id }),
  skillsList: request("skills_list"),
  skillsRead: request("skills_read"),
  skillsCreate: request("skills_create"),
  skillsSave: request("skills_save"),
  skillsDelete: request("skills_delete"),
  skillsImport: request("skills_import"),
  skillsReveal: request("skills_reveal"),

  openExternalUrl: (url) => call("open_external_url", { url }),
  siteFavicon: (url) => call("site_favicon", { url }),
  browserTabOpen: (body, observer) => stream("browser_tab_open", { request: body }, observer),
  browserTabNavigate: (tab_id, url) => call("browser_tab_navigate", { request: { tab_id, url } }),
  browserTabHistory: (tab_id, direction) => call("browser_tab_history", { request: { tab_id, direction } }),
  browserTabReload: (tab_id) => call("browser_tab_reload", { request: { tab_id } }),
  browserTabSetBounds: request("browser_tab_set_bounds"),
  browserTabClose: (tab_id) => call("browser_tab_close", { request: { tab_id } }),
  browserTabsReset: () => call("browser_tabs_reset"),

  updateStatus: () => call("update_status"),
  updateCheck: () => call("update_check"),
  updateInstall: request("update_install"),

  loupistList: () => call("loupist_list"),
  loupistSelect: (loupist_id) => call("loupist_select", { loupist_id }),
  loupistProfileUpdate: request("loupist_profile_update"),
  loupistImport: request("loupist_import"),
  loupistCreate: request("loupist_create"),
  loupistDelete: request("loupist_delete"),
  loupistChooseFolder: () => call("loupist_choose_folder"),
  loupistReconnect: request("loupist_reconnect"),
  workspaceList: request("workspace_list"),
  workspaceRead: request("workspace_read"),
  workspaceWorkbookRead: (request, observer) => stream("workspace_workbook_read", { request }, observer),
  workspaceDocumentHandler: request("workspace_document_handler"),
  workspaceDocumentOpen: request("workspace_document_open"),
  workspaceReveal: request("workspace_reveal"),
  chatDraftFilesRead: request("chat_draft_files_read"),
  chatDraftFilesWrite: (request, files) => call("chat_draft_files_write", { request, files }),
  chatDraftRead: request("chat_draft_read"),
  chatDraftWrite: (request, draft) => call("chat_draft_write", { request, draft }),
  workspaceUiRead: () => call("workspace_ui_read"),
  chatComposerModelRead: request("chat_composer_model_read"),
  chatComposerModelWrite: request("chat_composer_model_write"),
  workspaceUiWrite: (state) => call("workspace_ui_write", { request: { state } }),

  chatCreate: request("chat_create"),
  chatRename: request("chat_rename"),
  chatMemorySetAside: request("chat_memory_set_aside"),
  chatBranch: request("chat_branch"),
  chatVersionSwitch: request("chat_version_switch"),
  chatApprovalDecide: request("chat_approval_decide"),
  chatQuestionAnswer: request("chat_question_answer"),
  chatDelete: request("chat_delete"),
  chatFeedbackSet: request("chat_feedback_set"),
  chatActivityRead: request("chat_activity_read"),
  chatAttachmentRead: (loupist_id, thread_id, message_id, attachment_id) =>
    call("chat_attachment_read", { request: { loupist_id, thread_id, message_id, attachment_id } }),
  chatArtifactList: (loupist_id, thread_id) => call("chat_artifact_list", { request: { loupist_id, thread_id } }),
  loupistArtifactList: request("loupist_artifact_list"),
  chatArtifactRead: (loupist_id, thread_id, artifact_id, revision_id) =>
    call("chat_artifact_read", { request: { loupist_id, thread_id, artifact_id, revision_id } }),
  chatArtifactVersions: (loupist_id, thread_id, artifact_id) =>
    call("artifact_versions", { request: { loupist_id, thread_id, artifact_id } }),
  chatArtifactRestore: (request) => call("artifact_restore", { request }),
  botSubmit: async (body) => {
    trackBotConnectivity();
    if (navigator.onLine === false) await updateBotConnectivity({ online: false });
    return request<Awaited<ReturnType<LoupistBridge["botSubmit"]>>>("bot_submit")(body);
  },
  botInboxSnapshot: request("bot_inbox_snapshot"),
  botInboxEdit: request("bot_inbox_edit"),
  botInboxWithdraw: request("bot_inbox_withdraw"),
  botInboxResume: request("bot_inbox_resume"),
  botInboxConnectivity: updateBotConnectivity,
  onBotInboxChanged: (handler, onListening) => {
    trackBotConnectivity();
    return subscribe(BRIDGE_EVENTS.botInboxChanged, handler, onListening, { retryOnFailure: true });
  },
  chatSend: (body, observer) => stream("chat_send", { request: body }, observer),
  chatDeepResearchContinue: (body, observer) => stream("chat_deep_research_continue", { request: body }, observer),
  worldDefaultsGet: () => call("world_defaults_get"),
  worldDefaultsSet: request("world_defaults_set"),
  chatWatch: (body, observer) => stream("chat_watch", { request: body }, observer),
  chatUnwatch: request("chat_unwatch"),
  chatSteer: request("chat_steer"),
  chatRetryLast: request("chat_retry_last"),
  researchHandoffStart: request("research_handoff_start"),
  knowledgeConnectionDismiss: request("knowledge_connection_dismiss"),
  chatAbort: (run_id) => call("chat_abort", { run_id }),
  chatSaves: request("chat_saves"),
  chatSaveRetry: request("chat_save_retry"),
  chatSaveDiscard: request("chat_save_discard"),
  onChatSaveChanged: (handler, ready) => subscribe(BRIDGE_EVENTS.chatSaveChanged, handler, ready, { retryOnFailure: true }),
  runActivityList: () => call("run_activity_list"),

  knowledgeCatalog: request("knowledge_catalog"),
  knowledgeWorldClaimCorrect: request("knowledge_world_claim_correct"),
  knowledgeWorldEntityCorrect: request("knowledge_world_entity_correct"),
  knowledgeWorldQuery: request("knowledge_world_query"),
  knowledgeWorldChanges: request("knowledge_world_changes"),
  knowledgeWorldClaimHistory: request("knowledge_world_claim_history"),
  knowledgeMap: request("knowledge_map"),
  knowledgeGrowthEvents: request("knowledge_growth_events"),
  knowledgeSourceSelectionResolve: request("knowledge_source_selection_resolve"),
  knowledgeSourceRead: request("knowledge_source_read"),
  knowledgeSourceExport: request("knowledge_source_export"),
  knowledgeSourceRetain: request("knowledge_source_retain"),
  knowledgeResearchSearch: request("knowledge_research_search"),
  knowledgeWorkingNotes: request("knowledge_working_notes"),
  knowledgeWorkingNoteRead: request("knowledge_working_note_read"),
  knowledgeLensRead: request("knowledge_lens_read"),
  knowledgeLensPagesForNode: request("knowledge_lens_pages_for_node"),
  memorySectionForget: request("memory_section_forget"),
  memoryOpUndo: request("memory_op_undo"),
  memoryMessageUndo: request("memory_message_undo"),
  memoryLearned: request("memory_learned"),
  knowledgeLensArchive: request("knowledge_lens_archive"),
  knowledgeMemoryUsage: request("knowledge_memory_usage"),
  knowledgeMemoryControls: request("knowledge_memory_controls"),
  knowledgeLensPause: request("knowledge_lens_pause"),
  knowledgeMemoryResetPreview: request("knowledge_memory_reset_preview"),
  knowledgeMemoryReset: request("knowledge_memory_reset"),
  knowledgeLensSearch: request("knowledge_lens_search"),
  knowledgeJournalRead: request("knowledge_journal_read"),
  knowledgeJournalSourceRead: request("knowledge_journal_source_read"),
  knowledgeGraphJob: request("knowledge_graph_job"),
  knowledgeFollowedStatus: request("knowledge_followed_status"),
  knowledgeGraphRecover: request("knowledge_graph_recover"),
  knowledgeGraphPause: request("knowledge_graph_pause"),
  knowledgeGraphRetrySource: request("knowledge_graph_retry_source"),
  knowledgeGraphRetrySources: request("knowledge_graph_retry_sources"),
  knowledgeGraphSettingsGet: request("knowledge_graph_settings_get"),
  knowledgeGraphSettingsSet: request("knowledge_graph_settings_set"),
  worldKeepAwakeGet: () => call("world_keep_awake_get"),
  worldKeepAwakeSet: request("world_keep_awake_set"),
  learningReviewList: request("learning_review_list"),
  memoryLearningSettingsGet: request("memory_learning_settings_get"),
  knowledgeLearningState: request("knowledge_learning_state"),
  knowledgeLearningPublication: request("knowledge_learning_publication"),
  memoryLearningSettingsSet: request("memory_learning_settings_set"),
  onLearningReviewFinished: (handler) => subscribe(BRIDGE_EVENTS.learningReviewFinished, handler),
  worldSchemaGet: request("world_schema_get"),
  worldSchemaUndo: request("world_schema_undo"),
  worldSchemaRemove: request("world_schema_remove"),
  onWorldSchemaChanged: (handler) => subscribe(BRIDGE_EVENTS.worldSchemaChanged, handler),
  principleList: request("principle_list"),
  principleCreate: request("principle_create"),
  principleUpdate: request("principle_update"),
  principleArchive: request("principle_archive"),
  journalList: request("journal_list"),
  journalCreate: request("journal_create"),
  journalUpdate: request("journal_update"),
  journalArchive: request("journal_archive"),

  assetsList: request("assets_list"),
  assetLookup: request("asset_lookup"),
  assetFollowName: priceRequest("asset_follow_name"),
  assetFollow: priceRequest("asset_follow"),
  assetUnfollow: request("asset_unfollow"),
  assetUnfollowWithTrackDaily: request("asset_unfollow_with_track_daily"),
  assetPageGet: request("asset_page_get"),
  assetPriceCheck: priceRequest("asset_price_check"),
  assetPriceSeries: request("asset_price_series"),
  watchlistQuotes: request("watchlist_quotes"),
  assetPageSeen: request("asset_page_seen"),
  assetEntitySet: request("asset_entity_set"),
  assetVerdictUndo: request("asset_verdict_undo"),
  onAssetsChanged: (handler) => subscribe(BRIDGE_EVENTS.assetsChanged, handler),
  // Rust recomputes allowed licenses from the current sections and exclusions.
  shareSummary: request("share_summary"),
  shareExport: request("share_export"),
  shareCopyText: request("share_copy_text"),
  shareReveal: request("share_reveal"),
  sharePublish: (body, observer) => stream("share_publish", { request: body }, observer),
  githubAccount: () => call("github_account"),
  githubSignIn: (observer) => stream("github_sign_in", {}, observer),
  githubSignInOpen: () => call("github_sign_in_open"),
  githubSignInCancel: () => call("github_sign_in_cancel"),
  githubSignOut: () => call("github_sign_out"),
  packOpen: request("pack_open"),
  packAdd: (body, observer) => stream("pack_add", { request: body }, observer),
  packList: request("pack_list"),
  packSuggestions: request("pack_suggestions"),
  packItemRead: request("pack_item_read"),
  packDecide: request("pack_decide"),
  packRemove: request("pack_remove"),
  packReport: request("pack_report"),
  packOrigin: request("pack_origin"),
  packCheckUpdate: request("pack_check_update"),
  packChooseNewer: request("pack_choose_newer"),
  packApplyUpdate: request("pack_apply_update"),
  galleryIndex: request("gallery_index"),
  galleryImage: request("gallery_image"),
  galleryListingStatus: request("gallery_listing_status"),
  // Explicit acceptance and the displayed terms URL pass through unchanged.
  galleryListingRequest: request("gallery_listing_request"),
  deepLinkPending: () => call("deep_link_pending"),
  deepLinkDismiss: () => call("deep_link_dismiss"),
  onDeepLinkImport: (handler) => subscribe(BRIDGE_EVENTS.deepLinkImport, handler),

  fxDisplay: request("fx_display"),
  onFxChanged: (handler, onListening) => subscribe(BRIDGE_EVENTS.fxChanged, handler, onListening),
  lensSectionEdit: request("lens_section_edit"),
  knowledgeEntityFigures: request("knowledge_entity_figures"),
  knowledgeWorldStorageHealth: request("knowledge_world_storage_health"),
  knowledgeWorldCheckpoints: request("knowledge_world_checkpoints"),
  knowledgeWorldRestore: request("knowledge_world_restore"),
  knowledgeWorldRereadSources: request("knowledge_world_reread_sources"),
  knowledgeWorldExport: request("knowledge_world_export"),
});
