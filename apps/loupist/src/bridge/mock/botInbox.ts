import type {
  BotInboxChanged, BotInboxDraft, BotInboxEditRequest, BotInboxEntryRequest,
  BotInboxHold, BotInboxItem, BotInboxSubmitRequest, ChatSendRequest,
  ChatStreamEvent, ChatThread, ChatWatchRequest, ChatWatchSnapshot, StreamObserver,
} from "../../types";
import { mergeBotInboxItems } from "../../contracts/botInbox";
import { commandError } from "./commandError";
import { ensureHomeThread } from "./loupistChat";
import type { MockBridgeState } from "./state";

type InboxRecord = { fingerprint: string; draft?: BotInboxDraft; item: BotInboxItem };
type Live = {
  runId: string;
  baseline?: ChatWatchSnapshot;
  events: ChatStreamEvent[];
  observers: Map<string, StreamObserver<ChatStreamEvent>>;
};

const hyphenatedUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function clientUuid(value: string): string {
  const input = value.toLowerCase();
  const id = input.length === 38 && input.startsWith("{") && input.endsWith("}")
    ? input.slice(1, -1)
    : input.startsWith("urn:uuid:") ? input.slice(9) : input;
  if (id.length === 36 && hyphenatedUuid.test(id)) return id;
  if (id === input && id.length === 32 && /^[0-9a-f]{32}$/.test(id)) {
    return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
  }
  throw commandError("invalid_request", "Bot submission ID must be a UUID");
}

const waiting = (item: BotInboxItem) => item.state === "queued" || item.state === "held";

export class MockBotInbox {
  private readonly homes = new Map<string, Map<string, InboxRecord>>();
  private readonly live = new Map<string, Live>();
  private readonly listeners = new Set<(event: BotInboxChanged) => void>();
  private readonly ownerGenerations = new Map<string, number>();
  private readonly wakeTimers = new Set<number>();
  private disposed = false;
  private generation = 0;
  private seq = 0;
  private online = true;

  constructor(
    private readonly state: MockBridgeState,
    private readonly send: (request: ChatSendRequest, observer: StreamObserver<ChatStreamEvent>) => Promise<{ run_id: string; answer_id: string | null }>,
    private readonly readHomeThread?: (owner: string) => Promise<ChatThread | undefined>,
  ) {}

  private requireOwner(owner: string) {
    if (!this.state.loupists.some((profile) => profile.id === owner)) {
      throw commandError("not_found", "Loupist was not found");
    }
  }

  private publish(owner: string, row: InboxRecord, change?: Partial<BotInboxItem>) {
    if (change) row.item = { ...row.item, ...change, revision: row.item.revision + 1 };
    for (const listener of this.listeners) listener({ loupist_id: owner, item: structuredClone(row.item) });
    return structuredClone(row.item);
  }

  private row(owner: string, id: string) {
    this.requireOwner(owner);
    const row = this.homes.get(owner)?.get(clientUuid(id));
    if (!row) throw commandError("not_found", "Bot input was not found");
    return row;
  }

  snapshot(owner: string) {
    this.requireOwner(owner);
    const entries = [...(this.homes.get(owner)?.values() ?? [])].map(({ item }) => structuredClone(item));
    return mergeBotInboxItems([], entries);
  }

