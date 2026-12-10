import type { AttentionItem } from "../contracts/attention";
import i18n, { useTranslation } from "@/i18n";
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { Chat } from "@ai-sdk/react";
import { InfoIcon, Settings2Icon } from "lucide-react";
import { Button } from "./ui/button";
import { errorMessage } from "../lib/errors";
import type { WatchHostedRun } from "../chat/useHostedRun";
import { useChatMap } from "./workspace/ChatMapContext";
import type { LoupistUIMessage } from "../chat/ai-sdk";
import { OFFLINE_WAIT, type QueueHold } from "../chat/draftSession";
import { moveVisibleQueuedItem, researchSessionPendingQueue, withStartingResearchTurn } from "../chat/researchQueue";
import type {
  ChatArtifactRef,
  ChatMessage,
  ChatThread,
  ConfiguredModel,
  LoupistBridge,
  LoupistSummary,
  KnowledgePin,
  ModelCatalog,
  ConfigSnapshot,
  GraphJobView,
  ModelRunSelection,
} from "../types";
import type { ChatVersionSummary } from "../contracts/chat";
import { hasAiAccount, visibleCatalogModels } from "../lib/modelSelection";
import { quoteChip, type ComposerChip } from "../chat/composerChips";
import { retainedEvidenceFor } from "../chat/links";
import { OpenProvider, useOpenLayer, type OpenLayer } from "./navigation/Open";
import type { RecoveredChatRun } from "../chat/loupistRunRegistry";
import { PendingSaveContext, type PendingSaves } from "../chat/pendingSaves";
import { BotInboxStore, useBotInboxItems, useBotInboxMutating, useBotInboxRetired } from "../chat/botInboxStore";
import type { BotQueueControls, BotQueuedItem } from "./chat/BotQueuedTurn";
import { focusComposerAtEnd } from "./chat/focusComposer";
import { ChatComposer } from "./chat/ChatComposer";
import { DeepResearchHeader } from "./chat/DeepResearchControls";
import { deepResearchAvailability } from "./chat/deepResearch";
import { ChatConversation } from "./chat/ChatConversation";
import { ChatSetAsideProvider, declinedSensitiveMemory } from "../chat/chatSetAside";
import { ChatExecutionProvider } from "./chat/ChatExecutionContext";
import { WorkspaceFileProvider } from "./workspace/WorkspaceFileContext";
import { ArtifactReadLinksProvider } from "./chat/ArtifactReadLinks";
import { ChatWorkingContext } from "./chat/ChatWorkingContext";
import { ActivitySheet, useActivitySheet } from "./chat/ActivitySheet";
import { railData, type RailUsing } from "../chat/chatRail";
import { knowledgeLocationFromReference } from "../knowledge/location";
import type { IncomingFiles } from "./chat/ChatComposer";
import { ChatLightboxProvider } from "./chat/ChatLightbox";
import { ChatPendingQueue } from "./chat/ChatPendingQueue";
import { emptyChatThread, isEmptyChatThreadId } from "../app/emptyChat";
import { useOnline } from "../app/useOnline";
import { providerShortName } from "../chat/providerNames";
import type { ConnectSheetTarget } from "./settings/ConnectSheet";
import { reconnectTarget } from "./settings/ProviderCard";
import type { ProviderErrorAction } from "./chat/ChatErrorState";
import { ModelNoticeLine } from "./chat/ModelNoticeLine";
import type { ChatDraft, ChatSessionDrafts } from "../app/useChatDrafts";
import { useChatRunState, useReportChatRunning } from "./chat/useChatRunState";
import { actionLabel, visibleTarget } from "../chat/runStatus";
import { useComposerCatalog } from "./chat/useComposerCatalog";
import { focusComposerOnceGone, useChatSubmission, type ComposerModelForSend } from "./chat/useChatSubmission";

const t = i18n.getFixedT(null, "chat");
const NO_CHIPS: ComposerChip[] = [];
const EMPTY_VERSIONS: ChatVersionSummary[] = [];
const EMPTY_MODELS: ConfiguredModel[] = [];
const EMPTY_BOT_QUEUE: BotQueuedItem[] = [];

