import { Chat } from "@ai-sdk/react";
import type { ChatStatus } from "ai";
import type {
  ChatArtifactRef,
  ChatThread,
  LoupistBridge,
  LoupistWorkspace,
  ScheduledRun,
} from "../types";
import {
  fromLoupistUIMessage,
  fromStoreKeepingAnswers,
  TauriChatTransport,
  toLoupistUIMessage,
  type HostedStreamConnection,
  type LoupistUIMessage,
} from "./ai-sdk";
import { disposeRateLimitAttempts } from "./rateLimitAttempts";
import { retainDeliveredSteering } from "./visibleSteers";

/** A session view's join of a host-started run: subscribing, streaming into the Chat, or not joined. */
export type HostedWatchPhase = "attaching" | "live" | "idle";

export type WorkspaceReader = (loupistId: string, apply?: (workspace: LoupistWorkspace) => void) => Promise<LoupistWorkspace>;

/** Host stream restarts one watch follows before it leaves the session to the stored thread. */
const MAX_HOSTED_RESETS = 10;

/** The Chat without the reply a detached stream left unfinished; the store holds the rest. */
const withoutStreamingReply = (messages: LoupistUIMessage[]) => {
  const last = messages.at(-1);
  return last?.role === "assistant" && last.metadata?.status === "streaming" ? messages.slice(0, -1) : messages;
};

/**
 * Collapse duplicate assistant entries sharing the same canonical native
 * `answer_id` (e.g. if a concurrent transcript refresh raced with a hosted watch
 * stream), keeping the freshest entry in its original slot.
 */
function dedupeAssistantMessages(messages: readonly LoupistUIMessage[]): LoupistUIMessage[] {
  const indexByCanonicalId = new Map<string, number>();
  const result: LoupistUIMessage[] = [];
  let changed = false;
  for (const message of messages) {
    if (message.role !== "assistant") {
      result.push(message);
      continue;
    }
    const canonicalId = message.metadata?.native_message_id ?? message.id;
    const priorIndex = indexByCanonicalId.get(canonicalId);
    if (priorIndex !== undefined) {
      result[priorIndex] = message;
      changed = true;
    } else {
      indexByCanonicalId.set(canonicalId, result.length);
      result.push(message);
    }
  }
  return changed ? result : (messages as LoupistUIMessage[]);
}

export type ChatSessionHandlers = {
  reconcileSaves?: (thread: ChatThread) => ChatThread;
  onArtifact: (
    loupistId: string,
    threadId: string,
    artifact: ChatArtifactRef,
  ) => void;
  onMessages: (
    loupistId: string,
    threadId: string,
    messages: ChatThread["messages"],
    preserveRecency?: boolean,
  ) => void;
  onMessage?: (loupistId: string, threadId: string, message: ChatThread["messages"][number]) => void;
  onStatus: (
    loupistId: string,
    threadId: string,
    status: ChatStatus,
  ) => void;
  onTitle: (loupistId: string, threadId: string, title: string) => void;
  onSaving?: (loupistId: string, threadId: string) => void;
  onAttachedThread?: (thread: ChatThread) => void;
  onHostedWatchIdle?: (loupistId: string, threadId: string) => void;
};

type RegistryEntry = {
  chat: Chat<LoupistUIMessage>;
  loupistId: string;
  threadId: string;
  unsubscribeStatus: () => void;
};

export const chatSessionKey = (loupistId: string, threadId: string) =>
  `${encodeURIComponent(loupistId)}:${encodeURIComponent(threadId)}`;

export const isActiveChatStatus = (status: ChatStatus | undefined) =>
  status === "submitted" || status === "streaming";

const latestAssistantTime = (messages: ChatThread["messages"]) =>
  messages.reduce((latest, message) => message.role === "assistant"
    ? Math.max(latest, Date.parse(message.created_at) || 0)
    : latest, 0);

