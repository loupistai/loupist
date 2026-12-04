import { useSyncExternalStore } from "react";
import type { FileUIPart } from "ai";
import { mergeBotInboxItems } from "../contracts/botInbox";
import { commandErrorCode } from "../lib/errors";
import type {
  BotInboxChanged,
  BotInboxItem,
  BotInboxPreview,
  BotInboxSubmitRequest,
  LoupistBridge,
} from "../types";

export type BotInboxBridge = Pick<
  LoupistBridge,
  | "botSubmit"
  | "botInboxSnapshot"
  | "botInboxEdit"
  | "botInboxWithdraw"
  | "botInboxResume"
  | "onBotInboxChanged"
> &
  Partial<Pick<LoupistBridge, "botInboxConnectivity">>;

export type BotInboxMutationResult =
  | { ok: true; item?: BotInboxItem }
  | { ok: false; reason: "claimed" | "conflict" | "withdrawn" | "disposed" | "error"; error?: unknown; item?: BotInboxItem };

export type BotInboxResumeResult =
  | { ok: true; items: readonly BotInboxItem[] }
  | { ok: false; reason: "disposed" | "error"; error?: unknown };

const EMPTY_ITEMS: readonly BotInboxItem[] = [];
const EMPTY_FILES: readonly FileUIPart[] = [];
const EMPTY_ACTIVE: ReadonlySet<string> = new Set();
const EMPTY_MUTATING: ReadonlySet<string> = new Set();
const EMPTY_RETIRED: ReadonlySet<string> = new Set();

const itemKey = (loupistId: string, clientUuid: string) => `${loupistId}\0${clientUuid}`;
const pendingSendKey = (loupistId: string, pendingSendId: number) => `${loupistId}\0${pendingSendId}`;

export const isBotInboxWaiting = (state: BotInboxItem["state"]) =>
  state === "queued" || state === "held";

export const isBotInboxLive = (state: BotInboxItem["state"]) =>
  state === "claiming" || state === "admitted";

export const isBotInboxTerminal = (state: BotInboxItem["state"]) =>
  state === "completed" || state === "stopped" || state === "failed" || state === "withdrawn";

const needsTranscriptCheck = (item: BotInboxItem): boolean =>
  (item.state === "completed"
    || item.state === "stopped"
    || item.state === "failed"
    || item.state === "interrupted")
  && Boolean(item.answer_id || item.user_message_id);

const transcriptSignature = (item: BotInboxItem): string =>
  `${item.state}\0${item.user_message_id ?? ""}\0${item.answer_id ?? ""}`;

/**
 * Exact raw draft fingerprint matching Rust `commands/bot_inbox.rs`: never trims
 * `prompt` before fingerprinting so whitespace-padded prompts forward to the host
 * idempotency conflict check instead of falsely sharing an in-flight receipt.
 */
const draftFingerprint = (draft: BotInboxSubmitRequest["draft"]): string => {
  const normalized = {
    ...draft,
    as_of: draft.as_of ?? null,
    pins: draft.pins ?? [],
    mentioned_connection_ids: draft.mentioned_connection_ids ?? [],
    selected_artifact: draft.selected_artifact ?? null,
    deepResearch: draft.deepResearch ?? null,
  };
  return JSON.stringify(normalized, (_key, value: unknown) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
    }
    return value;
  });
};

type PendingSendEntry = {
  clientUuid: string;
  state: "idle" | "inflight" | "done";
};

type InFlightSubmit = {
  fingerprint: string;
  promise: Promise<BotInboxItem>;
};

/**
 * Owner-scoped client projection of the durable Rust `bot_inbox` table.
 *
 * Always subscribes to `onBotInboxChanged` BEFORE calling `botInboxSnapshot`,
 * merges monotonically by `(client_uuid, revision)` sorted by `seq`, fences
 * every async write/read and live event against owner removal, disconnect, and
 * disposal, deduplicates in-flight submissions by `(owner, client_uuid)`, and
 * coalesces rapid Edit/Withdraw/Resume requests so stale revisions never
 * overwrite newer intent.
 */
