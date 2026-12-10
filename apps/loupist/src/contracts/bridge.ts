import type { AppMenuContext, BotFocusRequest, BotMemoryForgetRequest, BotMemoryForgetResponse, BotMemoryListEntry, BotMemoryListRequest, BotMemoryUpdateRequest, DeliveryRequest, MessageUndo, OpenRouterQuota, PermissionProgress, PresetCommand, ProposalDeclineRequest, ProposalVisitRequest, ResidentRequest, RunNowRequest, TemplatesRequest, UsageSummary, UsageSummaryRequest } from "./generated";
import type { LegacyHoldingsStatus } from "./legacyHoldings";
import type { NoticeSettings } from "../bridge/notice";
import type { AttentionDismissRequest, AttentionGuard, AttentionSnapshot, AttentionNotifyRequest } from "./attention";
import type { AssetBridge } from "./assets";
import type { JournalListRequest, JournalCreateRequest, JournalUpdateRequest, JournalArchiveRequest } from "./knowledge";
import type { InboxRequest, InboxPage, InboxUnreadCount, InboxChangedEvent, InboxOpenEvent, BriefingResidentSettings } from "./scheduled";
import type { Principle, PrincipleListRequest, PrincipleCreateRequest, PrincipleUpdateRequest, PrincipleArchiveRequest } from "./knowledge";
import type { CustomConnectionsBridge } from "./customConnections";
import type { SharingBridge } from "./sharing";
import type { SkillCatalog, SkillDocument, SkillReadRequest, SkillCreateRequest, SkillSaveRequest, SkillDeleteRequest, SkillImportRequest } from "./skills";
import type { DraftAttachment, StoredChatDraft, WorkspacePathRequest, WorkspaceDirectory, WorkspaceFile, WorkspaceDocumentRequest, WorkspaceDocumentHandler, WorkspaceDocumentOpen, WorkbookRequest, WorkbookProgress, WorkbookRead, ChatActivityRequest, ChatActivityDetail, WorkspaceUiState } from "./workspace";
import type { ScheduledRun, ScheduledTask, ScheduledTaskIdentity, ScheduledTaskListItem, ScheduledRunIdentity, ScheduledTaskWatch } from "./scheduled";
import type {
  LoupistCapabilityBinding,
  MarketplaceCredentialStatus,
  MarketplaceSnapshot,
} from "../marketplace/types";
import type {
  BrowserHistoryDirection,
  BrowserTabBoundsRequest,
  BrowserTabEvent,
  BrowserTabOpenRequest,
  BrowserTabState,
} from "./browser";
import type {
  BotInboxChanged,
  BotInboxConnectivityRequest,
  BotInboxEditRequest,
  BotInboxEntryRequest,
  BotInboxItem,
  BotInboxRequest,
  BotInboxSubmitRequest,
  ChatArtifact,
  ChatArtifactView,
  ChatArtifactVersion,
  ChatArtifactRestoreRequest,
  LoupistArtifactItem,
  ChatControlReceipt,
  ChatControlRequest,
  ChatCreateRequest,
  ChatDeleteRequest,
  ChatRenameRequest,
  ChatFeedbackRequest,
  ChatFeedback,
  ChatRetryRequest,
  ChatDeepResearchContinueRequest,
  ChatSendRequest,
  ChatStreamEvent,
  ChatThread,
  ChatWatchRequest,
  ChatWatchSnapshot,
  ChatSaveState,
  ChatSaveRequest,
  ChatSaveChangedEvent,
  LoupistWorkspace,
  ResearchHandoffReceipt,
  ResearchHandoffRequest,
} from "./chat";
import type {
  AgentSkillSummary,
  LoupistCapabilityRequest,
  LoupistCreateRequest,
  LoupistImportRequest,
  LoupistReconnectRequest,
  LoupistDeleteRequest,
  LoupistSummary,
  LoupistProfileUpdateRequest,
  MarketplaceCredentialRequest,
  MarketplaceCredentialSaveRequest,
  MarketplaceConnectorConfigureRequest,
} from "./loupist";
import type {
  JournalRecord,
  JournalSourceRead,
  GraphJobView,
  SourcesRetried,
  GraphProcessingSettings,
  GraphProcessingView,
  KeepAwakeStatus,
  WorldKeepAwakeRequest,
  KnowledgeCatalog,
  KnowledgePin,
  KnowledgeCatalogRequest,
  KnowledgeJournalReadRequest,
  KnowledgeJournalSourceReadRequest,
  KnowledgeLensReadRequest,
  KnowledgeResearchPage,
  KnowledgeResearchSearchRequest,
  WorkingNote, WorkingNoteReadRequest, WorkingNotesRequest, WorkingNotesPage,
  KnowledgeSourceReadRequest,
  KnowledgeSourceSelectionRequest,
  KnowledgeSourceRetainRequest,
  RetainedSource,
  SourceDetail,
  WorldGraphQuery,
  WorldGraphView,
} from "./knowledge";
import type {
  ModelCatalog,
  ModelVisibilityUpdateRequest,
  ProviderModelsVisibilityRequest,
  ProviderConfigureRequest,
  CustomProviderRequest,
  ProviderConnectionEvent,
  LocalDiscovery,
  ProviderCustomTestRequest,
  ProviderCustomTestResult,
  ProviderPresetRequest,
  ProviderStatusEvent,
} from "./model";
import type {
  RunActivity,
  StreamObserver,
  UpdateInstallRequest,
  UpdateInstallResult,
  UpdateState,
} from "./runtime";

