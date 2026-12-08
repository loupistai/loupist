import { useSyncExternalStore } from "react";
import i18n from "@/i18n";
import { attentionKey, type AttentionGuard, type AttentionItem, type AttentionSnapshot } from "../contracts/attention";
import type { LoupistBridge } from "../types";
import { CONFIG_CHANGED_EVENT } from "./useConfiguration";
import { nextLegacyAcknowledgment } from "./attentionWatermarks";

export { attentionKey };

export type AttentionView = {
  snapshot: AttentionSnapshot | null;
  items: AttentionItem[];
  submitting: ReadonlySet<string>;
  error: unknown;
};

const empty: AttentionView = { snapshot: null, items: [], submitting: new Set(), error: null };
const stores = new WeakMap<LoupistBridge, AttentionStore>();
const refreshPeriod = 60_000;

export function isAttentionUnavailable(snapshot: AttentionSnapshot | null, item: AttentionItem) {
  return !snapshot || snapshot.unavailableScopes.some(scope => scope === "global"
    ? item.scope === "global" : item.scope !== "global" && item.scope.loupist === scope.loupist);
}

function snapshotReply(value: unknown): value is AttentionSnapshot {
  return typeof value === "object" && value !== null && "epoch" in value && "revision" in value && "items" in value;
}

/** The host contract consists entirely of plain objects and arrays. */
function freezeSnapshot(value: object) {
  if (Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") freezeSnapshot(child);
  }
}

class AttentionStore {
  constructor(private readonly bridge: LoupistBridge) {}

  private view = empty;
  private readonly listeners = new Set<() => void>();
  private readonly buffered = new Map<string, AttentionSnapshot>();
  private readonly retired = new Set<string>();
  private readonly displayed = new WeakMap<AttentionItem, AttentionGuard>();
  private readonly pending = new Set<string>();
  private disconnect?: () => void;
  private interval?: ReturnType<typeof setInterval>;
  private deadline?: ReturnType<typeof setTimeout>;
  private read?: Promise<void>;
  private generation = 0;
  private ready = false;
  private dirty = false;
  private migrating = false;