type Props = {
  onOpenAttention?: (item: AttentionItem) => void;
  active?: boolean;
  theme?: "light" | "dark";
  bridge: LoupistBridge;
  chat: Chat<LoupistUIMessage>;
  recoveredRun?: RecoveredChatRun;
  /** Replies whose saves wait on their own; each shows its wait and Skip saving on itself. */
  pendingSaves?: PendingSaves;
  /** Durable Home Bot inbox store owned by the app shell. */
  botInbox?: BotInboxStore;
  onWaitForMemory?: (loupistId: string, threadId: string, resume: () => boolean) => void;
  loupist: LoupistSummary;
  threads: ChatThread[];
  setThreads: Dispatch<SetStateAction<ChatThread[]>>;
  activeThreadId: string | null;
  setActiveThreadId: (id: string) => void;
  onCreateThread: () => Promise<ChatThread | null>;
  onResearchStarted?: (chatId: string) => Promise<boolean>;
  knowledgePins: KnowledgePin[];
  selectedArtifact?: ChatArtifactRef;
  onClearSelectedArtifact?: () => void;
  onConsumeSelectedArtifact?: (artifact: ChatArtifactRef, threadId?: string) => void;
  onRemoveKnowledgePin: (pin: KnowledgePin) => void;
  onAddKnowledgePin?: (pin: KnowledgePin) => void;
  onSelectArtifact?: (artifact: ChatArtifactRef) => void;
  onReadWorldJob?: (jobId: string) => Promise<GraphJobView>;
  onWorldChanged?: () => void;
  modelCatalog: ModelCatalog | null;
  modelSelection: ModelRunSelection;
  modelSetupMessage?: string;
  skillPreferences?: Record<string, { enabled: boolean }>;
  memoryDefaults?: { use_memory: boolean; update_memory: boolean; thinking_level?: string | null; run_options?: Record<string, string>; deep_research_minutes?: number };
  configurationReady?: boolean;
  configurationError?: string;
  /** Opens Settings › Models & providers, optionally on a connect sheet (a Chat error's account action). */
  onOpenModelSettings?: (target?: ConnectSheetTarget) => void;
  /** The pending "Now using …" line Rust recorded (W17.5). */
  modelNotice?: ConfigSnapshot["defaultModelChange"] | null;
  onAcknowledgeModelNotice?: (id: string) => void;
  /** When the host supplies the default, omit an explicit model from the send request. */
  hostAuto?: boolean;
  onOpenChatPreferences?: () => void;
  /** Opens the Following page. */
  onOpenFollowing?: () => void;
  initialPrompt?: string;
  /** A request to send in `threadId` once that thread is open and idle (the Learn entry points); never the composer's text. */
  pendingSend?: { id: number; clientUuid?: string; threadId: string; text: string };
  onPendingSendDone?: (id: number) => void;
  draft?: ChatDraft;
  draftRevision?: number;
  draftSaveError?: { kind: "too_large" | "save_failed"; message: string } | null;
  sessionDrafts?: ChatSessionDrafts;
  onConsumeKnowledgePins?: (pins: KnowledgePin[]) => void;
  onDraftChange?: (prompt: string, target?: ChatDraft) => void;
  /** Saves an inline title edit through the ordinary rename. */
  onRenameThread?: (thread: ChatThread, title: string) => Promise<boolean>;
  onChipsChange?: (chips: ComposerChip[]) => void;
  /** Sets or clears the draft's as-of date. */
  onAsOfChange?: (asOf: string | undefined) => void;
  onModelSelectionChange: (selection: ModelRunSelection) => void;
  modelIsDefault: boolean;
  modelName?: string;
  noAccount?: boolean;
  onChooseDefault: () => void;
  onModelUsed: (selection: ModelRunSelection) => void;
  onResolveModelSelection?: () => Promise<ModelRunSelection & { auto?: boolean; composerModel?: ComposerModelForSend; memoryDefaults?: { use_memory: boolean; update_memory: boolean } }>;
  onStoreComposerModel?: (threadId: string, model?: ComposerModelForSend) => Promise<void>;
  onAbortRecoveredRun: () => void;
  /** Joins a run the host started on a session (a Bot hand-off) while it is shown. */
  onWatchHostedRun?: WatchHostedRun;
  onTurnComplete?: (message: ChatMessage, threadId: string) => void;
  onRunningChange?: (running: boolean) => void;
  progressFocus?: string | null;
};