import type { ConfigScope, ConfigSnapshot, ConfigUpdateRequest, FxChanged, FxDisplay, FxDisplayRequest } from "./config";

type ScriptCommand<C extends keyof import("./generated").BridgeCommands> =
  (request: import("./generated").BridgeCommands[C]["request"]) =>
    Promise<import("./generated").BridgeCommands[C]["response"]>;

export interface LoupistBridge extends CustomConnectionsBridge, AssetBridge, SharingBridge {
  legacyHoldingsStatus(): Promise<LegacyHoldingsStatus>;
  legacyHoldingsRetry(): Promise<LegacyHoldingsStatus>;
  legacyHoldingsReveal(): Promise<void>;
  legacyHoldingsSaveCopy(): Promise<boolean>;
  legacyHoldingsDismiss(): Promise<LegacyHoldingsStatus>;
  /** `onListening` runs once change events can arrive (or the listener failed to attach); read the status after it. */
  onLegacyHoldingsChanged(handler: (status: LegacyHoldingsStatus) => void, onListening?: () => void): () => void;
  noticeSettingsGet(): Promise<NoticeSettings>;
  noticeAcknowledge(): Promise<NoticeSettings>;
  learningReviewList(request: import("./knowledge").LearningReviewQuery): Promise<import("./knowledge").LearningReview[]>;
  memoryLearningSettingsGet(request: { loupistId: string }): Promise<import("./knowledge").MemoryLearningSettings>;
  knowledgeLearningPublication?: ScriptCommand<"knowledge_learning_publication">;
  knowledgeLearningState(request: { loupistId: string }): Promise<import("./knowledge").LearningState>;
  memoryLearningSettingsSet(request: { loupistId: string; learnMethods: boolean }): Promise<import("./knowledge").MemoryLearningSettings>;
  onLearningReviewFinished(handler: (event: import("./knowledge").LearningReviewFinishedEvent) => void): () => void;
  worldSchemaGet(request: { loupistId: string }): Promise<import("./knowledge").WorldSchemaView>;
  worldSchemaUndo(request: { loupistId: string; changeId: string }): Promise<import("./knowledge").WorldSchemaView>;
  worldSchemaRemove(request: { loupistId: string; kind: import("./knowledge").SchemaRemovalKind; name: string }): Promise<import("./knowledge").WorldSchemaView>;
  onWorldSchemaChanged(handler: (event: import("./generated").WorldSchemaChangedEvent) => void): () => void;
  principleList(request: PrincipleListRequest): Promise<Principle[]>;
  principleCreate(request: PrincipleCreateRequest): Promise<Principle>;
  principleUpdate(request: PrincipleUpdateRequest): Promise<Principle>;
  principleArchive(request: PrincipleArchiveRequest): Promise<Principle>;
  /** Saves prepared bytes through the native save dialog; Rust checks the size and that the extension matches the kind. */
  /** `title` is the Save dialog's title in the interface language (`exportTitle`). */
  exportSave(request: { suggestedName: string; bytes: number[]; kind: "png" | "mp4" | "webm" | "md" | "csv" | "py"; title: string }): Promise<string | null>;
  scriptsList: ScriptCommand<"scripts_list">;
  scriptGet: ScriptCommand<"script_get">;
  scriptSave: ScriptCommand<"script_save">;
  scriptDelete: ScriptCommand<"script_delete">;
  scriptTest: ScriptCommand<"script_test">;
  pythonStepReplay: ScriptCommand<"python_step_replay">;
  pickFile(request: { title: string; filters: { name: string; extensions: string[] }[] }): Promise<string | null>;
  providerRuntimeFiles(): Promise<string[]>;
  providerCheckClient(request: import("./generated").ClientCheckRequest): Promise<import("./generated").ClientCheck>;
  clipboardReadImage(): Promise<import("./generated").ClipboardImage>;
  appMenuUpdate(request: AppMenuContext): Promise<void>;
  onMenuAction(handler: (action: string) => void): () => void;

