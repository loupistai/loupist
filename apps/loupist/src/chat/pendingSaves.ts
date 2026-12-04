import { createContext, useSyncExternalStore } from "react";
import { commandErrorCode } from "../lib/errors";
import type { ChatMessage, ChatSaveChangedEvent, ChatSaveRequest, ChatSaveState, ChatThread, LoupistBridge } from "../types";

type SaveReceipt = Pick<ChatMessage, "pendingSave" | "pendingSaveReason" | "saveGeneration" | "memory_update" | "memory_revision" | "itemOutcomes">;
type ReplySave = {
  generation?: number;
  action?: "retry" | "discard" | "queued" | "failed";
  active?: ChatSaveState;
  settledRun?: string;
  absentRun?: string;
  receipt?: SaveReceipt;
};

function listenBarrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}

export type PendingSaveMap = ReadonlyMap<string, ReplySave>;
const EMPTY: PendingSaveMap = new Map();
const version = (generation?: number) => generation ?? -1;
// The first checkpoint and a successful T2 both omit pendingSave. The
// checkpoint's provisional interrupted receipt can still have an active writer.
function terminal(receipt?: SaveReceipt) {
  if (!receipt) return false;
  if (receipt.pendingSaveReason || receipt.pendingSave === "not_kept") return true;
  if (receipt.pendingSave === "pending") return false;
  return Boolean(receipt.itemOutcomes?.length || (receipt.memory_update && receipt.memory_update.skipReason !== "interrupted"));
}
const receiptOf = ({ pendingSave, pendingSaveReason, saveGeneration, memory_update, memory_revision, itemOutcomes }: SaveReceipt): SaveReceipt =>
  ({ pendingSave, pendingSaveReason, saveGeneration, memory_update, memory_revision, itemOutcomes });

/** Keep only the newer host save fields when a transcript read crosses its event. */
export function newerSaveReceipt(message: ChatMessage, previous?: SaveReceipt): ChatMessage {
  if (previous && (version(previous.saveGeneration) > version(message.saveGeneration)
    || (previous.saveGeneration === message.saveGeneration && terminal(previous) && !terminal(message)
      && (message.saveGeneration !== undefined || message.pendingSave === "pending")))) {
    return { ...message, ...receiptOf(previous) };
  }
  return message;
}

type SaveBridge = Pick<LoupistBridge, "chatSaves" | "onChatSaveChanged" | "chatSaveRetry" | "chatSaveDiscard" | "loupistSelect">;
type Settled = (owner: string, thread: string, message: ChatMessage) => void;

/** The host's active attempt and canonical receipt, scoped to one stored reply. */
export class PendingSaves {
  readonly #owners = new Map<string, Map<string, PendingSaveMap>>();
  readonly #removed = new Set<string>();
  readonly #epochs = new Map<string, number>();
  readonly #listReads = new Map<string, number>();
  readonly #actions = new Map<string, Promise<void>>();
  readonly #listeners = new Set<() => void>();
  #listening = listenBarrier();

  constructor(private readonly bridge: SaveBridge, private readonly onSettled: Settled) {}

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  readonly get = (owner: string, thread?: string) => this.#owners.get(owner)?.get(thread ?? "") ?? EMPTY;
  readonly whenListening = async (owner: string) => {
    this.#removed.delete(owner);
    let ready;
    do {
      ready = this.#listening;
      await ready.promise;
    } while (ready !== this.#listening);
  };

  listen() {
    const ready = this.#listening;
    const stop = this.bridge.onChatSaveChanged((event) => this.apply(event), () => ready.resolve());
    return () => {
      stop();
      this.#listening = listenBarrier();
      ready.resolve();
    };
  }

  #put(owner: string, thread: string, id: string, entry: ReplySave) {
    this.#setThread(owner, thread, new Map(this.get(owner, thread)).set(id, entry));
  }

  #setThread(owner: string, thread: string, replies: PendingSaveMap) {
    let threads = this.#owners.get(owner);
    if (!threads) this.#owners.set(owner, threads = new Map());
    threads.set(thread, replies);
    for (const listener of this.#listeners) listener();
  }

