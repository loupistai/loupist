import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import type {
  ChatArtifactRef,
  ChatThread,
  LoupistBridge,
  LoupistSummary,
  LoupistWorkspace,
} from "../types";
import type { ChatStatus } from "ai";
import {
  ChatSessionRegistry,
  chatSessionKey,
  isActiveChatStatus,
  type WorkspaceReader,
} from "../chat/sessionRegistry";
import {
  LoupistRunRegistry,
  useLoupistRunRegistrySnapshot,
} from "../chat/loupistRunRegistry";
import { PendingSaves } from "../chat/pendingSaves";
import { BotInboxStore } from "../chat/botInboxStore";
import { retainDeliveredSteering } from "../chat/visibleSteers";

/** Cross-domain callbacks wired by the composition root after every hook exists. */
export type ChatSessionHandlers = {
  publishArtifact: (
    loupistId: string,
    threadId: string,
    artifact: ChatArtifactRef,
  ) => void;
  refreshLoupistAvailability: (loupistId: string) => Promise<LoupistSummary | null>;
  applyRecoveredLoupist: (loupist: LoupistSummary) => void;
  onMemoryChanged?: (loupistId: string) => void;
};

/** Per-loupist chat threads, live statuses, and the chat/run registries. */
export function useChatSessions(bridge: LoupistBridge) {
  const [threadsByLoupist, setThreadsByLoupist] = useState<
    Record<string, ChatThread[]>
  >({});
  const [activeThreadIds, setActiveThreadIds] = useState<
    Record<string, string | null>
  >({});
  const [chatStatuses, setChatStatuses] = useState<Record<string, ChatStatus>>(
    {},
  );
  const [savingThreadKeys, setSavingThreadKeys] = useState<ReadonlySet<string>>(() => new Set());
  const threadsByLoupistRef = useRef(threadsByLoupist);
  const activeThreadIdsRef = useRef(activeThreadIds);
  const activeThreadEpochsRef = useRef<Record<string, number>>({});
  const ownerEpochsRef = useRef<Record<string, number>>({});
  const workspaceReads = useRef(new Map<string, { request: number; workspace: LoupistWorkspace }>());
  const workspaceRequest = useRef(0);
  const deletionGeneration = useRef(new Map<string, number>());
  const reconcilingHomeRef = useRef<Set<string>>(new Set());
  const reconcileHomeAgainRef = useRef<Set<string>>(new Set());
  const pendingHomeTranscriptIdsRef = useRef<Map<string, Set<string>>>(new Map());
  const reconcileHomeTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const reconcileHomeRetriesRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);
  const chatRegistryRef = useRef<ChatSessionRegistry | null>(null);
  const runRegistryRef = useRef<LoupistRunRegistry | null>(null);
  const handlersRef = useRef<ChatSessionHandlers | null>(null);

  // Selection, lifecycle refresh and transcript reconciliation can overlap.
  // Share the newest snapshot by owner even when an earlier read returns last.
  const readWorkspace = useCallback<WorkspaceReader>(async (loupistId, apply) => {
    const epoch = ownerEpochsRef.current[loupistId] ?? 0;
    let request: number;
    let workspace: LoupistWorkspace;
    do {
      request = ++workspaceRequest.current;
      workspace = await bridge.loupistSelect(loupistId);
      if ((ownerEpochsRef.current[loupistId] ?? 0) !== epoch) {
        throw new Error("The workspace changed during the read");
      }
      // A local deletion has already committed. An in-flight native read
      // can still resolve with the deleted thread, even at the same revision.
    } while (request < (deletionGeneration.current.get(loupistId) ?? 0));
    const saved = workspaceReads.current.get(loupistId);
    const revision = workspace.research_revision ?? 0;
    const savedRevision = saved?.workspace.research_revision ?? 0;
    if (saved && (savedRevision > revision || (savedRevision === revision && saved.request > request))) {
      workspace = saved.workspace;
    } else {
      workspaceReads.current.set(loupistId, { request, workspace });
    }
    // Apply a watch refresh inside the fence, before another read or deletion can supersede it.
    apply?.(workspace);
    return workspace;
  }, [bridge]);

  useEffect(() => {
    mountedRef.current = true;
    const timers = reconcileHomeTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const setThreadsForLoupist = useCallback(
    (loupistId: string, action: SetStateAction<ChatThread[]>) => {
      const current = threadsByLoupistRef.current[loupistId] ?? [];
      const nextThreads =
        typeof action === "function" ? action(current) : action;
      if (nextThreads === current) return;
      const next = {
        ...threadsByLoupistRef.current,
        [loupistId]: nextThreads,
      };
      threadsByLoupistRef.current = next;
      setThreadsByLoupist(next);
    },
    [],
  );

  const setActiveThreadForLoupist = useCallback(
    (loupistId: string, threadId: string | null) => {
      activeThreadEpochsRef.current[loupistId] = (activeThreadEpochsRef.current[loupistId] ?? 0) + 1;
      const next = {
        ...activeThreadIdsRef.current,
        [loupistId]: threadId,
      };
      activeThreadIdsRef.current = next;
      setActiveThreadIds(next);
    },
    [],
  );

  const updateChatMessage = useCallback((loupistId: string, threadId: string, message: ChatThread["messages"][number], detachedSave = false) => {
    setThreadsForLoupist(loupistId, (current) => current.map((thread) => thread.id === threadId
      ? { ...thread, messages: thread.messages.map((shown) => shown.id !== message.id ? shown
        : detachedSave ? retainDeliveredSteering(shown, message) : message) }
      : thread));
  }, [setThreadsForLoupist]);

  // A reply whose save waits on its own: its wait shows on the reply, and its
  // receipt replaces it once the save resolves (in its Chat even off screen).
  const [pendingSaves] = useState(() => new PendingSaves(bridge, (loupistId, threadId, message) => {
    const updated = chatRegistryRef.current?.replaceMessage(loupistId, threadId, message);
    updateChatMessage(loupistId, threadId, updated ?? message, true);
    if (message.memory_update?.status === "applied") {
      handlersRef.current?.onMemoryChanged?.(loupistId);
      void handlersRef.current?.refreshLoupistAvailability(loupistId).catch(() => undefined);
    }
  }));
  useEffect(() => pendingSaves.listen(), [pendingSaves]);

  const pruneLoadedHomeIds = useCallback((loupistId: string, messages: readonly ChatThread["messages"][number][]) => {
    const needed = pendingHomeTranscriptIdsRef.current.get(loupistId);
    if (!needed || needed.size === 0) return;
    const present = new Set(messages.map((message) => message.id));
    for (const id of [...needed]) {
      if (present.has(id)) needed.delete(id);
    }
    if (needed.size === 0) {
      pendingHomeTranscriptIdsRef.current.delete(loupistId);
      reconcileHomeRetriesRef.current.delete(loupistId);
      const timer = reconcileHomeTimersRef.current.get(loupistId);
      if (timer !== undefined) {
        clearTimeout(timer);
        reconcileHomeTimersRef.current.delete(loupistId);
      }
    }
  }, []);

  const botInboxRef = useRef<BotInboxStore | null>(null);
  const reconcileHomeThreadRef = useRef<(loupistId: string) => void>(() => {});
  const reconcileHomeThread = useCallback((loupistId: string) => {
    const homeId = `home-${loupistId}`;
    const existingHome = threadsByLoupistRef.current[loupistId]?.find((thread) => thread.id === homeId || thread.home);
    if (existingHome) pruneLoadedHomeIds(loupistId, existingHome.messages);
    const needed = pendingHomeTranscriptIdsRef.current.get(loupistId);
    if (!needed || needed.size === 0) return;
    if (reconcilingHomeRef.current.has(loupistId)) {
      reconcileHomeAgainRef.current.add(loupistId);
      return;
    }
    if (chatRegistryRef.current?.isActive(loupistId, homeId) || chatRegistryRef.current?.isWatchingHosted(loupistId, homeId)) return;
    const pendingTimer = reconcileHomeTimersRef.current.get(loupistId);
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      reconcileHomeTimersRef.current.delete(loupistId);
    }
    const epoch = ownerEpochsRef.current[loupistId] ?? 0;
    reconcilingHomeRef.current.add(loupistId);
    void readWorkspace(loupistId).then((workspace) => {
      if (!mountedRef.current || (ownerEpochsRef.current[loupistId] ?? 0) !== epoch) return;
      const canonical = workspace.threads.find((thread) => thread.id === homeId || thread.home);
      if (!canonical || chatRegistryRef.current?.isActive(loupistId, canonical.id) || chatRegistryRef.current?.isWatchingHosted(loupistId, canonical.id)) return;
      const reconciled = chatRegistryRef.current?.reconcile(canonical) ?? canonical;
      setThreadsForLoupist(loupistId, (current) =>
        current.some((thread) => thread.id === reconciled.id)
          ? current.map((thread) => thread.id === reconciled.id ? reconciled : thread)
          : [reconciled, ...current],
      );
      pruneLoadedHomeIds(loupistId, reconciled.messages);
      botInboxRef.current?.acknowledgeTranscriptMessages(loupistId, reconciled.messages.map((message) => message.id));
    }).catch(() => undefined).finally(() => {
      reconcilingHomeRef.current.delete(loupistId);
      if (!mountedRef.current || (ownerEpochsRef.current[loupistId] ?? 0) !== epoch) return;
      const again = reconcileHomeAgainRef.current.delete(loupistId);
      const remaining = pendingHomeTranscriptIdsRef.current.get(loupistId);
      if (!remaining || remaining.size === 0) return;
      if (chatRegistryRef.current?.isActive(loupistId, homeId) || chatRegistryRef.current?.isWatchingHosted(loupistId, homeId)) return;
      if (again) {
        reconcileHomeRetriesRef.current.set(loupistId, 0);
        reconcileHomeThreadRef.current(loupistId);
        return;
      }
      const attempt = reconcileHomeRetriesRef.current.get(loupistId) ?? 0;
      if (attempt < 4) {
        reconcileHomeRetriesRef.current.set(loupistId, attempt + 1);
        const delayMs = [50, 150, 300, 500][attempt] ?? 500;
        const timer = setTimeout(() => {
          reconcileHomeTimersRef.current.delete(loupistId);
          reconcileHomeThreadRef.current(loupistId);
        }, delayMs);
        reconcileHomeTimersRef.current.set(loupistId, timer);
      }
    });
  }, [readWorkspace, pruneLoadedHomeIds, setThreadsForLoupist]);
  reconcileHomeThreadRef.current = reconcileHomeThread;

  // Durable Home Bot inbox: subscribe before snapshot, reconcile settled runs until
  // every terminal/interrupted message id is present in the loaded Home transcript.
  const [botInbox] = useState(() => new BotInboxStore(bridge, {
    onTerminal: (loupistId, item) => {
      const homeId = `home-${loupistId}`;
      const existing = threadsByLoupistRef.current[loupistId]?.find((thread) => thread.id === homeId || thread.home);
      const present = new Set((existing?.messages ?? []).map((message) => message.id));
      const missing: string[] = [];
      if (item.user_message_id && !present.has(item.user_message_id)) missing.push(item.user_message_id);
      if (item.answer_id && !present.has(item.answer_id)) missing.push(item.answer_id);
      if (missing.length === 0) return;
      let needed = pendingHomeTranscriptIdsRef.current.get(loupistId);
      if (!needed) {
        needed = new Set();
        pendingHomeTranscriptIdsRef.current.set(loupistId, needed);
      }
      for (const id of missing) needed.add(id);
      reconcileHomeRetriesRef.current.set(loupistId, 0);
      reconcileHomeThreadRef.current(loupistId);
    },
  }));
  botInboxRef.current = botInbox;
  useEffect(() => botInbox.listen(), [botInbox]);

  const hydrateThreadsForLoupist = useCallback((loupistId: string, threads: ChatThread[]) => {
    setThreadsForLoupist(loupistId, threads);
    const home = threads.find((thread) => thread.id === `home-${loupistId}` || thread.home);
    if (home) {
      pruneLoadedHomeIds(loupistId, home.messages);
      botInbox.acknowledgeTranscriptMessages(loupistId, home.messages.map((message) => message.id));
    }
    void pendingSaves.hydrate(loupistId);
    void botInbox.hydrate(loupistId);
  }, [botInbox, pendingSaves, pruneLoadedHomeIds, setThreadsForLoupist]);

  const updateChatTitle = useCallback(
    (loupistId: string, threadId: string, title: string) => {
      setThreadsForLoupist(loupistId, (current) =>
        current.map((thread) =>
          thread.id === threadId ? { ...thread, title } : thread,
        ),
      );
    },
    [setThreadsForLoupist],
  );

  const updateChatMessages = useCallback(
    (loupistId: string, threadId: string, messages: ChatThread["messages"], preserveRecency?: boolean) => {
      if (messages.at(-1)?.memory_update) {
        handlersRef.current?.onMemoryChanged?.(loupistId);
        void handlersRef.current
          ?.refreshLoupistAvailability(loupistId)
          .catch(() => undefined);
      }
      // Scheduled recency comes from the host once it has settled delivery.
      const updatedAt = preserveRecency ? undefined : messages.at(-1)?.created_at;
      if (threadId === `home-${loupistId}`) {
        pruneLoadedHomeIds(loupistId, messages);
        botInbox.acknowledgeTranscriptMessages(loupistId, messages.map((message) => message.id));
      }
      setThreadsForLoupist(loupistId, (current) =>
        current.map((thread) =>
          thread.id === threadId
            ? {
                ...thread,
                messages,
                updated_at: updatedAt ?? thread.updated_at,
                hide_from_recent: updatedAt && thread.id.startsWith("scheduled-chat-") ? false : thread.hide_from_recent,
              }
            : thread,
        ),
      );
    },
    [botInbox, pruneLoadedHomeIds, setThreadsForLoupist],
  );

  const updateChatStatus = useCallback(
    (loupistId: string, threadId: string, status: ChatStatus) => {
      const key = chatSessionKey(loupistId, threadId);
      if (isActiveChatStatus(status)) {
        runRegistryRef.current?.claimLocalChat(loupistId, threadId);
      } else {
        setSavingThreadKeys((current) => {
          if (!current.has(key)) return current;
          const next = new Set(current);
          next.delete(key);
          return next;
        });
        if (threadId === `home-${loupistId}` && pendingHomeTranscriptIdsRef.current.get(loupistId)?.size) {
          reconcileHomeThreadRef.current(loupistId);
        }
      }
      setChatStatuses((current) => {
        if (isActiveChatStatus(status)) {
          if (current[key] === status) return current;
          return { ...current, [key]: status };
        }
        if (!(key in current)) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
    },
    [],
  );

  const markChatSaving = useCallback((loupistId: string, threadId: string) => {
    const key = chatSessionKey(loupistId, threadId);
    setSavingThreadKeys(current => current.has(key) ? current : new Set([...current, key]));
  }, []);

  const publishChatArtifact = useCallback(
    (loupistId: string, threadId: string, artifact: ChatArtifactRef) => {
      handlersRef.current?.publishArtifact(loupistId, threadId, artifact);
    },
    [],
  );

  const reconcileRecoveredChat = useCallback(
    (snapshot: LoupistWorkspace, threadId: string) => {
      const workspace = workspaceReads.current.get(snapshot.loupist.id)?.workspace;
      if (!workspace) return;
      const canonical = workspace.threads.find(
        (thread) => thread.id === threadId,
      );
      if (!canonical) return;
      const reconciled =
        chatRegistryRef.current?.reconcile(canonical) ?? canonical;
      setThreadsForLoupist(workspace.loupist.id, (current) =>
        current.some((thread) => thread.id === threadId)
          ? current.map((thread) =>
              thread.id === threadId ? reconciled : thread,
            )
          : [reconciled, ...current],
      );
      if (!activeThreadIdsRef.current[workspace.loupist.id]) {
        setActiveThreadForLoupist(workspace.loupist.id, threadId);
      }
      handlersRef.current?.applyRecoveredLoupist(workspace.loupist);
    },
    [setActiveThreadForLoupist, setThreadsForLoupist],
  );

  const [chatRegistry] = useState(
    () =>
      new ChatSessionRegistry(bridge, {
        reconcileSaves: (thread) => pendingSaves.reconcile(thread),
        onArtifact: publishChatArtifact,
        onMessages: updateChatMessages,
        onMessage: updateChatMessage,
        onStatus: updateChatStatus,
        onSaving: markChatSaving,
        onTitle: updateChatTitle,
        onAttachedThread: (thread) => {
          if (thread.id === `home-${thread.loupist_id}` || thread.home) {
            pruneLoadedHomeIds(thread.loupist_id, thread.messages);
            botInbox.acknowledgeTranscriptMessages(thread.loupist_id, thread.messages.map((message) => message.id));
          }
          setThreadsForLoupist(thread.loupist_id, (current) => current.some((item) => item.id === thread.id)
            ? current.map((item) => item.id === thread.id ? thread : item)
            : [thread, ...current]);
        },
        onHostedWatchIdle: (loupistId, threadId) => {
          if (threadId === `home-${loupistId}` && pendingHomeTranscriptIdsRef.current.get(loupistId)?.size) {
            reconcileHomeThreadRef.current(loupistId);
          }
        },
      }, readWorkspace),
  );
  chatRegistryRef.current = chatRegistry;
  const [runRegistry] = useState(
    () =>
      new LoupistRunRegistry(bridge, {
        recovery: { readWorkspace, reconcile: reconcileRecoveredChat },
        isLocalChatActive: (loupistId, threadId) =>
          chatRegistryRef.current?.isActive(loupistId, threadId) ?? false,
      }),
  );
  runRegistryRef.current = runRegistry;
  const runRegistrySnapshot = useLoupistRunRegistrySnapshot(runRegistry);

  useEffect(() => {
    chatRegistry.activate();
    return () => chatRegistry.deactivate();
  }, [chatRegistry]);

  useEffect(() => {
    runRegistry.activate();
    return () => runRegistry.deactivate();
  }, [runRegistry]);

  const removeDeletedThread = useCallback((loupistId: string, threadId: string) => {
    deletionGeneration.current.set(loupistId, ++workspaceRequest.current);
    workspaceReads.current.delete(loupistId);
    runRegistry.removeDeletedThread(loupistId, threadId);
    chatRegistry.remove(loupistId, threadId);
    setThreadsForLoupist(loupistId, current => current.filter(thread => thread.id !== threadId));
  }, [chatRegistry, runRegistry, setThreadsForLoupist]);

  /** Drops every session and registry entry owned by one loupist. */
  const removeLoupist = useCallback(
    (loupistId: string) => {
      ownerEpochsRef.current[loupistId] = (ownerEpochsRef.current[loupistId] ?? 0) + 1;
      workspaceReads.current.delete(loupistId);
      deletionGeneration.current.delete(loupistId);
      reconcilingHomeRef.current.delete(loupistId);
      reconcileHomeAgainRef.current.delete(loupistId);
      pendingHomeTranscriptIdsRef.current.delete(loupistId);
      reconcileHomeRetriesRef.current.delete(loupistId);
      const timer = reconcileHomeTimersRef.current.get(loupistId);
      if (timer !== undefined) {
        clearTimeout(timer);
        reconcileHomeTimersRef.current.delete(loupistId);
      }
      pendingSaves.removeLoupist(loupistId);
      botInbox.removeLoupist(loupistId);
      chatRegistry.removeLoupist(loupistId);
      runRegistry.removeLoupist(loupistId);
      const nextThreadsByLoupist = { ...threadsByLoupistRef.current };
      delete nextThreadsByLoupist[loupistId];
      threadsByLoupistRef.current = nextThreadsByLoupist;
      setThreadsByLoupist(nextThreadsByLoupist);
      const nextActiveThreadIds = { ...activeThreadIdsRef.current };
      delete nextActiveThreadIds[loupistId];
      activeThreadIdsRef.current = nextActiveThreadIds;
      setActiveThreadIds(nextActiveThreadIds);
    },
    [botInbox, chatRegistry, pendingSaves, runRegistry],
  );

  return {
    threadsByLoupist,
    activeThreadIds,
    chatStatuses,
    savingThreadKeys,
    threadsByLoupistRef,
    activeThreadIdsRef,
    activeThreadEpochsRef,
    readWorkspace,
    removeDeletedThread,
    setThreadsForLoupist,
    hydrateThreadsForLoupist,
    setActiveThreadForLoupist,
    chatRegistry,
    runRegistry,
    runRegistrySnapshot,
    pendingSaves,
    botInbox,
    handlersRef,
    removeLoupist,
  };
}

export type ChatSessions = ReturnType<typeof useChatSessions>;