  skillsList(request: { scope: ConfigScope }): Promise<SkillCatalog>;
  skillsRead(request: SkillReadRequest): Promise<SkillDocument>;
  skillsCreate(request: SkillCreateRequest): Promise<SkillCatalog>;
  skillsSave(request: SkillSaveRequest): Promise<SkillCatalog>;
  skillsDelete(request: SkillDeleteRequest): Promise<SkillCatalog>;
  skillsImport(request: SkillImportRequest): Promise<SkillCatalog | null>;
  skillsReveal(request: SkillReadRequest): Promise<void>;
  fxDisplay(request: FxDisplayRequest): Promise<FxDisplay>;
  /** `onListening` runs once the listener is attached (or attaching failed), so a read after it cannot miss a hint. */
  onFxChanged(handler: (event: FxChanged) => void, onListening?: () => void): () => void;
  configRead(request: { scope: ConfigScope }): Promise<ConfigSnapshot>;
  configUpdate(request: ConfigUpdateRequest): Promise<ConfigSnapshot>;
  configReveal(request: { scope: ConfigScope }): Promise<void>;
  runLogsReveal(request: { loupist_id: string | null }): Promise<void>;
  runLogsLastError(request: { loupist_id: string | null }): Promise<string | null>;
  botOfferAccept(request: Partial<AttentionGuard> & { loupistId: string; offerId: string }): Promise<ScheduledTask>;
  botAskAnswer(request: Partial<AttentionGuard> & { loupistId: string; askId: string; choice: number }): Promise<void>;
  loginItemSet(request: { enabled: boolean }): Promise<BriefingResidentSettings>;
  loginItemHintDismiss(): Promise<BriefingResidentSettings>;
  loginItemOpenSettings(): Promise<void>;
  briefingResidentSettingsGet(): Promise<BriefingResidentSettings>;
  briefingResidentSettingsSet(request: ResidentRequest): Promise<BriefingResidentSettings>;
  inboxList(request: InboxRequest): Promise<InboxPage>;
  inboxRunGet?: ScriptCommand<"inbox_run_get">;
  inboxMarkRead(request: { loupistId: string; runIds: string[] }): Promise<void>;
  inboxUnreadCounts(): Promise<InboxUnreadCount[]>;
  onInboxChanged(handler: (event: InboxChangedEvent) => void): () => void;
  onInboxOpen(handler: (event: InboxOpenEvent) => void): () => void;
  /** Full revisioned projection shared across attention surfaces in this window. */
  attentionList(): Promise<AttentionSnapshot>;
  onAttentionChanged(handler: (snapshot: AttentionSnapshot) => void, ready: () => void): () => void;
  attentionItemDismiss(request: AttentionDismissRequest): Promise<AttentionSnapshot>;
  /** An OS notification for a chat the user is not watching; false when not sent. */
  attentionNotify(request: AttentionNotifyRequest): Promise<boolean>;
  scheduledTaskFromPreset(request: PresetCommand): Promise<ScheduledTask>;
  scheduledTriggerGet(request: import("./generated").TriggerGetRequest): Promise<import("./generated").TriggerView>;
  scheduledTriggerApprove(request: import("./generated").TriggerReviewRequest): Promise<ScheduledTask>;
  scheduledTriggerRevert(request: import("./generated").TriggerRevertRequest): Promise<ScheduledTask>;
  scheduledTriggerTest(request: import("./generated").TriggerReviewRequest): Promise<import("./generated").TriggerEvaluation>;
  scheduledTriggerEvaluations(request: ScheduledTaskIdentity): Promise<import("./generated").TriggerEvaluation[]>;
  scheduledTaskSetDelivery(request: DeliveryRequest): Promise<ScheduledTask>;
  /** The user's own edit of a learning program. A refused field is `invalid_request` with `ProgramFieldRefusal`; a stale revision is `stale_revision`. */
  learningProgramUpdate(request: import("./scheduled").LearningProgramUpdateRequest): Promise<ScheduledTask>;
  /** Undoes every run of a learning program in one transaction; `preview` counts and changes nothing. */
  learningProgramUndoAll(request: import("./scheduled").LearningProgramUndoAllRequest): Promise<import("./scheduled").ProgramUndo>;
  notificationPermissionSettingsOpen(): Promise<void>;
  notificationBotFocusSet(request: BotFocusRequest): Promise<void>;
  notificationTemplatesSet(request: TemplatesRequest): Promise<void>;
  scheduledTaskRunNow(request: RunNowRequest): Promise<ScheduledRun>;
  /** Every scheduled task of the Loupist with its latest run, for the Schedule tab. */
  scheduledTasksList(request: { loupist_id: string }): Promise<ScheduledTaskListItem[]>;
  /** Pause or resume; the revision guards against a concurrent edit. */
  scheduledTaskSetStatus(request: ScheduledTaskIdentity & Partial<AttentionGuard> & { expected_revision: number; status: "active" | "paused" }): Promise<ScheduledTask>;
  /** Deletes a scheduled task and its run history. */
  scheduledTaskDelete(request: ScheduledTaskIdentity & { expected_revision: number }): Promise<void>;
  /** The task's run history, newest first. */
  scheduledTaskRuns(request: ScheduledTaskIdentity): Promise<ScheduledRun[]>;
  /** The current task behind a Chat card, or null once it is gone. */
  scheduledTaskGet(request: ScheduledTaskIdentity): Promise<ScheduledTask | null>;
  /** The user's one-tap OK for a task the Loupist proposed in conversation. */
  scheduledTaskConfirm(request: ScheduledTaskIdentity & Partial<AttentionGuard> & { expected_revision: number }): Promise<ScheduledTask>;
  /** Declines a proposed task that was never confirmed. */
  scheduledProposalSetDeclined(request: ProposalDeclineRequest): Promise<void>;
  scheduledProposalVisitStart(request: ProposalVisitRequest): Promise<void>;
  scheduledProposalVisitEnd(request: ProposalVisitRequest): Promise<void>;
  scheduledTaskDiscard(request: ScheduledTaskIdentity): Promise<void>;
  scheduledTasksActivity(request: { loupist_id: string }): Promise<ScheduledRun[]>;
  scheduledTaskWatch(request: ScheduledRunIdentity, observer: StreamObserver<ChatStreamEvent>): Promise<ScheduledTaskWatch | null>;

