import i18n from "@/i18n";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Chat } from "@ai-sdk/react";
import type { FileUIPart } from "ai";
import { errorMessage } from "../../lib/errors";
import { usableCatalogModel, visibleCatalogModels } from "../../lib/modelSelection";
import { isEmptyChatThreadId } from "../../app/emptyChat";
import { useOnline } from "../../app/useOnline";
import type { ChatDraft, ChatSessionDrafts } from "../../app/useChatDrafts";
import { focusComposerAtEnd } from "./focusComposer";
import {
  createChatDraftSession,
  MEMORY_BUSY,
  OFFLINE_WAIT,
  type StoredQueueHold,
} from "../../chat/draftSession";
import type { ChatAdmission, ChatSubmission } from "../../chat/submission";
import {
  classifySendAction,
  draftViewKey,
  planPostSendDraftCleanup,
  resolveQueueHoldOnSettle,
  transitionDraftViewState,
  type DraftViewState,
} from "../../chat/submissionPlan";
import { lastTurnMessageIndex } from "../../chat/turnMessages";
import type { VisibleSteer } from "../../chat/visibleSteers";
import type { LoupistUIMessage } from "../../chat/ai-sdk";
import type { ComposerChip } from "../../chat/composerChips";
import {
  deepResearchContinueText,
  deepResearchMinutes,
  limitMinutes,
  selectsDeepResearch,
  type DeepResearchRequest,
  type DeepResearchSend,
} from "./deepResearch";
import type { QueuedChatMessage } from "./ChatPendingQueue";
import type {
  ChatArtifactRef,
  ChatArtifactSelection,
  ChatKnowledgePin,
  ChatMessage,
  ChatThread,
  ConfigSnapshot,
  KnowledgePin,
  LoupistBridge,
  LoupistSummary,
  ModelCatalog,
  ModelRunSelection,
  ResearchHandoffChoices,
} from "../../types";

const t = i18n.getFixedT(null, "chat");

export type ComposerModelForSend = { selection: ModelRunSelection | null; lastSent: ModelRunSelection };

/**
 * A control that removes itself leaves focus on the page; the composer takes it once the control is gone.
 */
export const focusComposerOnceGone = () => requestAnimationFrame(() => {
  const focused = document.activeElement;
  if (focused && focused !== document.body && focused.isConnected) return;
  focusComposerAtEnd();
});

const chatPins = (pins: readonly KnowledgePin[]): ChatKnowledgePin[] =>
  pins.map((pin) => ({
    kind: pin.kind,
    recordId: pin.recordId ?? null,
    revisionId: pin.revisionId ?? null,
    objectId: pin.objectId,
    spanId: pin.spanId ?? null,
    ...(pin.selection ? { selection: pin.selection } : {}),
    label: pin.label,
  }));

type SubmitChat = (
  threadId: string,
  text: string,
  privateChat: boolean,
  modelProfileId: string,
  thinkingLevel: string,
  runOptions: Record<string, string>,
  files: FileUIPart[],
  pins: ChatKnowledgePin[],
  selectedArtifact?: ChatArtifactSelection,
  asOf?: string,
  deepResearch?: ChatSubmission["deepResearch"],
  replaceLastExchange?: ChatSubmission["replaceLastExchange"],
) => Promise<ChatAdmission>;

type RetryReplay = {
  prompt: string;
  files: FileUIPart[];
  replaceLastExchange: NonNullable<ChatSubmission["replaceLastExchange"]>;
  asOf?: string;
  deepLimitMs?: number;
};

/** Values an in-flight send reads again after `await`, so a committed Chat is the one that receives the message. */
type LiveDispatch = {
  loupistId: string;
  submit: SubmitChat;
  chat: Chat<LoupistUIMessage>;
  modelCatalog: ModelCatalog | null;
  workspaceAvailable: boolean;
  onModelUsed: (selection: ModelRunSelection) => void;
  onWaitForMemory?: (loupistId: string, threadId: string, resume: () => boolean) => void;
};

/** The SDK Chat and submit callback that own one thread. A later visit must not reuse them for that thread's text. */
type BoundDispatch = {
  loupistId: string;
  submit: SubmitChat;
  chat: Chat<LoupistUIMessage>;
};

type SendOptions = {
  draftText?: string;
  submittedChips?: readonly ComposerChip[];
  preserveDraft?: boolean;
  asOf?: string | null;
  bare?: boolean;
  deepResearch?: DeepResearchSend;
  replaceLastExchange?: QueuedChatMessage["replaceLastExchange"];
};

/** Latest assistant identity. A refused admission removes only its optimistic user turn. */
function assistantSettlement(messages: readonly ChatMessage[]): { key: string; status: string | undefined } {
  let count = 0;
  let id = "";
  let status: string | undefined;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    count += 1;
    id = message.id;
    status = message.status;
  }
  return { key: `${count}:${id}`, status };
}

/**
 * Draft identity, the outbox, and send. Dispatch reads `liveRef` after every await so a new
 * session's Chat receives the message that created it. Draft cleanup stays on the draft the
 * send started from, which is the surface the user was typing into.
 */
