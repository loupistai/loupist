import type { AttentionItem } from "../contracts/attention";
import { BotNeedsYou } from "./chat/BotNeedsYou";
import i18n, { useTranslation } from "@/i18n";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { Chat } from "@ai-sdk/react";
import type { FileUIPart } from "ai";
import { InfoIcon, Settings2Icon } from "lucide-react";
import { Button } from "./ui/button";
import { commandErrorCode, errorMessage } from "../lib/errors";
import { useLoupistChat } from "../chat/useLoupistChat";
import { lastTurnMessageIndex } from "../chat/turnMessages";
import { runningHandoffRun, useHostedRun, type WatchHostedRun } from "../chat/useHostedRun";
import { useChatMap } from "./workspace/ChatMapContext";
import { stepEntityIds } from "../chat/chatMapData";
import {
  withVisibleSteers,
  type VisibleSteer,
} from "../chat/visibleSteers";
import type { LoupistUIMessage } from "../chat/ai-sdk";
import { createChatDraftSession, MEMORY_BUSY, REPLY_FAILED, REPLY_STOPPED, type QueueHold } from "../chat/draftSession";
import type {
  ChatArtifactRef,
  ChatMessage,
  ChatThread,
  HomeHandoff,
  LoupistBridge,
  LoupistSummary,
  KnowledgePin,
  ModelCatalog,
  ConfigSnapshot,
  GraphJobView,
  ModelRunSelection,
  ResearchHandoffChoices,
} from "../types";
import { hasAiAccount, usableCatalogModel, visibleCatalogModels } from "../lib/modelSelection";
import { quoteChip, type ComposerChip } from "../chat/composerChips";
import { retainedEvidenceFor } from "../chat/links";
import { OpenProvider, useOpenLayer, type OpenLayer } from "./navigation/Open";

const NO_CHIPS: ComposerChip[] = [];

function remainingDraftPrompt(current: string, submitted: string): string {
  if (current.trim() === submitted.trim()) return "";
  if (submitted && current.startsWith(submitted)) return current.slice(submitted.length).trimStart();
  return current;
}
/** Keeps the list the answers already hold when a reload returns the same Skills, so no answer redraws. */
const sameOptions = <T extends ComposerOption,>(current: T[], next: T[]) =>
  current.length === next.length && current.every((option, index) => option.id === next[index]!.id && option.name === next[index]!.name && option.description === next[index]!.description && option.source === next[index]!.source)
    ? current : next;
import { searchComposerContext } from "../chat/searchComposerContext";
import type { RecoveredChatRun } from "../chat/loupistRunRegistry";
import { usePendingSaves, withPendingSaves, type PendingSaves } from "../chat/pendingSaves";
import { focusComposerAtEnd } from "./chat/focusComposer";
import { ChatComposer } from "./chat/ChatComposer";
import { DeepResearchHeader } from "./chat/DeepResearchControls";
import { DEEP_RESEARCH_SKILL_ID, deepResearchAvailability, deepResearchContinueText, deepResearchMinutes, limitMinutes, selectsDeepResearch, type DeepResearchRequest, type DeepResearchSend } from "./chat/deepResearch";
import { actionLabel, isActionItem } from "../chat/runStatus";
import type { ComposerOption, ComposerSkill } from "./chat/ComposerAssist";
import { ChatConversation } from "./chat/ChatConversation";
import { ChatSetAsideProvider, declinedSensitiveMemory } from "../chat/chatSetAside";
import { ChatExecutionProvider } from "./chat/ChatExecutionContext";
import { WorkspaceFileProvider } from "./workspace/WorkspaceFileContext";
import { ArtifactReadLinksProvider } from "./chat/ArtifactReadLinks";
import { ChatWorkingContext } from "./chat/ChatWorkingContext";
import { ActivitySheet, useActivitySheet } from "./chat/ActivitySheet";
import { OPEN_STANDING_EVENT, StandingSheet } from "./chat/StandingSheet";
import { useExtensionAvailability } from "../app/extensionAvailability";
import { visibleSkill } from "../lib/agentSkills";
import { railData, type RailUsing } from "../chat/chatRail";
import { knowledgeLocationFromReference } from "../knowledge/location";
import { composeMapExport } from "./map/export";
import { formatDate, formatNumber } from "@/i18n/format";
import type { EvidenceSourceOption, IncomingFiles, MapScreenshot } from "./chat/ChatComposer";
import { ChatLightboxProvider } from "./chat/ChatLightbox";
import {
  ChatPendingQueue,
  type QueuedChatMessage,
} from "./chat/ChatPendingQueue";

import { emptyChatThread, isEmptyChatThreadId } from "../app/emptyChat";
import { useOnline } from "../app/useOnline";
import { providerShortName } from "../chat/providerNames";
import type { ConnectSheetTarget } from "./settings/ConnectSheet";
import { reconnectTarget } from "./settings/ProviderCard";
import type { ProviderErrorAction } from "./chat/ChatErrorState";
import { ModelNoticeLine } from "./chat/ModelNoticeLine";
import type { ChatDraft, ChatSessionDrafts } from "../app/useChatDrafts";

const t = i18n.getFixedT(null, "chat");

/**
 * A control that removes itself (a dismissed notice, a cancelled edit, a failed answer's Try again)
 * leaves focus on the page; the message takes it once the control is gone, unless the user moved on.
 */
const focusComposerOnceGone = () => requestAnimationFrame(() => {
  const focused = document.activeElement;
  if (focused && focused !== document.body && focused.isConnected) return;
  focusComposerAtEnd();
});

const chatPins = (pins: readonly KnowledgePin[]) =>
  pins.map((pin) => ({
    kind: pin.kind,
    recordId: pin.recordId ?? null,
    revisionId: pin.revisionId ?? null,
    objectId: pin.objectId,
    spanId: pin.spanId ?? null,
    ...(pin.selection ? { selection: pin.selection } : {}),
    label: pin.label,
  }));