export class BotInboxStore {
  readonly #itemsByOwner = new Map<string, readonly BotInboxItem[]>();
  readonly #previewsByOwner = new Map<string, Map<string, BotInboxPreview>>();
  readonly #localFilesByOwner = new Map<string, Map<string, readonly FileUIPart[]>>();
  readonly #seenTranscriptMessageIdsByOwner = new Map<string, Set<string>>();
  readonly #retiredFromQueueByOwner = new Map<string, ReadonlySet<string>>();
  readonly #reportedTranscriptByOwner = new Map<string, Map<string, string>>();
  readonly #ownerEpochs = new Map<string, number>();
  readonly #removedOwners = new Set<string>();
  readonly #subscribedOwners = new Set<string>();
  readonly #hydratingOwners = new Set<string>();
  readonly #hydratedAtGeneration = new Map<string, number>();
  readonly #listeners = new Set<() => void>();
  readonly #inFlightSubmits = new Map<string, InFlightSubmit>();
  readonly #pendingSends = new Map<string, PendingSendEntry>();
  readonly #desiredEdits = new Map<string, string>();
  readonly #editLoops = new Map<string, Promise<BotInboxMutationResult>>();
  readonly #withdrawing = new Map<string, Promise<BotInboxMutationResult>>();
  readonly #resuming = new Map<string, Promise<BotInboxResumeResult>>();
  readonly #resumeAgain = new Set<string>();
  readonly #mutatingByOwner = new Map<string, ReadonlySet<string>>();
  #activeLoupists: ReadonlySet<string> = EMPTY_ACTIVE;
  #pendingSendVersion = 0;
  #listenGeneration = 0;
  #activeListenGeneration: number | null = null;
  #listenConfirmedGeneration = 0;
  #listeningReady: Promise<void> = Promise.resolve();
  #disposed = false;

  constructor(
    private readonly bridge: BotInboxBridge,
    private readonly handlers: {
      onTerminal?: (loupistId: string, item: BotInboxItem) => void;
    } = {},
  ) {}

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly get = (loupistId: string): readonly BotInboxItem[] =>
    this.#itemsByOwner.get(loupistId) ?? EMPTY_ITEMS;

  readonly getActiveLoupists = (): ReadonlySet<string> => this.#activeLoupists;

  readonly getMutating = (loupistId: string): ReadonlySet<string> =>
    this.#mutatingByOwner.get(loupistId) ?? EMPTY_MUTATING;

  readonly getPendingSendVersion = (): number => this.#pendingSendVersion;

  readonly getRetired = (loupistId: string): ReadonlySet<string> =>
    this.#retiredFromQueueByOwner.get(loupistId) ?? EMPTY_RETIRED;

  isRetiredFromQueue(loupistId: string, clientUuid: string): boolean {
    return this.#retiredFromQueueByOwner.get(loupistId)?.has(clientUuid) ?? false;
  }