  getSnapshot = () => this.view;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.start();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.stop();
    };
  };

  private publish(view: Omit<AttentionView, "submitting">) {
    const submitting = new Set(this.pending);
    for (const row of view.items) if (row.submitting) submitting.add(attentionKey(row));
    this.view = { ...view, submitting };
    for (const listener of this.listeners) listener();
  }

  private ingest(snapshot: AttentionSnapshot) {
    const previous = this.view.snapshot;
    if (this.retired.has(snapshot.epoch)) return;
    if (previous?.epoch === snapshot.epoch && previous.revision >= snapshot.revision) return;
    if (previous && previous.epoch !== snapshot.epoch) {
      this.retired.add(previous.epoch);
      this.pending.clear();
    }
    // Keep item references tied to the rendered revision even when an adapter
    // reuses an object across publications.
    snapshot = structuredClone(snapshot);
    const guard = { snapshot_epoch: snapshot.epoch, snapshot_revision: snapshot.revision };
    for (const row of snapshot.items) this.displayed.set(row, guard);
    // A historical item can be written only while its owning visit offers Undo.
    for (const resolution of snapshot.resolved) {
      if (resolution.item.kind === "proposal" && resolution.disposition === "declinedThisVisit") this.displayed.set(resolution.item, guard);
    }
    freezeSnapshot(snapshot);
    this.publish({ snapshot, items: snapshot.items, error: null });
    this.scheduleDeadline(snapshot);
    void this.migrate();
  }

  private scheduleDeadline(snapshot: AttentionSnapshot) {
    clearTimeout(this.deadline);
    if (!this.listeners.size) return;
    const now = Date.now();
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    const next = snapshot.items.reduce((deadline, row) => row.expiresAtMs && row.expiresAtMs > now
      ? Math.min(deadline, row.expiresAtMs) : deadline, midnight.getTime());
    this.deadline = setTimeout(() => { if (document.visibilityState !== "hidden") void this.refresh(); }, next - now + 1);
  }

  private receive = (snapshot: AttentionSnapshot) => {
    if (this.retired.has(snapshot.epoch)) return;
    if (this.ready && this.buffered.size === 0 && this.view.snapshot?.epoch === snapshot.epoch) {
      // Events carry full snapshots. A jump recovers every scope in one commit.
      this.ingest(snapshot);
      return;
    }
    const buffered = this.buffered.get(snapshot.epoch);
    if (buffered && buffered.revision >= snapshot.revision) return;
    this.buffered.set(snapshot.epoch, structuredClone(snapshot));
    if (this.ready && !this.read) void this.refresh();
  };

  private onChange = () => { void this.refresh(); };
  private onPeriodicRefresh = () => { if (document.visibilityState !== "hidden") this.onChange(); };
  private onVisibility = () => { if (document.visibilityState === "visible") this.onChange(); };

  private start() {
    const generation = ++this.generation;
    // The host resolves each task's model during attentionList. Also sample once
    // the provider listener attaches to cover changes missed during startup.
    const refreshModels = () => { if (generation === this.generation) this.onChange(); };
    const stopProvider = this.bridge.onProviderStatus?.(refreshModels, refreshModels);
    const stopAttention = this.bridge.onAttentionChanged(snapshot => {
      if (generation === this.generation) this.receive(snapshot);
    }, () => {
      if (generation !== this.generation) return;
      this.ready = true;
      void this.refresh();
    });
    this.disconnect = () => { stopAttention(); stopProvider?.(); };
    window.addEventListener("focus", this.onChange);
    window.addEventListener("online", this.onChange);
    window.addEventListener("pageshow", this.onChange);
    document.addEventListener("visibilitychange", this.onVisibility);
    window.addEventListener(CONFIG_CHANGED_EVENT, this.onChange);
    this.interval = setInterval(this.onPeriodicRefresh, refreshPeriod);
  }

  private stop() {
    this.generation++;
    this.disconnect?.();
    this.disconnect = undefined;
    this.ready = false;
    this.read = undefined;
    this.dirty = false;
    this.buffered.clear();
    clearInterval(this.interval);
    clearTimeout(this.deadline);
    window.removeEventListener("focus", this.onChange);
    window.removeEventListener("online", this.onChange);
    window.removeEventListener("pageshow", this.onChange);
    document.removeEventListener("visibilitychange", this.onVisibility);
    window.removeEventListener(CONFIG_CHANGED_EVENT, this.onChange);
  }

  refresh = () => {
    if (!this.ready) return Promise.resolve();
    this.dirty = true;
    if (!this.read) {
      const generation = this.generation;
      this.read = Promise.resolve().then(() => this.readLatest(generation));
    }
    return this.read;
  };

  private async readLatest(generation: number) {
    let baseline = this.view.snapshot;
    try {
      while (generation === this.generation && this.dirty) {
        this.dirty = false;
        baseline = this.view.snapshot;
        const knownEpochs = new Set(this.buffered.keys());
        let snapshot: AttentionSnapshot;
        try {
          snapshot = await this.bridge.attentionList();
        } catch (error) {
          if (this.dirty) continue;
          throw error;
        }
        if (generation !== this.generation) return;
        // A status change, resume or write requested a newer projection while
        // this read was in flight. Publish the next sample instead.
        if (this.dirty) continue;
        // Only an unknown epoch received *after* this read began can mean its
        // response belongs to a previous host. Confirm once more before publishing.
        if ([...this.buffered.keys()].some(epoch => epoch !== snapshot.epoch && !knownEpochs.has(epoch))) {
          this.dirty = true;
          continue;
        }
        const buffered = this.buffered.get(snapshot.epoch);
        this.buffered.clear();
        this.ingest(buffered && buffered.revision > snapshot.revision ? buffered : snapshot);
        if (baseline && baseline === this.view.snapshot) this.scheduleDeadline(baseline);
        if (this.view.error && this.view.snapshot?.epoch === snapshot.epoch) {
          this.publish({ ...this.view, error: null });
        }
        void this.migrate();
      }
    } catch (error) {
      if (generation === this.generation && baseline === this.view.snapshot) this.publish({ ...this.view, error });
    } finally {
      if (generation === this.generation) this.read = undefined;
    }
  }

  async submit<T>(item: AttentionItem, write: (guard: AttentionGuard) => Promise<T>): Promise<T> {
    // A persistent connection grant settles every retained refusal for that
    // owner/connection/tool, including refusals on other messages.
    const keys = item.kind === "approval" && item.connectionId && item.toolName
      ? this.view.items.filter(row => row.kind === item.kind && row.loupistId === item.loupistId
        && row.connectionId === item.connectionId && row.toolName === item.toolName).map(attentionKey)
      : [attentionKey(item)];
    const guard = this.displayed.get(item);
    if (!this.ready || this.view.error || !guard || guard.snapshot_revision !== this.view.snapshot?.revision || guard.snapshot_epoch !== this.view.snapshot?.epoch
      || isAttentionUnavailable(this.view.snapshot, item) || keys.some(key => this.view.submitting.has(key))) {
      void this.refresh();
      throw new Error(i18n.t("app:attention.changed"));
    }
    for (const key of keys) this.pending.add(key);
    this.publish({ ...this.view, error: null });
    try {
      const reply = await write(guard);
      if (this.view.snapshot?.epoch !== guard.snapshot_epoch
        || (snapshotReply(reply) && reply.epoch !== guard.snapshot_epoch)) throw new Error(i18n.t("app:attention.changed"));
      if (snapshotReply(reply)) this.receive(reply);
      else await this.refresh();
      if (this.view.snapshot?.epoch !== guard.snapshot_epoch) throw new Error(i18n.t("app:attention.changed"));
      return reply;
    } catch (error) {
      await this.refresh();
      throw error;
    } finally {
      if (this.view.snapshot?.epoch === guard.snapshot_epoch) {
        for (const key of keys) this.pending.delete(key);
        this.publish(this.view);
      }
    }
  }

  /** Import matching observational receipts one host commit at a time. */
  private async migrate() {
    if (this.migrating || !this.ready || !this.view.snapshot) return;
    this.migrating = true;
    try {
      while (this.ready && this.view.snapshot) {
        const legacy = nextLegacyAcknowledgment(this.view.snapshot);
        if (!legacy) return;
        const { item, remove } = legacy;
        const { epoch, revision }: AttentionSnapshot = this.view.snapshot;
        const snapshot = await this.bridge.attentionItemDismiss({
          kind: item.kind, loupist_id: item.loupistId, record_id: item.recordId!,
          occurrence_at_ms: item.atMs, due_date: item.dueDate,
          snapshot_epoch: epoch, snapshot_revision: revision,
        });
        remove();
        if (this.view.snapshot?.epoch !== epoch) return;
        this.receive(snapshot);
      }
    } catch { /* Keep the acknowledgment for the next complete host read. */ }
    finally { this.migrating = false; }
  }
}

function forBridge(bridge: LoupistBridge) {
  let store = stores.get(bridge);
  if (!store) { store = new AttentionStore(bridge); stores.set(bridge, store); }
  return store;
}

const noSubscribe = () => () => {};
const emptySnapshot = () => empty;
export function useAttentionState(bridge?: LoupistBridge) {
  const store = typeof bridge?.onAttentionChanged === "function" && typeof bridge.attentionList === "function" ? forBridge(bridge) : undefined;
  return useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.getSnapshot ?? emptySnapshot);
}
export function useAttention(bridge: LoupistBridge) { return useAttentionState(bridge).items; }
export function currentAttention(bridge: LoupistBridge) { return forBridge(bridge).getSnapshot(); }
export function refreshAttention(bridge: LoupistBridge) { return forBridge(bridge).refresh(); }
export function submitAttention<T>(bridge: LoupistBridge, item: AttentionItem, write: (guard: AttentionGuard) => Promise<T>) {
  return forBridge(bridge).submit(item, write);
}