type Props = {
  attentionItems?: readonly AttentionItem[];
  onOpenAttention?: (item: AttentionItem) => void;
  active?: boolean;
  theme?: "light" | "dark";
  bridge: LoupistBridge;
  chat: Chat<LoupistUIMessage>;
  recoveredRun?: RecoveredChatRun;
  /** Replies whose saves wait on their own; each shows its wait and Skip saving on itself. */
  pendingSaves?: PendingSaves;
  onWaitForMemory?: (loupistId: string, threadId: string, resume: () => boolean) => void;
  loupist: LoupistSummary;
  threads: ChatThread[];
  setThreads: Dispatch<SetStateAction<ChatThread[]>>;
  activeThreadId: string | null;
  setActiveThreadId: (id: string) => void;
  onCreateThread: () => Promise<ChatThread | null>;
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
  pendingSend?: { id: number; threadId: string; text: string };
  onPendingSendDone?: (id: number) => void;
  draft?: ChatDraft;
  sessionDrafts?: ChatSessionDrafts;
  onConsumeKnowledgePins?: (pins: KnowledgePin[]) => void;
  onDraftChange?: (prompt: string) => void;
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

type ComposerModelForSend = { selection: ModelRunSelection | null; lastSent: ModelRunSelection };

export function ChatView({
  attentionItems,
  onOpenAttention,
  active = true,
  theme = "dark",
  bridge,
  chat,
  recoveredRun,
  pendingSaves,
  onWaitForMemory,
  loupist,
  threads,
  setThreads,
  activeThreadId,
  setActiveThreadId,
  onCreateThread,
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
  const visibleDraft = useRef(draft);
  visibleDraft.current = draft;
  const [prompt, setLocalPrompt] = useState(() => initialPrompt ?? "");
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const setPrompt = useCallback((nextPrompt: string) => {
    setLocalPrompt(nextPrompt);
    onDraftChange?.(nextPrompt);
  }, [onDraftChange]);
  const memoryChoices = useRef<{ loupistId?: string; threadId?: string; privateChat?: boolean }>({});
  const [privateChat, setPrivateChat] = useState(false);
  const { userSkills, customConnections } = useExtensionAvailability();
  const [skillCatalog, setComposerSkills] = useState<ComposerSkill[]>([]);
  const [composerSkillsLoaded, setComposerSkillsLoaded] = useState(false);
  const composerSkills = useMemo(() => skillCatalog.filter(skill => visibleSkill(skill, userSkills)), [skillCatalog, userSkills]);
  const deepSkillEnabled = composerSkills.some((skill) => skill.id === DEEP_RESEARCH_SKILL_ID);
  const [composerPlugins, setComposerPlugins] = useState<
    ComposerOption[]
  >([]);
  const draftSession = useMemo(() => sessionDrafts ?? createChatDraftSession(), [sessionDrafts]);
  const { queued: queuedByThread, steers: steersByThread, holds: queueHoldByThread } = useSyncExternalStore(draftSession.subscribe, draftSession.getSnapshot);
  const setSteersByThread = useCallback((updater: (current: Record<string, VisibleSteer[]>) => Record<string, VisibleSteer[]>) => {
    draftSession.update((current) => ({ ...current, steers: updater(current.steers) }));
  }, [draftSession]);
  const setQueueHoldByThread = useCallback((updater: (current: Record<string, QueueHold>) => Record<string, QueueHold>) => {
    draftSession.update((current) => ({ ...current, holds: updater(current.holds) }));
  }, [draftSession]);
  const messagesRef = useRef<ChatMessage[]>([]);
  const creatingThread = useRef(false);
  /** While the first message creates the saved Chat from a new session's draft: the Chats that existed before. */
  const promotingDraft = useRef<Set<string> | null>(null);
  const [isCreatingThread, setIsCreatingThread] = useState(false);
  const [configurationReadError, setConfigurationReadError] = useState<string | null>(null);
  // Edit forks (X18): the sent message being edited; sending sets the old version aside first.
  const [editing, setEditing] = useState<{ threadId: string; messageId: string; position: number; content: string } | null>(null);
  const [pendingSubmission, setPendingSubmission] = useState<{ threadId: string; item: QueuedChatMessage } | null>(null);
  const admitting = useRef(new Set<string>());
  const retryingLink = useRef(false);
  const selectedModelProfileId = modelSelection.model_profile_id;
  const selectedModelAvailable = configurationReady && Boolean(usableCatalogModel(modelCatalog, selectedModelProfileId));
  const workspaceAvailable = loupist.availability.status === "available";
  const selectedThinkingLevel = modelSelection.thinking_level;
  const selectedRunOptions = modelSelection.run_options;
  // The composer's model menu is memoized: keep its inputs stable across streaming ticks.
  const composerModels = useMemo(() => visibleCatalogModels(modelCatalog), [modelCatalog]);
  const composerProviders = useMemo(() => modelCatalog?.providers ?? [], [modelCatalog]);
  const accountConnected = hasAiAccount(modelCatalog);
  const runOptionsKey = JSON.stringify(selectedRunOptions);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- run options compare by value
  const composerSelection = useMemo(() => modelSelection, [selectedModelProfileId, selectedThinkingLevel, runOptionsKey]);
  const latest = useRef({ onChooseDefault, onOpenModelSettings, bridge });
  latest.current = { onChooseDefault, onOpenModelSettings, bridge };
  const chooseDefault = useCallback(() => latest.current.onChooseDefault(), []);
  const openModelSettings = useCallback(() => latest.current.onOpenModelSettings?.(), []);
  const connectAccount = useCallback(() => latest.current.onOpenModelSettings?.({ kind: "picker" }), []);
  const openUsage = useCallback((provider: string) => {
    void latest.current.bridge.providerOpenUsage({ provider }).catch((cause) => setConfigurationReadError(errorMessage(cause, t("chatError.manageUsage"))));
  }, []);
  const activeThread = useMemo<ChatThread | undefined>(() => {
    if (isEmptyChatThreadId(activeThreadId)) {
      return emptyChatThread(loupist.id);
    }
    // A chosen session that is not in the list yet must not be drawn as another
    // session, including one whose turn is still running.
    if (!activeThreadId) return threads[0];
    return threads.find((thread) => thread.id === activeThreadId);
  }, [activeThreadId, loupist.id, threads]);
  const readAttachment = useCallback(
    async (messageId: string, attachmentId: string) => {
      if (!activeThread?.id) throw new Error(t("chatView.chatThreadIsUnavailable"));
      const result = await bridge.chatAttachmentRead(
        loupist.id,
        activeThread.id,
        messageId,
        attachmentId,
      );
      return result.data_url;
    },
    [activeThread?.id, bridge, loupist.id],
  );
  const {
    messages,
    messageKeys,
    isRunning: localIsRunning,
    isStopping: localIsStopping,
    announcement: localStreamAnnouncement,
    error: localError,
    submit,
    steer,
    commitSteers,
    abort,
    retryLast,
    replaceThread,
  } = useLoupistChat({
    bridge,
    chat,
    loupistId: loupist.id,
    activeThread,
    setThreads,
  });
  messagesRef.current = messages;
  // The running reply's step names light the chat's mini map (chat-run.md A4).
  const chatMap = useChatMap();
  const reportLive = chatMap?.reportLive;
  const lastMessage = messages.at(-1);
  // A reply still on its stream (one that saves before it ends) keeps the composer's Skip saving.
  const saving = lastMessage?.memorySaving;
  const saves = usePendingSaves(pendingSaves, loupist.id);
  const savingMessages = useMemo(() => withPendingSaves(messages, saves), [messages, saves]);
  const replySaving = savingMessages.some((message) => message.memorySaving);
  const [skippingSaves, setSkippingSaves] = useState<ReadonlySet<string>>(() => new Set());
  const [skipError, setSkipError] = useState<string | null>(null);
  const skipSave = useCallback((runId: string) => {
    setSkipError(null);
    setSkippingSaves((current) => new Set([...current, runId]));
    void bridge.chatAbort(runId).catch((cause) => {
      // Refused because the save is already writing, or just ended: its receipt follows.
      const code = commandErrorCode(cause);
      if (code === "conflict" || code === "not_found") return;
      setSkippingSaves((current) => new Set([...current].filter((id) => id !== runId)));
      setSkipError(errorMessage(cause, t("memorySaving.skipFailed")));
    });
  }, [bridge]);
  const liveNames = localIsRunning && lastMessage ? stepEntityIds(lastMessage).join("\n") : "";
  useEffect(() => {
    const threadId = activeThread?.id;
    if (!reportLive || !threadId) return;
    reportLive(loupist.id, threadId, liveNames ? liveNames.split("\n") : []);
    return () => reportLive(loupist.id, threadId, []);
  }, [reportLive, loupist.id, activeThread?.id, liveNames]);
  const activeRecoveredRun = localIsRunning ? undefined : recoveredRun;
  // A session Bot handed off streams here like a reply sent here once it is joined.
  const handoffRunId = useMemo(() => runningHandoffRun(threads, activeThread?.id), [threads, activeThread?.id]);
  // A link's Look into it at work reads as opened in Bot, which posts nothing for it until it ends.
  const runningLinks = useMemo(() => new Map(threads.flatMap((thread) => {
    const run = thread.handoff_run;
    return run?.connection_id ? [[run.connection_id, {
      handoffId: run.handoff_id, chatId: thread.id, title: thread.title, connectionId: run.connection_id, status: "running",
    } satisfies HomeHandoff] as const] : [];
  })), [threads]);
  const hostedRun = useHostedRun(activeThread?.home ? undefined : onWatchHostedRun, activeThread?.id, handoffRunId);
  const isRunning = localIsRunning || Boolean(activeRecoveredRun) || hostedRun.pending;

  // The activity sheet: what the chat's replies did, read, checked and learned, opened on demand
  // (`loupist:open-activity`). It docks or overlays by the chat layout's own width, so the panel and sidebar count.
  const activitySheet = useActivitySheet(active);
  const [standingOpen, setStandingOpen] = useState(false);
  useEffect(() => {
    if (!activeThread?.home) return undefined;
    const open = () => setStandingOpen(true);
    window.addEventListener(OPEN_STANDING_EVENT, open);
    return () => window.removeEventListener(OPEN_STANDING_EVENT, open);
  }, [activeThread?.home]);
  useEffect(() => { if (!activeThread?.home) setStandingOpen(false); }, [activeThread?.home, activeThread?.id]);
  const railChatId = activeThread?.id ?? "";
  const railMap = chatMap?.loupistId === loupist.id && chatMap.chatId === railChatId ? chatMap : undefined;
  const rail = useMemo(() => railData({
    messages, customConnections, pins: draft?.pins ?? [], chatId: railChatId, language: i18n.language, workspacePath: loupist.workspace_path,
    map: railMap?.map, events: railMap?.events, learningPending: railMap?.learningPending, learningWaiting: railMap?.learningWaiting,
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the interface language is the recompute trigger; `i18n` itself is not reactive.
  }), [messages, customConnections, draft?.pins, railChatId, loupist.workspace_path, railMap?.map, railMap?.events, railMap?.learningPending, railMap?.learningWaiting, i18n.language]);
  // Read through a ref so the opener stays stable while answers stream (earlier answers do not rerender).
  const linkMessages = useRef(activeThread?.messages ?? []);
  linkMessages.current = activeThread?.messages ?? [];
  const open = useOpenLayer(useCallback<OpenLayer>((to) => {
    // A page the Loupist already kept opens its retained copy in Evidence.
    const retained = to.kind === "link" ? retainedEvidenceFor(linkMessages.current, to.url) : undefined;
    return retained ? { kind: "evidence", evidence: retained } : undefined;
  }, []));
  const openRailUsing = useCallback((item: RailUsing) => {
    if (item.recordId) { void open({ kind: "memory", location: { loupistId: loupist.id, surface: "lens", recordId: item.recordId }, title: item.label }).catch(() => undefined); return; }
    const pin = item.pin;
    if (pin?.recordId && pin.revisionId) {
      void open({ kind: "memory", location: knowledgeLocationFromReference(loupist.id, { kind: pin.kind, recordId: pin.recordId, revisionId: pin.revisionId, objectId: pin.objectId, spanId: pin.spanId }), title: pin.label }).catch(() => undefined);
    }
  }, [loupist.id, open]);
  // "+ › Screenshot of World" captures the World page or the panel’s view of this chat’s names.
  const mapScreenshot = useMemo<MapScreenshot>(() => {
    const canvas = () => document.querySelector<HTMLCanvasElement>(".map-view .map-canvas canvas, .chat-mini-map canvas");
    return {
      status: () => !chatMap?.map?.nodes.some((node) => node.kind === "entity") ? "empty" : canvas() ? "ready" : "closed",
      take: async () => {
        const source = canvas();
        if (!source) return null;
        const names = chatMap?.map?.nodes.filter((node) => node.kind === "entity").length ?? 0;
        const composed = composeMapExport(source, { name: loupist.name, stats: t("chatComposer.attach.mapStats", { count: names, formattedCount: formatNumber(names) }), date: formatDate(Date.now()), disclosure: i18n.t("knowledge:map.export.disclosure") });
        const blob = await new Promise<Blob | null>((resolve) => composed.toBlob(resolve, "image/png"));
        const label = i18n.t("knowledge:map.title").toLocaleLowerCase();
        return blob ? new File([blob], `${loupist.name.replace(/[/\\:]/g, "-")}-${label}.png`, { type: "image/png" }) : null;
      },
    };
  }, [chatMap?.map, loupist.name]);
  // "+ › Add from Evidence": the Sources this chat saved, newest first, as whole-source pins.
  const evidenceSources = useMemo<EvidenceSourceOption[]>(() => {
    const seen = new Set<string>();
    const options: EvidenceSourceOption[] = [];
    for (const message of [...messages].reverse()) {
      const update = message.memory_update;
      if (update?.status !== "applied") continue;
      for (const change of update.changes) {
        if (change.kind !== "Source" || !change.knowledge || seen.has(change.knowledge.recordId)) continue;
        seen.add(change.knowledge.recordId);
        options.push({ key: change.knowledge.recordId, label: change.title, pin: { kind: "source", loupistId: loupist.id, recordId: change.knowledge.recordId, revisionId: change.knowledge.revisionId, objectId: change.knowledge.objectId, label: change.title } });
        if (options.length >= 8) return options;
      }
    }
    return options;
  }, [messages, loupist.id]);
  // The chat's view identity. A new research session keeps its draft's identity when its
  // first message creates the saved Chat, so the composer keeps focus and the thread
  // does not remount; opening another chat or another new session starts a fresh view.
  const draftSerial = useRef(0);
  const shownThreadId = useRef(activeThread?.id);
  const promotedViews = useRef(new Map<string, string>());
  const draftViewKey = () => `draft:${draftSerial.current}`;
  if (shownThreadId.current !== activeThread?.id) {
    const from = shownThreadId.current;
    shownThreadId.current = activeThread?.id;
    if (activeThread && !isEmptyChatThreadId(activeThread.id) && isEmptyChatThreadId(from)
      && promotingDraft.current && !promotingDraft.current.has(activeThread.id)) {
      promotingDraft.current = null;
      promotedViews.current.set(activeThread.id, draftViewKey());
    } else if (!activeThread || isEmptyChatThreadId(activeThread.id)) {
      draftSerial.current += 1;
    }
  }
  const viewKey = activeThread && !isEmptyChatThreadId(activeThread.id)
    ? promotedViews.current.get(activeThread.id) ?? activeThread.id
    : draftViewKey();
  // The lightbox's "Add to question": the image goes into this chat's composer tray, never sent.
  const composerKey = viewKey;
  const [incomingFiles, setIncomingFiles] = useState<IncomingFiles & { composerKey: string } | null>(null);
  const incomingSequence = useRef(0);
  const addToQuestion = useCallback((file: File) => {
    incomingSequence.current += 1;
    setIncomingFiles({ id: incomingSequence.current, composerKey, files: [file] });
    requestAnimationFrame(() => focusComposerAtEnd());
  }, [composerKey]);
  const takeIncomingFiles = useCallback(() => setIncomingFiles(null), []);
  const openRailFile = useCallback((path: string) => void open({ kind: "file", path }).catch(() => undefined), [open]);
  const selectOnMap = chatMap?.select;
  const showOnMap = useMemo(() => selectOnMap ? (ids?: ReadonlySet<string>) => selectOnMap(ids) : undefined, [selectOnMap]);
  const isBusy = isRunning || isCreatingThread || Boolean(pendingSubmission);
  const online = useOnline();
  // Busy (rate-limited) answers in a row per Chat, for the X11 countdown; a finished answer resets it.
  const busyStreak = useRef(new Map<string, Set<string>>());
  const streakKey = activeThread?.id ?? "";
  if (lastMessage?.role === "assistant" && lastMessage.status === "complete") busyStreak.current.delete(streakKey);
  if (lastMessage?.role === "assistant" && lastMessage.status === "error" && lastMessage.failure_kind === "rate_limited") {
    const seen = busyStreak.current.get(streakKey) ?? new Set<string>();
    seen.add(lastMessage.id);
    busyStreak.current.set(streakKey, seen);
  }
  const retryAttempt = busyStreak.current.get(streakKey)?.size ?? 1;
  const providerLabel = useCallback((providerId?: string) => {
    if (!providerId) return undefined;
    const option = modelCatalog?.providers.find((provider) => provider.id === providerId);
    return providerShortName(providerId, option?.status.credential_kind) ?? option?.label
      ?? modelCatalog?.custom_providers.find((provider) => provider.id === providerId)?.name;
  }, [modelCatalog]);
  /** A failed answer's account action: Rust opens usage pages; the rest open the connect sheet in Settings. */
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
  }, [bridge, modelCatalog, onOpenModelSettings]);
  const completedTurnRef = useRef<string | null>(null);
  useEffect(() => {
    onRunningChange?.(isBusy);
  }, [isBusy, onRunningChange]);
  useEffect(() => {
    if (isRunning) {
      completedTurnRef.current = activeThread?.id ?? null;
      return;
    }
    if (!completedTurnRef.current || completedTurnRef.current !== activeThread?.id) return;
    const last = messages.at(-1);
    if (!last || last.role !== "assistant" || last.status === "streaming") return;
    completedTurnRef.current = null;
    if (last.status === "complete") onTurnComplete?.(last, activeThread.id);
  }, [activeThread?.id, isRunning, messages, onTurnComplete]);
  const streamAnnouncement = activeRecoveredRun
    ? activeRecoveredRun.abort_requested
      ? t("chatView.stoppingTheRecoveredResponse")
      : activeRecoveredRun.status === "reconciling"
        ? t("chatView.refreshingTheCompletedResponse")
        : t("chatView.loupistIsContinuingAResponseStartedBeforeReload")
    : localStreamAnnouncement;
  const error = activeRecoveredRun?.error ?? skipError ?? localError;
  const hostedRunId = hostedRun.pending ? hostedRun.runId : undefined;
  const recovering = Boolean(activeRecoveredRun);
  const abortActiveRun = useCallback(() => {
    if (localIsRunning) void abort();
    else if (recovering || !hostedRunId) onAbortRecoveredRun();
    // Still joining a hand-off's run: stop it by its id. Once joined, Stop works as for any reply.
    else void bridge.chatAbort(hostedRunId).catch(() => undefined);
  }, [abort, bridge, hostedRunId, localIsRunning, onAbortRecoveredRun, recovering]);

  useEffect(() => {
    if (!activeThreadId && threads[0]) setActiveThreadId(threads[0].id);
  }, [activeThreadId, setActiveThreadId, threads]);

  useEffect(() => {
    setLocalPrompt(initialPrompt ?? "");
  }, [activeThreadId, initialPrompt]);

  useEffect(() => {
    if (memoryChoices.current.loupistId !== loupist.id || memoryChoices.current.threadId !== activeThread?.id) memoryChoices.current = { loupistId: loupist.id, threadId: activeThread?.id };
    const saved = activeThread && !isEmptyChatThreadId(activeThread.id);
    const remembered = saved ? activeThread.use_memory && activeThread.update_memory : (memoryDefaults?.use_memory ?? true) && (memoryDefaults?.update_memory ?? true);
    setPrivateChat(memoryChoices.current.privateChat ?? !remembered);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reads only these thread fields; a refreshed thread object keeps the user's memory choice.
  }, [loupist.id, activeThread?.id, activeThread?.update_memory, activeThread?.use_memory, memoryDefaults?.use_memory, memoryDefaults?.update_memory]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      bridge.skillsList({ scope: { kind: "project", loupistId: loupist.id } }),
      bridge.loupistCapabilityList(loupist.id),
      bridge.marketplaceSnapshot(),
    ])
      .then(([catalog, bindings, marketplace]) => {
        if (cancelled) return;
        setComposerSkills((current) => sameOptions(current,
          catalog.skills
            .filter((skill) => skill.enabled && !skill.shadowed && !skill.error)
            .map(({ id, name, description, source }) => ({ id, name, description, source })),
        ));
        setComposerSkillsLoaded(true);
        const entriesById = new Map(
          marketplace.catalog.entries.map((entry) => [entry.id, entry]),
        );
        setComposerPlugins((current) => sameOptions(current,
          bindings.flatMap((binding) => {
            if (!binding.enabled) return [];
            const entry = entriesById.get(binding.entry_id);
            const connector = marketplace.connectors.find((item) => item.entry_id === binding.entry_id);
            if (entry?.kind !== "data_source" || connector?.readiness !== "ready") return [];
            return [
              {
                id: binding.entry_id,
                name: entry.name,
                description: entry.summary,
              },
            ];
          }),
        ));
      })
      .catch(() => {
        if (cancelled) return;
        setComposerSkills([]);
        setComposerPlugins([]);
        setComposerSkillsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [bridge, loupist.enabled_skill_ids, loupist.id, skillPreferences]);

  const updateQueued = useCallback((
    threadId: string,
    updater: (items: QueuedChatMessage[]) => QueuedChatMessage[],
  ) => {
    draftSession.update((current) => {
      const items = updater(current.queued[threadId] ?? []);
      return { ...current, queued: { ...current.queued, [threadId]: items },
        holds: !items.length && current.holds[threadId] === MEMORY_BUSY ? { ...current.holds, [threadId]: null } : current.holds };
    });
  }, [draftSession]);

  const dispatchSubmission = useCallback(async (threadId: string, item: QueuedChatMessage) => {
    if (navigator.onLine === false) {
      setQueueHoldByThread((current) => ({ ...current, [threadId]: t("chatError.waitingOffline") }));
      return;
    }
    const modelAvailable = visibleCatalogModels(modelCatalog).some(
      (model) => (!item.modelProfileId || model.id === item.modelProfileId) && model.credential_source !== "missing",
    );
    if (!workspaceAvailable || !modelAvailable) {
      setQueueHoldByThread((current) => ({ ...current, [threadId]: workspaceAvailable
        ? t("chatView.connectTheQueuedMessageSModelProviderBeforeSending")
        : t("chatView.reconnectTheWorkspaceFolderBeforeSendingQueuedMessagesWere") }));
      return;
    }
    if (admitting.current.has(item.id)) return;
    admitting.current.add(item.id);
    setQueueHoldByThread((current) => ({ ...current, [threadId]: null }));
    if (item.modelProfileId) onModelUsed({ model_profile_id: item.modelProfileId, thinking_level: item.thinkingLevel, run_options: item.runOptions });
    const receipt = await submit(threadId, item.text, item.privateChat,
      item.modelProfileId, item.thinkingLevel, item.runOptions, item.files, item.pins, item.selectedArtifact, item.asOf, item.deepResearch, item.replaceLastExchange);
    admitting.current.delete(item.id);
    if (receipt.accepted) {
      updateQueued(threadId, (items) => items.filter((entry) => entry.id !== item.id));
      if (item.replaceLastExchange && shownThreadId.current === threadId) focusComposerOnceGone();
    } else if (receipt.code === "memory_busy") {
      if (!draftSession.getSnapshot().queued[threadId]?.length) return;
      setQueueHoldByThread((current) => ({ ...current, [threadId]: MEMORY_BUSY }));
      onWaitForMemory?.(loupist.id, threadId, () => {
        const { queued, holds } = draftSession.getSnapshot();
        const next = queued[threadId]?.[0];
        if (!next || holds[threadId] !== MEMORY_BUSY) return true;
        if (navigator.onLine === false || chat.status === "submitted" || chat.status === "streaming") return false;
        void dispatchSubmission(threadId, next);
        return true;
      });
    } else {
      // Keep the complete request for explicit retry, without replacing newer input.
      const reason = t("chatView.retainedRequestError", { error: receipt.error });
      setQueueHoldByThread((current) => ({ ...current, [threadId]: reason }));
    }
  }, [modelCatalog, workspaceAvailable, onModelUsed, setQueueHoldByThread, submit, updateQueued, onWaitForMemory, loupist.id, draftSession, chat]);
  // Creating a session commits the new Chat before this awaited send resumes.
  // The closure above would still submit on the draft, so the session on screen
  // would keep only the saved question and never its research clock.
  const dispatchSubmissionRef = useRef(dispatchSubmission);
  dispatchSubmissionRef.current = dispatchSubmission;

  useEffect(() => {
    if (!pendingSubmission || activeThread?.id !== pendingSubmission.threadId || isRunning) return;
    const { threadId, item } = pendingSubmission;
    setPendingSubmission(null);
    void dispatchSubmission(threadId, item);
  }, [activeThread?.id, isRunning, pendingSubmission, dispatchSubmission]);

  const requestProfile = hostAuto ? "" : selectedModelProfileId;
  const requestLevel = hostAuto ? memoryDefaults?.thinking_level ?? "" : selectedThinkingLevel;
  const requestOptions = hostAuto ? memoryDefaults?.run_options ?? {} : selectedRunOptions;
  const requestOptionsKey = JSON.stringify(requestOptions);
  const composerChoices = useCallback((): ResearchHandoffChoices => ({
    modelProfileId: requestProfile,
    thinkingLevel: requestLevel,
    runOptions: { ...requestOptions },
    useMemory: !privateChat,
    updateMemory: !privateChat,
  // eslint-disable-next-line react-hooks/exhaustive-deps -- run options compare by value
  }), [requestProfile, requestLevel, requestOptionsKey, privateChat]);
  const captureSubmission = (text: string, files: FileUIPart[], asOf: string | null | undefined = draft?.asOf, deepResearch?: DeepResearchSend): QueuedChatMessage => ({
    id: crypto.randomUUID(), text, createdAt: new Date().toISOString(),
    ...(asOf ? { asOf } : {}),
    ...(deepResearch ? { deepResearch } : {}),
    privateChat, modelProfileId: requestProfile, thinkingLevel: requestLevel, runOptions: { ...requestOptions },
    files: files.map((file) => ({ ...file })), pins: chatPins(knowledgePins),
    selectedArtifact: selectedArtifact && { artifact_id: selectedArtifact.artifact_id, revision: selectedArtifact.revision },
  });
  const withArtifactRange = (raw: string) => {
    const text = raw.trim();
    return text && selectedArtifact?.selected_range && !text.includes(t("chatView.chartRange", selectedArtifact.selected_range))
      ? t("chatView.withChartRange", { text, ...selectedArtifact.selected_range })
      : text;
  };
  const consumeComposer = (submittedText: string, threadId = activeThread?.id) => {
    // PromptInput owns consuming just the submitted file IDs after conversion.
    if (selectedArtifact) onConsumeSelectedArtifact?.(selectedArtifact, threadId);
    onConsumeKnowledgePins?.(knowledgePins);
    if (!draft) {
      const remaining = remainingDraftPrompt(promptRef.current, submittedText);
      if (remaining !== promptRef.current) setPrompt(remaining);
      return;
    }
    const currentPrompt = onDraftChange ? draft.prompt : promptRef.current;
    const remaining = remainingDraftPrompt(currentPrompt, submittedText);
    if (remaining !== currentPrompt) {
      if (onDraftChange) draft.prompt = remaining;
      if (visibleDraft.current === draft) setLocalPrompt(remaining);
      onDraftChange?.(remaining);
    }
  };
  const storeComposerModel = async (threadId: string, model?: ComposerModelForSend) => {
    try {
      await onStoreComposerModel?.(threadId, model);
      setConfigurationReadError(null);
      return true;
    } catch (cause) {
      setConfigurationReadError(errorMessage(cause, t("chatView.couldNotReadConfigurationBeforeSending")));
      return false;
    }
  };
  const enqueueFollowUp = async (submittedText = prompt, files: FileUIPart[] = [], draftText?: string, deepResearch?: DeepResearchRequest, submittedChips?: readonly ComposerChip[]): Promise<boolean> => {
    if (activeThread?.home && deepResearch && deepSkillEnabled) {
      return send(submittedText, files, { draftText, submittedChips, deepResearch: { kind: "request", request: deepResearch } });
    }
    const text = withArtifactRange(submittedText);
    if (!isRunning || (!text && !files.length) || !activeThread?.id || !selectedModelAvailable || !workspaceAvailable) return false;
    const threadId = activeThread.id;
    const item = captureSubmission(text, files, draft?.asOf, deepResearch && { kind: "request", request: deepResearch });
    if (onStoreComposerModel && !await storeComposerModel(threadId)) return false;
    // File conversion can finish after this response's completion was observed.
    draftSession.update((current) => ({
      ...current,
      queued: { ...current.queued, [threadId]: [...(current.queued[threadId] ?? []), item] },
      holds: { ...current.holds, [threadId]: null },
      consumeThreads: { ...current.consumeThreads, [threadId]: true },
    }));
    consumeComposer(draftText ?? submittedText);
    return true;
  };

  /**
   * `bare`: a request another surface wrote (a Learn entry point). It carries none of the composer's
   * pins, chart, as-of date or edit, never joins a running reply, and leaves the composer as it is.
   */
  const send = async (submittedPrompt?: string, files: FileUIPart[] = [], options?: { draftText?: string; submittedChips?: readonly ComposerChip[]; preserveDraft?: boolean; asOf?: string | null; bare?: boolean; deepResearch?: DeepResearchSend; replaceLastExchange?: QueuedChatMessage["replaceLastExchange"] }): Promise<boolean> => {
    const bare = Boolean(options?.bare);
    const retry = options?.replaceLastExchange;
    const text = bare || retry ? (submittedPrompt ?? "").trim() : withArtifactRange(submittedPrompt ?? prompt);
    if ((!text && files.length === 0) || !workspaceAvailable) return false;
    const promoteBotDeep = Boolean(
      activeThread?.home &&
      !bare &&
      !retry &&
      deepSkillEnabled &&
      (options?.deepResearch?.kind === "request" || selectsDeepResearch(text)),
    );
    // Guidance joins the reply in progress, which keeps its own model; anything else needs one.
    if ((!isRunning || promoteBotDeep) && !selectedModelAvailable) return false;
    if (isRunning && (bare || retry)) return false;
    if (isRunning && !promoteBotDeep) {
      // A deep research message is a request of its own, never guidance for the reply in progress.
      const deep = options?.deepResearch?.kind === "request" ? options.deepResearch.request : undefined;
      if (saving || selectedArtifact || knowledgePins.length > 0 || files.length > 0 || deep) return enqueueFollowUp(text, files, options?.draftText, deep);
      if (!text || !activeThread?.id || isEmptyChatThreadId(activeThread.id)) return false;
      const receipt = await steer(text);
      if (receipt) {
        const threadId = activeThread.id;
        commitSteers([receipt]);
        setSteersByThread((current) => ({ ...current, [threadId]: [...(current[threadId] ?? []), receipt] }));
        if (!options?.preserveDraft) consumeComposer(options?.draftText ?? submittedPrompt ?? prompt);
      }
      return Boolean(receipt);
    }
    if (!bare && !retry && !promoteBotDeep && editing && activeThread?.id === editing.threadId) {
      try {
        replaceThread(await bridge.chatBranch({ loupist_id: loupist.id, thread_id: editing.threadId, message_id: editing.messageId, position: editing.position, content: editing.content }));
      } catch (cause) {
        setConfigurationReadError(errorMessage(cause, t("chatBranch.couldNotEdit")));
        return false;
      } finally {
        setEditing(null);
      }
    }
    // Freeze settings and evidence before the asynchronous Chat creation.
    // Retry repeats the failed request's own as-of date (null: none).
    const originDraft = draft;
    const originThreadId = activeThread?.id;
    const submittedDraftText = options?.draftText ?? submittedPrompt ?? prompt;
    const submittedChips = options?.submittedChips ? [...options.submittedChips] : [];
    const item = captureSubmission(text, files, bare ? null : options?.asOf === undefined ? draft?.asOf : options.asOf, options?.deepResearch);
    if (retry) item.replaceLastExchange = retry;
    if (bare) { item.pins = []; delete item.selectedArtifact; }
    const memoryChoice = { ...memoryChoices.current };
    let composerModel: ComposerModelForSend | undefined;
    if (onResolveModelSelection) {
      try {
        const selection = await onResolveModelSelection();
        if (!selection.auto && !selection.model_profile_id) throw new Error(t("chatView.chooseAnAvailableModelInChatOrSettingsChat"));
        item.modelProfileId = selection.model_profile_id;
        item.thinkingLevel = selection.thinking_level;
        item.runOptions = { ...selection.run_options };
        composerModel = selection.composerModel;
        if ((!activeThread || isEmptyChatThreadId(activeThread.id)) && selection.memoryDefaults) {
          item.privateChat = memoryChoice.privateChat ?? !(selection.memoryDefaults.use_memory && selection.memoryDefaults.update_memory);
        }
        setConfigurationReadError(null);
      } catch (cause) {
        setConfigurationReadError(errorMessage(cause, t("chatView.couldNotReadConfigurationBeforeSending")));
        return false;
      }
    }
    if (modelNotice) onAcknowledgeModelNotice?.(modelNotice.id);
    let targetThread = !promoteBotDeep && activeThread && !isEmptyChatThreadId(activeThread.id) ? activeThread : undefined;
    if (!targetThread) {
      if (retry) return false;
      if (creatingThread.current) return false;
      creatingThread.current = true;
      promotingDraft.current = activeThread && isEmptyChatThreadId(activeThread.id) ? new Set(threads.map((thread) => thread.id)) : null;
      setIsCreatingThread(true);
      try {
        const draftView = promotingDraft.current ? draftViewKey() : null;
        targetThread = (await onCreateThread()) ?? undefined;
        if (targetThread && draftView && !promotingDraft.current?.has(targetThread.id)) promotedViews.current.set(targetThread.id, draftView);
        if (targetThread) {
          memoryChoices.current = { loupistId: loupist.id, threadId: targetThread.id, privateChat: item.privateChat };
          setPrivateChat(item.privateChat);
        }
      }
      finally { creatingThread.current = false; promotingDraft.current = null; setIsCreatingThread(false); }
    }
    if (!targetThread) return false;
    if (onStoreComposerModel && !await storeComposerModel(targetThread.id, composerModel)) return false;
    if (retry && draftSession.getSnapshot().queued[targetThread.id]?.some((entry) =>
      entry.replaceLastExchange?.assistant_message_id === retry.assistant_message_id,
    )) return true;
    updateQueued(targetThread.id, (items) => retry ? [item, ...items] : [...items, item]);
    if (!options?.preserveDraft && !bare) {
      if (promoteBotDeep && originDraft) {
        const currentPrompt = onDraftChange ? originDraft.prompt : promptRef.current;
        const remainingPrompt = remainingDraftPrompt(currentPrompt, submittedDraftText);
        const remainingChips = (originDraft.chips ?? []).filter((chip) => !submittedChips.includes(chip));
        if (onDraftChange) originDraft.prompt = remainingPrompt;
        originDraft.chips = remainingChips;
        if (selectedArtifact) onConsumeSelectedArtifact?.(selectedArtifact, originThreadId);
        onConsumeKnowledgePins?.(knowledgePins);
        if (visibleDraft.current === originDraft) setLocalPrompt(remainingPrompt);
        onDraftChange?.(remainingPrompt);
        onChipsChange?.(remainingChips);
      } else {
        consumeComposer(submittedDraftText, targetThread.id);
      }
    }
    if (draftSession.getSnapshot().holds[targetThread.id] === MEMORY_BUSY) return true;
    if (navigator.onLine === false) {
      // Offline (X11): the message waits in the queue and is sent when the connection returns.
      const threadId = targetThread.id;
      setQueueHoldByThread((current) => ({ ...current, [threadId]: t("chatError.waitingOffline") }));
      return true;
    }
    if (shownThreadId.current !== targetThread.id) setPendingSubmission({ threadId: targetThread.id, item });
    else void dispatchSubmissionRef.current(targetThread.id, item);
    return true;
  };

  // A request another surface asked to send here (plan 4.4): sent once, when its thread is open,
  // idle and has a model; until then it waits.
  const sentRequest = useRef<number | null>(null);
  useEffect(() => {
    if (!pendingSend || sentRequest.current === pendingSend.id) return;
    if (activeThread?.id !== pendingSend.threadId || isRunning || !selectedModelAvailable || !workspaceAvailable) return;
    sentRequest.current = pendingSend.id;
    void send(pendingSend.text, [], { bare: true }).finally(() => onPendingSendDone?.(pendingSend.id));
  });

  /** Continue an unfinished deep research reply: the host composes the message, the Skill and the limit. */
  const continueDeepResearch = () => { void send(deepResearchContinueText(), [], { bare: true, deepResearch: { kind: "continue" } }); };
  const deepAvailability = deepResearchAvailability({ accountConnected: !noAccount });
  // The running reply's deep research clock, from its `turn_budget` event, with its current step.
  const deepBudget = isRunning && lastMessage?.role === "assistant" && lastMessage.status === "streaming" ? lastMessage.turn_budget : undefined;
  const deepStep = deepBudget ? lastMessage?.progress?.items.filter(isActionItem).at(-1) : undefined;
  const deepWaiting = Boolean(
    deepBudget && (
      lastMessage?.progress?.questions?.some((question) => question.state === "waiting") ||
      lastMessage?.progress?.approvals?.some((approval) => approval.state === "waiting")
    ),
  );

  /** Try again repeats a link action or resends the user's request with current settings. */
  const retryFailed = () => {
    if (!workspaceAvailable || isRunning) return;
    const replyIndex = lastTurnMessageIndex(messages);
    const link = messages[lastTurnMessageIndex(messages, replyIndex)]?.handoff_action;
    if (link?.kind === "link") {
      if (retryingLink.current) return;
      retryingLink.current = true;
      setConfigurationReadError(null);
      void bridge.researchHandoffStart({ loupistId: loupist.id, connectionId: link.connectionId, ...composerChoices() })
        .then((receipt) => open({ kind: "chat", threadId: receipt.chatId }))
        .catch(() => setConfigurationReadError(t("link.startError")))
        .finally(() => { retryingLink.current = false; });
      return;
    }
    if (!selectedModelAvailable) return;
    void (async () => {
      const replay = await retryLast();
      if (!replay) return;
      const replayDeep: DeepResearchSend | undefined = deepSkillEnabled && selectsDeepResearch(replay.prompt) && replay.deepLimitMs
        ? { kind: "request", request: { minutes: deepResearchMinutes(limitMinutes(replay.deepLimitMs)) } }
        : undefined;
      await send(replay.prompt, replay.files, {
        preserveDraft: true,
        asOf: replay.asOf ?? null,
        replaceLastExchange: replay.replaceLastExchange,
        ...(replayDeep ? { deepResearch: replayDeep } : {}),
      });
    })();
  };
  // W17.5: a retired model (model_gone) is retried once with the default model by Rust within the same
  // turn; the answer then names the model it replaced. The renderer never resends.
  /** "Change" on the default-changed line opens the run-profile menu. */
  const [modelMenuRequest, setModelMenuRequest] = useState(0);

  const sendQueuedNow = (id: string) => {
    if (!activeThread?.id || isRunning) return;
    const item = (draftSession.getSnapshot().queued[activeThread.id] ?? []).find((entry) => entry.id === id);
    if (item) void dispatchSubmission(activeThread.id, item);
  };

  useEffect(() => {
    if (isRunning && activeThread?.id) {
      draftSession.update((current) => current.consumeThreads[activeThread.id] ? current : { ...current, consumeThreads: { ...current.consumeThreads, [activeThread.id]: true } });
    }
  }, [activeThread?.id, isRunning, draftSession]);

  useEffect(() => {
    if (isRunning) return;
    const threadId = activeThread?.id;
    if (!threadId || !draftSession.getSnapshot().consumeThreads[threadId]) {
      return;
    }
    const lastStatus = messagesRef.current.at(-1)?.status;
    if (
      lastStatus !== "complete" &&
      lastStatus !== "aborted" &&
      lastStatus !== "error"
    ) {
      return;
    }
    draftSession.update((current) => ({ ...current, consumeThreads: { ...current.consumeThreads, [threadId]: false } }));
    if (draftSession.getSnapshot().holds[threadId]) return;
    const delivered = draftSession.getSnapshot().steers[threadId] ?? [];
    commitSteers(delivered);
    if (lastStatus === "aborted" || lastStatus === "error") {
      setQueueHoldByThread((current) => ({ ...current, [threadId]: lastStatus === "aborted" ? REPLY_STOPPED : REPLY_FAILED }));
      return;
    }
    if (lastStatus !== "complete") return;
    if (!online) {
      setQueueHoldByThread((current) => ({ ...current, [threadId]: t("chatError.waitingOffline") }));
      return;
    }
    setQueueHoldByThread((current) => ({ ...current, [threadId]: null }));
    const [next] = draftSession.getSnapshot().queued[threadId] ?? [];
    if (next) setPendingSubmission({ threadId, item: next });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- coming back online is handled by the effect below; this one runs when a run settles.
  }, [
    activeThread?.id,
    draftSession,
    setQueueHoldByThread,
    commitSteers,
    isRunning,
    selectedModelProfileId,
    selectedRunOptions,
    selectedThinkingLevel,
    privateChat,
    queuedByThread,
    messages,
  ]);

  useEffect(() => {
    if (!online || isRunning || !activeThread?.id) return;
    const threadId = activeThread.id;
    if (draftSession.getSnapshot().holds[threadId] !== t("chatError.waitingOffline")) return;
    setQueueHoldByThread((current) => ({ ...current, [threadId]: null }));
    const [next] = draftSession.getSnapshot().queued[threadId] ?? [];
    if (next) setPendingSubmission({ threadId, item: next });
  }, [online, isRunning, activeThread?.id, draftSession, setQueueHoldByThread]);

  useEffect(() => {
    if (isRunning || !activeThread?.id) return;
    const threadId = activeThread.id;
    const delivered = steersByThread[threadId] ?? [];
    if (delivered.length === 0) return;
    const present = new Set(messages.map((message) => message.id));
    const remaining = delivered.filter((item) => !present.has(item.id));
    if (remaining.length === delivered.length) return;
    setSteersByThread((current) => ({ ...current, [threadId]: remaining }));
  }, [activeThread?.id, isRunning, messages, steersByThread, setSteersByThread]);

  const activeSteers = activeThread
    ? steersByThread[activeThread.id]
    : undefined;
  const visibleConversation = useMemo(() => {
    const steers = activeSteers ?? [];
    if (!isRunning || !steers.length) return withVisibleSteers(savingMessages, messageKeys, steers);
    // While the reply runs, guidance shows inside its timeline (S4) instead of as a message.
    const guided = new Set(steers.map((item) => item.id));
    const keep = savingMessages.map((message) => !guided.has(message.id));
    return { messages: savingMessages.filter((_, index) => keep[index]), messageKeys: messageKeys.filter((_, index) => keep[index]) };
  }, [activeSteers, isRunning, messageKeys, savingMessages]);
  const guidingTexts = useMemo(() => (isRunning ? (activeSteers ?? []).map((item) => item.text) : []), [activeSteers, isRunning]);
  const executionScope = useMemo(() => activeThread ? ({
    bridge, loupistId: loupist.id, threadId: activeThread.id, surface: activeThread.home ? "bot" as const : "session" as const, theme, active,
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the scope reads only the thread's id and kind; a refreshed thread object must not reset execution.
  }) : null, [active, activeThread?.id, activeThread?.home, bridge, loupist.id, theme]);
  /** A question from the morning message goes into the composer; it never sends. */
  /** A chart's or table's Ask puts its reference in the composer and hands it the keyboard, the caret after everything. */
  const askArtifact = useMemo(() => onSelectArtifact ? (artifact: ChatArtifactRef) => {
    onSelectArtifact(artifact);
    requestAnimationFrame(() => focusComposerAtEnd());
  } : undefined, [onSelectArtifact]);
  const quoteToComposer = useCallback((messageId: string, text: string) => {
    const chip = quoteChip(messageId, text);
    onChipsChange?.([...(draft?.chips ?? []).filter((existing) => existing.key !== chip.key), chip]);
    requestAnimationFrame(() => focusComposerAtEnd());
  }, [draft, onChipsChange]);
  const askFromMorningMessage = useCallback((question: string) => {
    setPrompt(question);
    requestAnimationFrame(() => focusComposerAtEnd());
  }, [setPrompt]);
  const editUser = useCallback((message: ChatMessage, index: number) => {
    const threadId = activeThread?.id;
    if (!threadId || isEmptyChatThreadId(threadId)) return;
    setPrompt(message.content);
    onAsOfChange?.(message.as_of);
    setEditing({ threadId, messageId: message.id, position: index, content: message.content });
    requestAnimationFrame(() => focusComposerAtEnd());
  }, [activeThread?.id, onAsOfChange, setPrompt]);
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
      setThreads(current => current.map(thread => thread.id === updated.id ? { ...thread, set_aside_memory: updated.set_aside_memory ?? [] } : thread));
    },
  }), [setAsideIds, firstDeclinedMessageId, saveOff, activeThread?.id, bridge, loupist.id, setThreads]);
  const conversation = <ChatExecutionProvider key={`${loupist.id}:${viewKey}`} value={executionScope}><WorkspaceFileProvider value={executionScope}><ArtifactReadLinksProvider messages={visibleConversation.messages}><ChatSetAsideProvider value={setAside}><ChatConversation
    active={active}
    messages={visibleConversation.messages}
    messageKeys={visibleConversation.messageKeys}
    loupistName={loupist.name}
    loupistAvatar={loupist.avatar}
    workspacePath={loupist.workspace_path}
    loupistId={loupist.id}
    chatId={activeThread?.id}
    progressFocus={progressFocus}
    threads={threads}
    onSkipSave={skipSave}
    skippingSaves={skippingSaves}
    onReadWorldJob={onReadWorldJob}
    onWorldChanged={onWorldChanged}
    onSuggestion={askFromMorningMessage}
    onResultFeedback={text => {
      if (isRunning || editing || selectedArtifact || knowledgePins.length) askFromMorningMessage(text);
      else void send(text, [], { preserveDraft: true, asOf: null }).then(sent => { if (!sent) askFromMorningMessage(text); });
    }}
    onQuote={onChipsChange ? quoteToComposer : undefined}
    loupistTemplate={loupist.template}
    accountConnected={accountConnected}
    onConnectAccount={onOpenModelSettings ? openModelSettings : undefined}
    onOpenFollowing={onOpenFollowing}
    guiding={guidingTexts}
    home={activeThread?.home}
    // A Look back draft already holds its question; generic starters would compete with it.
    offerQuestions={!(draft?.asOf && knowledgePins.some((pin) => pin.kind === "journal"))}
    run={{ running: isRunning, stopping: localIsStopping }}
    onAskArtifact={askArtifact}
    onReadAttachment={readAttachment}
    mentionSkills={composerSkills}
    mentionPlugins={composerPlugins}
    bridge={bridge}
    onEditUser={editUser}
    versions={activeThread?.versions ?? []}
    // Switching versions waits for a reply that is still saving to Memory.
    onSwitchVersion={isRunning || replySaving || !activeThread?.id ? undefined : (versionId) => {
      const threadId = activeThread.id;
      setEditing(null);
      void bridge.chatVersionSwitch({ loupist_id: loupist.id, thread_id: threadId, version_id: versionId })
        .then(replaceThread)
        .catch((cause) => setConfigurationReadError(errorMessage(cause, t("chatBranch.couldNotSwitch"))));
    }}
    providerLabel={providerLabel}
    retryAttempt={retryAttempt}
    onProviderAction={providerAction}
    onRetry={retryFailed}
    composerChoices={composerChoices}
    researchSessions={activeThread?.home ? threads : undefined}
    runningLinks={activeThread?.home ? runningLinks : undefined}
    onDeepContinue={activeThread?.home ? undefined : continueDeepResearch}
    deepContinueBlocked={deepAvailability.available ? undefined : deepAvailability.reason}
  /></ChatSetAsideProvider></ArtifactReadLinksProvider></WorkspaceFileProvider></ChatExecutionProvider>;

  return (
    <OpenProvider open={open}>
    <section className="chat-layout" ref={activitySheet.layoutRef} data-activity={activitySheet.open ? activitySheet.placement : undefined} aria-label={t("chatView.chatWithLoupist")}>
      <ChatLightboxProvider key={viewKey} messages={visibleConversation.messages} onRead={readAttachment} onAddToQuestion={addToQuestion}>
      <div className="chat-workspace" data-surface={activeThread?.home ? "bot" : "session"}>
        {activeRecoveredRun ? <header className="workspace-heading is-status">
          <div className="workspace-chat-title">
            <div className="thread-statuses">
              <div className="memory-state" role="status">
                <span className="status-dot on" />
                {activeRecoveredRun.abort_requested
                  ? t("chatView.stopping")
                  : activeRecoveredRun.status === "reconciling"
                    ? t("chatView.updatingTheAnswer")
                    : t("chatView.stillWorking")}
              </div>
            </div>
          </div>
        </header> : null}
        {deepBudget ? <DeepResearchHeader budget={deepBudget} stopping={localIsStopping} waiting={deepWaiting} onStop={abortActiveRun}>
          {deepStep ? <p className="deep-research-header-step">{actionLabel(deepStep)}</p> : null}
        </DeepResearchHeader> : null}
        <div className="chat-body">
        <div className="chat-reading-pane">
        <ChatWorkingContext
          key={`${loupist.id}:${viewKey}`}
          bridge={bridge}
          loupistId={loupist.id}
          chatId={activeThread?.id ?? ""}
          isRunning={isRunning}
          updateKey={`${messages.at(-1)?.id ?? ""}:${messages.at(-1)?.status ?? ""}`}
          onAskForChange={() => {
            setPrompt(prompt.trim() ? t("chatView.appendWorkingNoteRequest", { prompt: prompt }) : t("chatView.iDLikeToChangeTheWorkingNote"));
            requestAnimationFrame(() => focusComposerAtEnd());
          }}
        >
        {!online ? <p className="chat-offline-banner" role="status">{t("chatError.offline")}</p>
          : lastMessage?.role === "assistant" && lastMessage.offline_reads ? <p className="chat-offline-banner" role="status">{t("chatError.offlineReads")}</p> : null}
        {conversation}
        </ChatWorkingContext>

        {activeThread && !isEmptyChatThreadId(activeThread.id) && (
          <ChatPendingQueue
            models={modelCatalog?.models ?? []}
            queued={queuedByThread[activeThread.id] ?? []}
            holdReason={queueHoldByThread[activeThread.id]}
            onRemove={(id) =>
              updateQueued(activeThread.id, (items) =>
                items.filter((item) => item.id !== id),
              )
            }
            onEdit={(id, text) =>
              updateQueued(activeThread.id, (items) =>
                items.map((item) => {
                  if (item.id !== id || item.text === text) return item;
                  const edited = { ...item, text };
                  delete edited.replaceLastExchange;
                  return edited;
                }),
              )
            }
            onMove={(id, offset) =>
              updateQueued(activeThread.id, (items) => {
                const index = items.findIndex((item) => item.id === id);
                const nextIndex = index + offset;
                if (index < 0 || nextIndex < 0 || nextIndex >= items.length) {
                  return items;
                }
                const next = [...items];
                const [moved] = next.splice(index, 1);
                next.splice(nextIndex, 0, moved!);
                return next;
              })
            }
            onSendNow={sendQueuedNow}
            canSendNow={!isRunning && workspaceAvailable && selectedModelAvailable}
            blockedReason={isRunning ? undefined : !workspaceAvailable ? t("chatView.reconnectTheWorkspaceFolderToSendMessages") : !selectedModelAvailable ? t("chatComposer.connectAModelProvider") : undefined}
            offline={!online}
          />
        )}

        {workspaceAvailable && (configurationError || configurationReadError) ? <aside className="chat-model-setup-notice" role="alert"><InfoIcon aria-hidden="true" /><p>{configurationError ?? configurationReadError}</p>{onOpenChatPreferences ? <Button variant="ghost" size="sm" onClick={onOpenChatPreferences}><Settings2Icon />{t("chatView.chatPreferencesForThisLoupist")}</Button> : null}</aside> : null}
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
        {editing && editing.threadId === activeThread?.id ? <p className="chat-editing-note" role="status">
          <span>{t("chatBranch.editing")}</span>
          <button type="button" onClick={() => { setEditing(null); setPrompt(""); focusComposerOnceGone(); }}>{t("chatBranch.cancel")}</button>
        </p> : null}
        {active && activeThread?.home && attentionItems && onOpenAttention && <BotNeedsYou loupistId={loupist.id} items={attentionItems.filter(item => item.loupistId === loupist.id || item.kind === "savedKeyPermission")} bridge={bridge} onOpen={onOpenAttention} onAsk={askFromMorningMessage} />}
        <ChatComposer
          key={viewKey}
          attachmentDraft={draft}
          placeholder={[...loupist.name].length > 24 ? t("chatComposer.askYourLoupist") : t("chatComposer.askLoupistToAddContextForCommands", { loupistName: loupist.name })}
          prompt={prompt}
          privateChat={privateChat}
          isRunning={isRunning}
          isSaving={Boolean(saving)}
          isStopping={
            localIsStopping || Boolean(activeRecoveredRun?.abort_requested)
          }
          error={error}
          sendDisabledReason={workspaceAvailable ? undefined : t("chatView.reconnectTheWorkspaceFolderToSendMessages")}
          streamAnnouncement={streamAnnouncement}
          models={composerModels}
          providers={composerProviders}
          modelSelection={composerSelection}
          skills={composerSkills}
          plugins={composerPlugins}
          selectedArtifact={selectedArtifact}
          onClearSelectedArtifact={onClearSelectedArtifact}
          knowledgePins={knowledgePins}
          chips={draft?.chips ?? NO_CHIPS}
          onChipsChange={(chips: ComposerChip[]) => onChipsChange?.(chips)}
          onSearchContext={(query) => searchComposerContext(
            bridge,
            loupist.id,
            activeThread && !isEmptyChatThreadId(activeThread.id) ? activeThread.id : null,
            query,
            composerPlugins,
          )}
          onAddKnowledgePin={onAddKnowledgePin}
          mapScreenshot={mapScreenshot}
          readClipboardImage={() => bridge.clipboardReadImage()}
          evidenceSources={evidenceSources}
          onSelectArtifact={onSelectArtifact}
          onRemoveKnowledgePin={onRemoveKnowledgePin}
          onPromptChange={setPrompt}
          onPrivateChatChange={(value) => { memoryChoices.current.privateChat = value; setPrivateChat(value); }}
          onModelSelectionChange={onModelSelectionChange}
          modelName={modelName}
          modelIsDefault={modelIsDefault}
          noAccount={noAccount}
          onChooseDefault={chooseDefault}
          onSend={(next, files, draftText, deepResearch, submittedChips) => send(next, files, { draftText, submittedChips, ...(deepResearch ? { deepResearch: { kind: "request", request: deepResearch } } : {}) })}
          onFollowUp={enqueueFollowUp}
          deepResearchDefaultMinutes={memoryDefaults?.deep_research_minutes}
          onAbort={abortActiveRun}
          onOpenModelSettings={onOpenModelSettings ? (noAccount ? connectAccount : openModelSettings) : undefined}
          onOpenUsage={openUsage}
          openModelMenuSignal={modelMenuRequest}
          asOf={draft?.asOf}
          onAsOfChange={onAsOfChange}
          incomingFiles={incomingFiles?.composerKey === composerKey ? incomingFiles : undefined}
          onIncomingFilesTaken={takeIncomingFiles}
          layerOpen={activitySheet.open && activitySheet.placement === "overlay"}
          skillsLoaded={composerSkillsLoaded}
          showDeepToggle={Boolean(!activeThread?.home && messages.length === 0)}
          blockedSendReason={configurationError}
        />
        </div>
        </div>
      </div>
      <ActivitySheet sheet={activitySheet} loupist={loupist} messages={savingMessages} threads={threads} running={isRunning} rail={rail} bridge={bridge} execution={executionScope}
        onOpenUsing={openRailUsing} onOpenFile={openRailFile} onShowOnMap={showOnMap} onWorldChanged={onWorldChanged} />
      {activeThread?.home ? <StandingSheet open={standingOpen} loupistId={loupist.id} bridge={bridge} onClose={() => setStandingOpen(false)} /> : null}
      </ChatLightboxProvider>
    </section>
    </OpenProvider>
  );
}
