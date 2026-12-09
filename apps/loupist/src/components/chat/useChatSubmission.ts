import i18n from "@/i18n";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Chat } from "@ai-sdk/react";
import type { FileUIPart } from "ai";
import { commandErrorCode, errorMessage } from "../../lib/errors";
import { usableCatalogModel, visibleCatalogModels } from "../../lib/modelSelection";
import { isEmptyChatThreadId } from "../../app/emptyChat";
import { markActive } from "../../app/loupistVisit";
import { useOnline } from "../../app/useOnline";
import type { ChatDraft, ChatSessionDrafts } from "../../app/useChatDrafts";
import { focusComposerAtEnd } from "./focusComposer";
import { isBotInboxWaiting, useBotInboxPendingSendVersion, type BotInboxStore } from "../../chat/botInboxStore";
import {
  createChatDraftSession,
  MEMORY_BUSY,
  OFFLINE_WAIT,
  type ChatDraftSessionState,
  type StoredQueueHold,
  type UnsentSteer,
} from "../../chat/draftSession";
import { botQueuedTurnKey, type ChatAdmission, type ChatSubmission } from "../../chat/submission";
import {
  classifySendAction,
  draftViewKey,
  planPostSendDraftCleanup,
  resolveQueueHoldOnSettle,
  transitionDraftViewState,
  type DraftViewState,
} from "../../chat/submissionPlan";
import { lastTurnMessageIndex } from "../../chat/turnMessages";
import type { PendingSteer } from "../../chat/visibleSteers";
import type { LoupistUIMessage } from "../../chat/ai-sdk";
import { dataUrlPayload, fromLoupistUIMessage } from "../../chat/aiMessageProjection";
import type { ComposerChip } from "../../chat/composerChips";
import { extractMentionedConnectionIds, rustTrim } from "../../chat/composerMentions";
import {
  deepResearchContinueText,
  deepResearchMinutes,
  limitMinutes,
  selectsDeepResearch,
  type DeepResearchRequest,
  type DeepResearchSend,
} from "./deepResearch";
import type { QueuedChatMessage } from "./ChatPendingQueue";
import { canSteerQueuedItem } from "./steerability";
import type {
  BotInboxItem,
  ChatControlReceipt,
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

function deliveredReceipt(message: ChatMessage, clientId: string): ChatControlReceipt | undefined {
  if (message.steering?.clientId === clientId) return {
    mode: "steer", message_id: message.id, prompt: message.content, created_at: message.created_at, steering: message.steering,
  };
  return message.delivered_instructions?.find((receipt) => receipt.steering.clientId === clientId);
}

type SteerSettlement =
  | { status: "delivered"; receipt?: ChatControlReceipt }
  | { status: "rejected" | "unconfirmed"; recovery?: UnsentSteer };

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
  editMessageId?: ChatSubmission["editMessageId"],
  editVisualId?: string,
  clientMessageId?: string,
  planProvider?: string,
) => Promise<ChatAdmission>;

type RetryReplay = {
  prompt: string;
  files: FileUIPart[];
  replaceLastExchange: NonNullable<ChatSubmission["replaceLastExchange"]>;
  pins?: ChatKnowledgePin[];
  selectedArtifact?: ChatArtifactSelection;
  asOf?: string;
  deepLimitMs?: number;
};

export type EditBuffer = {
  /** Monotonic token for this edit session; also serves as the stable composer key so attachment hydration never unmounts the tray. */
  editToken: number;
  threadId: string;
  messageId: string;
  resolvedMessageId: string | null;
  nativeMessageId?: string;
  position: number;
  nextAssistantId?: string;
  precedingCanonicalIds: readonly string[];
  content: string;
  prompt: string;
  asOf?: string;
  draft: ChatDraft;
  hydratedOriginalIds: ReadonlySet<string>;
  removedOriginalIds: ReadonlySet<string>;
  loadingAttachments: boolean;
  attachmentError: string | null;
  sourceMessage: ChatMessage;
};

/** Resolve and verify the canonical stored user message before hydrating attachments or committing an atomic edit. */
export function resolveCanonicalEditMessage(stored: readonly ChatMessage[], edit: EditBuffer): ChatMessage | null {
  const expectedContent = edit.content.trim();
  const matchesPreceding = (candidateIdx: number) => {
    let cursor = 0;
    for (const prevId of edit.precedingCanonicalIds) {
      const found = stored.findIndex((item, index) => index >= cursor && index < candidateIdx && item.id === prevId);
      if (found < 0) return false;
      cursor = found + 1;
    }
    return true;
  };
  const matchesBranchAnchor = (candidateIdx: number) => {
    if (!matchesPreceding(candidateIdx)) return false;
    if (!edit.nextAssistantId) return true;
    const assistantIdx = stored.findIndex((item, index) => index > candidateIdx && item.id === edit.nextAssistantId && item.role === "assistant");
    if (assistantIdx < 0) return false;
    return lastTurnMessageIndex(stored, assistantIdx) === candidateIdx;
  };

  // 1. Direct canonical match when we already have a persisted SQLite ID.
  const directId = edit.resolvedMessageId ?? edit.nativeMessageId ?? edit.messageId;
  const directIdx = stored.findIndex((item) => item.id === directId && item.role === "user");
  if (directIdx >= 0 && stored[directIdx]!.content.trim() === expectedContent && matchesBranchAnchor(directIdx)) {
    return stored[directIdx]!;
  }

  // 2. SDK-only optimistic user ID right after terminal delivery before reconciliation:
  // anchor on the persisted assistant reply for the same turn, or verified turn index when user-only.
  if (edit.nativeMessageId === undefined) {
    if (edit.nextAssistantId) {
      const assistantIdx = stored.findIndex((item) => item.id === edit.nextAssistantId && item.role === "assistant");
      if (assistantIdx > 0) {
        const userIdx = lastTurnMessageIndex(stored, assistantIdx);
        const candidate = stored[userIdx];
        if (candidate?.role === "user" && candidate.content.trim() === expectedContent && matchesPreceding(userIdx)) {
          return candidate;
        }
      }
    } else {
      const candidate = stored[edit.position];
      if (candidate?.role === "user" && candidate.content.trim() === expectedContent && matchesPreceding(edit.position)) {
        return candidate;
      }
    }
  }
  return null;
}

/** Values an in-flight send reads again after `await`, so a committed Chat is the one that receives the message. */
type LiveDispatch = {
  loupistId: string;
  submit: SubmitChat;
  chat: Chat<LoupistUIMessage>;
  isRunning: boolean;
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
  retryContext?: { pins: ChatKnowledgePin[]; selectedArtifact?: ChatArtifactSelection };
};

const pruneEditingQueued = (
  editing: Record<string, string> | undefined,
  kept: ReadonlySet<string>,
): { next: Record<string, string> | undefined; changed: boolean } => {
  if (!editing) return { next: editing, changed: false };
  let changed = false;
  const next: Record<string, string> = {};
  for (const [id, draft] of Object.entries(editing)) {
    if (kept.has(id)) next[id] = draft;
    else changed = true;
  }
  return { next: changed ? next : editing, changed };
};

function replaceQueuedItems(current: ChatDraftSessionState, threadId: string, items: QueuedChatMessage[]): ChatDraftSessionState {
  const ready = current.ready[threadId];
  const kept = new Set(items.map((item) => item.id));
  const nextReady = ready?.filter((id) => kept.has(id));
  const readyChanged = ready != null && nextReady != null && nextReady.length !== ready.length;
  const prunedEditing = pruneEditingQueued(current.editingQueued[threadId], kept);
  return {
    ...current,
    queued: { ...current.queued, [threadId]: items },
    holds: !items.length && current.holds[threadId] === MEMORY_BUSY ? { ...current.holds, [threadId]: null } : current.holds,
    ...(readyChanged ? { ready: { ...current.ready, [threadId]: nextReady } } : {}),
    ...(prunedEditing.changed ? { editingQueued: { ...current.editingQueued, [threadId]: prunedEditing.next! } } : {}),
  };
}