  removeLoupist(owner: string) {
    this.#epochs.set(owner, (this.#epochs.get(owner) ?? 0) + 1);
    this.#removed.add(owner);
    this.#owners.delete(owner);
    this.#listReads.delete(owner);
    for (const listener of this.#listeners) listener();
  }

  apply(event: ChatSaveChangedEvent) {
    const { loupist_id: owner, thread_id: thread, message_id: id, run_id: run, pending, message } = event;
    if (this.#removed.has(owner)) return;
    if (!run && !pending && message?.id === id && message.role === "assistant") {
      this.onSettled(owner, thread, newerSaveReceipt(message, this.get(owner, thread).get(id)?.receipt));
      return;
    }
    const current = this.get(owner, thread).get(id);
    const generation = event.generation ?? pending?.generation ?? message?.saveGeneration
      ?? (current?.active?.run_id === run || current?.absentRun === run ? current.generation : undefined);
    if (version(generation) < version(current?.generation)) return;
    if (generation === current?.generation) {
      if (current?.settledRun === run || (current?.active && current.active.run_id !== run)) return;
      if (pending && current?.absentRun === run) return;
      if ((pending || message?.pendingSave === "pending") && terminal(current?.receipt)) return;
    }
    if (pending) {
      if (pending.run_id !== run || pending.thread_id !== thread || pending.message_id !== id) return;
      this.#put(owner, thread, id, { generation, active: { ...pending, generation }, receipt: current?.receipt });
    } else {
      if (message && (message.id !== id || message.role !== "assistant")) return;
      const stored = message && (message.saveGeneration === generation ? message : { ...message, saveGeneration: generation });
      this.#put(owner, thread, id, { generation, settledRun: run, receipt: stored ? receiptOf(stored) : current?.receipt });
      if (stored) this.onSettled(owner, thread, stored);
      else void this.#refresh(owner, [{ thread, id }], this.#epochs.get(owner)).catch(() => undefined);
    }
  }

  /** A loaded Chat supplies the durable marker, including after a missed event. */
  reconcile(thread: ChatThread): ChatThread {
    const known = this.get(thread.loupist_id, thread.id);
    let updates: Map<string, ReplySave> | undefined;
    const messages = thread.messages.map(message => {
      if (message.role !== "assistant") return message;
      const current = known.get(message.id);
      const marked = message.saveGeneration !== undefined || Boolean(message.pendingSave || message.pendingSaveReason);
      if (!current && !marked) return message;
      const latest = newerSaveReceipt(message, current?.receipt);
      if (latest !== message) return latest;
      if (version(message.saveGeneration) < version(current?.generation)) return message;
      if (!marked) return message;
      // A scheduled attempt can still have a pending marker on disk until T2.
      const active = !terminal(message) && current?.generation === message.saveGeneration ? current?.active : undefined;
      updates ??= new Map(known);
      updates.set(message.id, {
        generation: message.saveGeneration, active, settledRun: current?.settledRun, absentRun: current?.absentRun, receipt: receiptOf(message),
        action: current?.action === "retry" || current?.action === "discard" || current?.generation === message.saveGeneration ? current?.action : undefined,
      });
      return message;
    });
    if (updates) this.#setThread(thread.loupist_id, thread.id, updates);
    return messages.some((message, index) => message !== thread.messages[index]) ? { ...thread, messages } : thread;
  }

  async hydrate(owner: string) {
    const epoch = this.#epochs.get(owner);
    const ready = this.#listening;
    await ready.promise;
    if (ready !== this.#listening || epoch !== this.#epochs.get(owner)) return;
    const read = (this.#listReads.get(owner) ?? 0) + 1;
    this.#listReads.set(owner, read);
    const before = new Map(this.#owners.get(owner));
    let listed: ChatSaveState[];
    try { listed = await this.bridge.chatSaves({ loupist_id: owner }); }
    catch { return; }
    if (this.#listReads.get(owner) !== read || ready !== this.#listening || epoch !== this.#epochs.get(owner)) return;
    const finished: Array<{ thread: string; id: string }> = [];
    const present = new Set(listed.map(save => JSON.stringify([save.thread_id, save.message_id])));
    for (const [thread, replies] of before) {
      for (const [id, entry] of replies) {
        if (entry.active && this.get(owner, thread).get(id) === entry && !present.has(JSON.stringify([thread, id]))) {
          this.#put(owner, thread, id, { ...entry, absentRun: entry.active.run_id, active: undefined });
          finished.push({ thread, id });
        }
      }
    }
    for (const save of listed) {
      const current = this.get(owner, save.thread_id).get(save.message_id);
      if (current !== before.get(save.thread_id)?.get(save.message_id) && version(save.generation) <= version(current?.generation)) continue;
      this.apply({ loupist_id: owner, thread_id: save.thread_id, message_id: save.message_id, run_id: save.run_id, pending: save });
    }
    if (finished.length) await this.#refresh(owner, finished, epoch).catch(() => undefined);
  }

  /** A window may have missed the event that completed a dormant or queued reply. */
  async refreshWaiting(owner: string) {
    const replies: { thread: string; id: string }[] = [];
    for (const [thread, entries] of this.#owners.get(owner) ?? []) {
      for (const [id, entry] of entries) {
        if (entry.active || entry.receipt?.pendingSave === "pending") replies.push({ thread, id });
      }
    }
    if (replies.length) await Promise.all([this.#refresh(owner, replies, this.#epochs.get(owner)), this.hydrate(owner)]);
  }

  async #refresh(owner: string, replies: { thread: string; id: string }[], epoch: number | undefined) {
    const atRead = replies.map(({ thread, id }) => this.get(owner, thread).get(id));
    const workspace = await this.bridge.loupistSelect(owner);
    if (this.#epochs.get(owner) !== epoch) return;
    for (const [index, { thread, id }] of replies.entries()) {
      const chat = workspace.threads.find(item => item.id === thread);
      const stored = chat?.messages.find(item => item.id === id);
      const current = this.get(owner, thread).get(id);
      if (!chat || !stored || version(stored.saveGeneration) < version(current?.generation)) continue;
      if (current !== atRead[index] && current?.settledRun && current.receipt && current.generation === stored.saveGeneration) continue;
      const canonical = this.reconcile({ ...chat, messages: [stored] });
      this.onSettled(owner, thread, canonical.messages[0]);
    }
  }

  /** Both action results and conflicts are reconciled against the host's receipt and queue. */
  act(request: ChatSaveRequest, action: "retry" | "discard"): Promise<void> {
    const { loupist_id: owner, thread_id: thread, message_id: id } = request;
    const key = JSON.stringify([owner, this.#epochs.get(owner), thread, id]);
    const existing = this.#actions.get(key);
    if (existing) return existing;
    const epoch = this.#epochs.get(owner);
    const entry = this.get(owner, thread).get(id);
    if (action === "retry" && entry?.action === "queued") return Promise.resolve();
    this.#put(owner, thread, id, { ...entry, action });
    const finish = (status?: ReplySave["action"]) => {
      const current = this.get(owner, thread).get(id);
      if (this.#epochs.get(owner) !== epoch || !current) return;
      const justSettled = status === "queued" && current.settledRun !== entry?.settledRun;
      this.#put(owner, thread, id, { ...current, action: current.active || terminal(current.receipt) || justSettled ? undefined : status });
    };
    const perform = async () => {
      try {
        if (action === "retry") await this.bridge.chatSaveRetry(request);
        else await this.bridge.chatSaveDiscard(request);
      } catch (error) {
        const current = this.get(owner, thread).get(id);
        if (commandErrorCode(error) === "pending_save_reset" && current && !current.active &&
          current.generation === entry?.generation && !terminal(current.receipt) && this.#epochs.get(owner) === epoch) {
          this.#put(owner, thread, id, { generation: current.generation, receipt: receiptOf({
            saveGeneration: current.generation, pendingSave: "not_kept", pendingSaveReason: "reset",
          }) });
        }
        throw error;
      } finally {
        await Promise.all([this.#refresh(owner, [{ thread, id }], epoch), this.hydrate(owner)]);
      }
    };
    const task = perform().then(
      () => finish(action === "retry" ? "queued" : undefined),
      error => { finish("failed"); throw error; },
    ).finally(() => this.#actions.delete(key));
    this.#actions.set(key, task);
    return task;
  }
}

export const PendingSaveContext = createContext<PendingSaves | undefined>(undefined);
const noChanges = () => () => {};
export const usePendingSaves = (store: PendingSaves | undefined, owner: string, thread?: string): PendingSaveMap => {
  const read = () => store?.get(owner, thread) ?? EMPTY;
  return useSyncExternalStore(store?.subscribe ?? noChanges, read, read);
};

export function withPendingSaves(messages: readonly ChatMessage[], saves: PendingSaveMap): ChatMessage[] {
  if (!saves.size) return messages as ChatMessage[];
  return messages.map((shown) => {
    const entry = saves.get(shown.id);
    if (shown.role !== "assistant" || !entry || shown.memorySaving || shown.status === "streaming" || version(shown.saveGeneration) > version(entry.generation)) return shown;
    const receipt = entry.receipt;
    if (shown.saveGeneration !== undefined && shown.saveGeneration === entry.generation && terminal(shown) && !terminal(receipt)) return shown;
    const message = receipt && version(receipt.saveGeneration) >= version(shown.saveGeneration) ? { ...shown, ...receipt } : shown;
    const save = entry.active;
    if (!save) return message;
    return { ...message,
      memorySaving: { run_id: save.run_id, waiting_for_other_chat: save.waiting_for_other_chat, blocking_chat_id: save.blocking_chat_id ?? null },
      progress: {
        ...(message.progress ?? { startedAtMs: save.save_activity.startedAtMs, finishedAtMs: null, items: [] }),
        saveActivity: save.save_activity,
      },
    };
  });
}