/**
 * Owns the long-lived AI SDK Chat object for every Loupist/thread pair.
 *
 * React views may mount and unmount as the user changes workspaces. The Chat
 * objects stay here so those view changes never become execution lifecycle
 * changes. Rust remains the authority for persistence and cancellation.
 */
export class ChatSessionRegistry {
  readonly #entries = new Map<string, RegistryEntry>();
  readonly #transport: TauriChatTransport;
  #disposed = false;
  #lifecycleGeneration = 0;
  readonly #scheduledRuns = new Map<string, Promise<void>>();
  readonly #scheduledThreads = new Set<string>();
  readonly #watchingHosted = new Map<string, number>();
  readonly #refreshingDeep = new Set<string>();

  constructor(
    bridge: LoupistBridge,
    private readonly handlers: ChatSessionHandlers,
    private readonly readWorkspace: WorkspaceReader = async (id, apply) => {
      const workspace = await bridge.loupistSelect(id);
      apply?.(workspace);
      return workspace;
    },
  ) {
    this.#transport = new TauriChatTransport(
      bridge,
      (loupistId, threadId, title) => {
        if (!this.#disposed) {
          this.handlers.onTitle(loupistId, threadId, title);
        }
      },
      (loupistId, threadId, artifact) => {
        if (!this.#disposed) {
          this.handlers.onArtifact(loupistId, threadId, artifact);
        }
      },
      (loupistId, threadId) => {
        if (!this.#disposed) this.handlers.onSaving?.(loupistId, threadId);
      },
    );
  }

  ensure(thread: ChatThread) {
    const key = chatSessionKey(thread.loupist_id, thread.id);
    const existing = this.#entries.get(key);
    if (existing) return existing.chat;

    const loupistId = thread.loupist_id;
    const threadId = thread.id;
    const chat = new Chat<LoupistUIMessage>({
      id: key,
      messages: thread.messages.map(toLoupistUIMessage),
      transport: this.#transport,
      onError: () => {
        if (!this.#disposed) {
          this.handlers.onStatus(loupistId, threadId, chat.status);
          const last = chat.lastMessage;
          if (last?.role === "assistant" && last.metadata?.turn_budget && !last.metadata.deep) {
            void this.#refreshDeepOutcome(chat, loupistId, threadId, last.id, last.metadata.native_message_id);
          }
        }
      },
      onFinish: ({ message, messages }) => {
        if (!this.#disposed) {
          const deduped = dedupeAssistantMessages(messages);
          if (deduped !== messages) chat.messages = deduped;
          const settled = deduped.map(fromLoupistUIMessage);
          if (this.#scheduledThreads.has(key)) this.handlers.onMessages(loupistId, threadId, settled, true);
          else this.handlers.onMessages(loupistId, threadId, settled);
          const metadata = message.metadata;
          if (
            (metadata?.status === "complete" || metadata?.status === "error" || metadata?.status === "aborted") &&
            metadata.turn_budget &&
            !metadata.deep
          ) {
            void this.#refreshDeepOutcome(chat, loupistId, threadId, message.id, metadata.native_message_id);
          }
        }
      },
    });
    const unsubscribeStatus = chat["~registerStatusCallback"](() => {
      if (this.#disposed) return;
      // The request is in the Chat when it is submitted. The session list carries it from then on, so
      // another reply's save that waits on this session names it from its request while the first
      // answer runs (the host titles a session only once that answer ends).
      if (chat.status === "submitted" && chat.lastMessage?.role === "user") {
        this.handlers.onMessages(loupistId, threadId, chat.messages.map(fromLoupistUIMessage), true);
      }
      this.handlers.onStatus(loupistId, threadId, chat.status);
    });
    this.#entries.set(key, {
      chat,
      loupistId,
      threadId,
      unsubscribeStatus,
    });
    this.handlers.onStatus(loupistId, threadId, chat.status);
    return chat;
  }

  get(loupistId: string, threadId: string) {
    return this.#entries.get(chatSessionKey(loupistId, threadId))?.chat;
  }