  modelCatalogGet(): Promise<ModelCatalog>;
  /** Read the catalog once the invalidation listener is attached. */
  onModelCatalogChanged?(handler: () => void, onListening: () => void): () => void;
  modelVisibilityUpdate(
    request: ModelVisibilityUpdateRequest,
  ): Promise<ModelCatalog>;
  setProviderModelsVisibility(
    request: ProviderModelsVisibilityRequest,
  ): Promise<ModelCatalog>;
  providerModels(provider: string): Promise<ModelCatalog>;
  /** OpenRouter credit, or null. Other providers and a failed read are null. */
  providerQuotaRead(provider: string): Promise<OpenRouterQuota | null>;
  providerConfigure(request: ProviderConfigureRequest): Promise<ModelCatalog>;
  providerConnect(
    provider: string,
    observer: StreamObserver<ProviderConnectionEvent>,
    attemptId?: string,
  ): Promise<ModelCatalog>;
  providerConnectCancel(attemptId?: string): Promise<void>;
  providerConnectOpenBrowser(attemptId?: string): Promise<void>;
  /**
   * Answers the active sign-in's paste prompt with the address the browser
   * shows after signing in. Rust accepts only that provider's exact loopback
   * callback; anything else rejects with code `paste_invalid` and nothing is
   * forwarded.
   */
  providerConnectSubmitCode(request: { value: string }, attemptId?: string): Promise<void>;
  /** Loopback-only probes for Ollama, LM Studio and llama.cpp (600 ms each). */
  providerLocalDiscover(): Promise<LocalDiscovery>;
  /** One bounded `models` call against a custom endpoint; a key is used for this call only. */
  providerCustomTest(request: ProviderCustomTestRequest): Promise<ProviderCustomTestResult>;
  /** Rust opens the provider's fixed key page; the renderer never sends a URL. */
  providerOpenConsole(request: { provider: string }): Promise<void>;
  /** Rust opens the provider's fixed usage page (ChatGPT plan). */
  providerOpenUsage(request: { provider: string }): Promise<void>;
  usageSummary(request: UsageSummaryRequest): Promise<UsageSummary>;
  /** Entries the Bot keeps on the shown path. */
  botMemoryList(request: BotMemoryListRequest): Promise<BotMemoryListEntry[]>;
  /** Forgets one entry on every path, without a model call. `principles` are Lens principles whose statement folds to the forgotten text; Forget does not delete them. */
  botMemoryForget(request: BotMemoryForgetRequest): Promise<BotMemoryForgetResponse>;
  /** Replaces one entry's text and keeps its kind, without a model call. */
  botMemoryUpdate(request: BotMemoryUpdateRequest): Promise<BotMemoryListEntry[]>;
  /** Saves a preset endpoint (Upstage Solar); rejects with code `key_rejected` when the key is refused. */
  providerPresetSave(request: ProviderPresetRequest): Promise<ModelCatalog>;
  providerDisconnect(provider: string): Promise<ModelCatalog>;
  providerCustomSave(request: CustomProviderRequest): Promise<ModelCatalog>;
  providerCustomRemove(provider: string): Promise<ModelCatalog>;
  /** Clears the pending "Now using …" line once it was shown (on send or ×). */
  modelNoticeAck(request: { id: string }): Promise<ModelCatalog>;
  /** Rust emits `provider-status` on every state or notice change. */
  onProviderStatus(handler: (event: ProviderStatusEvent) => void, ready?: () => void): () => void;
  marketplaceSnapshot(): Promise<MarketplaceSnapshot>;
  loupistCapabilityList(loupist_id: string): Promise<LoupistCapabilityBinding[]>;
  agentSkillCatalog(loupist_id: string): Promise<AgentSkillSummary[]>;
  loupistCapabilityEnable(
    request: LoupistCapabilityRequest,
  ): Promise<LoupistCapabilityBinding>;
  marketplaceConnectorConfigure(
    request: MarketplaceConnectorConfigureRequest,
  ): Promise<void>;
  loupistCapabilityDisable(
    request: LoupistCapabilityRequest,
  ): Promise<LoupistCapabilityBinding>;
  marketplaceCredentialSave(
    request: MarketplaceCredentialSaveRequest,
  ): Promise<MarketplaceCredentialStatus[]>;
  marketplaceCredentialVerify(
    request: MarketplaceCredentialRequest,
  ): Promise<MarketplaceCredentialStatus[]>;
  marketplaceCredentialDelete(
    request: MarketplaceCredentialRequest,
  ): Promise<MarketplaceCredentialStatus[]>;
  /** Retry the presence check, or explicitly check a saved key. */
  marketplaceCredentialUnlock(
    request: MarketplaceCredentialRequest,
    presenceOnly?: boolean,
  ): Promise<MarketplaceCredentialStatus[]>;
  marketplaceCredentialsAllowAccess(request: string, observer: StreamObserver<PermissionProgress>): Promise<void>;
  marketplaceCredentialsCancelAccess(request: string): Promise<void>;
  openExternalUrl(url: string): Promise<void>;
  siteFavicon(url: string): Promise<string | null>;
  browserTabOpen(
    request: BrowserTabOpenRequest,
    observer: StreamObserver<BrowserTabEvent>,
  ): Promise<BrowserTabState>;
  browserTabNavigate(tab_id: string, url: string): Promise<void>;
  browserTabHistory(
    tab_id: string,
    direction: BrowserHistoryDirection,
  ): Promise<void>;
  browserTabReload(tab_id: string): Promise<void>;
  browserTabSetBounds(request: BrowserTabBoundsRequest): Promise<void>;
  browserTabClose(tab_id: string): Promise<void>;
  browserTabsReset(): Promise<void>;
  updateStatus(): Promise<UpdateState>;
  updateCheck(): Promise<UpdateState>;
  updateInstall(request: UpdateInstallRequest): Promise<UpdateInstallResult>;
  loupistChooseFolder(): Promise<string | null>;
  loupistReconnect(request: LoupistReconnectRequest): Promise<LoupistSummary>;
  workspaceList(request: WorkspacePathRequest): Promise<WorkspaceDirectory>;
  workspaceRead(request: WorkspacePathRequest & { path: string }): Promise<WorkspaceFile>;
  workspaceWorkbookRead(request: WorkbookRequest, observer: StreamObserver<WorkbookProgress>): Promise<WorkbookRead>;
  workspaceDocumentHandler(request: WorkspaceDocumentRequest): Promise<WorkspaceDocumentHandler>;
  workspaceDocumentOpen(request: WorkspaceDocumentRequest): Promise<WorkspaceDocumentOpen>;
  workspaceReveal(request: WorkspacePathRequest): Promise<void>;
  chatActivityRead(request: ChatActivityRequest): Promise<ChatActivityDetail>;
  chatDraftFilesRead(request: { loupist_id: string; thread_id: string }): Promise<DraftAttachment[]>;
  chatDraftFilesWrite(request: { loupist_id: string; thread_id: string }, files: DraftAttachment[]): Promise<void>;
  chatDraftRead(request: { loupist_id: string; thread_id: string }): Promise<StoredChatDraft | null>;
  chatDraftWrite(request: { loupist_id: string; thread_id: string }, draft: StoredChatDraft): Promise<void>;
  workspaceUiRead(): Promise<WorkspaceUiState | null>;
  chatComposerModelRead(request: import("./generated").ComposerModelRead): Promise<import("./generated").ComposerModelSelection | null>;
  chatComposerModelWrite(request: import("./generated").ComposerModelWrite): Promise<void>;
  workspaceUiWrite(state: WorkspaceUiState): Promise<WorkspaceUiState>;
  loupistList(): Promise<LoupistSummary[]>;
  loupistSelect(loupist_id: string): Promise<LoupistWorkspace>;
  loupistProfileUpdate(request: LoupistProfileUpdateRequest): Promise<LoupistSummary>;
  loupistImport(request: LoupistImportRequest): Promise<LoupistSummary>;
  loupistCreate(request: LoupistCreateRequest): Promise<LoupistSummary>;
  loupistDelete(request: LoupistDeleteRequest): Promise<void>;
  chatCreate(request: ChatCreateRequest): Promise<ChatThread>;
  chatFeedbackSet(request: ChatFeedbackRequest): Promise<ChatFeedback>;
  chatRename(request: ChatRenameRequest): Promise<ChatThread>;
  /** "Not this time": the host leaves the record out of this chat's context until it is brought back. */
  chatMemorySetAside(request: import("./chat").ChatMemorySetAsideRequest): Promise<ChatThread>;
  /** Edit forks (X18): sets the tail from this user message aside as an earlier version, before the edited text is sent. */
  chatBranch(request: import("./chat").ChatBranchRequest): Promise<ChatThread>;
  /** Shows another version of the chat's tail; the shown one becomes a version. */
  chatVersionSwitch(request: import("./chat").ChatVersionSwitchRequest): Promise<ChatThread>;
  /** The user's answer to an approval card; the waiting tool call resumes or is skipped. */
  chatApprovalDecide(request: Partial<AttentionGuard> & { loupist_id: string; request_id: string; decision: import("./chat").ChatApprovalDecision }): Promise<void>;
  /** The user's answer to a question card: exactly one of `choice` (an option index) and `text`. */
  chatQuestionAnswer(request: Partial<AttentionGuard> & { loupist_id: string; request_id: string; choice?: number; text?: string }): Promise<void>;
  chatDelete(request: ChatDeleteRequest): Promise<void>;
  chatAttachmentRead(
    loupist_id: string,
    thread_id: string,
    message_id: string,
    attachment_id: string,
  ): Promise<{ data_url: string }>;
  chatArtifactList(loupist_id: string, thread_id: string): Promise<ChatArtifact[]>;
  /** The Loupist's charts and documents across its chats, newest first (the panel's Work tab). */
  loupistArtifactList(request: { loupist_id: string; limit?: number }): Promise<LoupistArtifactItem[]>;
  chatArtifactRead(
    loupist_id: string,
    thread_id: string,
    artifact_id: string,
    revision_id?: number,
  ): Promise<ChatArtifactView>;
  chatArtifactVersions(loupist_id: string, thread_id: string, artifact_id: string): Promise<ChatArtifactVersion[]>;
  chatArtifactRestore(request: ChatArtifactRestoreRequest): Promise<ChatArtifactView>;
  botSubmit(request: BotInboxSubmitRequest): Promise<BotInboxItem>;
  botInboxSnapshot(request: BotInboxRequest): Promise<BotInboxItem[]>;
  botInboxEdit(request: BotInboxEditRequest): Promise<BotInboxItem>;
  botInboxWithdraw(request: BotInboxEntryRequest): Promise<BotInboxItem>;
  botInboxResume(request: BotInboxRequest): Promise<BotInboxItem[]>;
  botInboxConnectivity(request: BotInboxConnectivityRequest): Promise<void>;
  /** Subscribe before reading the snapshot. Merge both by client UUID and revision. */
  onBotInboxChanged(handler: (event: BotInboxChanged) => void, onListening?: () => void): () => void;
  chatSend(
    request: ChatSendRequest,
    observer: StreamObserver<ChatStreamEvent>,
  ): Promise<{ run_id: string }>;
  /** Continue an unfinished deep research reply: the host composes the message with the Skill and the same limit. */
  chatDeepResearchContinue(
    request: ChatDeepResearchContinueRequest,
    observer: StreamObserver<ChatStreamEvent>,
  ): Promise<{ run_id: string }>;
  chatSteer(request: ChatControlRequest): Promise<ChatControlReceipt>;
  chatWatch(request: ChatWatchRequest, observer: StreamObserver<ChatStreamEvent>): Promise<ChatWatchSnapshot | null>;
  chatUnwatch(request: ChatWatchRequest): Promise<void>;
  /** `as_of` is the date the failed request was sent with; Retry repeats it. */
  chatRetryLast(request: ChatRetryRequest): Promise<{ prompt: string; as_of?: string }>;
  /** Opens a research session that runs on its own and reports into the Bot; a repeated key returns the same one. */
  researchHandoffStart(request: ResearchHandoffRequest): Promise<ResearchHandoffReceipt>;
  /** Not useful: the link stays recorded so it is never found again. */
  knowledgeConnectionDismiss(request: { loupistId: string; connectionId: string }): Promise<import("./knowledge").ConnectionView>;
  /** Look into it: records that a research hand-off was started for the link. */
  chatAbort(run_id: string): Promise<void>;
  /** Replies of the Loupist whose saves wait on their own, oldest first; read after subscribing to `onChatSaveChanged`. */
  chatSaves(request: { loupist_id: string }): Promise<ChatSaveState[]>;
  chatSaveRetry(request: ChatSaveRequest): Promise<void>;
  chatSaveDiscard(request: ChatSaveRequest): Promise<void>;
  onChatSaveChanged(handler: (event: ChatSaveChangedEvent) => void, onListening?: () => void): () => void;
  runActivityList(): Promise<RunActivity[]>;
  knowledgeGrowthEvents(request: import("./knowledge").GrowthEventsQuery): Promise<import("./knowledge").GrowthEventsPage>;
  knowledgeCatalog(request: KnowledgeCatalogRequest): Promise<KnowledgeCatalog>;
  knowledgeWorldClaimCorrect(request: import("./knowledge").ClaimCorrectRequest): Promise<void>;
  knowledgeWorldEntityCorrect(request: import("./knowledge").EntityCorrectRequest): Promise<void>;
  knowledgeWorldQuery(request: WorldGraphQuery): Promise<WorldGraphView>;
  knowledgeWorldChanges: ScriptCommand<"knowledge_world_changes">;
  knowledgeWorldClaimHistory: ScriptCommand<"knowledge_world_claim_history">;
  knowledgeMap(request: import("./knowledge").KnowledgeMapQuery): Promise<import("./knowledge").KnowledgeMap>;
  knowledgeSourceSelectionResolve(request: KnowledgeSourceSelectionRequest): Promise<KnowledgePin>;
  knowledgeSourceRead(request: KnowledgeSourceReadRequest): Promise<SourceDetail>;
  knowledgeSourceExport(request: KnowledgeSourceReadRequest): Promise<string | null>;
  knowledgeLensArchive(request: { loupistId: string; recordId: string; archived: boolean }): Promise<void>;
  knowledgeMemoryControls(request: { loupistId: string }): Promise<import("./knowledge").MemoryControls>;
  knowledgeLensPause(request: { loupistId: string; recordId: string; paused: boolean }): Promise<import("./knowledge").MemoryControls>;
  knowledgeMemoryResetPreview(request: { loupistId: string }): Promise<import("./knowledge").MemoryResetCounts>;
  knowledgeMemoryReset(request: { loupistId: string; confirm: boolean; expected: import("./knowledge").MemoryResetCounts }): Promise<import("./knowledge").MemoryResetCounts>;
  knowledgeMemoryUsage(request: { loupistId: string }): Promise<import("./knowledge").MemoryUsage[]>;
  knowledgeLensRead(request: KnowledgeLensReadRequest): Promise<import("./lens").PageView>;
  knowledgeLensPagesForNode(request: { loupistId: string; nodeId: string; asOf?: string }): Promise<import("./lens").PageSummary[]>;
  /** Retires one section as the user; the newest history entry of the returned page is the op Undo reverses. */
  memorySectionForget(request: { loupistId: string; recordId: string; key: string }): Promise<import("./lens").PageView>;
  memoryOpUndo(request: { loupistId: string; opId: string }): Promise<import("./lens").PageView>;
  /** Restores sections one message filed and reports how many a later edit kept. */
  memoryMessageUndo(request: { loupistId: string; messageId: string }): Promise<MessageUndo>;
  memoryLearned(request: { loupistId: string; messageIds: string[] }): Promise<import("./lens").LearnedDigest[]>;
  knowledgeWorkingNoteRead(request: WorkingNoteReadRequest): Promise<WorkingNote>;
  knowledgeWorkingNotes(request: WorkingNotesRequest): Promise<WorkingNotesPage>;
  knowledgeLensSearch(request: { loupistId: string; query: string; kinds?: import("./lens").LensKind[] }): Promise<import("./lens").LensSearchHit[]>;
  knowledgeResearchSearch(
    request: KnowledgeResearchSearchRequest,
  ): Promise<KnowledgeResearchPage>;
  knowledgeSourceRetain(request: KnowledgeSourceRetainRequest): Promise<RetainedSource>;
  knowledgeGraphJob(request: { loupistId: string; jobId: string }): Promise<GraphJobView>;
  knowledgeGraphRetrySource(request: { loupistId: string; recordId: string }): Promise<GraphJobView>;
  /** The same retry for every Source the confirmation counted, under the allowance it named. */
  knowledgeGraphRetrySources(request: { loupistId: string; recordIds: string[]; maxLlmCalls: number }): Promise<SourcesRetried>;
  knowledgeFollowedStatus(request: { loupistId: string }): Promise<import("./knowledge").FollowedStatus>;
  knowledgeGraphRecover(request: { loupistId: string }): Promise<GraphProcessingView>;
  knowledgeGraphPause(request: {
    loupistId: string;
    paused: boolean;
  }): Promise<GraphProcessingView>;
  knowledgeGraphSettingsGet(request: { loupistId: string }): Promise<GraphProcessingView>;
  knowledgeGraphSettingsSet(request: {
    loupistId: string;
    settings: GraphProcessingSettings;
  }): Promise<GraphProcessingView>;
  worldDefaultsGet(): Promise<import("./knowledge").GlobalWorldDefaultsView>;
  worldDefaultsSet(request: import("./knowledge").GlobalWorldDefaultsSetRequest): Promise<import("./knowledge").GlobalWorldDefaultsView>;
  worldKeepAwakeGet(): Promise<KeepAwakeStatus>;
  worldKeepAwakeSet(request: WorldKeepAwakeRequest): Promise<KeepAwakeStatus>;
  journalList(request: JournalListRequest): Promise<JournalRecord[]>;
  journalCreate(request: JournalCreateRequest): Promise<JournalRecord>;
  journalUpdate(request: JournalUpdateRequest): Promise<JournalRecord>;
  journalArchive(request: JournalArchiveRequest): Promise<JournalRecord>;
  knowledgeJournalRead(request: KnowledgeJournalReadRequest): Promise<JournalRecord>;
  knowledgeJournalSourceRead(
    request: KnowledgeJournalSourceReadRequest,
  ): Promise<JournalSourceRead>;
  /** The user writes one section in their own words; read the page again after it. A stale `revision` rejects with `conflict`. */
  lensSectionEdit(request: import("./lens").LensSectionEditRequest): Promise<void>;
  knowledgeEntityFigures(request: import("./knowledge").EntityFiguresRequest): Promise<import("./knowledge").EntityFigures>;
  knowledgeWorldStorageHealth(request: import("./knowledge").WorldStorageHealthRequest): Promise<import("./knowledge").WorldStorageHealth>;
  knowledgeWorldCheckpoints(request: KnowledgeCatalogRequest): Promise<import("./knowledge").WorldCheckpoints>;
  knowledgeWorldRestore(request: import("./knowledge").WorldRestoreRequest): Promise<import("./knowledge").WorldRestorePreview>;
  knowledgeWorldRereadSources(request: import("./knowledge").WorldRereadSourcesRequest): Promise<import("./knowledge").SourcesRetried>;
  knowledgeWorldExport(request: KnowledgeCatalogRequest): Promise<string | null>;
}