  /**
   * Permanently retire fallback previews and local attachment bytes once a
   * turn's canonical `user_message_id` has appeared in the loaded/rendered Home
   * transcript, publishing a new immutable `ReadonlySet` snapshot so subscribers
   * (`useBotInboxRetired`) immediately recompute and archived edit-forked turns
   * can never resurface as queued/Starting rows.
   */
  acknowledgeTranscriptMessages(loupistId: string, messageIds: Iterable<string>) {
    if (this.#disposed || this.#removedOwners.has(loupistId)) return;
    let seen = this.#seenTranscriptMessageIdsByOwner.get(loupistId);
    for (const id of messageIds) {
      if (!id) continue;
      if (!seen) {
        seen = new Set();
        this.#seenTranscriptMessageIdsByOwner.set(loupistId, seen);
      }
      seen.add(id);
    }
    if (!seen || seen.size === 0) return;
    const ownerPreviews = this.#previewsByOwner.get(loupistId);
    const ownerFiles = this.#localFilesByOwner.get(loupistId);
    const prevRetired = this.#retiredFromQueueByOwner.get(loupistId) ?? EMPTY_RETIRED;
    const newlyRetired: string[] = [];
    let clearedCache = false;
    for (const item of this.get(loupistId)) {
      if (!item.user_message_id || !seen.has(item.user_message_id)) continue;
      if (isBotInboxWaiting(item.state)) continue;
      if (!prevRetired.has(item.client_uuid)) {
        newlyRetired.push(item.client_uuid);
      }
      if (ownerPreviews?.delete(item.client_uuid)) clearedCache = true;
      if (ownerFiles?.delete(item.client_uuid)) clearedCache = true;
    }
    if (newlyRetired.length > 0) {
      this.#retiredFromQueueByOwner.set(loupistId, new Set([...prevRetired, ...newlyRetired]));
      this.#emit();
    } else if (clearedCache) {
      this.#emit();
    }
  }

  getPreview(loupistId: string, clientUuid: string): BotInboxPreview | null {
    const live = this.get(loupistId).find((item) => item.client_uuid === clientUuid)?.preview;
    if (live) return live;
    return this.#previewsByOwner.get(loupistId)?.get(clientUuid) ?? null;
  }

  getLocalFiles(loupistId: string, clientUuid: string): readonly FileUIPart[] {
    return this.#localFilesByOwner.get(loupistId)?.get(clientUuid) ?? EMPTY_FILES;
  }

  isMutating(loupistId: string, clientUuid: string): boolean {
    const key = itemKey(loupistId, clientUuid);
    return this.#editLoops.has(key) || this.#withdrawing.has(key);
  }

  /**
   * Claim a shell-level pending send (e.g. "Keep learning") in owner-scoped
   * state so remounting ChatView across Loupist switches while the submit is
   * in flight never spawns a second durable row with a fresh UUID.
   */
  claimPendingSend(
    loupistId: string,
    pendingSendId: number,
    providedUuid?: string,
  ): { claimed: boolean; state: "inflight" | "done"; clientUuid: string } {
    const key = pendingSendKey(loupistId, pendingSendId);
    const existing = this.#pendingSends.get(key);
    if (existing) {
      if (existing.state === "inflight" || existing.state === "done") {
        return { claimed: false, state: existing.state, clientUuid: existing.clientUuid };
      }
      existing.state = "inflight";
      return { claimed: true, state: "inflight", clientUuid: existing.clientUuid };
    }
    const clientUuid = providedUuid || crypto.randomUUID();
    this.#pendingSends.set(key, { clientUuid, state: "inflight" });
    return { claimed: true, state: "inflight", clientUuid };
  }

  /**
   * Release an unclaimed pending send when preflight aborted before `botSubmit`
   * started, and notify any mounted replacement visit so it immediately retries
   * once with the same stable `clientUuid`.
   */
  releasePendingSend(loupistId: string, pendingSendId: number) {
    const entry = this.#pendingSends.get(pendingSendKey(loupistId, pendingSendId));
    if (entry && entry.state === "inflight") {
      entry.state = "idle";
      this.#pendingSendVersion += 1;
      this.#emit();
    }
  }

  /** Mark a shell pending send as permanently settled once `botSubmit` succeeded. */
  completePendingSend(loupistId: string, pendingSendId: number) {
    const entry = this.#pendingSends.get(pendingSendKey(loupistId, pendingSendId));
    if (entry) {
      entry.state = "done";
    }
  }

  /**
   * Subscribe to `onBotInboxChanged` before snapshots are read. Resolves an
   * internal barrier once the host listener is attached so `hydrate()` never
   * misses an event between subscribe and snapshot, and catches up subscribed
   * owners automatically after a disconnect/resubscribe.
   */
  listen(): () => void {
    this.#disposed = false;
    const generation = ++this.#listenGeneration;
    this.#activeListenGeneration = generation;
    let markReady!: () => void;
    this.#listeningReady = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    let readySettled = false;
    const settleReady = (confirmed: boolean) => {
      if (readySettled) return;
      readySettled = true;
      if (confirmed && !this.#disposed && this.#listenGeneration === generation) {
        this.#listenConfirmedGeneration = generation;
      }
      markReady();
      if (confirmed && !this.#disposed && this.#listenGeneration === generation) {
        for (const owner of [...this.#subscribedOwners]) {
          if (this.#removedOwners.has(owner) || this.#hydratingOwners.has(owner)) continue;
          if ((this.#hydratedAtGeneration.get(owner) ?? 0) < generation) {
            void this.hydrate(owner);
          }
        }
      }
    };
    const unsubscribe = this.bridge.onBotInboxChanged(
      (event: BotInboxChanged) => {
        if (this.#disposed || this.#listenGeneration !== generation) return;
        this.apply(event);
      },
      () => settleReady(true),
    );
    // Sync browser online/offline transitions when they occur (without overwriting
    // an explicit offline state on mount while navigator.onLine is true).
    const onOnline = () => {
      void this.bridge.botInboxConnectivity?.({ online: true }).catch(() => undefined);
    };
    const onOffline = () => {
      void this.bridge.botInboxConnectivity?.({ online: false }).catch(() => undefined);
    };
    if (typeof window !== "undefined") {
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
    }
    return () => {
      unsubscribe();
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
      }
      if (this.#activeListenGeneration === generation) {
        this.#activeListenGeneration = null;
      }
      if (this.#listenGeneration === generation) {
        this.#listenGeneration += 1;
        this.#listeningReady = Promise.resolve();
      }
      settleReady(false);
    };
  }

  apply(event: BotInboxChanged) {
    if (this.#disposed || this.#removedOwners.has(event.loupist_id)) return;
    this.#merge(event.loupist_id, [event.item]);
  }

  /**
   * Read the durable snapshot AFTER `onBotInboxChanged` is confirmed attached,
   * merging monotonically so an older snapshot can never regress a newer event.
   * Invalidates and retries automatically across disconnect/resubscribe cycles.
   */
  async hydrate(loupistId: string): Promise<readonly BotInboxItem[]> {
    if (this.#disposed) return EMPTY_ITEMS;
    this.#removedOwners.delete(loupistId);
    this.#subscribedOwners.add(loupistId);
    this.#hydratingOwners.add(loupistId);
    const epoch = this.#ownerEpoch(loupistId);

    try {
      while (!this.#disposed && this.#ownerEpoch(loupistId) === epoch && !this.#removedOwners.has(loupistId)) {
        const listenGen = this.#listenGeneration;
        const barrier = this.#listeningReady;
        await barrier;
        if (this.#disposed || this.#ownerEpoch(loupistId) !== epoch || this.#removedOwners.has(loupistId)) {
          return this.get(loupistId);
        }
        // If the subscription disconnected or rotated while we awaited the barrier:
        if (this.#listenGeneration !== listenGen) {
          if (this.#activeListenGeneration !== null) {
            continue;
          }
          // Currently disconnected with no active listener; the replacement listen()
          // will catch up this owner once its ready callback confirms attachment.
          return this.get(loupistId);
        }
        // If listen() was called and later disconnected without a replacement yet, do
        // not snapshot against a detached listener.
        if (listenGen > 0 && this.#listenConfirmedGeneration !== listenGen) {
          return this.get(loupistId);
        }
        try {
          const snapshot = await this.bridge.botInboxSnapshot({ loupist_id: loupistId });
          if (this.#disposed || this.#ownerEpoch(loupistId) !== epoch || this.#removedOwners.has(loupistId)) {
            return this.get(loupistId);
          }
          if (this.#listenGeneration !== listenGen) {
            if (this.#activeListenGeneration !== null) {
              continue;
            }
            return this.get(loupistId);
          }
          this.#hydratedAtGeneration.set(loupistId, listenGen);
          return this.#merge(loupistId, snapshot);
        } catch {
          if (this.#disposed || this.#ownerEpoch(loupistId) !== epoch || this.#removedOwners.has(loupistId)) {
            return this.get(loupistId);
          }
          // If a replacement listener was attached while the old snapshot was pending and
          // then rejected, continue looping so the replacement generation still hydrates.
          if (this.#listenGeneration !== listenGen && this.#activeListenGeneration !== null) {
            continue;
          }
          return this.get(loupistId);
        }
      }
      return this.get(loupistId);
    } finally {
      this.#hydratingOwners.delete(loupistId);
    }
  }

  submit(
    request: BotInboxSubmitRequest,
    localFiles?: readonly FileUIPart[],
  ): Promise<BotInboxItem> {
    const loupistId = request.loupist_id;
    // Key on the exact raw `client_uuid` (never trimmed) and raw draft fingerprint so
    // whitespace-padded UUIDs or prompts always hit host validation instead of sharing
    // an in-flight promise.
    const key = itemKey(loupistId, request.client_uuid);
    const fingerprint = draftFingerprint(request.draft);
    const existingInFlight = this.#inFlightSubmits.get(key);
    if (existingInFlight) {
      if (existingInFlight.fingerprint === fingerprint) {
        return existingInFlight.promise;
      }
      // Differing payload with the same UUID must reach the host so its idempotency
      // conflict check rejects it rather than returning the earlier prompt's receipt.
      return this.bridge.botSubmit(request);
    }

    this.#removedOwners.delete(loupistId);
    this.#subscribedOwners.add(loupistId);
    const epoch = this.#ownerEpoch(loupistId);
    let entry!: InFlightSubmit;
    const promise = (async (): Promise<BotInboxItem> => {
      const receipt = await this.bridge.botSubmit(request);
      if (this.#disposed || this.#ownerEpoch(loupistId) !== epoch || this.#removedOwners.has(loupistId)) {
        return receipt;
      }
      const retired = this.#retiredFromQueueByOwner.get(loupistId)?.has(receipt.client_uuid) ?? false;
      if (localFiles && localFiles.length > 0 && receipt.state !== "withdrawn" && !retired) {
        let ownerFiles = this.#localFilesByOwner.get(loupistId);
        if (!ownerFiles) {
          ownerFiles = new Map();
          this.#localFilesByOwner.set(loupistId, ownerFiles);
        }
        ownerFiles.set(receipt.client_uuid, localFiles.map((file) => ({ ...file })));
      }
      this.#merge(loupistId, [receipt]);
      return receipt;
    })().finally(() => {
      if (this.#inFlightSubmits.get(key) === entry) {
        this.#inFlightSubmits.delete(key);
      }
    });

    entry = { fingerprint, promise };
    this.#inFlightSubmits.set(key, entry);
    return promise;
  }

  /**
   * Desired-vs-pending coalesced durable edit. Rapid edits to the same entry
   * coalesce to the latest prompt, always send the freshest known revision,
   * and keep coalescing across revision conflicts while the row remains waiting.
   */
  edit(loupistId: string, clientUuid: string, prompt: string): Promise<BotInboxMutationResult> {
    const key = itemKey(loupistId, clientUuid);
    if (this.#withdrawing.has(key)) {
      return Promise.resolve({ ok: false, reason: "withdrawn" });
    }
    this.#desiredEdits.set(key, prompt);
    const existing = this.#editLoops.get(key);
    if (existing) return existing;

    const epoch = this.#ownerEpoch(loupistId);
    let loop!: Promise<BotInboxMutationResult>;
    loop = (async (): Promise<BotInboxMutationResult> => {
      let lastResult: BotInboxMutationResult = { ok: true };
      let retriedConflictForPrompt: string | null = null;
      while (this.#desiredEdits.has(key)) {
        if (this.#disposed || this.#ownerEpoch(loupistId) !== epoch || this.#removedOwners.has(loupistId)) {
          this.#desiredEdits.delete(key);
          return { ok: false, reason: "disposed" };
        }
        if (this.#withdrawing.has(key)) {
          this.#desiredEdits.delete(key);
          return { ok: false, reason: "withdrawn" };
        }
        const desiredPrompt = this.#desiredEdits.get(key)!;
        this.#desiredEdits.delete(key);
        const current = this.get(loupistId).find((item) => item.client_uuid === clientUuid);
        if (!current || !isBotInboxWaiting(current.state)) {
          this.#desiredEdits.delete(key);
          return { ok: false, reason: "claimed" };
        }
        if (current.preview?.prompt === desiredPrompt) {
          lastResult = { ok: true, item: current };
          continue;
        }
        try {
          const receipt = await this.bridge.botInboxEdit({
            loupist_id: loupistId,
            client_uuid: clientUuid,
            revision: current.revision,
            prompt: desiredPrompt,
          });
          if (this.#disposed || this.#ownerEpoch(loupistId) !== epoch || this.#removedOwners.has(loupistId)) {
            return { ok: false, reason: "disposed" };
          }
          if (!this.#desiredEdits.has(key) && this.#editLoops.get(key) === loop) {
            this.#editLoops.delete(key);
            if (this.#syncMutating(loupistId)) this.#emit();
          }
          this.#merge(loupistId, [receipt]);
          retriedConflictForPrompt = null;
          lastResult = { ok: true, item: receipt };
        } catch (cause) {
          if (this.#disposed || this.#ownerEpoch(loupistId) !== epoch || this.#removedOwners.has(loupistId)) {
            return { ok: false, reason: "disposed" };
          }
          if (commandErrorCode(cause) === "conflict") {
            const refreshed = await this.hydrate(loupistId);
            if (this.#disposed || this.#ownerEpoch(loupistId) !== epoch || this.#removedOwners.has(loupistId)) {
              return { ok: false, reason: "disposed" };
            }
            const latest = refreshed.find((item) => item.client_uuid === clientUuid);
            if (!latest || !isBotInboxWaiting(latest.state)) {
              this.#desiredEdits.delete(key);
              return { ok: false, reason: "claimed" };
            }
            // A newer coalesced edit arrived while the conflicted edit was in flight:
            // continue immediately against the refreshed revision rather than dropping it.
            if (this.#desiredEdits.has(key)) {
              retriedConflictForPrompt = null;
              continue;
            }
            if (latest.preview?.prompt === desiredPrompt) {
              retriedConflictForPrompt = null;
              lastResult = { ok: true, item: latest };
              continue;
            }
            if (retriedConflictForPrompt !== desiredPrompt && latest.revision > current.revision) {
              retriedConflictForPrompt = desiredPrompt;
              this.#desiredEdits.set(key, desiredPrompt);
              continue;
            }
            // The refreshed host row is still editable (queued/held), so this is a
            // recoverable revision conflict rather than a claimed item.
            return { ok: false, reason: "conflict", error: cause, item: latest };
          }
          return { ok: false, reason: "error", error: cause };
        }
      }
      return lastResult;
    })().finally(() => {
      if (this.#editLoops.get(key) === loop) {
        this.#editLoops.delete(key);
        if (this.#syncMutating(loupistId)) this.#emit();
      }
    });

    this.#editLoops.set(key, loop);
    if (this.#syncMutating(loupistId)) this.#emit();
    return loop;
  }

  /** Coalesced durable withdraw; supersedes any pending edit on the same entry. */
  withdraw(loupistId: string, clientUuid: string): Promise<BotInboxMutationResult> {
    const key = itemKey(loupistId, clientUuid);
    this.#desiredEdits.delete(key);
    const existing = this.#withdrawing.get(key);
    if (existing) return existing;

    const epoch = this.#ownerEpoch(loupistId);
    let run!: Promise<BotInboxMutationResult>;
    run = (async (): Promise<BotInboxMutationResult> => {
      try {
        const receipt = await this.bridge.botInboxWithdraw({
          loupist_id: loupistId,
          client_uuid: clientUuid,
        });
        if (this.#disposed || this.#ownerEpoch(loupistId) !== epoch || this.#removedOwners.has(loupistId)) {
          return { ok: false, reason: "disposed" };
        }
        if (this.#withdrawing.get(key) === run) {
          this.#withdrawing.delete(key);
          if (this.#syncMutating(loupistId)) this.#emit();
        }
        this.#merge(loupistId, [receipt]);
        return { ok: true, item: receipt };
      } catch (cause) {
        if (this.#disposed || this.#ownerEpoch(loupistId) !== epoch || this.#removedOwners.has(loupistId)) {
          return { ok: false, reason: "disposed" };
        }
        if (commandErrorCode(cause) === "conflict") {
          await this.hydrate(loupistId);
          return { ok: false, reason: "claimed" };
        }
        return { ok: false, reason: "error", error: cause };
      }
    })().finally(() => {
      if (this.#withdrawing.get(key) === run) {
        this.#withdrawing.delete(key);
        if (this.#syncMutating(loupistId)) this.#emit();
      }
    });

    this.#withdrawing.set(key, run);
    if (this.#syncMutating(loupistId)) this.#emit();
    return run;
  }

  /** Coalesced durable resume for all held items of one Home. */
  resume(loupistId: string): Promise<BotInboxResumeResult> {
    const existing = this.#resuming.get(loupistId);
    if (existing) {
      this.#resumeAgain.add(loupistId);
      return existing;
    }
    const epoch = this.#ownerEpoch(loupistId);
    const run = (async (): Promise<BotInboxResumeResult> => {
      let last: readonly BotInboxItem[] = [];
      do {
        this.#resumeAgain.delete(loupistId);
        if (this.#disposed || this.#ownerEpoch(loupistId) !== epoch || this.#removedOwners.has(loupistId)) {
          return { ok: false, reason: "disposed" };
        }
        try {
          const updated = await this.bridge.botInboxResume({ loupist_id: loupistId });
          if (this.#disposed || this.#ownerEpoch(loupistId) !== epoch || this.#removedOwners.has(loupistId)) {
            return { ok: false, reason: "disposed" };
          }
          if (updated.length > 0) this.#merge(loupistId, updated);
          last = updated;
        } catch (cause) {
          if (this.#disposed || this.#ownerEpoch(loupistId) !== epoch || this.#removedOwners.has(loupistId)) {
            return { ok: false, reason: "disposed" };
          }
          return { ok: false, reason: "error", error: cause };
        }
      } while (
        this.#resumeAgain.has(loupistId)
        && this.get(loupistId).some((item) => item.state === "held")
      );
      return { ok: true, items: last };
    })().finally(() => {
      if (this.#resuming.get(loupistId) === run) {
        this.#resuming.delete(loupistId);
        this.#resumeAgain.delete(loupistId);
        this.#emit();
      }
    });
    this.#resuming.set(loupistId, run);
    this.#emit();
    return run;
  }

  removeLoupist(loupistId: string) {
    this.#removedOwners.add(loupistId);
    this.#subscribedOwners.delete(loupistId);
    this.#hydratingOwners.delete(loupistId);
    this.#hydratedAtGeneration.delete(loupistId);
    this.#ownerEpochs.set(loupistId, this.#ownerEpoch(loupistId) + 1);
    const prefix = `${loupistId}\0`;
    for (const key of [...this.#inFlightSubmits.keys()]) {
      if (key.startsWith(prefix)) this.#inFlightSubmits.delete(key);
    }
    for (const key of [...this.#pendingSends.keys()]) {
      if (key.startsWith(prefix)) this.#pendingSends.delete(key);
    }
    for (const key of [...this.#desiredEdits.keys()]) {
      if (key.startsWith(prefix)) this.#desiredEdits.delete(key);
    }
    for (const key of [...this.#editLoops.keys()]) {
      if (key.startsWith(prefix)) this.#editLoops.delete(key);
    }
    for (const key of [...this.#withdrawing.keys()]) {
      if (key.startsWith(prefix)) this.#withdrawing.delete(key);
    }
    this.#resuming.delete(loupistId);
    this.#resumeAgain.delete(loupistId);
    this.#previewsByOwner.delete(loupistId);
    this.#localFilesByOwner.delete(loupistId);
    this.#seenTranscriptMessageIdsByOwner.delete(loupistId);
    this.#retiredFromQueueByOwner.delete(loupistId);
    this.#reportedTranscriptByOwner.delete(loupistId);
    const clearedMutating = this.#mutatingByOwner.delete(loupistId);
    const removed = this.#itemsByOwner.delete(loupistId);
    if (removed || clearedMutating) {
      this.#recomputeActiveLoupists();
      this.#emit();
    }
  }

  dispose() {
    this.#disposed = true;
    this.#listenGeneration += 1;
    this.#activeListenGeneration = null;
    for (const owner of [...this.#ownerEpochs.keys(), ...this.#itemsByOwner.keys()]) {
      this.#ownerEpochs.set(owner, this.#ownerEpoch(owner) + 1);
    }
    this.#removedOwners.clear();
    this.#subscribedOwners.clear();
    this.#hydratingOwners.clear();
    this.#hydratedAtGeneration.clear();
    this.#inFlightSubmits.clear();
    this.#pendingSends.clear();
    this.#desiredEdits.clear();
    this.#editLoops.clear();
    this.#withdrawing.clear();
    this.#mutatingByOwner.clear();
    this.#resuming.clear();
    this.#resumeAgain.clear();
    this.#previewsByOwner.clear();
    this.#localFilesByOwner.clear();
    this.#seenTranscriptMessageIdsByOwner.clear();
    this.#retiredFromQueueByOwner.clear();
    this.#reportedTranscriptByOwner.clear();
    this.#itemsByOwner.clear();
    this.#activeLoupists = EMPTY_ACTIVE;
    this.#listeners.clear();
  }

  #syncMutating(loupistId: string): boolean {
    const prefix = `${loupistId}\0`;
    const next = new Set<string>();
    for (const key of this.#editLoops.keys()) {
      if (key.startsWith(prefix)) next.add(key.slice(prefix.length));
    }
    for (const key of this.#withdrawing.keys()) {
      if (key.startsWith(prefix)) next.add(key.slice(prefix.length));
    }
    const prev = this.#mutatingByOwner.get(loupistId) ?? EMPTY_MUTATING;
    if (prev.size === next.size && [...next].every((id) => prev.has(id))) {
      return false;
    }
    if (next.size === 0) {
      this.#mutatingByOwner.delete(loupistId);
    } else {
      this.#mutatingByOwner.set(loupistId, next);
    }
    return true;
  }

  #ownerEpoch(loupistId: string): number {
    return this.#ownerEpochs.get(loupistId) ?? 0;
  }

  #merge(
    loupistId: string,
    updates: readonly BotInboxItem[],
  ): readonly BotInboxItem[] {
    if (this.#disposed || this.#removedOwners.has(loupistId)) return EMPTY_ITEMS;
    const current = this.get(loupistId);
    const merged = mergeBotInboxItems(current, updates);

    // Cache non-null previews through fast admitted -> completed transitions so the user
    // bubble stays visible until the loaded transcript first contains `user_message_id`.
    // Once seen in the transcript (or withdrawn), retire the fallback permanently so a
    // later edit-fork archiving that message never revives it as a queued/Starting row.
    let ownerPreviews = this.#previewsByOwner.get(loupistId);
    const ownerFiles = this.#localFilesByOwner.get(loupistId);
    const seenTranscriptIds = this.#seenTranscriptMessageIdsByOwner.get(loupistId);
    const prevRetired = this.#retiredFromQueueByOwner.get(loupistId) ?? EMPTY_RETIRED;
    const newlyRetired: string[] = [];
    let reportedTranscript = this.#reportedTranscriptByOwner.get(loupistId);
    const transcriptCandidates: BotInboxItem[] = [];
    for (const item of merged) {
      const alreadyRetired = prevRetired.has(item.client_uuid) || newlyRetired.includes(item.client_uuid);
      if (!isBotInboxWaiting(item.state) && item.user_message_id && seenTranscriptIds?.has(item.user_message_id)) {
        if (!alreadyRetired) newlyRetired.push(item.client_uuid);
        ownerPreviews?.delete(item.client_uuid);
        ownerFiles?.delete(item.client_uuid);
      } else if (item.preview && !alreadyRetired) {
        if (!ownerPreviews) {
          ownerPreviews = new Map();
          this.#previewsByOwner.set(loupistId, ownerPreviews);
        }
        ownerPreviews.set(item.client_uuid, item.preview);
      } else if (item.state === "withdrawn" || alreadyRetired) {
        ownerPreviews?.delete(item.client_uuid);
        ownerFiles?.delete(item.client_uuid);
      }
      if (needsTranscriptCheck(item)) {
        const sig = transcriptSignature(item);
        if (!reportedTranscript) {
          reportedTranscript = new Map();
          this.#reportedTranscriptByOwner.set(loupistId, reportedTranscript);
        }
        if (reportedTranscript.get(item.client_uuid) !== sig) {
          reportedTranscript.set(item.client_uuid, sig);
          transcriptCandidates.push(item);
        }
      }
    }
    const retiredChanged = newlyRetired.length > 0;
    if (retiredChanged) {
      this.#retiredFromQueueByOwner.set(loupistId, new Set([...prevRetired, ...newlyRetired]));
    }

    const unchanged =
      merged.length === current.length
      && merged.every((item, index) => {
        const prev = current[index];
        return prev !== undefined
          && prev.client_uuid === item.client_uuid
          && prev.revision === item.revision
          && prev.state === item.state
          && prev.hold_reason === item.hold_reason
          && prev.user_message_id === item.user_message_id
          && prev.answer_id === item.answer_id;
      });
    if (!unchanged) {
      this.#itemsByOwner.set(loupistId, merged);
      this.#recomputeActiveLoupists();
      this.#emit();
    } else if (retiredChanged) {
      this.#emit();
    }
    for (const item of transcriptCandidates) {
      this.handlers.onTerminal?.(loupistId, item);
    }
    return this.get(loupistId);
  }

  #recomputeActiveLoupists() {
    const active = new Set<string>();
    for (const [loupistId, items] of this.#itemsByOwner) {
      if (items.some((item) => isBotInboxLive(item.state))) {
        active.add(loupistId);
      }
    }
    if (
      active.size === this.#activeLoupists.size
      && [...active].every((id) => this.#activeLoupists.has(id))
    ) {
      return;
    }
    this.#activeLoupists = active.size === 0 ? EMPTY_ACTIVE : active;
  }

  #emit() {
    if (this.#disposed) return;
    for (const listener of this.#listeners) listener();
  }
}

const noChanges = () => () => {};

export function useBotInboxItems(
  store: BotInboxStore | undefined,
  loupistId: string,
): readonly BotInboxItem[] {
  const read = () => store?.get(loupistId) ?? EMPTY_ITEMS;
  return useSyncExternalStore(store?.subscribe ?? noChanges, read, read);
}

export function useBotInboxMutating(
  store: BotInboxStore | undefined,
  loupistId: string,
): ReadonlySet<string> {
  const read = () => store?.getMutating(loupistId) ?? EMPTY_MUTATING;
  return useSyncExternalStore(store?.subscribe ?? noChanges, read, read);
}

export function useBotInboxRetired(
  store: BotInboxStore | undefined,
  loupistId: string,
): ReadonlySet<string> {
  const read = () => store?.getRetired(loupistId) ?? EMPTY_RETIRED;
  return useSyncExternalStore(store?.subscribe ?? noChanges, read, read);
}

export function useActiveBotInboxLoupists(
  store: BotInboxStore | undefined,
): ReadonlySet<string> {
  const read = () => store?.getActiveLoupists() ?? EMPTY_ACTIVE;
  return useSyncExternalStore(store?.subscribe ?? noChanges, read, read);
}

export function useBotInboxPendingSendVersion(
  store: BotInboxStore | undefined,
): number {
  const read = () => store?.getPendingSendVersion() ?? 0;
  return useSyncExternalStore(store?.subscribe ?? noChanges, read, read);
}