  submit({ loupist_id: owner, client_uuid, draft }: BotInboxSubmitRequest) {
    this.requireOwner(owner);
    const id = clientUuid(client_uuid);
    let home = this.homes.get(owner);
    if (!home) this.homes.set(owner, home = new Map());
    const payload = {
      ...draft, as_of: draft.as_of ?? null, pins: draft.pins ?? [],
      mentioned_connection_ids: draft.mentioned_connection_ids ?? [],
      selected_artifact: draft.selected_artifact ?? null, deepResearch: draft.deepResearch ?? null,
    };
    const serialized = JSON.stringify(payload, (_key, value: unknown) => {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
      }
      return value;
    });
    // Keep a bounded mock receipt after the draft and its bytes are discarded.
    let digest = 2166136261;
    for (let index = 0; index < serialized.length; index++) {
      digest = Math.imul(digest ^ serialized.charCodeAt(index), 16777619);
    }
    const fingerprint = `${serialized.length}:${digest >>> 0}`;
    const prior = home.get(id);
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        throw commandError("conflict", "Bot submission ID already has a different payload");
      }
      // Match Rust `commands/bot_inbox.rs`: re-publish the saved receipt (without
      // bumping revision or inserting a duplicate row) and wake the lane.
      const receipt = this.publish(owner, prior);
      this.wake(owner);
      return receipt;
    }
    const queued = [...home.values()].filter(({ item }) => waiting(item));
    if (queued.length >= 32) throw commandError("conflict", "The Bot inbox is full");
    const prompt = draft.prompt.trim();
    if (!prompt && !draft.attachments.length) throw commandError("invalid_request", "A prompt or attachment is required");
    const hold = queued.find(({ item }) => item.state === "held")?.item.hold_reason ?? (this.online ? null : "offline");
    const row: InboxRecord = {
      fingerprint,
      draft: { ...structuredClone(draft), prompt },
      item: {
        client_uuid: id, seq: ++this.seq, revision: 1, state: hold ? "held" : "queued",
        created_at_ms: Date.now(), hold_reason: hold, run_id: null, user_message_id: null, answer_id: null,
        preview: {
          prompt, as_of: draft.as_of ?? null,
          attachments: draft.attachments.map(({ filename, media_type, data_base64 }) =>
            ({ filename, media_type, size_bytes: atob(data_base64).length })),
          use_memory: draft.use_memory, update_memory: draft.update_memory,
          model_profile_id: draft.model_profile_id, pins: structuredClone(draft.pins ?? []),
          selected_artifact: structuredClone(draft.selected_artifact ?? null),
        },
      },
    };
    home.set(id, row);
    const receipt = this.publish(owner, row);
    this.wake(owner);
    return receipt;
  }

  edit({ loupist_id: owner, client_uuid: id, revision, prompt }: BotInboxEditRequest) {
    const row = this.row(owner, id);
    prompt = prompt.trim();
    if (!waiting(row.item) || !row.draft || !row.item.preview || row.item.revision !== revision
        || (!prompt && !row.draft.attachments.length)) {
      throw commandError("conflict", "Bot input changed, was claimed, or has no content");
    }
    row.draft.prompt = prompt;
    return this.publish(owner, row, { preview: { ...row.item.preview, prompt } });
  }

  withdraw({ loupist_id: owner, client_uuid: id }: BotInboxEntryRequest) {
    const row = this.row(owner, id);
    if (row.item.state === "withdrawn") return structuredClone(row.item);
    if (!waiting(row.item)) throw commandError("conflict", "Bot input was already claimed");
    delete row.draft;
    const result = this.publish(owner, row, { state: "withdrawn", preview: null, hold_reason: null });
    this.wake(owner);
    return result;
  }

  resume(owner: string) {
    this.requireOwner(owner);
    if (!this.online) return [];
    const changed = this.release(owner, () => true);
    this.wake(owner);
    return changed;
  }

  private release(owner: string, matches: (row: InboxRecord) => boolean) {
    return [...(this.homes.get(owner)?.values() ?? [])]
      .filter((row) => row.item.state === "held" && matches(row))
      .map((row) => this.publish(owner, row, { state: "queued", hold_reason: null }));
  }

  setOnline(online: boolean) {
    if (this.online === online) return;
    this.online = online;
    for (const owner of this.homes.keys()) {
      if (online) {
        this.release(owner, (row) => row.item.hold_reason === "offline");
        this.wake(owner);
      } else {
        this.hold(owner, "offline");
      }
    }
  }

  subscribe(handler: (event: BotInboxChanged) => void, ready?: () => void) {
    this.listeners.add(handler);
    queueMicrotask(() => { if (this.listeners.has(handler)) ready?.(); });
    return () => { this.listeners.delete(handler); };
  }

  remove(owner: string) {
    this.ownerGenerations.set(owner, (this.ownerGenerations.get(owner) ?? 0) + 1);
    this.live.delete(owner);
    this.homes.delete(owner);
  }

  watch(request: ChatWatchRequest, observer: StreamObserver<ChatStreamEvent>) {
    const live = this.live.get(request.loupist_id);
    if (!live?.baseline || live.baseline.thread.id !== request.thread_id) return null;
    live.observers.set(request.subscription_id, observer);
    for (const event of live.events) observer(structuredClone(event));
    return structuredClone(live.baseline);
  }

  unwatch(request: ChatWatchRequest) {
    this.live.get(request.loupist_id)?.observers.delete(request.subscription_id);
  }

  private hold(owner: string, reason: BotInboxHold) {
    for (const row of this.homes.get(owner)?.values() ?? []) {
      if (row.item.state === "queued" || (reason !== "offline" && row.item.hold_reason === "offline")) this.publish(owner, row, { state: "held", hold_reason: reason });
    }
  }

  pauseForStop(runId: string) {
    const run = this.state.run_activities.get(runId);
    if (run?.kind === "chat" && run.target === `home-${run.loupist_id}`) {
      this.hold(run.loupist_id, "reply_stopped");
    }
  }

  observe(owner: string, event: ChatStreamEvent) {
    if (this.disposed || !this.homes.has(owner)) return;
    if (event.type === "completed" || event.type === "aborted" || event.type === "error") {
      if (event.type !== "completed") this.hold(owner, event.type === "aborted" ? "reply_stopped" : "reply_failed");
      this.wake(owner);
    }
  }

  private wake(owner: string) {
    if (this.disposed) return;
    const gen = this.generation;
    const ownerGen = this.ownerGenerations.get(owner) ?? 0;
    const timer = window.setTimeout(() => {
      this.wakeTimers.delete(timer);
      if (this.generation !== gen || (this.ownerGenerations.get(owner) ?? 0) !== ownerGen) return;
      void this.dispatch(owner);
    }, 0);
    this.wakeTimers.add(timer);
  }

  dispose() {
    this.disposed = true;
    this.generation += 1;
    for (const timer of this.wakeTimers) window.clearTimeout(timer);
    this.wakeTimers.clear();
    this.live.clear();
    this.listeners.clear();
  }

  /** Mirrors Rust `bot_inbox::recover` on app restart without emitting live events. */
  recoverForRestart() {
    this.generation += 1;
    this.live.clear();
    const controllersToAbort: AbortController[] = [];
    for (const [owner, home] of this.homes) {
      const hadActive = [...home.values()].some(
        ({ item }) => item.state === "claiming" || item.state === "admitted",
      );
      for (const row of home.values()) {
        if (hadActive && row.item.state === "held" && row.item.hold_reason === "offline") {
          row.item = { ...row.item, revision: row.item.revision + 1, hold_reason: "interrupted" };
        } else if (row.item.state === "queued" || row.item.state === "claiming") {
          row.item = {
            ...row.item,
            revision: row.item.revision + 1,
            state: "held",
            hold_reason: "interrupted",
            run_id: null,
          };
        } else if (row.item.state === "admitted") {
          row.item = {
            ...row.item,
            revision: row.item.revision + 1,
            state: "interrupted",
            hold_reason: "interrupted",
          };
        }
      }
      for (const [runId, activity] of [...this.state.run_activities]) {
        if (activity.loupist_id === owner && activity.target === `home-${owner}`) {
          this.state.run_activities.delete(runId);
          const controller = this.state.chat_runs.get(runId)?.controller;
          this.state.chat_runs.delete(runId);
          if (controller) controllersToAbort.push(controller);
        }
      }
    }
    // Abort after removing from `state.chat_runs` so in-flight mock streams terminate
    // cleanly without appending post-crash messages or mutating recovered inbox rows.
    for (const controller of controllersToAbort) {
      controller.abort();
    }
  }

  private async dispatch(owner: string) {
    if (!this.online || this.live.has(owner) || !this.state.loupists.some((profile) => profile.id === owner)) return;
    const next = [...(this.homes.get(owner)?.values() ?? [])].find(({ item }) => waiting(item));
    if (!next?.draft || next.item.state !== "queued") return;
    const thread = ensureHomeThread(this.state, owner);
    if ([...this.state.run_activities.values()].some((run) => run.target === thread.id)) return;
    const dispatchGen = this.generation;
    const ownerGen = this.ownerGenerations.get(owner) ?? 0;
    const run_id = `bot-${next.item.seq}`;
    const live: Live = { runId: run_id, events: [], observers: new Map() };
    const stale = () =>
      this.generation !== dispatchGen
      || (this.ownerGenerations.get(owner) ?? 0) !== ownerGen
      || this.live.get(owner) !== live;
    this.live.set(owner, live);
    this.publish(owner, next, { state: "claiming", run_id });
    const draft = next.draft;
    const prevCount = thread.messages.length;
    let admitted = false;
    let bufferedTerminal: "completed" | "aborted" | "error" | null = null;
    let observedAnswerId: string | null = null;
    let syntheticAnswer = false;
    const finish = (type: "completed" | "aborted" | "error") => {
      if (stale()) return;
      this.live.delete(owner);
      this.publish(owner, next, {
        state: type === "completed" ? "completed" : type === "aborted" ? "stopped" : "failed",
        ...(syntheticAnswer && observedAnswerId ? { answer_id: observedAnswerId } : {}),
      });
      if (type !== "completed") {
        this.hold(owner, type === "aborted" ? "reply_stopped" : "reply_failed");
      }
      this.wake(owner);
    };
    try {
      const { answer_id: returnedAnswerId } = await this.send({ ...draft, run_id, loupist_id: owner, thread_id: thread.id }, (event) => {
        if (stale()) return;
        if ((event.type === "completed" || event.type === "error") && event.message_id) {
          observedAnswerId = event.message_id;
        }
        live.events.push(event);
        for (const observer of live.observers.values()) observer(structuredClone(event));
        if (event.type === "completed" || event.type === "aborted" || event.type === "error") {
          if (!admitted) {
            bufferedTerminal = event.type;
          } else {
            finish(event.type);
          }
        }
      });
      if (stale()) return;
      let baselineThread = structuredClone(thread);
      let userMessageId = thread.messages.at(-1)?.id ?? null;
      if (thread.messages.length === prevCount) {
        const externalHome = await this.readHomeThread?.(owner).catch(() => undefined);
        if (stale()) return;
        if (externalHome && externalHome.messages.length > baselineThread.messages.length) {
          baselineThread = structuredClone(externalHome);
        }
        // If a mocked chatSend already wrote this turn (and optionally its pending reply)
        // into an external loupistSelect store, anchor baseline right at that user turn so
        // the replayed stream appends the assistant reply once instead of duplicating it.
        let matchedUserIndex = -1;
        for (let i = baselineThread.messages.length - 1; i >= 0; i -= 1) {
          const msg = baselineThread.messages[i]!;
          if (msg.role === "user" && msg.content === draft.prompt) {
            matchedUserIndex = i;
            break;
          }
        }
        if (matchedUserIndex >= 0 && matchedUserIndex >= baselineThread.messages.length - 2) {
          baselineThread.messages = baselineThread.messages.slice(0, matchedUserIndex + 1);
          userMessageId = baselineThread.messages[matchedUserIndex]!.id;
        } else {
          const syntheticId = `msg-user-${next.item.seq}`;
          baselineThread.messages.push({
            id: syntheticId,
            role: "user",
            content: draft.prompt,
            status: "complete",
            created_at: new Date(next.item.created_at_ms).toISOString(),
            ...(draft.as_of ? { as_of: draft.as_of } : {}),
          });
          userMessageId = syntheticId;
        }
      }
      // Resolve answer_id immediately before publishing admission so a terminal event
      // arriving during `readHomeThread` uses its real message_id consistently.
      const resolvedAnswerId = returnedAnswerId ?? observedAnswerId ?? `answer-${run_id}`;
      syntheticAnswer = returnedAnswerId === null && observedAnswerId === null;
      delete next.draft;
      live.baseline = { run_id: live.runId, thread: baselineThread };
      admitted = true;
      this.publish(owner, next, {
        state: "admitted", preview: null, user_message_id: userMessageId, answer_id: resolvedAnswerId,
      });
      if (bufferedTerminal) {
        finish(bufferedTerminal);
      }
    } catch {
      if (stale()) return;
      this.live.delete(owner);
      this.publish(owner, next, { state: "held", run_id: null, hold_reason: "setup_failed" });
      this.hold(owner, "setup_failed");
    }
  }
}