export function useChatSubmission({
  bridge,
  chat,
  loupist,
  threads,
  activeThread,
  activeThreadId,
  messages,
  isRunning,
  stopping = false,
  memorySaving,
  submit,
  steer,
  commitSteers,
  retryLast,
  replaceThread,
  deepSkillEnabled,
  onOpenChat,
  onCreateThread,
  onWaitForMemory,
  knowledgePins,
  selectedArtifact,
  onConsumeSelectedArtifact,
  onConsumeKnowledgePins,
  modelCatalog,
  modelSelection,
  memoryDefaults,
  configurationReady = true,
  modelNotice = null,
  onAcknowledgeModelNotice,
  hostAuto = false,
  initialPrompt,
  pendingSend,
  onPendingSendDone,
  draft,
  sessionDrafts,
  onDraftChange,
  onChipsChange,
  onAsOfChange,
  onModelUsed,
  onResolveModelSelection,
  onStoreComposerModel,
}: {
  bridge: LoupistBridge;
  chat: Chat<LoupistUIMessage>;
  loupist: LoupistSummary;
  threads: ChatThread[];
  activeThread: ChatThread | undefined;
  activeThreadId: string | null;
  messages: ChatMessage[];
  isRunning: boolean;
  /** The user pressed Stop. Admission that has not produced a new assistant still counts. */
  stopping?: boolean;
  memorySaving: boolean;
  submit: SubmitChat;
  steer: (text: string) => Promise<VisibleSteer | null>;
  commitSteers: (steers: VisibleSteer[]) => void;
  retryLast: () => Promise<RetryReplay | null>;
  replaceThread: (thread: ChatThread) => void;
  deepSkillEnabled: boolean;
  onOpenChat: (threadId: string) => void;
  onCreateThread: () => Promise<ChatThread | null>;
  onWaitForMemory?: (loupistId: string, threadId: string, resume: () => boolean) => void;
  knowledgePins: KnowledgePin[];
  selectedArtifact?: ChatArtifactRef;
  onConsumeSelectedArtifact?: (artifact: ChatArtifactRef, threadId?: string) => void;
  onConsumeKnowledgePins?: (pins: KnowledgePin[]) => void;
  modelCatalog: ModelCatalog | null;
  modelSelection: ModelRunSelection;
  memoryDefaults?: { use_memory: boolean; update_memory: boolean; thinking_level?: string | null; run_options?: Record<string, string>; deep_research_minutes?: number };
  configurationReady?: boolean;
  modelNotice?: ConfigSnapshot["defaultModelChange"] | null;
  onAcknowledgeModelNotice?: (id: string) => void;
  hostAuto?: boolean;
  initialPrompt?: string;
  pendingSend?: { id: number; threadId: string; text: string };
  onPendingSendDone?: (id: number) => void;
  draft?: ChatDraft;
  sessionDrafts?: ChatSessionDrafts;
  onDraftChange?: (prompt: string) => void;
  onChipsChange?: (chips: ComposerChip[]) => void;
  onAsOfChange?: (asOf: string | undefined) => void;
  onModelUsed: (selection: ModelRunSelection) => void;
  onResolveModelSelection?: () => Promise<ModelRunSelection & { auto?: boolean; composerModel?: ComposerModelForSend; memoryDefaults?: { use_memory: boolean; update_memory: boolean } }>;
  onStoreComposerModel?: (threadId: string, model?: ComposerModelForSend) => Promise<void>;
}) {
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
  const draftSession = useSyncDraftSession(sessionDrafts);
  const { queued: queuedByThread, steers: steersByThread, holds: queueHoldByThread, consumeThreads, ready: readyByThread } = useSyncExternalStore(draftSession.subscribe, draftSession.getSnapshot);
  const setSteers = useCallback((updater: (current: Record<string, VisibleSteer[]>) => Record<string, VisibleSteer[]>) => {
    draftSession.update((current) => ({ ...current, steers: updater(current.steers) }));
  }, [draftSession]);
  const setQueueHold = useCallback((updater: (current: Record<string, StoredQueueHold>) => Record<string, StoredQueueHold>) => {
    draftSession.update((current) => ({ ...current, holds: updater(current.holds) }));
  }, [draftSession]);
  const creatingThread = useRef(false);
  /** Chats that existed before this send turns an empty draft into a saved session. */
  const promotingDraft = useRef<Set<string> | null>(null);
  const [isCreatingThread, setIsCreatingThread] = useState(false);
  const [configurationReadError, setConfigurationReadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ threadId: string; messageId: string; position: number; content: string } | null>(null);
  const admitting = useRef(new Set<string>());
  const retryingLink = useRef(false);
  const [viewState, setViewState] = useState<DraftViewState>(() => ({
    shownThreadId: activeThread?.id,
    serial: 0,
    promotedViews: new Map(),
  }));
  let view = viewState;
  if (view.shownThreadId !== activeThread?.id) {
    const next = transitionDraftViewState(view, activeThread?.id, promotingDraft.current);
    setViewState(next);
    view = next;
  }
  const shownRef = useRef(view.shownThreadId);
  shownRef.current = view.shownThreadId;
  const serialRef = useRef(view.serial);
  serialRef.current = view.serial;
  const viewKey = draftViewKey(view, activeThread?.id);
  const online = useOnline();
  const selectedModelProfileId = modelSelection.model_profile_id;
  const selectedModelAvailable = configurationReady && Boolean(usableCatalogModel(modelCatalog, selectedModelProfileId));
  const workspaceAvailable = loupist.availability.status === "available";
  const requestProfile = hostAuto ? "" : selectedModelProfileId;
  const requestLevel = hostAuto ? memoryDefaults?.thinking_level ?? "" : modelSelection.thinking_level;
  const requestOptions = hostAuto ? memoryDefaults?.run_options ?? {} : modelSelection.run_options;
  const requestOptionsKey = JSON.stringify(requestOptions);
  const liveRef = useRef<LiveDispatch>(null!);
  liveRef.current = {
    loupistId: loupist.id,
    submit,
    chat,
    modelCatalog,
    workspaceAvailable,
    onModelUsed,
    onWaitForMemory,
  };
  /** Pre-admission work (model lookup, creating a thread) must not continue after this visit is gone. */
  const mountedRef = useRef(true);
  const visitEpoch = useRef(0);
  const visitKey = `${loupist.id}:${activeThread?.id ?? ""}`;
  const visitKeyRef = useRef(visitKey);
  if (visitKeyRef.current !== visitKey) {
    visitKeyRef.current = visitKey;
    visitEpoch.current += 1;
  }
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      visitEpoch.current += 1;
    };
  }, []);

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

  const updateQueued = useCallback((threadId: string, updater: (items: QueuedChatMessage[]) => QueuedChatMessage[]) => {
    draftSession.update((current) => {
      const items = updater(current.queued[threadId] ?? []);
      const ready = current.ready[threadId];
      const kept = new Set(items.map((item) => item.id));
      const nextReady = ready?.filter((id) => kept.has(id));
      const readyChanged = ready != null && nextReady != null && nextReady.length !== ready.length;
      return {
        ...current,
        queued: { ...current.queued, [threadId]: items },
        holds: !items.length && current.holds[threadId] === MEMORY_BUSY ? { ...current.holds, [threadId]: null } : current.holds,
        ...(readyChanged ? { ready: { ...current.ready, [threadId]: nextReady } } : {}),
      };
    });
  }, [draftSession]);

  const dispatchSubmission = useCallback(async (threadId: string, item: QueuedChatMessage, owner?: BoundDispatch) => {
    const live = liveRef.current;
    // Availability follows the current catalog and workspace. The Chat and submit stay with the thread that queued the text.
    const bound: BoundDispatch = owner ?? { loupistId: live.loupistId, submit: live.submit, chat: live.chat };
    const waitForMemory = live.onWaitForMemory;
    if (navigator.onLine === false) {
      setQueueHold((current) => ({ ...current, [threadId]: OFFLINE_WAIT }));
      return;
    }
    const modelAvailable = visibleCatalogModels(live.modelCatalog).some(
      (model) => (!item.modelProfileId || model.id === item.modelProfileId) && model.credential_source !== "missing",
    );
    if (!live.workspaceAvailable || !modelAvailable) {
      setQueueHold((current) => ({
        ...current,
        [threadId]: live.workspaceAvailable
          ? t("chatView.connectTheQueuedMessageSModelProviderBeforeSending")
          : t("chatView.reconnectTheWorkspaceFolderBeforeSendingQueuedMessagesWere"),
      }));
      return;
    }
    if (admitting.current.has(item.id)) return;
    admitting.current.add(item.id);
    setQueueHold((current) => ({ ...current, [threadId]: null }));
    if (item.modelProfileId) live.onModelUsed({ model_profile_id: item.modelProfileId, thinking_level: item.thinkingLevel, run_options: item.runOptions });
    // Stop during this await advances the generation and installs its own hold.
    const generationAtDispatch = draftSession.getSnapshot().terminalGeneration[threadId] ?? 0;
    const receipt = await bound.submit(
      threadId, item.text, item.privateChat, item.modelProfileId, item.thinkingLevel, item.runOptions,
      item.files, item.pins, item.selectedArtifact, item.asOf, item.deepResearch, item.replaceLastExchange,
    );
    admitting.current.delete(item.id);
    if (receipt.accepted) {
      updateQueued(threadId, (items) => items.filter((entry) => entry.id !== item.id));
      // The view may already be on another chat. This thread still owns the run,
      // so its stop or failure settles once on return. A refusal does not.
      const owned = `accepted:${receipt.runId}`;
      draftSession.update((current) => {
        if (current.consumeThreads[threadId] && current.terminalRun[threadId] === "open") return current;
        return {
          ...current,
          consumeThreads: { ...current.consumeThreads, [threadId]: true },
          terminalRun: { ...current.terminalRun, [threadId]: "open" },
          openedAssistant: { ...current.openedAssistant, [threadId]: owned },
        };
      });
      if (item.replaceLastExchange && shownRef.current === threadId) focusComposerOnceGone();
    } else if (receipt.code === "memory_busy") {
      if (!draftSession.getSnapshot().queued[threadId]?.length) return;
      // A newer stop or failure already holds the queue. Leave it, and do not arm a Memory waiter.
      if ((draftSession.getSnapshot().terminalGeneration[threadId] ?? 0) !== generationAtDispatch) return;
      setQueueHold((current) => ({ ...current, [threadId]: MEMORY_BUSY }));
      const waiterOwner = bound;
      waitForMemory?.(waiterOwner.loupistId, threadId, () => {
        const { queued, holds } = draftSession.getSnapshot();
        const next = queued[threadId]?.[0];
        if (!next || holds[threadId] !== MEMORY_BUSY) return true;
        const busy = waiterOwner.chat.status === "submitted" || waiterOwner.chat.status === "streaming";
        if (navigator.onLine === false || busy) return false;
        void dispatchSubmission(threadId, next, waiterOwner);
        return true;
      });
    } else {
      const reason = t("chatView.retainedRequestError", { error: receipt.error });
      setQueueHold((current) => ({ ...current, [threadId]: reason }));
    }
  }, [draftSession, setQueueHold, updateQueued]);

  const markReady = useCallback((threadId: string, itemId: string) => {
    draftSession.update((current) => {
      const ready = current.ready[threadId] ?? [];
      if (ready.includes(itemId)) return current;
      return { ...current, ready: { ...current.ready, [threadId]: [...ready, itemId] } };
    });
  }, [draftSession]);
  const dropReady = useCallback((threadId: string, itemId: string) => {
    draftSession.update((current) => {
      const ready = current.ready[threadId] ?? [];
      if (!ready.includes(itemId)) return current;
      return { ...current, ready: { ...current.ready, [threadId]: ready.filter((id) => id !== itemId) } };
    });
  }, [draftSession]);

  const composerChoices = useCallback((): ResearchHandoffChoices => ({
    modelProfileId: requestProfile,
    thinkingLevel: requestLevel,
    runOptions: { ...requestOptions },
    useMemory: !privateChat,
    updateMemory: !privateChat,
  // eslint-disable-next-line react-hooks/exhaustive-deps -- run options compare by value
  }), [requestProfile, requestLevel, requestOptionsKey, privateChat]);

  const captureSubmission = (text: string, files: FileUIPart[], asOf: string | null | undefined = draft?.asOf, deepResearch?: DeepResearchSend): QueuedChatMessage => ({
    id: crypto.randomUUID(),
    text,
    createdAt: new Date().toISOString(),
    ...(asOf ? { asOf } : {}),
    ...(deepResearch ? { deepResearch } : {}),
    privateChat,
    modelProfileId: requestProfile,
    thinkingLevel: requestLevel,
    runOptions: { ...requestOptions },
    files: files.map((file) => ({ ...file })),
    pins: chatPins(knowledgePins),
    selectedArtifact: selectedArtifact && { artifact_id: selectedArtifact.artifact_id, revision: selectedArtifact.revision },
  });
  const withArtifactRange = (raw: string) => {
    const text = raw.trim();
    return text && selectedArtifact?.selected_range && !text.includes(t("chatView.chartRange", selectedArtifact.selected_range))
      ? t("chatView.withChartRange", { text, ...selectedArtifact.selected_range })
      : text;
  };
  const applyCleanup = (
    target: ChatDraft | undefined,
    submittedText: string,
    threadId: string | undefined,
    promoteBotDeep: boolean,
    submittedChips: readonly ComposerChip[],
    originThreadId?: string,
  ) => {
    if (selectedArtifact) onConsumeSelectedArtifact?.(selectedArtifact, promoteBotDeep ? originThreadId : threadId);
    onConsumeKnowledgePins?.(knowledgePins);
    const currentPrompt = target && onDraftChange ? target.prompt : promptRef.current;
    const cleanup = planPostSendDraftCleanup({
      promoteBotDeep,
      currentPrompt,
      submittedText,
      chips: target?.chips ?? [],
      submittedChips,
      hasArtifact: Boolean(selectedArtifact),
      originThreadId,
      targetThreadId: threadId,
    });
    if (!target) {
      if (cleanup.remainingPrompt !== promptRef.current) setPrompt(cleanup.remainingPrompt);
      return;
    }
    if (promoteBotDeep || cleanup.remainingPrompt !== currentPrompt) {
      if (onDraftChange) target.prompt = cleanup.remainingPrompt;
      if (visibleDraft.current === target) setLocalPrompt(cleanup.remainingPrompt);
      onDraftChange?.(cleanup.remainingPrompt);
    }
    if (promoteBotDeep || submittedChips.length > 0) {
      const remaining = (target.chips ?? []).filter((chip) => !submittedChips.includes(chip));
      target.chips = [...remaining];
      // The visible composer owns local feedback. A departed draft still loses only the chips this send took.
      if (visibleDraft.current === target && mountedRef.current) onChipsChange?.([...remaining]);
    }
  };
  const storeComposerModel = async (threadId: string, model?: ComposerModelForSend) => {
    try {
      await onStoreComposerModel?.(threadId, model);
      if (mountedRef.current) setConfigurationReadError(null);
      return true;
    } catch (cause) {
      if (mountedRef.current) setConfigurationReadError(errorMessage(cause, t("chatView.couldNotReadConfigurationBeforeSending")));
      return false;
    }
  };

  const sendRef = useRef<(submittedPrompt?: string, files?: FileUIPart[], options?: SendOptions) => Promise<boolean>>(async () => false);

  const enqueueFollowUp = async (submittedText = prompt, files: FileUIPart[] = [], draftText?: string, deepResearch?: DeepResearchRequest, submittedChips?: readonly ComposerChip[]): Promise<boolean> => {
    if (activeThread?.home && deepResearch && deepSkillEnabled) {
      return sendRef.current(submittedText, files, { draftText, submittedChips, deepResearch: { kind: "request", request: deepResearch } });
    }
    const text = withArtifactRange(submittedText);
    if (!isRunning || (!text && !files.length) || !activeThread?.id || !selectedModelAvailable || !workspaceAvailable) return false;
    const threadId = activeThread.id;
    const item = captureSubmission(text, files, draft?.asOf, deepResearch && { kind: "request", request: deepResearch });
    if (onStoreComposerModel && !await storeComposerModel(threadId)) return false;
    draftSession.update((current) => ({
      ...current,
      queued: { ...current.queued, [threadId]: [...(current.queued[threadId] ?? []), item] },
      holds: { ...current.holds, [threadId]: null },
      consumeThreads: { ...current.consumeThreads, [threadId]: true },
    }));
    applyCleanup(draft, draftText ?? submittedText, threadId, false, []);
    return true;
  };

  /**
   * `bare`: a request another surface wrote. It carries none of the composer's pins, chart, as-of date
   * or edit, never joins a running reply, and leaves the composer as it is.
   */
  const send = async (submittedPrompt?: string, files: FileUIPart[] = [], options?: SendOptions): Promise<boolean> => {
    const startedVisit = visitEpoch.current;
    // Before configuration lookup or any other await. A stop during that work
    // advances this counter even when the hold symbol stays the same.
    const intentThreadId = activeThread?.id && !isEmptyChatThreadId(activeThread.id) ? activeThread.id : undefined;
    const generationAtIntent = intentThreadId === undefined
      ? undefined
      : draftSession.getSnapshot().terminalGeneration[intentThreadId] ?? 0;
    const bare = Boolean(options?.bare);
    const retry = options?.replaceLastExchange;
    const text = bare || retry ? (submittedPrompt ?? "").trim() : withArtifactRange(submittedPrompt ?? prompt);
    const deep = options?.deepResearch?.kind === "request" ? options.deepResearch.request : undefined;
    const action = classifySendAction({
      hasText: Boolean(text),
      hasFiles: files.length > 0,
      workspaceAvailable,
      modelAvailable: selectedModelAvailable,
      running: isRunning,
      bare,
      retry: Boolean(retry),
      home: Boolean(activeThread?.home),
      deepSkillEnabled,
      selectsDeep: options?.deepResearch?.kind === "request" || selectsDeepResearch(text),
      saving: memorySaving,
      hasArtifact: Boolean(selectedArtifact),
      hasPins: knowledgePins.length > 0,
      hasDeepRequest: Boolean(deep),
      hasThread: Boolean(activeThread?.id),
      emptyThread: !activeThread?.id || isEmptyChatThreadId(activeThread.id),
    });
    if (action === "noop") return false;
    if (action === "enqueue") return enqueueFollowUp(text, files, options?.draftText, deep);
    if (action === "steer") {
      const threadId = activeThread?.id;
      if (!threadId) return false;
      const originDraft = draft;
      const submittedChips = options?.submittedChips ? [...options.submittedChips] : [];
      const receipt = await steer(text);
      if (receipt) {
        commitSteers([receipt]);
        setSteers((current) => ({ ...current, [threadId]: [...(current[threadId] ?? []), receipt] }));
        if (!options?.preserveDraft) applyCleanup(originDraft, options?.draftText ?? submittedPrompt ?? prompt, threadId, false, submittedChips);
      }
      return Boolean(receipt);
    }
    const promoteBotDeep = action === "promote_bot_deep";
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
    const originDraft = draft;
    const originThreadId = activeThread?.id;
    const needsThread = promoteBotDeep || !activeThread || isEmptyChatThreadId(activeThread.id);
    const submittedDraftText = options?.draftText ?? submittedPrompt ?? prompt;
    const submittedChips = options?.submittedChips ? [...options.submittedChips] : [];
    const item = captureSubmission(text, files, bare ? null : options?.asOf === undefined ? draft?.asOf : options.asOf, options?.deepResearch);
    if (retry) item.replaceLastExchange = retry;
    if (bare) { item.pins = []; delete item.selectedArtifact; }
    const memoryChoice = { ...memoryChoices.current };
    let composerModel: ComposerModelForSend | undefined;
    const visitLeft = () => !mountedRef.current || visitEpoch.current !== startedVisit;
    if (onResolveModelSelection) {
      try {
        const selection = await onResolveModelSelection();
        if (needsThread && visitLeft()) return false;
        if (!selection.auto && !selection.model_profile_id) throw new Error(t("chatView.chooseAnAvailableModelInChatOrSettingsChat"));
        item.modelProfileId = selection.model_profile_id;
        item.thinkingLevel = selection.thinking_level;
        item.runOptions = { ...selection.run_options };
        composerModel = selection.composerModel;
        if ((!activeThread || isEmptyChatThreadId(activeThread.id)) && selection.memoryDefaults) {
          item.privateChat = memoryChoice.privateChat ?? !(selection.memoryDefaults.use_memory && selection.memoryDefaults.update_memory);
        }
        if (mountedRef.current) setConfigurationReadError(null);
      } catch (cause) {
        if (needsThread && visitLeft()) return false;
        if (mountedRef.current) setConfigurationReadError(errorMessage(cause, t("chatView.couldNotReadConfigurationBeforeSending")));
        return false;
      }
    }
    if (modelNotice && mountedRef.current) onAcknowledgeModelNotice?.(modelNotice.id);
    let targetThread = !needsThread ? activeThread : undefined;
    if (!targetThread) {
      if (visitLeft()) return false;
      if (retry) return false;
      if (creatingThread.current) return false;
      creatingThread.current = true;
      promotingDraft.current = activeThread && isEmptyChatThreadId(activeThread.id) ? new Set(threads.map((thread) => thread.id)) : null;
      const promotingIds = promotingDraft.current;
      const draftKey = promotingIds ? `draft:${serialRef.current}` : null;
      setIsCreatingThread(true);
      try {
        targetThread = (await onCreateThread()) ?? undefined;
        // The create itself may switch the open thread. That is this send, not the user leaving.
        if (!mountedRef.current) return false;
        if (targetThread && draftKey && !promotingIds?.has(targetThread.id)) {
          const threadId = targetThread.id;
          const key = draftKey;
          setViewState((prev) => {
            if (prev.promotedViews.get(threadId) === key) return prev;
            const promotedViews = new Map(prev.promotedViews);
            promotedViews.set(threadId, key);
            return { ...prev, promotedViews };
          });
        }
        if (targetThread) {
          memoryChoices.current = { loupistId: loupist.id, threadId: targetThread.id, privateChat: item.privateChat };
          setPrivateChat(item.privateChat);
        }
      } finally {
        creatingThread.current = false;
        promotingDraft.current = null;
        if (mountedRef.current) setIsCreatingThread(false);
      }
    }
    if (!targetThread) return false;
    if (onStoreComposerModel && !await storeComposerModel(targetThread.id, composerModel)) return false;
    if (retry && draftSession.getSnapshot().queued[targetThread.id]?.some((entry) =>
      entry.replaceLastExchange?.assistant_message_id === retry.assistant_message_id,
    )) return true;
    updateQueued(targetThread.id, (items) => retry ? [item, ...items] : [...items, item]);
    if (!options?.preserveDraft && !bare) {
      if (promoteBotDeep && originDraft) applyCleanup(originDraft, submittedDraftText, targetThread.id, true, submittedChips, originThreadId);
      else applyCleanup(originDraft, submittedDraftText, targetThread.id, false, []);
    }
    const holdNow = draftSession.getSnapshot().holds[targetThread.id];
    if (holdNow === MEMORY_BUSY) return true;
    // Stop or failure since this send began keeps the instruction queued.
    // Send now, and a later explicit Send, still dispatch on their own.
    const generationNow = draftSession.getSnapshot().terminalGeneration[targetThread.id] ?? 0;
    if (intentThreadId === targetThread.id && generationNow !== generationAtIntent) return true;
    if (navigator.onLine === false) {
      const threadId = targetThread.id;
      setQueueHold((current) => ({ ...current, [threadId]: OFFLINE_WAIT }));
      return true;
    }
    if (shownRef.current !== targetThread.id) markReady(targetThread.id, item.id);
    else void dispatchSubmission(targetThread.id, item);
    return true;
  };
  sendRef.current = send;

  const queueBarePendingRef = useRef<(threadId: string, text: string) => void>(() => {});
  queueBarePendingRef.current = (threadId: string, text: string) => {
    const item = captureSubmission(text.trim(), [], null);
    item.pins = [];
    delete item.selectedArtifact;
    draftSession.update((current) => ({
      ...current,
      queued: { ...current.queued, [threadId]: [...(current.queued[threadId] ?? []), item] },
      holds: { ...current.holds, [threadId]: null },
      consumeThreads: { ...current.consumeThreads, [threadId]: true },
    }));
  };

  const sentRequest = useRef<number | null>(null);
  useEffect(() => {
    if (!pendingSend || sentRequest.current === pendingSend.id) return;
    if (activeThread?.id !== pendingSend.threadId) return;
    if (isRunning) {
      sentRequest.current = pendingSend.id;
      // Keep the composer's unsent draft. The request waits in the queue until the reply and the model can take it.
      queueBarePendingRef.current(pendingSend.threadId, pendingSend.text);
      onPendingSendDone?.(pendingSend.id);
      return;
    }
    if (!selectedModelAvailable || !workspaceAvailable) return;
    sentRequest.current = pendingSend.id;
    void sendRef.current(pendingSend.text, [], { bare: true }).finally(() => onPendingSendDone?.(pendingSend.id));
  }, [pendingSend, activeThread?.id, isRunning, selectedModelAvailable, workspaceAvailable, onPendingSendDone]);

  const continueDeepResearch = () => { void send(deepResearchContinueText(), [], { bare: true, deepResearch: { kind: "continue" } }); };

  const retryFailed = () => {
    if (!workspaceAvailable || isRunning) return;
    const replyIndex = lastTurnMessageIndex(messages);
    const link = messages[lastTurnMessageIndex(messages, replyIndex)]?.handoff_action;
    if (link?.kind === "link") {
      if (retryingLink.current) return;
      retryingLink.current = true;
      setConfigurationReadError(null);
      const startedLoupistId = loupist.id;
      void bridge.researchHandoffStart({ loupistId: loupist.id, connectionId: link.connectionId, ...composerChoices() })
        .then((receipt) => {
          if (liveRef.current.loupistId !== startedLoupistId) return;
          onOpenChat(receipt.chatId);
        })
        .catch(() => setConfigurationReadError(t("link.startError")))
        .finally(() => { retryingLink.current = false; });
      return;
    }
    if (!selectedModelAvailable) return;
    const startedLoupistId = loupist.id;
    void (async () => {
      const replay = await retryLast();
      if (!replay || liveRef.current.loupistId !== startedLoupistId) return;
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

  const sendQueuedNow = (id: string) => {
    if (!activeThread?.id || isRunning) return;
    const item = (draftSession.getSnapshot().queued[activeThread.id] ?? []).find((entry) => entry.id === id);
    if (item) void dispatchSubmission(activeThread.id, item);
  };

  const assistant = assistantSettlement(messages);
  const assistantKey = assistant.key;
  const assistantStreaming = assistant.status === "streaming";
  useEffect(() => {
    if (!isRunning || !activeThread?.id) return;
    const threadId = activeThread.id;
    draftSession.update((current) => {
      const fresh = assistantKey !== (current.settledAssistant[threadId] ?? "");
      const explicit = stopping || current.explicitStop[threadId] === true;
      // Pending admission is not a new run. A streaming assistant, a new assistant, or Stop is.
      if (!fresh && !explicit && !assistantStreaming) return current;
      const open = current.terminalRun[threadId] === "open";
      if (current.consumeThreads[threadId] && open && current.openedAssistant[threadId] === assistantKey && current.explicitStop[threadId] === explicit) return current;
      return {
        ...current,
        consumeThreads: current.consumeThreads[threadId] ? current.consumeThreads : { ...current.consumeThreads, [threadId]: true },
        terminalRun: open ? current.terminalRun : { ...current.terminalRun, [threadId]: "open" },
        openedAssistant: current.openedAssistant[threadId] === assistantKey ? current.openedAssistant : { ...current.openedAssistant, [threadId]: assistantKey },
        explicitStop: explicit && !current.explicitStop[threadId] ? { ...current.explicitStop, [threadId]: true } : current.explicitStop,
      };
    });
  }, [activeThread?.id, assistantKey, assistantStreaming, draftSession, isRunning, stopping]);

  useEffect(() => {
    if (isRunning || !activeThread?.id) return;
    const threadId = activeThread.id;
    draftSession.update((current) => {
      if (current.consumeThreads[threadId] && current.terminalRun[threadId] === "open") return current;
      if ((current.settledAssistant[threadId] ?? "") === assistantKey) return current;
      return { ...current, settledAssistant: { ...current.settledAssistant, [threadId]: assistantKey } };
    });
  }, [activeThread?.id, assistantKey, draftSession, isRunning]);

  const lastStatus = messages.at(-1)?.status;
  const consumeActive = Boolean(activeThread?.id && consumeThreads[activeThread.id]);
  const activeQueueKey = activeThread?.id ? (queuedByThread[activeThread.id] ?? []).map((item) => item.id).join("\0") : "";
  const activeReadyKey = activeThread?.id ? (readyByThread[activeThread.id] ?? []).join("\0") : "";
  const activeHold = activeThread?.id ? queueHoldByThread[activeThread.id] ?? null : null;
  // Settlement and parked readiness share one decision. Stop, failure, and an
  // existing hold are applied before any automatic submit, so effect order cannot
  // send a parked message on the aborted transition.
  useEffect(() => {
    const threadId = activeThread?.id;
    if (!threadId || isRunning) return;
    const snapshot = () => draftSession.getSnapshot();
    const terminal = lastStatus === "complete" || lastStatus === "aborted" || lastStatus === "error";
    if (snapshot().consumeThreads[threadId] && terminal) {
      const stoppedOrFailed = lastStatus === "aborted" || lastStatus === "error";
      const generationBefore = snapshot().terminalGeneration[threadId] ?? 0;
      // Count a new assistant's stop or failure, or an explicit Stop during admission.
      // A stored id can replace the local stream id while another chat is visible.
      // Showing the exact assistant that was already settled is the same Stop.
      draftSession.update((current) => {
        if (!current.consumeThreads[threadId]) return current;
        const settled = current.settledAssistant[threadId] ?? "";
        const sameReply = assistantKey === settled;
        const openedThisReply = assistantKey === (current.openedAssistant[threadId] ?? "");
        const newReply = !sameReply;
        const countStop = stoppedOrFailed && current.terminalRun[threadId] === "open" && (newReply || openedThisReply || current.explicitStop[threadId] === true);
        const closeReexposed = !countStop && sameReply && current.terminalRun[threadId] === "open";
        return {
          ...current,
          consumeThreads: { ...current.consumeThreads, [threadId]: false },
          terminalGeneration: countStop
            ? { ...current.terminalGeneration, [threadId]: (current.terminalGeneration[threadId] ?? 0) + 1 }
            : current.terminalGeneration,
          terminalRun: countStop || closeReexposed
            ? { ...current.terminalRun, [threadId]: "settled" }
            : current.terminalRun,
          settledAssistant: settled === assistantKey ? current.settledAssistant : { ...current.settledAssistant, [threadId]: assistantKey },
          explicitStop: current.explicitStop[threadId] ? { ...current.explicitStop, [threadId]: false } : current.explicitStop,
        };
      });
      const hold = snapshot().holds[threadId];
      const counted = (snapshot().terminalGeneration[threadId] ?? 0) !== generationBefore;
      // A new stop or failure replaces an offline or Memory hold. Re-seeing an old Stop does not.
      const failureBeatsAutomatic = counted && (hold === OFFLINE_WAIT || hold === MEMORY_BUSY);
      if (hold && !failureBeatsAutomatic) return;
      commitSteers(snapshot().steers[threadId] ?? []);
      const queued = snapshot().queued[threadId] ?? [];
      const decision = resolveQueueHoldOnSettle({ lastStatus, online, hasExistingHold: false, queuedCount: queued.length });
      if (decision.action === "hold") {
        setQueueHold((current) => ({ ...current, [threadId]: decision.hold }));
        return;
      }
      if (decision.action === "dispatch_next") {
        const next = queued[0];
        if (next) {
          dropReady(threadId, next.id);
          void dispatchSubmission(threadId, next);
        }
      }
      return;
    }
    if (snapshot().holds[threadId] === OFFLINE_WAIT) {
      if (!online) return;
      setQueueHold((current) => current[threadId] === OFFLINE_WAIT ? { ...current, [threadId]: null } : current);
      const next = snapshot().queued[threadId]?.[0];
      if (next) {
        dropReady(threadId, next.id);
        void dispatchSubmission(threadId, next);
      }
      return;
    }
    if (snapshot().holds[threadId]) return;
    const queued = snapshot().queued[threadId] ?? [];
    const ready = snapshot().ready[threadId] ?? [];
    const head = queued[0];
    if (!head || !ready.includes(head.id)) return;
    dropReady(threadId, head.id);
    void dispatchSubmission(threadId, head);
  }, [activeHold, activeQueueKey, activeReadyKey, activeThread?.id, assistantKey, commitSteers, consumeActive, dispatchSubmission, draftSession, dropReady, isRunning, lastStatus, online, setQueueHold]);

  useEffect(() => {
    if (isRunning || !activeThread?.id) return;
    const threadId = activeThread.id;
    const delivered = steersByThread[threadId] ?? [];
    if (delivered.length === 0) return;
    const present = new Set(messages.map((message) => message.id));
    const remaining = delivered.filter((item) => !present.has(item.id));
    if (remaining.length === delivered.length) return;
    setSteers((current) => ({ ...current, [threadId]: remaining }));
  }, [activeThread?.id, isRunning, messages, steersByThread, setSteers]);

  const editUser = useCallback((message: ChatMessage, index: number) => {
    const threadId = activeThread?.id;
    if (!threadId || isEmptyChatThreadId(threadId)) return;
    setPrompt(message.content);
    onAsOfChange?.(message.as_of);
    setEditing({ threadId, messageId: message.id, position: index, content: message.content });
    requestAnimationFrame(() => focusComposerAtEnd());
  }, [activeThread?.id, onAsOfChange, setPrompt]);

  const switchVersion = (versionId: string) => {
    const threadId = activeThread?.id;
    if (!threadId) return;
    setEditing(null);
    void bridge.chatVersionSwitch({ loupist_id: loupist.id, thread_id: threadId, version_id: versionId })
      .then(replaceThread)
      .catch((cause) => setConfigurationReadError(errorMessage(cause, t("chatBranch.couldNotSwitch"))));
  };

  const setPrivateChatChoice = (value: boolean) => {
    memoryChoices.current.privateChat = value;
    setPrivateChat(value);
  };

  const activeQueued = activeThread?.id ? queuedByThread[activeThread.id] ?? [] : [];
  const activeReady = activeThread?.id ? readyByThread[activeThread.id] ?? [] : [];
  const pendingItem = activeQueued[0] && activeReady.includes(activeQueued[0].id) ? activeQueued[0] : undefined;
  const pendingSubmission = activeThread?.id && pendingItem ? { threadId: activeThread.id, item: pendingItem } : null;

  return {
    prompt,
    setPrompt,
    privateChat,
    setPrivateChatChoice,
    editing,
    setEditing,
    isCreatingThread,
    pendingSubmission,
    configurationReadError,
    setConfigurationReadError,
    viewKey,
    queuedByThread,
    steersByThread,
    queueHoldByThread,
    updateQueued,
    send,
    enqueueFollowUp,
    sendQueuedNow,
    retryFailed,
    continueDeepResearch,
    editUser,
    switchVersion,
    composerChoices,
  };
}

function useSyncDraftSession(sessionDrafts: ChatSessionDrafts | undefined) {
  const owned = useRef<ChatSessionDrafts | null>(null);
  if (!sessionDrafts && !owned.current) owned.current = createChatDraftSession();
  return sessionDrafts ?? owned.current!;
}