export function ChatView({
  onOpenAttention,
  active = true,
  theme = "dark",
  bridge,
  chat,
  recoveredRun,
  pendingSaves,
  botInbox,
  onWaitForMemory,
  loupist,
  threads,
  setThreads,
  activeThreadId,
  setActiveThreadId,
  onCreateThread,
  onResearchStarted,
  knowledgePins,
  selectedArtifact,
  onClearSelectedArtifact,
  onConsumeSelectedArtifact,
  onRemoveKnowledgePin,
  onAddKnowledgePin,
  onSelectArtifact,
  onReadWorldJob,
  onWorldChanged,
  modelCatalog,
  modelSelection,
  modelSetupMessage,
  skillPreferences,
  memoryDefaults,
  configurationReady = true,
  configurationError,
  onOpenModelSettings,
  modelNotice = null,
  onAcknowledgeModelNotice,
  hostAuto = false,
  onOpenChatPreferences,
  onOpenFollowing,
  initialPrompt,
  pendingSend,
  onPendingSendDone,
  draft,
  draftRevision = 0,
  draftSaveError = null,
  sessionDrafts,
  onConsumeKnowledgePins,
  onDraftChange,
  onChipsChange,
  onAsOfChange,
  onModelSelectionChange,
  modelIsDefault,
  modelName,
  noAccount,
  onChooseDefault,
  onModelUsed,
  onResolveModelSelection,
  onStoreComposerModel,
  onAbortRecoveredRun,
  onWatchHostedRun,
  onTurnComplete,
  onRunningChange,
  progressFocus,
}: Props) {
  useTranslation("chat");
  const activeThread = useMemo<ChatThread | undefined>(() => {
    if (isEmptyChatThreadId(activeThreadId)) return emptyChatThread(loupist.id);
    // A chosen session that is not in the list yet must not be drawn as another session, including one whose turn is still running.
    if (!activeThreadId) return threads[0];
    return threads.find((thread) => thread.id === activeThreadId);
  }, [activeThreadId, loupist.id, threads]);
  const homeThreadId = `home-${loupist.id}`;
  const supportsDurableBotInbox = Boolean(
    activeThread?.home
    && activeThread.id === homeThreadId
    && typeof bridge.botSubmit === "function"
    && typeof bridge.botInboxSnapshot === "function"
    && typeof bridge.onBotInboxChanged === "function",
  );
  const localBotInboxRef = useRef<{ bridge: LoupistBridge; store: BotInboxStore } | null>(null);
  if (!botInbox && supportsDurableBotInbox && localBotInboxRef.current?.bridge !== bridge) {
    localBotInboxRef.current?.store.dispose();
    localBotInboxRef.current = { bridge, store: new BotInboxStore(bridge) };
  }
  const effectiveBotInbox = botInbox ?? (supportsDurableBotInbox ? localBotInboxRef.current?.store : undefined);
  useEffect(() => {
    if (botInbox || !supportsDurableBotInbox || !localBotInboxRef.current) return;
    const store = localBotInboxRef.current.store;
    const stop = store.listen();
    void store.hydrate(loupist.id);
    return stop;
  }, [botInbox, loupist.id, supportsDurableBotInbox]);
  useEffect(() => () => {
    localBotInboxRef.current?.store.dispose();
    localBotInboxRef.current = null;
  }, []);
  const durableBotInbox = Boolean(effectiveBotInbox && supportsDurableBotInbox);
  const botInboxItems = useBotInboxItems(durableBotInbox ? effectiveBotInbox : undefined, loupist.id);
  const botInboxMutating = useBotInboxMutating(durableBotInbox ? effectiveBotInbox : undefined, loupist.id);
  const botInboxRetired = useBotInboxRetired(durableBotInbox ? effectiveBotInbox : undefined, loupist.id);
  const admittedBotRunId = durableBotInbox
    ? (botInboxItems.find((item) => item.state === "admitted" && Boolean(item.run_id))?.run_id ?? undefined)
    : undefined;
  const run = useChatRunState({
    bridge, chat, loupistId: loupist.id, activeThread, threads, setThreads, recoveredRun, pendingSaves,
    botInboxRunId: admittedBotRunId,
    onWatchHostedRun, onAbortRecoveredRun, onTurnComplete,
  });
  const catalog = useComposerCatalog({ bridge, loupist, activeThread, messages: run.messages, skillPreferences });
  const linkMessages = useRef(activeThread?.messages ?? []);
  linkMessages.current = activeThread?.messages ?? [];
  const open = useOpenLayer(useCallback<OpenLayer>((to) => {
    const retained = to.kind === "link" ? retainedEvidenceFor(linkMessages.current, to.url) : undefined;
    return retained ? { kind: "evidence", evidence: retained } : undefined;
  }, []));
  const submission = useChatSubmission({
    bridge, chat, loupist, threads, activeThread, activeThreadId, messages: run.messages, isRunning: run.isRunning, stopping: run.localIsStopping,
    memorySaving: Boolean(run.saving), submit: run.submit, steer: run.steer,
    retryLast: run.retryLast, replaceThread: run.replaceThread, deepSkillEnabled: catalog.deepSkillEnabled,
    onOpenChat: (threadId) => { void open({ kind: "chat", threadId }); },
    onCreateThread, onWaitForMemory, knowledgePins, selectedArtifact, onConsumeSelectedArtifact, onConsumeKnowledgePins,
    modelCatalog, modelSelection, memoryDefaults, configurationReady, modelNotice, onAcknowledgeModelNotice, hostAuto,
    initialPrompt, draftRevision, pendingSend, onPendingSendDone, draft, sessionDrafts, onDraftChange, onChipsChange, onAsOfChange,
    onModelUsed, onResolveModelSelection, onStoreComposerModel,
    botInbox: durableBotInbox ? effectiveBotInbox : undefined,
    botInboxItems: durableBotInbox ? botInboxItems : undefined,
  });
  const hasLiveBotInbox = durableBotInbox && botInboxItems.some((item) => item.state === "claiming" || item.state === "admitted");
  const busy = run.isRunning || hasLiveBotInbox || submission.isCreatingThread || Boolean(submission.pendingSubmission);
  useReportChatRunning(busy, onRunningChange);
  const { setConfigurationReadError, setPrompt, getPrompt } = submission;
  const readAttachment = useCallback(async (messageId: string, attachmentId: string) => {
    if (!activeThread?.id) throw new Error(t("chatView.chatThreadIsUnavailable"));
    const result = await bridge.chatAttachmentRead(loupist.id, activeThread.id, messageId, attachmentId);
    return result.data_url;
  }, [activeThread?.id, bridge, loupist.id]);
  const selectedModelProfileId = modelSelection.model_profile_id;
  const selectedThinkingLevel = modelSelection.thinking_level;
  const selectedRunOptions = modelSelection.run_options;
  const composerModels = useMemo(() => visibleCatalogModels(modelCatalog), [modelCatalog]);
  const selectedModel = useMemo(
    () => composerModels.find((model) => model.id === selectedModelProfileId),
    [composerModels, selectedModelProfileId],
  );
  const supportsSteering = run.runSupportsSteering ?? selectedModel?.supports_steering ?? true;
  const composerProviders = useMemo(() => modelCatalog?.providers ?? [], [modelCatalog]);
  const accountConnected = hasAiAccount(modelCatalog);
  const runOptionsKey = JSON.stringify(selectedRunOptions);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- run options compare by value
  const composerSelection = useMemo(() => modelSelection, [modelSelection.plan_provider, selectedModelProfileId, selectedThinkingLevel, runOptionsKey]);
  const latest = useRef({ onChooseDefault, onOpenModelSettings, bridge });
  latest.current = { onChooseDefault, onOpenModelSettings, bridge };
  const chooseDefault = useCallback(() => latest.current.onChooseDefault(), []);
  const openModelSettings = useCallback(() => latest.current.onOpenModelSettings?.(), []);
  const connectAccount = useCallback(() => latest.current.onOpenModelSettings?.({ kind: "picker" }), []);
  const openUsage = useCallback((provider: string) => {
    void latest.current.bridge.providerOpenUsage({ provider }).catch((cause) => setConfigurationReadError(errorMessage(cause, t("chatError.manageUsage"))));
  }, [setConfigurationReadError]);
  const activitySheet = useActivitySheet(active);
  const chatMap = useChatMap();
  const railChatId = activeThread?.id ?? "";
  const railMap = chatMap?.loupistId === loupist.id && chatMap.chatId === railChatId ? chatMap : undefined;
  const rail = useMemo(() => railData({
    messages: run.messages, pins: draft?.pins ?? [], chatId: railChatId, language: i18n.language, workspacePath: loupist.workspace_path,
    map: railMap?.map, events: railMap?.events, learningPending: railMap?.learningPending, learningWaiting: railMap?.learningWaiting,
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the interface language is the recompute trigger; `i18n` itself is not reactive.
  }), [run.messages, draft?.pins, railChatId, loupist.workspace_path, railMap?.map, railMap?.events, railMap?.learningPending, railMap?.learningWaiting, i18n.language]);
  const openRailUsing = useCallback((item: RailUsing) => {
    if (item.recordId) { void open({ kind: "memory", location: { loupistId: loupist.id, surface: "lens", recordId: item.recordId }, title: item.label }).catch(() => undefined); return; }
    const pin = item.pin;
    if (pin?.recordId && pin.revisionId) {
      void open({ kind: "memory", location: knowledgeLocationFromReference(loupist.id, { kind: pin.kind, recordId: pin.recordId, revisionId: pin.revisionId, objectId: pin.objectId, spanId: pin.spanId }), title: pin.label }).catch(() => undefined);
    }
  }, [loupist.id, open]);
  const openRailFile = useCallback((path: string) => void open({ kind: "file", path }).catch(() => undefined), [open]);
  const selectOnMap = chatMap?.select;
  const showOnMap = useMemo(() => selectOnMap ? (ids?: ReadonlySet<string>) => selectOnMap(ids) : undefined, [selectOnMap]);
  const online = useOnline();
  const providerLabel = useCallback((providerId?: string) => {
    if (!providerId) return undefined;
    const option = modelCatalog?.providers.find((provider) => provider.id === providerId);
    return providerShortName(providerId, option?.status.credential_kind) ?? option?.label
      ?? modelCatalog?.custom_providers.find((provider) => provider.id === providerId)?.name;
  }, [modelCatalog]);
  const providerAction = useCallback((action: ProviderErrorAction, providerId?: string) => {
    if (action === "manage_usage") {
      void bridge.providerOpenUsage({ provider: providerId ?? "openai" }).catch((cause) => setConfigurationReadError(errorMessage(cause, t("chatError.manageUsage"))));
      return;
    }
    if (!onOpenModelSettings) return;
    if (action === "use_another") return onOpenModelSettings({ kind: "picker" });
    if (action === "use_api_key") return onOpenModelSettings({ kind: "provider", provider: "openai", method: "api_key" });
    const option = modelCatalog?.providers.find((provider) => provider.id === providerId);
    const custom = modelCatalog?.custom_providers.find((provider) => provider.id === providerId);
    onOpenModelSettings(option ? reconnectTarget(option) : custom ? { kind: "custom", edit: custom } : undefined);
  }, [bridge, modelCatalog, onOpenModelSettings, setConfigurationReadError]);
  useEffect(() => {
    if (!activeThreadId && threads[0]) setActiveThreadId(threads[0].id);
  }, [activeThreadId, setActiveThreadId, threads]);
  const [modelMenuRequest, setModelMenuRequest] = useState(0);
  const viewKey = submission.viewKey;
  const [incomingFiles, setIncomingFiles] = useState<IncomingFiles & { composerKey: string } | null>(null);
  const incomingSequence = useRef(0);
  const addToQuestion = useCallback((file: File) => {
    incomingSequence.current += 1;
    setIncomingFiles({ id: incomingSequence.current, composerKey: viewKey, files: [file] });
    requestAnimationFrame(() => focusComposerAtEnd());
  }, [viewKey]);
  const takeIncomingFiles = useCallback(() => setIncomingFiles(null), []);
  const deepAvailability = deepResearchAvailability({ accountConnected: !noAccount });
  const executionScope = useMemo(() => activeThread ? ({
    bridge, loupistId: loupist.id, threadId: activeThread.id, surface: activeThread.home ? "bot" as const : "session" as const, theme, active,
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the scope reads only the thread's id and kind; a refreshed thread object must not reset execution.
  }) : null, [active, activeThread?.id, activeThread?.home, bridge, loupist.id, theme]);
  const askArtifact = useMemo(() => onSelectArtifact ? (artifact: ChatArtifactRef) => {
    onSelectArtifact(artifact);
    requestAnimationFrame(() => focusComposerAtEnd());
  } : undefined, [onSelectArtifact]);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const quoteToComposer = useCallback((messageId: string, text: string) => {
    const chip = quoteChip(messageId, text);
    onChipsChange?.([...(draftRef.current?.chips ?? []).filter((existing) => existing.key !== chip.key), chip]);
    requestAnimationFrame(() => focusComposerAtEnd());
  }, [onChipsChange]);
  const askFromMorningMessage = useCallback((question: string) => {
    setPrompt(question);
    requestAnimationFrame(() => focusComposerAtEnd());
  }, [setPrompt]);
  const setAsideIds = useMemo(() => new Set(activeThread?.set_aside_memory ?? []), [activeThread?.set_aside_memory]);
  const firstDeclinedMessageId = useMemo(() => activeThread?.messages.find(declinedSensitiveMemory)?.id, [activeThread?.messages]);
  const saveOff = activeThread ? activeThread.update_memory === false : false;
  const setAside = useMemo(() => ({
    ids: setAsideIds,
    firstDeclinedMessageId,
    saveOff,
    toggle: async (recordId: string, value: boolean) => {
      const threadId = activeThread?.id;
      if (!threadId || isEmptyChatThreadId(threadId)) return;
      const updated = await bridge.chatMemorySetAside({ loupist_id: loupist.id, thread_id: threadId, record_id: recordId, set_aside: value });
      setThreads((current) => current.map((thread) => thread.id === updated.id ? { ...thread, set_aside_memory: updated.set_aside_memory ?? [] } : thread));
    },
  }), [setAsideIds, firstDeclinedMessageId, saveOff, activeThread?.id, bridge, loupist.id, setThreads]);
  const lastMessage = run.messages.at(-1);
  const selectedModelAvailable = configurationReady && Boolean(visibleCatalogModels(modelCatalog).some((model) => model.id === selectedModelProfileId && model.credential_source !== "missing"));
  const workspaceAvailable = loupist.availability.status === "available";
  const storedHold = activeThread ? submission.queueHoldByThread[activeThread.id] : undefined;
  const holdReason = storedHold === OFFLINE_WAIT ? t("chatError.waitingOffline") : storedHold;
  const sessionQueueThreadId = activeThread && !activeThread.home && !isEmptyChatThreadId(activeThread.id)
    ? activeThread.id
    : null;
  const researchQueue = useMemo(() => {
    if (!sessionQueueThreadId) return null;
    return researchSessionPendingQueue(
      submission.queuedByThread[sessionQueueThreadId] ?? [],
      submission.claimingByThread[sessionQueueThreadId],
      Boolean(holdReason) || !online,
    );
  }, [holdReason, online, sessionQueueThreadId, submission.claimingByThread, submission.queuedByThread]);
  const transcript = useMemo(
    () => withStartingResearchTurn(run.savingMessages, run.messageKeys, researchQueue?.starting),
    [researchQueue?.starting, run.messageKeys, run.savingMessages],
  );
  const queuedErrorVisible = Boolean(run.error && activeThread && submission.queuedByThread[activeThread.id]?.length
    && storedHold === t("chatView.retainedRequestError", { error: run.error }));
  const renderedHomeMessageIdsKey = useMemo(
    () => (durableBotInbox ? run.savingMessages.map((message) => message.id).join("\0") : ""),
    [durableBotInbox, run.savingMessages],
  );
  useEffect(() => {
    if (!durableBotInbox || !effectiveBotInbox || !renderedHomeMessageIdsKey) return;
    effectiveBotInbox.acknowledgeTranscriptMessages(loupist.id, renderedHomeMessageIdsKey.split("\0"));
  }, [durableBotInbox, effectiveBotInbox, loupist.id, renderedHomeMessageIdsKey]);
  const durableBotQueue = useMemo(() => {
    if (!durableBotInbox || !effectiveBotInbox) return undefined;
    const userMessageToClientUuid = new Map<string, string>();
    const displayItems: BotQueuedItem[] = [];
    for (const item of botInboxItems) {
      if (item.user_message_id) {
        userMessageToClientUuid.set(item.user_message_id, item.client_uuid);
      }
      const retired = botInboxRetired.has(item.client_uuid);
      const preview = item.preview ?? effectiveBotInbox.getPreview(loupist.id, item.client_uuid);
      const localFiles = effectiveBotInbox.getLocalFiles(loupist.id, item.client_uuid);
      const hasCachedContent = Boolean(preview?.prompt || preview?.attachments.length || localFiles.length);
      const keepUntilInTranscript =
        !retired
        && (item.state === "completed" || item.state === "stopped" || item.state === "failed")
        && Boolean(item.user_message_id)
        && hasCachedContent;
      if (
        item.state === "queued"
        || item.state === "claiming"
        || item.state === "held"
        || (item.state === "admitted" && !retired)
        || item.state === "interrupted"
        || keepUntilInTranscript
      ) {
        displayItems.push({
          id: item.client_uuid,
          text: preview?.prompt ?? "",
          createdAt: new Date(item.created_at_ms).toISOString(),
          privateChat: preview ? !(preview.use_memory && preview.update_memory) : false,
          modelProfileId: preview?.model_profile_id ?? "",
          thinkingLevel: "",
          runOptions: {},
          files: [...localFiles],
          attachmentCount: preview?.attachments.length ?? 0,
          pins: preview?.pins ?? [],
          selectedArtifact: preview?.selected_artifact ?? undefined,
          asOf: preview?.as_of ?? undefined,
          inboxState: item.state,
          holdReason: item.hold_reason,
          userMessageId: item.user_message_id,
          mutating: botInboxMutating.has(item.client_uuid),
        });
      }
    }
    const claimingId = botInboxItems.find((item) => item.state === "claiming" || item.state === "admitted")?.client_uuid ?? null;
    return { displayItems, userMessageToClientUuid, claimingId };
  }, [botInboxItems, botInboxMutating, botInboxRetired, durableBotInbox, effectiveBotInbox, loupist.id]);

  const runStatus = useMemo(
    () => ({ running: run.isRunning, stopping: run.localIsStopping }),
    [run.isRunning, run.localIsStopping],
  );
  const activeThreadVersions = activeThread?.versions ?? EMPTY_VERSIONS;
  const botQueueThreadId = activeThread?.home && !isEmptyChatThreadId(activeThread.id) ? activeThread.id : null;
  const botQueueItems = botQueueThreadId
    ? (durableBotQueue ? durableBotQueue.displayItems : (submission.queuedByThread[botQueueThreadId] ?? EMPTY_BOT_QUEUE))
    : EMPTY_BOT_QUEUE;
  const botQueueModels = modelCatalog?.models ?? EMPTY_MODELS;
  const botQueueHoldReason: QueueHold | undefined = durableBotQueue ? null : holdReason;
  const botQueueCanSendNow = !run.isRunning && !hasLiveBotInbox && workspaceAvailable && selectedModelAvailable;
  const botQueueClaimingId = botQueueThreadId
    ? (durableBotQueue ? durableBotQueue.claimingId : (submission.claimingByThread[botQueueThreadId] ?? null))
    : null;
  const botQueueEditingDrafts = botQueueThreadId ? submission.editingQueuedByThread[botQueueThreadId] : undefined;
  const {
    beginEditQueued,
    setEditQueuedDraft,
    endEditQueued,
    removeQueuedItem,
    editQueuedItem,
    sendQueuedNow,
  } = submission;
  const botQueue = useMemo<BotQueueControls | undefined>(() => {
    if (!botQueueThreadId) return undefined;
    return {
      items: botQueueItems,
      models: botQueueModels,
      holdReason: botQueueHoldReason,
      offline: !online,
      canSendNow: botQueueCanSendNow,
      claimingId: botQueueClaimingId,
      userMessageToClientUuid: durableBotQueue?.userMessageToClientUuid,
      editingDrafts: botQueueEditingDrafts,
      onBeginEdit: (id: string) => beginEditQueued(botQueueThreadId, id),
      onEditDraftChange: (id: string, nextDraft: string) => setEditQueuedDraft(botQueueThreadId, id, nextDraft),
      onCancelEdit: (id: string) => endEditQueued(botQueueThreadId, id),
      onRemove: (id: string) => {
        if (removeQueuedItem(botQueueThreadId, id)) focusComposerOnceGone();
      },
      onEdit: (id: string, text: string) => {
        editQueuedItem(botQueueThreadId, id, text);
      },
      onSendNow: sendQueuedNow,
    };
  }, [
    botQueueThreadId,
    botQueueItems,
    botQueueModels,
    botQueueHoldReason,
    online,
    botQueueCanSendNow,
    botQueueClaimingId,
    durableBotQueue?.userMessageToClientUuid,
    botQueueEditingDrafts,
    beginEditQueued,
    setEditQueuedDraft,
    endEditQueued,
    removeQueuedItem,
    editQueuedItem,
    sendQueuedNow,
  ]);
  const askWorkingNoteChange = useCallback(() => {
    const currentPrompt = getPrompt();
    setPrompt(currentPrompt.trim() ? t("chatView.appendWorkingNoteRequest", { prompt: currentPrompt }) : t("chatView.iDLikeToChangeTheWorkingNote"));
    requestAnimationFrame(() => focusComposerAtEnd());
  }, [getPrompt, setPrompt]);
  const jumpToWaitingCard = useCallback(() => {
    const requestId = run.deepWaitingRequestId;
    if (!requestId) return;
    const target = Array.from(document.querySelectorAll<HTMLElement>("[data-request-id]"))
      .find((element) => element.dataset.requestId === requestId);
    if (!target) return;
    target.scrollIntoView?.({ block: "center", behavior: "smooth" });
    target.focus?.();
  }, [run.deepWaitingRequestId]);
  const deepStepText = useMemo(() => {
    if (!run.deepStep) return undefined;
    const label = actionLabel(run.deepStep);
    const target = visibleTarget(run.deepStep.target);
    return target ? `${label} · ${target}` : label;
  }, [run.deepStep]);

  const conversation = <ChatExecutionProvider key={`${loupist.id}:${viewKey}`} value={executionScope}><WorkspaceFileProvider value={executionScope}><ArtifactReadLinksProvider messages={run.savingMessages}><ChatSetAsideProvider value={setAside}><PendingSaveContext.Provider value={pendingSaves}><ChatConversation
    active={active}
    messages={transcript.messages}
    messageKeys={transcript.messageKeys}
    loupistName={loupist.name}
    loupistAvatar={loupist.avatar}
    workspacePath={loupist.workspace_path}
    loupistId={loupist.id}
    chatId={activeThread?.id}
    progressFocus={progressFocus}
    threads={threads}
    onSkipSave={run.skipSave}
    skippingSaves={run.skippingSaves}
    onReadWorldJob={onReadWorldJob}
    onWorldChanged={onWorldChanged}
    onSuggestion={askFromMorningMessage}
    composerText={getPrompt}
    onQuote={onChipsChange ? quoteToComposer : undefined}
    loupistTemplate={loupist.template}
    accountConnected={accountConnected}
    onConnectAccount={onOpenModelSettings ? openModelSettings : undefined}
    onOpenFollowing={onOpenFollowing}
    timeline={activeThread?.timeline}
    pendingSteers={submission.pendingSteers}
    home={activeThread?.home}
    offerQuestions={!(draft?.asOf && knowledgePins.some((pin) => pin.kind === "journal"))}
    run={runStatus}
    onAskArtifact={askArtifact}
    onReadAttachment={readAttachment}
    mentionSkills={catalog.composerSkills}
    mentionPlugins={catalog.composerPlugins}
    bridge={bridge}
    onEditUser={submission.editUser}
    versions={activeThreadVersions}
    recoveryVersionId={activeThread?.recovery_version_id}
    onSwitchVersion={run.isRunning || run.replySaving || !activeThread?.id ? undefined : submission.switchVersion}
    providerLabel={providerLabel}
    retryAttempt={run.retryAttempt}
    onProviderAction={providerAction}
    onRetry={submission.retryFailed}
    composerChoices={submission.composerChoices}
    onResearchStarted={onResearchStarted}
    onDeepContinue={activeThread?.home ? undefined : submission.continueDeepResearch}
    deepContinueBlocked={deepAvailability.available ? undefined : deepAvailability.reason}
    sendScrollToken={activeThread?.home ? submission.localSendToken : undefined}
    botQueue={botQueue}
  /></PendingSaveContext.Provider></ChatSetAsideProvider></ArtifactReadLinksProvider></WorkspaceFileProvider></ChatExecutionProvider>;

  return (
    <OpenProvider open={open}>
    <section className="chat-layout" ref={activitySheet.layoutRef} data-activity={activitySheet.open ? activitySheet.placement : undefined} aria-label={t("chatView.chatWithLoupist")}>
      <ChatLightboxProvider key={viewKey} messages={run.savingMessages} onRead={readAttachment} onAddToQuestion={addToQuestion}>
      <div className="chat-workspace" data-surface={activeThread?.home ? "bot" : "session"}>
        {run.activeRecoveredRun ? <header className="workspace-heading is-status">
          <div className="workspace-chat-title">
            <div className="thread-statuses">
              <div className="memory-state" role="status">
                <span className="status-dot on" />
                {run.activeRecoveredRun.abort_requested
                  ? t("chatView.stopping")
                  : run.activeRecoveredRun.status === "reconciling"
                    ? t("chatView.updatingTheAnswer")
                    : t("chatView.stillWorking")}
              </div>
            </div>
          </div>
        </header> : null}
        {run.deepBudget ? (
          <DeepResearchHeader
            budget={run.deepBudget}
            stopping={run.localIsStopping}
            waiting={run.deepWaiting}
            planPath={run.deepPlanPath}
            onJumpToWaiting={run.deepWaitingRequestId ? jumpToWaitingCard : undefined}
            onStop={run.abortActiveRun}
          >
            {deepStepText ? <p className="deep-research-header-step" data-deep-research-step>{deepStepText}</p> : null}
          </DeepResearchHeader>
        ) : null}
        <div className="chat-body">
        <div className="chat-reading-pane">
        <ChatWorkingContext
          key={`${loupist.id}:${viewKey}`}
          bridge={bridge}
          loupistId={loupist.id}
          chatId={activeThread?.id ?? ""}
          isRunning={run.isRunning}
          updateKey={`${lastMessage?.id ?? ""}:${lastMessage?.status ?? ""}`}
          onAskForChange={askWorkingNoteChange}
        >
        {!online ? <p className="chat-offline-banner" role="status">{t("chatError.offline")}</p>
          : lastMessage?.role === "assistant" && lastMessage.offline_reads ? <p className="chat-offline-banner" role="status">{t("chatError.offlineReads")}</p> : null}
        {conversation}
        </ChatWorkingContext>

        {activeThread && !activeThread.home && !isEmptyChatThreadId(activeThread.id) && (
          <ChatPendingQueue
            models={modelCatalog?.models ?? []}
            queued={researchQueue?.pending ?? []}
            holdReason={holdReason}
            onRemove={(id) => { submission.removeQueuedItem(activeThread.id, id); }}
            onEdit={(id, text) => { submission.editQueuedItem(activeThread.id, id, text); }}
            onMove={(id, offset) => submission.updateQueued(activeThread.id, (items) => (
              moveVisibleQueuedItem(items, id, offset, researchQueue?.starting?.id)
            ))}
            onSendNow={submission.sendQueuedNow}
            onSteer={submission.steerQueued}
            canSendNow={!run.isRunning && workspaceAvailable && selectedModelAvailable}
            canSteerNow={supportsSteering && run.isRunning && !submission.waitingForSteerRun && !submission.pendingSteering && !run.localIsStopping && !run.saving && online && workspaceAvailable && selectedModelAvailable}
            activePrivateChat={!(activeThread.use_memory && activeThread.update_memory)}
            steeringId={submission.steeringQueuedId ?? null}
            blockedReason={run.isRunning ? undefined : !workspaceAvailable ? t("chatView.reconnectTheWorkspaceFolderToSendMessages") : !selectedModelAvailable ? t("chatComposer.connectAModelProvider") : undefined}
            offline={!online}
          />
        )}

        {workspaceAvailable && (configurationError || submission.configurationReadError) ? <aside className="chat-model-setup-notice" role="alert"><InfoIcon aria-hidden="true" /><p>{configurationError ?? submission.configurationReadError}</p>{onOpenChatPreferences ? <Button variant="ghost" size="sm" onClick={onOpenChatPreferences}><Settings2Icon />{t("chatView.chatPreferencesForThisLoupist")}</Button> : null}</aside> : null}
        {modelSetupMessage ? (
          <aside className="chat-model-setup-notice" role="note" aria-label={t("chatView.modelSetup")}>
            <InfoIcon aria-hidden="true" />
            <p>{modelSetupMessage}</p>
            {onOpenModelSettings ? (
                <Button type="button" size="sm" variant="outline" onClick={() => onOpenModelSettings()}>
                {t("chatView.openSettings")}</Button>
            ) : null}
          </aside>
        ) : null}

        {modelNotice ? <ModelNoticeLine notice={modelNotice} onChange={() => { onAcknowledgeModelNotice?.(modelNotice.id); if (noAccount) connectAccount(); else setModelMenuRequest((value) => value + 1); }} onDismiss={() => { onAcknowledgeModelNotice?.(modelNotice.id); focusComposerOnceGone(); }} /> : null}
        {submission.isEditingHere && submission.editing ? <p className="chat-editing-note" role="status">
          <span>{t("chatBranch.editing")}</span>
          {submission.editing.attachmentError ? <>
            <span role="alert">{submission.editing.attachmentError}</span>
            <button type="button" onClick={submission.retryEditAttachments}>{t("chatWorkingContext.tryAgain")}</button>
          </> : null}
          <button type="button" onClick={submission.cancelEditing}>{t("chatBranch.cancel")}</button>
        </p> : null}
        {draftSaveError && !submission.isEditingHere ? <p className="chat-draft-error" role="alert">{draftSaveError.message}</p> : null}
        <ChatComposer
          key={submission.isEditingHere && submission.editing ? `${viewKey}:edit:${submission.editing.editToken}` : viewKey}
          surface={activeThread?.home ? "bot" : "session"}
          attachmentDraft={submission.isEditingHere && submission.editing ? submission.editing.draft : draft}
          placeholder={[...loupist.name].length > 24 ? t("chatComposer.askYourLoupist") : t("chatComposer.askLoupistToAddContextForCommands", { loupistName: loupist.name })}
          prompt={submission.isEditingHere && submission.editing ? submission.editing.prompt : submission.prompt}
          privateChat={submission.privateChat}
          isRunning={run.isRunning}
          isSaving={Boolean(run.saving)}
          isStopping={run.localIsStopping || Boolean(run.activeRecoveredRun?.abort_requested)}
          error={queuedErrorVisible ? null : run.error}
          sendDisabledReason={activeThread?.research_handoff?.status === "created" ? t("link.queued") : !workspaceAvailable ? t("chatView.reconnectTheWorkspaceFolderToSendMessages") : submission.isEditingHere && submission.editing?.loadingAttachments ? t("workspaceFiles.opening") : submission.isEditingHere && run.isRunning ? t("chatMessageCard.afterCurrentReply") : undefined}
          streamAnnouncement={run.streamAnnouncement}
          pendingSteering={submission.pendingSteering}
          waitingForSteerRun={submission.waitingForSteerRun}
          steerAnnouncement={submission.steerAnnouncement}
          unsentSteer={submission.unsentSteer}
          onRestoreSteer={submission.restoreSteer}
          onDismissSteer={submission.dismissSteer}
          models={composerModels}
          providers={composerProviders}
          modelSelection={composerSelection}
          skills={catalog.composerSkills}
          plugins={catalog.composerPlugins}
          selectedArtifact={submission.isEditingHere ? undefined : selectedArtifact}
          onClearSelectedArtifact={submission.isEditingHere ? undefined : onClearSelectedArtifact}
          knowledgePins={submission.isEditingHere ? [] : knowledgePins}
          chips={submission.isEditingHere && submission.editing ? (submission.editing.draft.chips ?? NO_CHIPS) : (draft?.chips ?? NO_CHIPS)}
          onChipsChange={submission.isEditingHere ? submission.setEditChips : (chips: ComposerChip[]) => onChipsChange?.(chips)}
          onSearchContext={catalog.searchContext}
          onAddKnowledgePin={submission.isEditingHere ? undefined : onAddKnowledgePin}
          mapScreenshot={catalog.mapScreenshot}
          readClipboardImage={() => bridge.clipboardReadImage()}
          evidenceSources={catalog.evidenceSources}
          onSelectArtifact={submission.isEditingHere ? undefined : onSelectArtifact}
          onRemoveKnowledgePin={submission.isEditingHere ? undefined : onRemoveKnowledgePin}
          onPromptChange={submission.isEditingHere ? submission.setEditPrompt : submission.setPrompt}
          onPrivateChatChange={submission.setPrivateChatChoice}
          onModelSelectionChange={onModelSelectionChange}
          modelName={modelName}
          modelIsDefault={modelIsDefault}
          noAccount={noAccount}
          onChooseDefault={chooseDefault}
          onSend={(next, files, draftText, deepResearch, submittedChips) => submission.send(next, files, { draftText, submittedChips, ...(deepResearch ? { deepResearch: { kind: "request", request: deepResearch } } : {}) })}
          onFollowUp={submission.isEditingHere ? () => false : submission.enqueueFollowUp}
          deepResearchDefaultMinutes={memoryDefaults?.deep_research_minutes}
          onAbort={run.abortActiveRun}
          onOpenModelSettings={onOpenModelSettings ? (noAccount ? connectAccount : openModelSettings) : undefined}
          onOpenUsage={openUsage}
          openModelMenuSignal={modelMenuRequest}
          asOf={submission.isEditingHere && submission.editing ? submission.editing.asOf : draft?.asOf}
          onAsOfChange={submission.isEditingHere ? submission.setEditAsOf : onAsOfChange}
          incomingFiles={incomingFiles?.composerKey === viewKey ? incomingFiles : undefined}
          onIncomingFilesTaken={takeIncomingFiles}
          layerOpen={activitySheet.open && activitySheet.placement === "overlay"}
          skillsLoaded={catalog.composerSkillsLoaded}
          blockedSendReason={configurationError}
          supportsSteering={supportsSteering}
        />
        </div>
        </div>
      </div>
      <ActivitySheet sheet={activitySheet} loupist={loupist} messages={run.savingMessages} threads={threads} running={run.isRunning} rail={rail} bridge={bridge} execution={executionScope}
        onOpenAttention={onOpenAttention} onOpenUsing={openRailUsing} onOpenFile={openRailFile} onShowOnMap={showOnMap} onWorldChanged={onWorldChanged} />
      </ChatLightboxProvider>
    </section>
    </OpenProvider>
  );
}