const isQueuedItemEditing = (editing: Record<string, string> | undefined, id: string) =>
  editing !== undefined && Object.prototype.hasOwnProperty.call(editing, id);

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
  draftRevision = 0,
  pendingSend,
  onPendingSendDone,
  draft,
  sessionDrafts,
  onDraftChange,
  onChipsChange,
  onModelUsed,
  onResolveModelSelection,
  onStoreComposerModel,
  botInbox,
  botInboxItems,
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
  steer: (text: string, clientId: string, runId: string) => Promise<ChatControlReceipt | null>;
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
  draftRevision?: number;
  pendingSend?: { id: number; clientUuid?: string; threadId: string; text: string };
  onPendingSendDone?: (id: number) => void;
  draft?: ChatDraft;
  sessionDrafts?: ChatSessionDrafts;
  onDraftChange?: (prompt: string, target?: ChatDraft) => void;
  onChipsChange?: (chips: ComposerChip[]) => void;
  onAsOfChange?: (asOf: string | undefined) => void;
  onModelUsed: (selection: ModelRunSelection) => void;
  onResolveModelSelection?: () => Promise<ModelRunSelection & { auto?: boolean; composerModel?: ComposerModelForSend; memoryDefaults?: { use_memory: boolean; update_memory: boolean } }>;
  onStoreComposerModel?: (threadId: string, model?: ComposerModelForSend) => Promise<void>;
  botInbox?: BotInboxStore;
  botInboxItems?: readonly BotInboxItem[];
}) {
  const visibleDraft = useRef(draft);
  visibleDraft.current = draft;
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const [prompt, setLocalPrompt] = useState(() => initialPrompt ?? "");
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const getPrompt = useCallback(() => promptRef.current, []);
  const setPrompt = useCallback((nextPrompt: string) => {
    promptRef.current = nextPrompt;
    setLocalPrompt(nextPrompt);
    onDraftChange?.(nextPrompt);
  }, [onDraftChange]);
  const memoryChoices = useRef<{ loupistId?: string; threadId?: string; privateChat?: boolean }>({});
  const [privateChat, setPrivateChat] = useState(false);
  const [localSendTokenByThread, setLocalSendTokenByThread] = useState<Record<string, number>>({});
  const bumpLocalSendToken = useCallback((threadId: string) => {
    setLocalSendTokenByThread((current) => ({ ...current, [threadId]: (current[threadId] ?? 0) + 1 }));
  }, []);
  const draftSession = useSyncDraftSession(sessionDrafts);
  const {
    queued: queuedByThread,
    pendingSteers: pendingSteersByThread,
    unsentSteers,
    steerRetries,
    steerAnnouncements,
    holds: queueHoldByThread,
    consumeThreads,
    ready: readyByThread,
    claiming: claimingByThread,
    editingQueued: editingQueuedByThread,
  } = useSyncExternalStore(draftSession.subscribe, draftSession.getSnapshot);
  const setQueueHold = useCallback((updater: (current: Record<string, StoredQueueHold>) => Record<string, StoredQueueHold>) => {
    draftSession.update((current) => ({ ...current, holds: updater(current.holds) }));
  }, [draftSession]);
  const creatingThread = useRef(false);
  /** Chats that existed before this send turns an empty draft into a saved session. */
  const promotingDraft = useRef<Set<string> | null>(null);
  const [isCreatingThread, setIsCreatingThread] = useState(false);
  const [configurationReadError, setConfigurationReadError] = useState<string | null>(null);
  const [editing, setEditingState] = useState<EditBuffer | null>(null);
  const isEditingHere = Boolean(editing && editing.threadId === activeThread?.id);
  const editingRef = useRef<EditBuffer | null>(null);
  const setEditing = useCallback((next: EditBuffer | null | ((current: EditBuffer | null) => EditBuffer | null)) => {
    if (typeof next === "function") {
      setEditingState((current) => {
        const updated = next(current);
        editingRef.current = updated;
        return updated;
      });
    } else {
      editingRef.current = next;
      setEditingState(next);
    }
  }, []);
  const editTokenRef = useRef(0);
  const editHydrationRef = useRef(0);
  const threadId = activeThread?.id;
  const pendingSteers = threadId ? pendingSteersByThread[threadId] : undefined;
  const pendingSteering = pendingSteers?.some((item) => !item.receipt) ?? false;
  const steeringQueuedId = pendingSteers?.find((item) => !item.receipt)?.queuedItemId;
  const threadUnsent = threadId ? unsentSteers[threadId] : undefined;
  const unsentSteer = threadUnsent?.[0];
  const threadSteerRetries = threadId ? steerRetries[threadId] : undefined;
  const steerAnnouncement = threadId ? steerAnnouncements[threadId] : undefined;
  const liveAnswer = chat.lastMessage;
  const steerRunId = (liveAnswer?.metadata?.status === "streaming"
    ? liveAnswer.parts.find((part) => part.type === "data-run")?.data.run_id : undefined)
    ?? activeThread?.handoff_run?.run_id;
  const queuedSteering = useCallback((threadId: string, id: string) =>
    draftSession.getSnapshot().pendingSteers[threadId]?.some((item) => !item.receipt && item.queuedItemId === id),
  [draftSession]);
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
  const homeThreadId = `home-${loupist.id}`;
  const durableBotInbox = Boolean(
    botInbox
    && activeThread?.home
    && activeThread.id === homeThreadId,
  );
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
    isRunning,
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
    const next = visibleDraft.current && onDraftChange ? visibleDraft.current.prompt : (initialPrompt ?? "");
    if (next === promptRef.current) return;
    promptRef.current = next;
    setLocalPrompt(next);
  }, [activeThreadId, initialPrompt, draftRevision, onDraftChange]);

  useEffect(() => {
    if (memoryChoices.current.loupistId !== loupist.id || memoryChoices.current.threadId !== activeThread?.id) memoryChoices.current = { loupistId: loupist.id, threadId: activeThread?.id };
    const saved = activeThread && !isEmptyChatThreadId(activeThread.id);
    const remembered = saved ? activeThread.use_memory && activeThread.update_memory : (memoryDefaults?.use_memory ?? true) && (memoryDefaults?.update_memory ?? true);
    setPrivateChat(memoryChoices.current.privateChat ?? !remembered);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reads only these thread fields; a refreshed thread object keeps the user's memory choice.
  }, [loupist.id, activeThread?.id, activeThread?.update_memory, activeThread?.use_memory, memoryDefaults?.use_memory, memoryDefaults?.update_memory]);

  const updateQueued = useCallback((threadId: string, updater: (items: QueuedChatMessage[]) => QueuedChatMessage[]) => {
    draftSession.update((current) => replaceQueuedItems(current, threadId, updater(current.queued[threadId] ?? [])));
  }, [draftSession]);

  // Dismiss open inline editors gracefully when the host claims or withdraws a Bot inbox item.
  useEffect(() => {
    if (!durableBotInbox || !botInboxItems?.length) return;
    const nonEditable = new Set(
      botInboxItems
        .filter((item) => !isBotInboxWaiting(item.state))
        .map((item) => item.client_uuid),
    );
    if (nonEditable.size === 0) return;
    draftSession.update((current) => {
      const existing = current.editingQueued[homeThreadId];
      if (!existing) return current;
      let changed = false;
      const next: Record<string, string> = {};
      for (const [id, draftText] of Object.entries(existing)) {
        if (nonEditable.has(id)) changed = true;
        else next[id] = draftText;
      }
      if (!changed) return current;
      return { ...current, editingQueued: { ...current.editingQueued, [homeThreadId]: next } };
    });
  }, [botInboxItems, draftSession, durableBotInbox, homeThreadId]);

  const beginEditQueued = useCallback((threadId: string, id: string): boolean => {
    if (queuedSteering(threadId, id)) return false;
    if (durableBotInbox && threadId === homeThreadId && botInbox) {
      const item = botInbox.get(loupist.id).find((entry) => entry.client_uuid === id);
      if (!item || !isBotInboxWaiting(item.state) || botInbox.isMutating(loupist.id, id)) return false;
      const initialPrompt = item.preview?.prompt ?? "";
      draftSession.update((current) => {
        const existing = current.editingQueued[threadId] ?? {};
        if (Object.prototype.hasOwnProperty.call(existing, id)) return current;
        const existingGen = current.editingQueuedGen[threadId] ?? {};
        return {
          ...current,
          editingQueued: { ...current.editingQueued, [threadId]: { ...existing, [id]: initialPrompt } },
          editingQueuedGen: { ...current.editingQueuedGen, [threadId]: { ...existingGen, [id]: (existingGen[id] ?? 0) + 1 } },
        };
      });
      return true;
    }
    let allowed = false;
    draftSession.update((current) => {
      if (current.claiming[threadId] === id) return current;
      const item = (current.queued[threadId] ?? []).find((entry) => entry.id === id);
      if (!item) return current;
      allowed = true;
      const existing = current.editingQueued[threadId] ?? {};
      if (Object.prototype.hasOwnProperty.call(existing, id)) return current;
      const existingGen = current.editingQueuedGen[threadId] ?? {};
      return {
        ...current,
        editingQueued: { ...current.editingQueued, [threadId]: { ...existing, [id]: item.text } },
        editingQueuedGen: { ...current.editingQueuedGen, [threadId]: { ...existingGen, [id]: (existingGen[id] ?? 0) + 1 } },
      };
    });
    return allowed;
  }, [botInbox, draftSession, durableBotInbox, homeThreadId, loupist.id, queuedSteering]);

  const setEditQueuedDraft = useCallback((threadId: string, id: string, draftText: string) => {
    draftSession.update((current) => {
      const existing = current.editingQueued[threadId];
      if (!isQueuedItemEditing(existing, id) || existing![id] === draftText) return current;
      const existingGen = current.editingQueuedGen[threadId] ?? {};
      return {
        ...current,
        editingQueued: { ...current.editingQueued, [threadId]: { ...existing, [id]: draftText } },
        editingQueuedGen: { ...current.editingQueuedGen, [threadId]: { ...existingGen, [id]: (existingGen[id] ?? 0) + 1 } },
      };
    });
  }, [draftSession]);

  const endEditQueued = useCallback((threadId: string, id: string) => {
    draftSession.update((current) => {
      const existing = current.editingQueued[threadId];
      if (!isQueuedItemEditing(existing, id)) return current;
      const next = { ...existing };
      delete next[id];
      const existingGen = current.editingQueuedGen[threadId] ?? {};
      return {
        ...current,
        editingQueued: { ...current.editingQueued, [threadId]: next },
        editingQueuedGen: { ...current.editingQueuedGen, [threadId]: { ...existingGen, [id]: (existingGen[id] ?? 0) + 1 } },
      };
    });
  }, [draftSession]);

  const editQueuedItem = useCallback((threadId: string, id: string, text: string): boolean => {
    if (queuedSteering(threadId, id)) return false;
    if (durableBotInbox && threadId === homeThreadId && botInbox) {
      const trimmed = text.trim();
      const item = botInbox.get(loupist.id).find((entry) => entry.client_uuid === id);
      if (!item || !isBotInboxWaiting(item.state)) {
        endEditQueued(threadId, id);
        return false;
      }
      if (!trimmed && !(item.preview?.attachments.length)) return false;
      const capturedLoupistId = loupist.id;
      const capturedSession = draftSession;
      const capturedThreadId = threadId;
      const startedGen = draftSession.getSnapshot().editingQueuedGen[threadId]?.[id] ?? 0;
      void botInbox.edit(capturedLoupistId, id, trimmed).then((result) => {
        if (result.ok || result.reason === "claimed" || result.reason === "withdrawn") {
          capturedSession.update((current) => {
            const existing = current.editingQueued[capturedThreadId];
            if (!isQueuedItemEditing(existing, id)) return current;
            // If the user typed newer text while Save was pending, keep the editor open
            // and preserve their draft instead of wiping it when the earlier Save settles.
            if (result.ok && (current.editingQueuedGen[capturedThreadId]?.[id] ?? 0) !== startedGen) {
              return current;
            }
            const next = { ...existing };
            delete next[id];
            return { ...current, editingQueued: { ...current.editingQueued, [capturedThreadId]: next } };
          });
          if (result.ok && mountedRef.current && liveRef.current.loupistId === capturedLoupistId) {
            setConfigurationReadError(null);
          }
        } else if ((result.reason === "error" || result.reason === "conflict") && mountedRef.current && liveRef.current.loupistId === capturedLoupistId) {
          setConfigurationReadError(errorMessage(result.error, t("useLoupistChat.couldNotStartTheResponse")));
        }
      });
      return true;
    }
    let updated = false;
    draftSession.update((current) => {
      if (current.claiming[threadId] === id) return current;
      const items = current.queued[threadId] ?? [];
      if (!items.some((entry) => entry.id === id)) return current;
      updated = true;
      const nextItems = items.map((entry) => {
        if (entry.id !== id || entry.text === text) return entry;
        const edited = { ...entry, text };
        delete edited.replaceLastExchange;
        return edited;
      });
      const existingEditing = current.editingQueued[threadId];
      let nextEditing = existingEditing;
      if (isQueuedItemEditing(existingEditing, id)) {
        nextEditing = { ...existingEditing };
        delete nextEditing[id];
      }
      return {
        ...current,
        queued: { ...current.queued, [threadId]: nextItems },
        ...(nextEditing !== existingEditing
          ? { editingQueued: { ...current.editingQueued, [threadId]: nextEditing! } }
          : {}),
      };
    });
    return updated;
  }, [botInbox, draftSession, durableBotInbox, endEditQueued, homeThreadId, loupist.id, queuedSteering]);

  const removeQueuedItem = useCallback((threadId: string, id: string): boolean => {
    if (queuedSteering(threadId, id)) return false;
    if (durableBotInbox && threadId === homeThreadId && botInbox) {
      const item = botInbox.get(loupist.id).find((entry) => entry.client_uuid === id);
      if (!item || !isBotInboxWaiting(item.state)) return false;
      endEditQueued(threadId, id);
      const capturedLoupistId = loupist.id;
      void botInbox.withdraw(capturedLoupistId, id).then((result) => {
        if (!result.ok && result.reason === "error" && mountedRef.current && liveRef.current.loupistId === capturedLoupistId) {
          setConfigurationReadError(errorMessage(result.error, t("useLoupistChat.couldNotStartTheResponse")));
        }
      });
      return true;
    }
    let removed = false;
    draftSession.update((current) => {
      if (current.claiming[threadId] === id) return current;
      const items = current.queued[threadId] ?? [];
      const nextItems = items.filter((entry) => entry.id !== id);
      if (nextItems.length === items.length) return current;
      removed = true;
      const kept = new Set(nextItems.map((entry) => entry.id));
      const ready = current.ready[threadId];
      const nextReady = ready?.filter((entry) => kept.has(entry));
      const prunedEditing = pruneEditingQueued(current.editingQueued[threadId], kept);
      return {
        ...current,
        queued: { ...current.queued, [threadId]: nextItems },
        holds: !nextItems.length && current.holds[threadId] === MEMORY_BUSY ? { ...current.holds, [threadId]: null } : current.holds,
        ...(ready != null && nextReady != null && nextReady.length !== ready.length ? { ready: { ...current.ready, [threadId]: nextReady } } : {}),
        ...(prunedEditing.changed ? { editingQueued: { ...current.editingQueued, [threadId]: prunedEditing.next! } } : {}),
      };
    });
    return removed;
  }, [botInbox, draftSession, durableBotInbox, endEditQueued, homeThreadId, loupist.id, queuedSteering]);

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

  const dispatchSubmission = useCallback(async (threadId: string, item: QueuedChatMessage, owner?: BoundDispatch): Promise<ChatAdmission | null> => {
    const live = liveRef.current;
    // Availability follows the current catalog and workspace. The Chat and submit stay with the thread that queued the text.
    const bound: BoundDispatch = owner ?? { loupistId: live.loupistId, submit: live.submit, chat: live.chat };
    const waitForMemory = live.onWaitForMemory;
    const boundRunning = bound.chat.status === "submitted" || bound.chat.status === "streaming";
    if (boundRunning || (owner === undefined && live.isRunning)) return null;
    if (navigator.onLine === false) {
      setQueueHold((current) => ({ ...current, [threadId]: OFFLINE_WAIT }));
      return null;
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
      return null;
    }
    // Atomic per-thread admission claim shared across visits/remounts. Refuses concurrent claims,
    // items open for inline edit, and items already removed from the queue.
    let claimed = false;
    let claimedItem = item;
    draftSession.update((current) => {
      if (current.claiming[threadId]) return current;
      if (isQueuedItemEditing(current.editingQueued[threadId], item.id)) return current;
      if (!item.editMessageId) {
        const latestItem = (current.queued[threadId] ?? []).find((entry) => entry.id === item.id);
        if (!latestItem) return current;
        claimedItem = latestItem;
      }
      claimed = true;
      return {
        ...current,
        claiming: { ...current.claiming, [threadId]: item.id },
        holds: { ...current.holds, [threadId]: null },
      };
    });
    if (!claimed) return null;
    if (claimedItem.modelProfileId) live.onModelUsed({ model_profile_id: claimedItem.modelProfileId, thinking_level: claimedItem.thinkingLevel, run_options: claimedItem.runOptions });
    // Stop during this await advances the generation and installs its own hold.
    const generationAtDispatch = draftSession.getSnapshot().terminalGeneration[threadId] ?? 0;
    let receipt: ChatAdmission;
    try {
      receipt = await bound.submit(
        threadId, claimedItem.text, claimedItem.privateChat, claimedItem.modelProfileId, claimedItem.thinkingLevel, claimedItem.runOptions,
        claimedItem.files, claimedItem.pins, claimedItem.selectedArtifact, claimedItem.asOf, claimedItem.deepResearch, claimedItem.replaceLastExchange, claimedItem.editMessageId, claimedItem.editVisualId,
        botQueuedTurnKey(claimedItem.id),
        ...(claimedItem.planProvider ? [claimedItem.planProvider] : []),
      );
    } catch (cause) {
      draftSession.update((current) =>
        current.claiming[threadId] === claimedItem.id
          ? { ...current, claiming: { ...current.claiming, [threadId]: null } }
          : current,
      );
      throw cause;
    }
    if (receipt.accepted) {
      // The view may already be on another chat. This thread still owns the run,
      // so its stop or failure settles once on return. A refusal does not.
      const owned = `accepted:${receipt.runId}`;
      draftSession.update((current) => {
        const nextItems = (current.queued[threadId] ?? []).filter((entry) => entry.id !== claimedItem.id);
        const kept = new Set(nextItems.map((entry) => entry.id));
        const ready = current.ready[threadId];
        const nextReady = ready?.filter((entry) => kept.has(entry));
        const prunedEditing = pruneEditingQueued(current.editingQueued[threadId], kept);
        const alreadyOpen = current.consumeThreads[threadId] && current.terminalRun[threadId] === "open";
        return {
          ...current,
          claiming: current.claiming[threadId] === claimedItem.id ? { ...current.claiming, [threadId]: null } : current.claiming,
          queued: { ...current.queued, [threadId]: nextItems },
          holds: !nextItems.length && current.holds[threadId] === MEMORY_BUSY ? { ...current.holds, [threadId]: null } : current.holds,
          ...(ready != null && nextReady != null && nextReady.length !== ready.length ? { ready: { ...current.ready, [threadId]: nextReady } } : {}),
          ...(prunedEditing.changed ? { editingQueued: { ...current.editingQueued, [threadId]: prunedEditing.next! } } : {}),
          ...(alreadyOpen ? {} : {
            consumeThreads: { ...current.consumeThreads, [threadId]: true },
            terminalRun: { ...current.terminalRun, [threadId]: "open" },
            openedAssistant: { ...current.openedAssistant, [threadId]: owned },
          }),
        };
      });
      if ((claimedItem.replaceLastExchange || claimedItem.editMessageId) && shownRef.current === threadId) focusComposerOnceGone();
    } else {
      draftSession.update((current) =>
        current.claiming[threadId] === claimedItem.id
          ? { ...current, claiming: { ...current.claiming, [threadId]: null } }
          : current,
      );
      if (claimedItem.editMessageId) {
        // A refused atomic edit leaves the conversation untouched and keeps edit mode + edited text intact.
        updateQueued(threadId, (items) => items.filter((entry) => entry.id !== claimedItem.id));
        if (mountedRef.current) setConfigurationReadError(receipt.error);
      } else if (receipt.code === "memory_busy") {
        if (!draftSession.getSnapshot().queued[threadId]?.length) return receipt;
        // A newer stop or failure already holds the queue. Leave it, and do not arm a Memory waiter.
        if ((draftSession.getSnapshot().terminalGeneration[threadId] ?? 0) !== generationAtDispatch) return receipt;
        setQueueHold((current) => ({ ...current, [threadId]: MEMORY_BUSY }));
        const waiterOwner = bound;
        waitForMemory?.(waiterOwner.loupistId, threadId, () => {
          const { queued, holds, claiming, editingQueued } = draftSession.getSnapshot();
          const next = queued[threadId]?.[0];
          if (!next || holds[threadId] !== MEMORY_BUSY) return true;
          const busy = waiterOwner.chat.status === "submitted" || waiterOwner.chat.status === "streaming" || Boolean(claiming[threadId]);
          if (navigator.onLine === false || busy) return false;
          if (isQueuedItemEditing(editingQueued[threadId], next.id)) {
            setQueueHold((current) => current[threadId] === MEMORY_BUSY ? { ...current, [threadId]: null } : current);
            markReady(threadId, next.id);
            return true;
          }
          void dispatchSubmission(threadId, next, waiterOwner);
          return true;
        });
      } else {
        const reason = t("chatView.retainedRequestError", { error: receipt.error });
        setQueueHold((current) => ({ ...current, [threadId]: reason }));
      }
    }
    return receipt;
  }, [draftSession, markReady, setQueueHold, updateQueued]);

  const composerChoices = useCallback((): ResearchHandoffChoices => ({
    modelProfileId: requestProfile,
    ...(modelSelection.plan_provider ? { planProvider: modelSelection.plan_provider } : {}),
    thinkingLevel: requestLevel,
    runOptions: { ...requestOptions },
    useMemory: !privateChat,
    updateMemory: !privateChat,
  // eslint-disable-next-line react-hooks/exhaustive-deps -- run options compare by value
  }), [requestProfile, modelSelection.plan_provider, requestLevel, requestOptionsKey, privateChat]);

  const captureSubmission = (text: string, files: FileUIPart[], asOf: string | null | undefined = draft?.asOf, deepResearch?: DeepResearchSend): QueuedChatMessage => ({
    id: crypto.randomUUID(),
    text,
    createdAt: new Date().toISOString(),
    ...(asOf ? { asOf } : {}),
    ...(deepResearch ? { deepResearch } : {}),
    privateChat,
    modelProfileId: requestProfile,
    ...(modelSelection.plan_provider ? { planProvider: modelSelection.plan_provider } : {}),
    thinkingLevel: requestLevel,
    runOptions: { ...requestOptions },
    files: files.map((file) => ({ ...file })),
    pins: chatPins(knowledgePins),
    selectedArtifact: selectedArtifact && { artifact_id: selectedArtifact.artifact_id, revision: selectedArtifact.revision },
  });
  const withArtifactRange = (raw: string) => {
    const text = rustTrim(raw);
    return text && selectedArtifact?.selected_range && !text.includes(t("chatView.chartRange", selectedArtifact.selected_range))
      ? t("chatView.withChartRange", { text, ...selectedArtifact.selected_range })
      : text;
  };
  const beginSteer = (threadId: string, text: string, queuedItemId?: string) => {
    const runId = steerRunId;
    const current = draftSession.getSnapshot();
    const pending = current.pendingSteers[threadId] ?? [];
    if (!runId || stopping || pending.some((item) => !item.receipt)) return null;
    const retries = (current.steerRetries[threadId] ?? []).filter((item) => item.runId === runId);
    const retry = retries.find((item) => item.text === text && item.queuedItemId === queuedItemId);
    const item: PendingSteer = { runId, clientId: retry?.clientId ?? crypto.randomUUID(), text, createdAt: new Date().toISOString(), queuedItemId };
    const unsent = (current.unsentSteers[threadId] ?? []).filter((entry) => entry.clientId !== item.clientId && (queuedItemId || !entry.restored));
    draftSession.update((state) => ({
      ...state,
      pendingSteers: { ...state.pendingSteers, [threadId]: [...pending, item] },
      unsentSteers: { ...state.unsentSteers, [threadId]: unsent },
      steerRetries: { ...state.steerRetries, [threadId]: retries },
      steerAnnouncements: { ...state.steerAnnouncements, [threadId]: "queued" },
    }));
    return item;
  };

  const settleSteer = useCallback((threadId: string, clientId: string, result: SteerSettlement) => {
    draftSession.update((current) => {
      const pending = current.pendingSteers[threadId] ?? [];
      const retries = current.steerRetries[threadId] ?? [];
      const unsent = current.unsentSteers[threadId] ?? [];
      const previous = pending.find((entry) => entry.clientId === clientId);
      const delivered = result.status === "delivered";
      // An IPC receipt supplies a fallback bubble until the thread shows delivery itself.
      const receipt = delivered ? result.receipt : undefined;
      const observed = delivered && !receipt;
      const item = previous ?? retries.find((entry) => entry.clientId === clientId);
      if (!previous && !(observed && (item || unsent.some((entry) => entry.clientId === clientId)))) return current;
      const next = delivered && item?.queuedItemId
        ? replaceQueuedItems(current, threadId, (current.queued[threadId] ?? []).filter((entry) => entry.id !== item.queuedItemId || rustTrim(entry.text) !== item.text))
        : current;
      const remaining = pending.filter((entry) => entry.clientId !== clientId);
      if (previous && receipt) remaining.push({ ...previous, receipt });
      const retryable = retries.filter((entry) => entry.clientId !== clientId);
      if (previous && result.status === "unconfirmed") retryable.push(previous);
      const nextUnsent = delivered ? unsent.filter((entry) => entry.clientId !== clientId)
        : result.recovery ? [...unsent, result.recovery] : unsent;
      return {
        ...next,
        pendingSteers: { ...current.pendingSteers, [threadId]: remaining },
        steerRetries: { ...current.steerRetries, [threadId]: retryable },
        unsentSteers: { ...current.unsentSteers, [threadId]: nextUnsent },
        steerAnnouncements: delivered && !previous?.receipt
          ? { ...current.steerAnnouncements, [threadId]: "delivered" }
          : current.steerAnnouncements,
      };
    });
  }, [draftSession]);

  const submitSteer = async (threadId: string, item: PendingSteer, recovery?: UnsentSteer) => {
    let outcome: SteerSettlement;
    try {
      const receipt = await steer(item.text, item.clientId, item.runId);
      outcome = receipt ? { status: "delivered", receipt } : { status: "unconfirmed", recovery };
    } catch (cause) {
      outcome = { status: commandErrorCode(cause) ? "rejected" : "unconfirmed", recovery };
    }
    if (outcome.status !== "delivered") {
      // The raw Chat can receive an instruction before React's throttled snapshot.
      const receipt = chat.messages.map((message) => deliveredReceipt(fromLoupistUIMessage(message), item.clientId)).find((receipt) => receipt !== undefined);
      if (receipt) outcome = { status: "delivered", receipt };
    }
    settleSteer(threadId, item.clientId, outcome);
    return outcome.status === "delivered";
  };

  useEffect(() => {
    if (!threadId) return;
    const clientIds = new Set([...(pendingSteers ?? []), ...(threadSteerRetries ?? []), ...(threadUnsent ?? [])].map((item) => item.clientId));
    for (const clientId of clientIds) {
      if (!messages.some((message) => deliveredReceipt(message, clientId))) continue;
      const restored = threadUnsent?.find((item) => item.clientId === clientId)?.restored;
      const current = visibleDraft.current;
      // Retract the recovered draft only while it still contains the untouched restoration.
      if (restored && restored.prompt === (current && onDraftChange ? current.prompt : promptRef.current)) {
        setPrompt(restored.priorPrompt);
        if (restored.addedChips.length) onChipsChange?.((current?.chips ?? []).filter((chip) => !restored.addedChips.includes(chip)));
      }
      settleSteer(threadId, clientId, { status: "delivered" });
    }
  }, [messages, onChipsChange, onDraftChange, pendingSteers, setPrompt, settleSteer, threadId, threadSteerRetries, threadUnsent]);

  const finishRecovery = useCallback((threadId: string, item: UnsentSteer, restored?: UnsentSteer["restored"]) => {
    draftSession.update((current) => ({
      ...current,
      unsentSteers: { ...current.unsentSteers, [threadId]: (current.unsentSteers[threadId] ?? []).flatMap((entry) =>
        item.clientId !== entry.clientId ? [entry] : restored ? [{ ...entry, restored }] : []) },
      steerAnnouncements: { ...current.steerAnnouncements, [threadId]: restored ? "restored" : current.steerAnnouncements[threadId] },
    }));
  }, [draftSession]);

  const recoverSteer = useCallback((threadId: string, item: UnsentSteer) => {
    // Delivery reconciliation may have removed this entry earlier in this commit.
    if (!draftSession.getSnapshot().unsentSteers[threadId]?.some((entry) => entry.clientId === item.clientId && !entry.restored)) return;
    const priorPrompt = draft && onDraftChange ? draft.prompt : promptRef.current;
    const prompt = priorPrompt.trim() ? `${priorPrompt}\n\n${item.text}` : item.text;
    const existingChips = draft?.chips ?? [];
    const keys = new Set(existingChips.map((chip) => chip.key));
    const addedChips = item.chips.filter((chip) => !keys.has(chip.key));
    setPrompt(prompt);
    if (addedChips.length) onChipsChange?.([...existingChips, ...addedChips]);
    finishRecovery(threadId, item, { priorPrompt, prompt, addedChips });
    requestAnimationFrame(() => {
      if (mountedRef.current && shownRef.current === threadId) focusComposerAtEnd();
    });
  }, [draft, draftSession, finishRecovery, onChipsChange, onDraftChange, setPrompt]);

  useEffect(() => {
    if (threadId && unsentSteer && !unsentSteer.restored && !isEditingHere && !(draft && onDraftChange ? draft.prompt : prompt).trim()) {
      recoverSteer(threadId, unsentSteer);
    }
  }, [draft, isEditingHere, onDraftChange, prompt, recoverSteer, threadId, unsentSteer]);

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
    const currentPrompt = target && (onDraftChange || onDraftChangeRef.current) ? target.prompt : promptRef.current;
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
      const remaining = cleanup.remainingPrompt;
      // One notifying write routed through the draft's current post-adoption identity.
      // Assigning the draft first would make setPrompt see the same text and skip the
      // sidebar dot and the durable save.
      if (visibleDraft.current === target) {
        promptRef.current = remaining;
        setLocalPrompt(remaining);
      }
      const notifyDraft = visibleDraft.current === target ? onDraftChangeRef.current : onDraftChange;
      if (notifyDraft) notifyDraft(remaining, target);
      else target.prompt = remaining;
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

  const submitBotInbox = async (
    text: string,
    files: FileUIPart[],
    options: {
      clientUuid?: string;
      draftText?: string;
      preserveDraft?: boolean;
      asOf?: string | null;
      bare?: boolean;
      deepResearch?: DeepResearchRequest;
      resolveModel: boolean;
      onSubmitted?: () => void;
      onCancelled?: () => void;
    },
  ): Promise<boolean> => {
    if (!botInbox || (!text && !files.length) || !workspaceAvailable || !selectedModelAvailable) return false;
    const startedVisit = visitEpoch.current;
    const capturedLoupistId = loupist.id;
    const capturedThreadId = homeThreadId;
    const clientUuid = options.clientUuid || crypto.randomUUID();
    const originDraft = draft;
    const bare = Boolean(options.bare);
    const submittedDraftText = options.draftText ?? text;
    const effectiveAsOf = bare
      ? undefined
      : options.asOf === undefined ? draft?.asOf : options.asOf ?? undefined;
    const capturedFiles = files.map((file) => ({ ...file }));
    const capturedPins = bare ? [] : chatPins(knowledgePins);
    const capturedArtifact = bare
      ? undefined
      : selectedArtifact ? { artifact_id: selectedArtifact.artifact_id, revision: selectedArtifact.revision } : undefined;
    const capturedPrivateChat = privateChat;
    let resolvedProfile = requestProfile;
    let planProvider = modelSelection.plan_provider;
    let resolvedLevel = requestLevel;
    let resolvedOptions = { ...requestOptions };
    let composerModel: ComposerModelForSend | undefined;
    let attachments: ReturnType<typeof dataUrlPayload>[];
    try {
      attachments = capturedFiles.map(dataUrlPayload);
    } catch (cause) {
      if (mountedRef.current) setConfigurationReadError(errorMessage(cause, t("useLoupistChat.couldNotStartTheResponse")));
      return false;
    }
    const visitInvalidated = () =>
      !mountedRef.current
      || visitEpoch.current !== startedVisit
      || liveRef.current.loupistId !== capturedLoupistId;

    if (options.resolveModel && onResolveModelSelection) {
      try {
        const selection = await onResolveModelSelection();
        if (visitInvalidated()) {
          options.onCancelled?.();
          return false;
        }
        if (!selection.auto && !selection.model_profile_id) {
          throw new Error(t("chatView.chooseAnAvailableModelInChatOrSettingsChat"));
        }
        resolvedProfile = selection.model_profile_id;
        planProvider = selection.plan_provider;
        resolvedLevel = selection.thinking_level;
        resolvedOptions = { ...selection.run_options };
        composerModel = selection.composerModel;
        if (mountedRef.current) setConfigurationReadError(null);
      } catch (cause) {
        if (visitInvalidated()) {
          options.onCancelled?.();
          return false;
        }
        if (mountedRef.current) {
          setConfigurationReadError(errorMessage(cause, t("chatView.couldNotReadConfigurationBeforeSending")));
        }
        return false;
      }
    }
    if (modelNotice && mountedRef.current) onAcknowledgeModelNotice?.(modelNotice.id);
    if (onStoreComposerModel) {
      const storedModel = await storeComposerModel(capturedThreadId, composerModel);
      if (visitInvalidated()) {
        options.onCancelled?.();
        return false;
      }
      if (!storedModel) return false;
    }
    try {
      options.onSubmitted?.();
      await botInbox.submit(
        {
          loupist_id: capturedLoupistId,
          client_uuid: clientUuid,
          draft: {
            prompt: text,
            use_memory: !capturedPrivateChat,
            update_memory: !capturedPrivateChat,
            ...(effectiveAsOf ? { as_of: effectiveAsOf } : {}),
            model_profile_id: resolvedProfile,
            ...(planProvider ? { plan_provider: planProvider } : {}),
            thinking_level: resolvedLevel,
            run_options: resolvedOptions,
            mentioned_connection_ids: extractMentionedConnectionIds(text),
            attachments,
            pins: capturedPins,
            ...(capturedArtifact ? { selected_artifact: capturedArtifact } : {}),
            ...(options.deepResearch ? { deepResearch: options.deepResearch } : {}),
          },
        },
        capturedFiles,
      );
    } catch (cause) {
      if (mountedRef.current && liveRef.current.loupistId === capturedLoupistId) {
        setConfigurationReadError(errorMessage(cause, t("useLoupistChat.couldNotStartTheResponse")));
      }
      return false;
    }
    markActive(capturedLoupistId);
    if (mountedRef.current) bumpLocalSendToken(capturedThreadId);
    if (resolvedProfile) {
      liveRef.current.onModelUsed({
        model_profile_id: resolvedProfile,
        thinking_level: resolvedLevel,
        run_options: resolvedOptions,
      });
    }
    if (mountedRef.current && liveRef.current.loupistId === capturedLoupistId) {
      setConfigurationReadError(null);
    }
    if (!options.preserveDraft && !bare) {
      applyCleanup(originDraft, submittedDraftText, capturedThreadId, false, []);
    }
    return true;
  };
  const submitBotInboxRef = useRef(submitBotInbox);
  submitBotInboxRef.current = submitBotInbox;

  const enqueueFollowUp = async (submittedText = prompt, files: FileUIPart[] = [], draftText?: string, deepResearch?: DeepResearchRequest, submittedChips?: readonly ComposerChip[]): Promise<boolean> => {
    if (activeThread?.home && deepResearch && deepSkillEnabled) {
      return sendRef.current(submittedText, files, { draftText, submittedChips, deepResearch: { kind: "request", request: deepResearch } });
    }
    const text = withArtifactRange(submittedText);
    if (durableBotInbox) {
      if ((!text && !files.length) || !selectedModelAvailable || !workspaceAvailable) return false;
      return submitBotInbox(text, files, {
        draftText: draftText ?? submittedText,
        deepResearch,
        resolveModel: !isRunning,
      });
    }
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
    if (mountedRef.current) bumpLocalSendToken(threadId);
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
    // Identify edit intent BEFORE any prompt decoration (ordinary chart range) or general route
    // classification (Bot Deep promotion / enqueue / steer) so edits stay atomic and isolated.
    const activeEdit = !bare && !retry && editing && activeThread?.id === editing.threadId ? editing : null;
    const text = activeEdit || bare || retry ? rustTrim(submittedPrompt ?? "") : withArtifactRange(submittedPrompt ?? prompt);
    const deep = options?.deepResearch?.kind === "request" ? options.deepResearch.request : undefined;

    if (activeEdit) {
      if (activeEdit.loadingAttachments || activeEdit.attachmentError) {
        if (activeEdit.attachmentError && mountedRef.current) setConfigurationReadError(activeEdit.attachmentError);
        return false;
      }
      if ((!text && !files.length) || !workspaceAvailable || !selectedModelAvailable || isRunning || memorySaving) return false;
      if (!activeThread || isEmptyChatThreadId(activeThread.id)) return false;
      const capturedOwner: BoundDispatch = {
        loupistId: liveRef.current.loupistId,
        submit: liveRef.current.submit,
        chat: liveRef.current.chat,
      };
      const startedEditToken = activeEdit.editToken;
      const editInvalidated = () =>
        !mountedRef.current
        || visitEpoch.current !== startedVisit
        || liveRef.current.loupistId !== capturedOwner.loupistId
        || liveRef.current.chat !== capturedOwner.chat
        || editingRef.current?.editToken !== startedEditToken
        || editingRef.current?.threadId !== activeEdit.threadId;

      const item = captureSubmission(text, files, activeEdit.asOf ?? null, options?.deepResearch);
      item.editMessageId = activeEdit.resolvedMessageId ?? activeEdit.messageId;
      item.pins = [];
      delete item.selectedArtifact;
      let composerModel: ComposerModelForSend | undefined;
      if (onResolveModelSelection) {
        try {
          const selection = await onResolveModelSelection();
          if (editInvalidated()) return false;
          if (!selection.auto && !selection.model_profile_id) throw new Error(t("chatView.chooseAnAvailableModelInChatOrSettingsChat"));
          item.modelProfileId = selection.model_profile_id;
          item.planProvider = selection.plan_provider;
          item.thinkingLevel = selection.thinking_level;
          item.runOptions = { ...selection.run_options };
          composerModel = selection.composerModel;
          if (mountedRef.current) setConfigurationReadError(null);
        } catch (cause) {
          if (editInvalidated()) return false;
          if (mountedRef.current) setConfigurationReadError(errorMessage(cause, t("chatView.couldNotReadConfigurationBeforeSending")));
          return false;
        }
      }
      if (editInvalidated()) return false;
      // Resolve and verify the canonical persisted user message before mutating SQLite,
      // catching SDK-only IDs right after terminal delivery and any intervening branch switch.
      let canonicalEditMessage: ChatMessage | null = null;
      try {
        const workspace = await bridge.loupistSelect(capturedOwner.loupistId);
        if (editInvalidated()) return false;
        const storedThread = workspace.threads.find((thread) => thread.id === activeEdit.threadId);
        canonicalEditMessage = storedThread ? resolveCanonicalEditMessage(storedThread.messages, activeEdit) : null;
      } catch (cause) {
        if (editInvalidated()) return false;
        if (mountedRef.current) setConfigurationReadError(errorMessage(cause, t("chatBranch.couldNotEdit")));
        return false;
      }
      if (!canonicalEditMessage) {
        if (mountedRef.current) setConfigurationReadError(t("chatBranch.couldNotEdit"));
        return false;
      }
      item.editMessageId = canonicalEditMessage.id;
      if (canonicalEditMessage.id !== activeEdit.messageId) item.editVisualId = activeEdit.messageId;
      if (modelNotice && mountedRef.current) onAcknowledgeModelNotice?.(modelNotice.id);
      if (onStoreComposerModel) {
        const storedModel = await storeComposerModel(activeEdit.threadId, composerModel);
        if (editInvalidated() || !storedModel) return false;
      }
      if (editInvalidated() || liveRef.current.isRunning) return false;
      if (navigator.onLine === false) {
        if (mountedRef.current) setConfigurationReadError(t("chatError.offline"));
        return false;
      }
      const receipt = await dispatchSubmission(activeEdit.threadId, item, capturedOwner);
      if (receipt?.accepted) {
        if (mountedRef.current) {
          if (activeThread.home) bumpLocalSendToken(activeEdit.threadId);
          setEditing((current) => current?.editToken === startedEditToken ? null : current);
        }
        return true;
      }
      return false;
    }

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
    if (durableBotInbox && !retry && action !== "promote_bot_deep") {
      return submitBotInbox(text, files, {
        draftText: options?.draftText ?? submittedPrompt ?? prompt,
        preserveDraft: options?.preserveDraft,
        asOf: options?.asOf,
        bare,
        deepResearch: deep,
        resolveModel: !isRunning,
      });
    }
    if (action === "enqueue") return enqueueFollowUp(text, files, options?.draftText, deep);
    if (action === "steer") {
      const threadId = activeThread?.id;
      if (!threadId) return false;
      const instruction = beginSteer(threadId, text);
      if (!instruction) return false;
      const draftText = options?.draftText ?? submittedPrompt ?? prompt;
      const chips = options?.submittedChips ?? [];
      if (!options?.preserveDraft) applyCleanup(draft, draftText, threadId, false, chips);
      const delivered = await submitSteer(threadId, instruction, { clientId: instruction.clientId, text: draftText || text, chips });
      if (delivered && mountedRef.current) bumpLocalSendToken(threadId);
      return delivered;
    }
    const promoteBotDeep = action === "promote_bot_deep";
    const originDraft = draft;
    const originThreadId = activeThread?.id;
    const needsThread = promoteBotDeep || !activeThread || isEmptyChatThreadId(activeThread.id);
    const submittedDraftText = options?.draftText ?? submittedPrompt ?? prompt;
    const submittedChips = options?.submittedChips ? [...options.submittedChips] : [];
    const effectiveAsOf = bare
      ? null
      : options?.asOf === undefined ? draft?.asOf : options.asOf;
    const item = captureSubmission(text, files, effectiveAsOf, options?.deepResearch);
    if (retry) {
      item.replaceLastExchange = retry;
      // Bind retry strictly to the original admitted exchange's provenance, never the next unsent draft.
      item.pins = options?.retryContext?.pins ? options.retryContext.pins.map((pin) => ({ ...pin })) : [];
      item.selectedArtifact = options?.retryContext?.selectedArtifact ? { ...options.retryContext.selectedArtifact } : undefined;
    }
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
          item.planProvider = selection.plan_provider;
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
    // On Bot, queued turns already appear in timeline order; a fresh Send resumes from the FIFO head
    // rather than jumping ahead of held follow-ups after Stop or failure.
    const snapAfter = draftSession.getSnapshot();
    const threadId = targetThread.id;
    const dispatchTarget = targetThread.home
      ? (snapAfter.queued[threadId]?.[0] ?? item)
      : item;
    const liveChatBusy = liveRef.current.chat.status === "submitted" || liveRef.current.chat.status === "streaming";
    const threadBusy = Boolean(snapAfter.claiming[threadId])
      || (mountedRef.current && shownRef.current === threadId && (liveRef.current.isRunning || liveChatBusy));
    const targetEditing = isQueuedItemEditing(snapAfter.editingQueued[threadId], dispatchTarget.id);
    if (threadBusy) {
      // A run or admission started while this send awaited configuration/storage; leave the item queued
      // and ensure settlement drains the queue in FIFO order once the active turn finishes.
      draftSession.update((current) => (
        current.consumeThreads[threadId]
          ? current
          : { ...current, consumeThreads: { ...current.consumeThreads, [threadId]: true } }
      ));
      if (mountedRef.current) bumpLocalSendToken(threadId);
      return true;
    }
    if (!mountedRef.current || shownRef.current !== threadId || targetEditing) {
      if (targetThread.home && holdNow) {
        setQueueHold((current) => ({ ...current, [threadId]: null }));
      }
      markReady(threadId, dispatchTarget.id);
    } else {
      bumpLocalSendToken(threadId);
      void dispatchSubmission(threadId, dispatchTarget);
    }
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
    bumpLocalSendToken(threadId);
  };

  const sentRequest = useRef<number | null>(null);
  const pendingSendVersion = useBotInboxPendingSendVersion(durableBotInbox ? botInbox : undefined);
  useEffect(() => {
    if (!pendingSend || sentRequest.current === pendingSend.id) return;
    if (activeThread?.id !== pendingSend.threadId) return;
    if (durableBotInbox && botInbox) {
      if (!selectedModelAvailable || !workspaceAvailable) return;
      const capturedLoupistId = loupist.id;
      const pendingId = pendingSend.id;
      const claim = botInbox.claimPendingSend(capturedLoupistId, pendingId, pendingSend.clientUuid);
      if (!claim.claimed) {
        // Only mark permanently handled once settled; if another visit is still in
        // preflight and later releases the claim, `pendingSendVersion` will wake this
        // mounted visit so the handoff submits exactly once.
        if (claim.state === "done") sentRequest.current = pendingId;
        return;
      }
      sentRequest.current = pendingId;
      let dispatchedToHost = false;
      let cancelledByNavigation = false;
      void submitBotInboxRef.current(pendingSend.text.trim(), [], {
        clientUuid: claim.clientUuid,
        bare: true,
        resolveModel: !isRunning,
        onSubmitted: () => { dispatchedToHost = true; },
        onCancelled: () => { cancelledByNavigation = true; },
      }).then((ok) => {
        if (!ok && cancelledByNavigation && !dispatchedToHost) {
          // Navigation/unmount cancelled preflight before any rejection or submit:
          // clear the local ref (for same-Loupist Bot -> Research -> Bot switches where
          // ChatView stays mounted) and release the store claim so the active visit
          // submits once with the same stable UUID.
          if (sentRequest.current === pendingId) sentRequest.current = null;
          botInbox.releasePendingSend(capturedLoupistId, pendingId);
        } else {
          // Settled (succeeded, attempted on host, or failed in preflight on this visit):
          // consume the shell request so a failed write never loops on the same visit.
          botInbox.completePendingSend(capturedLoupistId, pendingId);
          onPendingSendDone?.(pendingId);
        }
      });
      return;
    }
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
  }, [pendingSend, pendingSendVersion, activeThread?.id, botInbox, durableBotInbox, isRunning, loupist.id, selectedModelAvailable, workspaceAvailable, onPendingSendDone]);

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
        retryContext: { pins: replay.pins ?? [], selectedArtifact: replay.selectedArtifact },
        ...(replayDeep ? { deepResearch: replayDeep } : {}),
      });
    })();
  };

  const sendQueuedNow = (id: string) => {
    const threadId = activeThread?.id;
    if (!threadId || isRunning || queuedSteering(threadId, id)) return;
    if (durableBotInbox && threadId === homeThreadId && botInbox) {
      const items = botInbox.get(loupist.id);
      if (items.some((entry) => entry.state === "claiming" || entry.state === "admitted")) return;
      const capturedLoupistId = loupist.id;
      void botInbox.resume(capturedLoupistId).then((result) => {
        if (!mountedRef.current || liveRef.current.loupistId !== capturedLoupistId) return;
        if (!result.ok && result.reason === "error") {
          setConfigurationReadError(errorMessage(result.error, t("botQueued.resumeFailed")));
        } else if (result.ok) {
          setConfigurationReadError(null);
          bumpLocalSendToken(threadId);
        }
      });
      return;
    }
    const snap = draftSession.getSnapshot();
    if (snap.claiming[threadId] || isQueuedItemEditing(snap.editingQueued[threadId], id)) return;
    const item = (snap.queued[threadId] ?? []).find((entry) => entry.id === id);
    if (item) {
      bumpLocalSendToken(threadId);
      void dispatchSubmission(threadId, item);
    }
  };

  /** Promote a steerable follow-up; it remains queued until the host confirms delivery. */
  const steerQueued = async (id: string): Promise<boolean> => {
    const threadId = activeThread?.id;
    if (!threadId || activeThread.home || !isRunning || memorySaving || stopping || !online || !workspaceAvailable || !selectedModelAvailable) return false;
    const item = (draftSession.getSnapshot().queued[threadId] ?? []).find((entry) => entry.id === id);
    const activePrivateChat = !(activeThread.use_memory && activeThread.update_memory);
    if (!item || !canSteerQueuedItem(item, activePrivateChat)) return false;
    const instruction = beginSteer(threadId, rustTrim(item.text), id);
    return instruction ? submitSteer(threadId, instruction) : false;
  };

  const assistant = assistantSettlement(messages);
  const assistantKey = assistant.key;
  const assistantStreaming = assistant.status === "streaming";
  useEffect(() => {
    if (durableBotInbox || !isRunning || !activeThread?.id) return;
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
  }, [activeThread?.id, assistantKey, assistantStreaming, draftSession, durableBotInbox, isRunning, stopping]);

  useEffect(() => {
    if (durableBotInbox || isRunning || !activeThread?.id) return;
    const threadId = activeThread.id;
    draftSession.update((current) => {
      if (current.consumeThreads[threadId] && current.terminalRun[threadId] === "open") return current;
      if ((current.settledAssistant[threadId] ?? "") === assistantKey) return current;
      return { ...current, settledAssistant: { ...current.settledAssistant, [threadId]: assistantKey } };
    });
  }, [activeThread?.id, assistantKey, draftSession, durableBotInbox, isRunning]);

  const lastStatus = messages.at(-1)?.status;
  const consumeActive = Boolean(activeThread?.id && consumeThreads[activeThread.id]);
  const activeQueueKey = activeThread?.id ? (queuedByThread[activeThread.id] ?? []).map((item) => item.id).join("\0") : "";
  const activeReadyKey = activeThread?.id ? (readyByThread[activeThread.id] ?? []).join("\0") : "";
  const activeHold = activeThread?.id ? queueHoldByThread[activeThread.id] ?? null : null;
  const activeClaiming = activeThread?.id ? claimingByThread[activeThread.id] ?? null : null;
  const activeEditingQueuedKey = activeThread?.id ? Object.keys(editingQueuedByThread[activeThread.id] ?? {}).sort().join("\0") : "";
  // Settlement and parked readiness share one decision. Stop, failure, and an
  // existing hold are applied before any automatic submit, so effect order cannot
  // send a parked message on the aborted transition.
  useEffect(() => {
    const threadId = activeThread?.id;
    if (durableBotInbox || !threadId || isRunning || Boolean(steeringQueuedId)) return;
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
      const queued = snapshot().queued[threadId] ?? [];
      const decision = resolveQueueHoldOnSettle({ lastStatus, online, hasExistingHold: false, queuedCount: queued.length });
      if (decision.action === "hold") {
        setQueueHold((current) => ({ ...current, [threadId]: decision.hold }));
        return;
      }
      if (decision.action === "dispatch_next") {
        const next = queued[0];
        if (next) {
          if (snapshot().claiming[threadId] || isQueuedItemEditing(snapshot().editingQueued[threadId], next.id)) {
            markReady(threadId, next.id);
            return;
          }
          dropReady(threadId, next.id);
          void dispatchSubmission(threadId, next);
        }
      }
      return;
    }
    if (snapshot().claiming[threadId]) return;
    if (snapshot().holds[threadId] === OFFLINE_WAIT) {
      if (!online) return;
      setQueueHold((current) => current[threadId] === OFFLINE_WAIT ? { ...current, [threadId]: null } : current);
      const next = snapshot().queued[threadId]?.[0];
      if (next) {
        if (isQueuedItemEditing(snapshot().editingQueued[threadId], next.id)) {
          markReady(threadId, next.id);
          return;
        }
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
    if (isQueuedItemEditing(snapshot().editingQueued[threadId], head.id)) return;
    dropReady(threadId, head.id);
    void dispatchSubmission(threadId, head);
  }, [activeClaiming, activeEditingQueuedKey, activeHold, activeQueueKey, activeReadyKey, activeThread?.id, assistantKey, consumeActive, dispatchSubmission, draftSession, dropReady, durableBotInbox, isRunning, lastStatus, markReady, online, setQueueHold, steeringQueuedId]);

  const loadEditAttachments = useCallback((edit: EditBuffer) => {
    const attachments = edit.sourceMessage.attachments ?? [];
    if (!attachments.length) return;
    const ticket = ++editHydrationRef.current;
    const capturedLoupistId = loupist.id;
    void (async () => {
      try {
        // Resolve canonical message ID first so SDK-only IDs right after terminal delivery
        // read original attachment bytes from the saved SQLite message.
        const workspace = await bridge.loupistSelect(capturedLoupistId);
        if (!mountedRef.current || editHydrationRef.current !== ticket) return;
        const storedThread = workspace.threads.find((thread) => thread.id === edit.threadId);
        const canonical = storedThread ? resolveCanonicalEditMessage(storedThread.messages, edit) : null;
        if (!canonical) throw new Error(t("chatBranch.couldNotEdit"));
        const targetAttachments = canonical.attachments?.length ? canonical.attachments : attachments;
        const hydratedFiles: ChatDraft["files"] = [];
        for (const attachment of targetAttachments) {
          const inline = (attachment as typeof attachment & { url?: string }).url?.startsWith("data:")
            ? (attachment as typeof attachment & { url?: string }).url
            : undefined;
          const url = inline ?? (await bridge.chatAttachmentRead(capturedLoupistId, edit.threadId, canonical.id, attachment.id)).data_url;
          hydratedFiles.push({
            id: attachment.id,
            type: "file",
            filename: attachment.filename,
            mediaType: attachment.media_type,
            url,
          });
        }
        if (!mountedRef.current || editHydrationRef.current !== ticket) return;
        setEditing((current) => {
          if (!current || current.editToken !== edit.editToken) return current;
          // Merge hydrated original slots with any newly added files and respect removals by stable ID,
          // without remounting the composer or cancelling in-flight FileReader reads.
          const hydratedIds = new Set(hydratedFiles.map((file) => file.id));
          const mergedFiles = [
            ...hydratedFiles.filter((file) => !current.removedOriginalIds.has(file.id)),
            ...current.draft.files.filter((file) => !hydratedIds.has(file.id)),
          ];
          const nextDraft: ChatDraft = { ...current.draft, files: mergedFiles };
          return {
            ...current,
            resolvedMessageId: canonical.id,
            hydratedOriginalIds: hydratedIds,
            draft: nextDraft,
            loadingAttachments: false,
            attachmentError: null,
          };
        });
      } catch (cause) {
        if (!mountedRef.current || editHydrationRef.current !== ticket) return;
        setEditing((current) => {
          if (!current || current.editToken !== edit.editToken) return current;
          return { ...current, loadingAttachments: false, attachmentError: errorMessage(cause, t("chatBranch.couldNotEdit")) };
        });
      }
    })();
  }, [bridge, loupist.id, setEditing]);

  const editUser = useCallback((message: ChatMessage, index: number) => {
    const threadId = activeThread?.id;
    if (!threadId || isEmptyChatThreadId(threadId)) return;
    editHydrationRef.current += 1;
    const editToken = ++editTokenRef.current;
    const uiMessages = chat?.messages ?? [];
    const uiMessage = uiMessages[index]?.id === message.id
      ? uiMessages[index]
      : uiMessages.find((item) => item.id === message.id);
    const nativeMessageId = uiMessage?.metadata?.native_message_id;
    const nextAssistant = messages.slice(index + 1).find((item) => item.role === "assistant" && !item.steer);
    const precedingCanonicalIds = messages.slice(0, index).flatMap((item, idx) => {
      const ui = uiMessages[idx];
      if (ui?.metadata?.native_message_id) return [ui.metadata.native_message_id];
      if (item.role === "assistant") return [item.id];
      return [];
    });
    const hasAttachments = Boolean(message.attachments?.length);
    const isolatedDraft: ChatDraft = {
      prompt: message.content,
      pins: [],
      files: [],
      chips: [],
      asOf: message.as_of,
      onFilesChanged: (nextFiles) => {
        const nextIds = new Set(nextFiles.map((file) => file.id));
        setEditing((current) => {
          if (!current || current.editToken !== editToken) return current;
          let changed = false;
          const nextRemoved = new Set(current.removedOriginalIds);
          for (const originalId of current.hydratedOriginalIds) {
            if (!nextIds.has(originalId) && !nextRemoved.has(originalId)) {
              nextRemoved.add(originalId);
              changed = true;
            }
          }
          if (!changed && current.draft.files === nextFiles) return current;
          return {
            ...current,
            removedOriginalIds: nextRemoved,
            draft: { ...current.draft, files: nextFiles },
          };
        });
      },
    };
    const nextEdit: EditBuffer = {
      editToken,
      threadId,
      messageId: message.id,
      resolvedMessageId: nativeMessageId ?? null,
      nativeMessageId,
      position: index,
      nextAssistantId: nextAssistant?.id,
      precedingCanonicalIds,
      content: message.content,
      prompt: message.content,
      asOf: message.as_of,
      draft: isolatedDraft,
      hydratedOriginalIds: new Set(),
      removedOriginalIds: new Set(),
      loadingAttachments: hasAttachments,
      attachmentError: null,
      sourceMessage: message,
    };
    setEditing(nextEdit);
    setConfigurationReadError(null);
    if (hasAttachments) loadEditAttachments(nextEdit);
    requestAnimationFrame(() => focusComposerAtEnd());
  }, [activeThread?.id, chat, loadEditAttachments, messages, setEditing]);

  const cancelEditing = useCallback(() => {
    editHydrationRef.current += 1;
    editTokenRef.current += 1;
    setEditing(null);
    setConfigurationReadError(null);
    focusComposerOnceGone();
  }, [setEditing]);
  const setEditPrompt = useCallback((nextPrompt: string) => {
    setEditing((current) => current ? { ...current, prompt: nextPrompt, draft: { ...current.draft, prompt: nextPrompt } } : current);
  }, [setEditing]);
  const setEditAsOf = useCallback((nextAsOf: string | undefined) => {
    setEditing((current) => current ? { ...current, asOf: nextAsOf, draft: { ...current.draft, asOf: nextAsOf } } : current);
  }, [setEditing]);
  const setEditChips = useCallback((chips: ComposerChip[]) => {
    setEditing((current) => current ? { ...current, draft: { ...current.draft, chips } } : current);
  }, [setEditing]);
  const retryEditAttachments = useCallback(() => {
    const currentEdit = editingRef.current;
    if (!currentEdit) return;
    setEditing((current) => current ? { ...current, loadingAttachments: true, attachmentError: null } : current);
    loadEditAttachments(currentEdit);
  }, [loadEditAttachments, setEditing]);

  const switchVersion = (versionId: string) => {
    const threadId = activeThread?.id;
    if (!threadId) return;
    editHydrationRef.current += 1;
    editTokenRef.current += 1;
    setEditing(null);
    void bridge.chatVersionSwitch({ loupist_id: loupist.id, thread_id: threadId, version_id: versionId })
      .then(replaceThread)
      .catch((cause) => setConfigurationReadError(errorMessage(cause, t("chatBranch.couldNotSwitch"))));
  };

  const setPrivateChatChoice = (value: boolean) => {
    memoryChoices.current.privateChat = value;
    setPrivateChat(value);
  };

  const latestConversationActions = useRef({
    continueDeepResearch,
    retryFailed,
    sendQueuedNow,
    switchVersion,
  });
  latestConversationActions.current = {
    continueDeepResearch,
    retryFailed,
    sendQueuedNow,
    switchVersion,
  };
  const stableContinueDeepResearch = useCallback(() => latestConversationActions.current.continueDeepResearch(), []);
  const stableRetryFailed = useCallback(() => latestConversationActions.current.retryFailed(), []);
  const stableSendQueuedNow = useCallback((id: string) => latestConversationActions.current.sendQueuedNow(id), []);
  const stableSwitchVersion = useCallback((versionId: string) => latestConversationActions.current.switchVersion(versionId), []);

  const activeQueued = activeThread?.id ? queuedByThread[activeThread.id] ?? [] : [];
  const activeReady = activeThread?.id ? readyByThread[activeThread.id] ?? [] : [];
  const pendingItem = activeQueued[0] && activeReady.includes(activeQueued[0].id) ? activeQueued[0] : undefined;
  const pendingSubmission = activeThread?.id && pendingItem ? { threadId: activeThread.id, item: pendingItem } : null;

  return {
    prompt,
    getPrompt,
    setPrompt,
    privateChat,
    setPrivateChatChoice,
    editing,
    isEditingHere,
    setEditing,
    cancelEditing,
    setEditPrompt,
    setEditAsOf,
    setEditChips,
    retryEditAttachments,
    isCreatingThread,
    pendingSubmission,
    configurationReadError,
    setConfigurationReadError,
    viewKey,
    queuedByThread,
    pendingSteers,
    pendingSteering,
    waitingForSteerRun: !steerRunId,
    unsentSteer: isEditingHere ? undefined : unsentSteer,
    steerAnnouncement,
    restoreSteer: threadId && unsentSteer ? () => recoverSteer(threadId, unsentSteer) : undefined,
    dismissSteer: threadId && unsentSteer ? () => {
      finishRecovery(threadId, unsentSteer);
      focusComposerOnceGone();
    } : undefined,
    queueHoldByThread,
    claimingByThread,
    editingQueuedByThread,
    updateQueued,
    beginEditQueued,
    setEditQueuedDraft,
    endEditQueued,
    editQueuedItem,
    removeQueuedItem,
    send,
    enqueueFollowUp,
    sendQueuedNow: stableSendQueuedNow,
    steerQueued,
    steeringQueuedId,
    retryFailed: stableRetryFailed,
    continueDeepResearch: stableContinueDeepResearch,
    editUser,
    switchVersion: stableSwitchVersion,
    composerChoices,
    localSendToken: activeThread?.id ? (localSendTokenByThread[activeThread.id] ?? 0) : 0,
  };
}

function useSyncDraftSession(sessionDrafts: ChatSessionDrafts | undefined) {
  const owned = useRef<ChatSessionDrafts | null>(null);
  if (!sessionDrafts && !owned.current) owned.current = createChatDraftSession();
  return sessionDrafts ?? owned.current!;
}