  isActive(loupistId: string, threadId: string) {
    return isActiveChatStatus(this.get(loupistId, threadId)?.status);
  }

  isWatchingHosted(loupistId: string, threadId: string) {
    return (this.#watchingHosted.get(chatSessionKey(loupistId, threadId)) ?? 0) > 0;
  }

  /** Join a native scheduled run without sending a prompt or changing selection. */
  resumeScheduled(run: ScheduledRun) {
    if (this.#disposed || !run.thread_id || this.#scheduledRuns.has(run.run_id) || this.isActive(run.loupist_id, run.thread_id)) return;
    const chat = this.ensure({ id: run.thread_id, loupist_id: run.loupist_id, title: run.task_title, use_memory: false, update_memory: false, messages: [], updated_at: new Date(run.started_at_ms).toISOString() });
    const baselineMessages = chat.messages;
    let attached = false;
    const pending = (async () => {
      // Waiting inside AI SDK resumeStream would leave status ready and a late
      // null reconnect could reset a newer local stream. Prepare outside it.
      const connection = await this.#transport.prepareScheduled(run);
      if (!connection) return;
      const key = chatSessionKey(run.loupist_id, run.thread_id!);
      try {
        if (this.#disposed || this.get(run.loupist_id, run.thread_id!) !== chat || isActiveChatStatus(chat.status) || chat.messages !== baselineMessages) return;
        attached = true;
        const thread = this.handlers.reconcileSaves?.(connection.thread) ?? connection.thread;
        chat.messages = thread.messages.map(toLoupistUIMessage);
        this.handlers.onAttachedThread?.(thread);
        this.#scheduledThreads.add(key);
        await chat.resumeStream({ body: { scheduledConnection: connection } });
      } finally {
        if (attached) this.#scheduledThreads.delete(key);
        connection.release();
      }
    })().finally(() => {
      // Admission may still be preparing. A failed channel can also be retried
      // from the host's complete baseline while that exact run remains active.
      if (!attached || chat.status === "error") this.#scheduledRuns.delete(run.run_id);
      // Keep completed identities briefly so a stale activity poll cannot add
      // a duplicate response. This is renderer state, not execution authority.
      while (this.#scheduledRuns.size > 128) this.#scheduledRuns.delete(this.#scheduledRuns.keys().next().value!);
    });
    this.#scheduledRuns.set(run.run_id, pending);
    void pending.catch(() => undefined);
  }

  /**
   * Joins the run the host is doing on a Chat (a research hand-off) while its session is
   * shown. The replay and the live events stream into the same Chat as a reply sent here,
   * so the view, guidance and Stop work as they do for one. Replayed instruction chunks
   * live on the answer with its deltas and are rebuilt together on reset. Nothing running: the stored
   * thread is read again, since the run may have finished meanwhile. A host reset reloads
   * and attaches again. The returned release detaches and unsubscribes; the run goes on.
   */
  watchHosted(loupistId: string, threadId: string, onPhase: (phase: HostedWatchPhase) => void) {
    const key = chatSessionKey(loupistId, threadId);
    let released = false;
    let current: HostedStreamConnection | null = null;
    let resets = 0;
    const report = (phase: HostedWatchPhase) => { if (!released && !this.#disposed) onPhase(phase); };
    const attach = async (): Promise<void> => {
      const chat = this.get(loupistId, threadId);
      // A reply streaming here already shows the run.
      if (released || this.#disposed || !chat || isActiveChatStatus(chat.status)) return report("idle");
      report("attaching");
      const connection = await this.#transport.prepareHosted({ loupist_id: loupistId, thread_id: threadId, subscription_id: crypto.randomUUID() })
        .catch(() => undefined);
      if (connection === null && !released) {
        await this.readWorkspace(loupistId, (workspace) => {
          if (released || this.#disposed || this.get(loupistId, threadId) !== chat) return;
          const stored = workspace.threads.find((thread) => thread.id === threadId);
          if (stored) this.handlers.onAttachedThread?.(this.#reconcileIdle(this.handlers.reconcileSaves?.(stored) ?? stored));
        });
      }
      if (!connection) return report("idle");
      // A refresh may have rewritten the idle Chat meanwhile; the snapshot replaces it anyway.
      if (released || this.#disposed || this.get(loupistId, threadId) !== chat || isActiveChatStatus(chat.status)) {
        connection.release();
        return report("idle");
      }
      current = connection;
      const thread = this.handlers.reconcileSaves?.(connection.thread) ?? connection.thread;
      chat.messages = fromStoreKeepingAnswers(chat.messages, thread.messages);
      this.handlers.onAttachedThread?.(thread);
      report("live");
      try {
        await chat.resumeStream({ body: { hostedConnection: connection } });
      } finally {
        current = null;
        connection.release();
      }
      const deduped = dedupeAssistantMessages(chat.messages);
      if (deduped !== chat.messages) {
        chat.messages = deduped;
        if (!this.#disposed) this.handlers.onMessages(loupistId, threadId, deduped.map(fromLoupistUIMessage), true);
      }
      if (released || connection.reset) {
        // The run goes on without this view: drop the reply it left half drawn.
        const kept = withoutStreamingReply(chat.messages);
        if (kept !== chat.messages) {
          chat.messages = kept;
          if (!this.#disposed) this.handlers.onMessages(loupistId, threadId, kept.map(fromLoupistUIMessage), true);
        }
      }
      if (connection.reset && !released && resets < MAX_HOSTED_RESETS) {
        resets += 1;
        return attach();
      }
      report("idle");
    };
    this.#watchingHosted.set(key, (this.#watchingHosted.get(key) ?? 0) + 1);
    void attach()
      .catch(() => report("idle"))
      .finally(() => {
        const nextCount = (this.#watchingHosted.get(key) ?? 1) - 1;
        if (nextCount <= 0) {
          this.#watchingHosted.delete(key);
          if (!this.#disposed) this.handlers.onHostedWatchIdle?.(loupistId, threadId);
        } else {
          this.#watchingHosted.set(key, nextCount);
        }
      });
    return () => {
      released = true;
      current?.detach();
    };
  }

  /** The completion, error, or abort event omits `deep`; the stored reply carries its deep outcome. */
  async #refreshDeepOutcome(
    chat: Chat<LoupistUIMessage>,
    loupistId: string,
    threadId: string,
    uiMessageId: string,
    nativeMessageId?: string,
  ) {
    const refreshKey = `${loupistId}\0${threadId}\0${uiMessageId}`;
    if (this.#refreshingDeep.has(refreshKey)) return;
    this.#refreshingDeep.add(refreshKey);
    try {
      const workspace = await this.readWorkspace(loupistId).catch(() => undefined);
      const thread = workspace?.threads.find((stored) => stored.id === threadId);
      if (this.#disposed || this.get(loupistId, threadId) !== chat || !thread) return;
      const targetId = nativeMessageId ?? uiMessageId;
      const targetIndex = chat.messages.findIndex((shown) => (shown.metadata?.native_message_id ?? shown.id) === targetId);
      if (targetIndex === -1) return;
      const shownTarget = chat.messages[targetIndex]!;
      const shownStatus = shownTarget.metadata?.status;
      if ((shownStatus !== "complete" && shownStatus !== "error" && shownStatus !== "aborted") || shownTarget.metadata?.deep) return;
      let stored: ChatThread["messages"][number] | undefined;
      if (nativeMessageId) {
        stored = thread.messages.find((message) => message.id === nativeMessageId);
      } else {
        const candidate = thread.messages[targetIndex];
        const prevShown = targetIndex > 0 ? chat.messages[targetIndex - 1] : undefined;
        const prevStored = targetIndex > 0 ? thread.messages[targetIndex - 1] : undefined;
        const claimedIds = new Set<string>();
        for (let index = 0; index < chat.messages.length; index += 1) {
          if (index === targetIndex) continue;
          const other = chat.messages[index]!;
          if (other.metadata?.native_message_id) claimedIds.add(other.metadata.native_message_id);
          claimedIds.add(other.id);
        }
        const precedingMatches = Boolean(
          prevShown &&
          prevStored &&
          prevShown.role === "user" &&
          prevStored.role === "user" &&
          (!prevShown.metadata?.native_message_id || prevStored.id === prevShown.metadata.native_message_id) &&
          fromLoupistUIMessage(prevShown).content.trim() === prevStored.content.trim(),
        );
        if (
          candidate &&
          candidate.role === "assistant" &&
          !candidate.host_composed &&
          candidate.status === shownStatus &&
          candidate.deep &&
          !claimedIds.has(candidate.id) &&
          precedingMatches
        ) {
          stored = candidate;
        }
      }
      if (!stored?.deep) return;
      const deep = stored.deep;
      // Refresh just this exchange, preserving later turns and independent save receipts.
      const index = thread.messages.indexOf(stored);
      const savedRequest = thread.messages.slice(0, index).reverse().find(m => m.role === "user" && !m.steer);
      const shownRequest = chat.messages.slice(0, targetIndex).reverse().find(m => m.role === "user" && !m.metadata?.host_role && !m.metadata?.steer);
      if (savedRequest && shownRequest && fromLoupistUIMessage(shownRequest).content.trim() === savedRequest.content.trim()
          && ((shownRequest.metadata?.native_message_id ?? shownRequest.id) !== savedRequest.id || shownRequest.metadata?.continued_from !== savedRequest.continued_from)
          && (!shownRequest.metadata?.native_message_id || shownRequest.metadata.native_message_id === savedRequest.id)) {
        this.#updateMessage(chat, shownRequest.metadata?.native_message_id ?? shownRequest.id, shown => ({
          ...shown, metadata: { ...shown.metadata, native_message_id: savedRequest.id, continued_from: savedRequest.continued_from },
        }));
      }
      const updated = this.#updateMessage(chat, targetId, (shown) => {
        const status = shown.metadata?.status;
        if ((status !== "complete" && status !== "error" && status !== "aborted") || shown.metadata?.deep) return shown;
        return {
          ...shown,
          metadata: {
            ...shown.metadata,
            native_message_id: shown.metadata?.native_message_id ?? stored.id,
            deep,
          },
          parts: [...shown.parts.filter(part => part.type !== "data-artifact"), ...toLoupistUIMessage(stored).parts.filter(part => part.type === "data-artifact")],
        };
      });
      if (updated) {
        if (nativeMessageId) this.handlers.onMessage?.(loupistId, threadId, fromLoupistUIMessage(updated));
        else this.handlers.onMessages(loupistId, threadId, chat.messages.map(fromLoupistUIMessage), true);
      }
    } finally {
      this.#refreshingDeep.delete(refreshKey);
    }
  }

  activate() {
    this.#lifecycleGeneration += 1;
    this.#disposed = false;
  }

  /**
   * React StrictMode performs a setup → cleanup → setup probe. Deferring the
   * destructive detach by one microtask lets the second setup cancel that
   * probe while a real unmount still releases every status subscription.
   */
  deactivate() {
    const generation = ++this.#lifecycleGeneration;
    queueMicrotask(() => {
      if (generation === this.#lifecycleGeneration) this.dispose();
    });
  }

  /**
   * Refresh an idle Chat from canonical SQLite data. A live Chat or an attaching
   * hosted watch is never replaced; its in-flight stream remains the freshest local projection.
   */
  reconcile(snapshot: ChatThread) {
    const thread = this.handlers.reconcileSaves?.(snapshot) ?? snapshot;
    const key = chatSessionKey(thread.loupist_id, thread.id);
    if (this.#watchingHosted.has(key)) {
      const chat = this.ensure(thread);
      return {
        ...thread,
        messages: dedupeAssistantMessages(chat.messages).map(fromLoupistUIMessage),
      };
    }
    return this.#reconcileIdle(thread);
  }

  #reconcileIdle(thread: ChatThread) {
    const chat = this.ensure(thread);
    const deduped = dedupeAssistantMessages(chat.messages);
    if (deduped !== chat.messages) chat.messages = deduped;
    const localMessages = deduped.map(fromLoupistUIMessage);
    if (isActiveChatStatus(chat.status)) {
      return {
        ...thread,
        messages: localMessages,
      };
    }

    // A Loupist selection may have started before a just-completed response was
    // committed. Do not let that older snapshot overwrite the finished Chat.
    // A retry replaces an assistant message, so its count can stay unchanged.
    // Native terminal timestamps distinguish that newer answer from a selection
    // snapshot fetched before the retry finished. Thread metadata still refreshes.
    if (localMessages.length > thread.messages.length ||
      (localMessages.length === thread.messages.length &&
        latestAssistantTime(localMessages) > latestAssistantTime(thread.messages))) {
      return {
        ...thread,
        messages: localMessages,
      };
    }

    // A released save can publish the committed references while an older
    // workspace read is in flight. A reply keeps those references for its ID.
    const known = new Map(localMessages.flatMap(message =>
      message.research_sessions?.length ? [[message.id, message.research_sessions] as const] : []));
    const messages = known.size ? thread.messages.map(message => {
      const sessions = known.get(message.id);
      return sessions && !message.research_sessions?.length && message.status === "complete"
        ? { ...message, research_sessions: sessions }
        : message;
    }) : thread.messages;
    chat.messages = fromStoreKeepingAnswers(deduped, messages);
    return messages === thread.messages ? thread : { ...thread, messages };
  }

  /**
   * Shows one stored reply as the host has it now: a reply whose save resolved
   * after its stream ended. Only that message changes, so a newer reply may be
   * streaming meanwhile; it keeps its view key and its answer's node key.
   */
  replaceMessage(loupistId: string, threadId: string, message: ChatThread["messages"][number]) {
    const chat = this.get(loupistId, threadId);
    if (!chat) return;
    const updated = this.#updateMessage(chat, message.id, (shown) => {
      const stored = toLoupistUIMessage(retainDeliveredSteering(fromLoupistUIMessage(shown), message));
      const answerKey = shown.metadata?.answer_key;
      return { ...stored, id: shown.id, metadata: { ...stored.metadata, ...(answerKey ? { answer_key: answerKey } : {}) } };
    });
    if (updated) return fromLoupistUIMessage(updated);
  }

  #updateMessage(chat: Chat<LoupistUIMessage>, messageId: string, update: (shown: LoupistUIMessage) => LoupistUIMessage) {
    const messages = chat.messages;
    const index = messages.findIndex((shown) => (shown.metadata?.native_message_id ?? shown.id) === messageId);
    if (index === -1) return;
    const shown = messages[index];
    const updated = update(shown);
    if (updated === shown) return;
    const next = messages.slice();
    next[index] = updated;
    chat.messages = next;
    return updated;
  }

  remove(loupistId: string, threadId: string) {
    const key = chatSessionKey(loupistId, threadId);
    const entry = this.#entries.get(key);
    if (!entry) return;
    entry.unsubscribeStatus();
    disposeRateLimitAttempts(entry.chat);
    this.#entries.delete(key);
    this.handlers.onStatus(loupistId, threadId, "ready");
  }

  removeLoupist(loupistId: string) {
    for (const entry of [...this.#entries.values()]) {
      if (entry.loupistId === loupistId) this.remove(loupistId, entry.threadId);
    }
  }

  dispose() {
    this.#lifecycleGeneration += 1;
    this.#disposed = true;
    for (const entry of this.#entries.values()) {
      entry.unsubscribeStatus();
      disposeRateLimitAttempts(entry.chat);
    }
    this.#entries.clear();
    this.#scheduledRuns.clear();
    this.#watchingHosted.clear();
  }
}
