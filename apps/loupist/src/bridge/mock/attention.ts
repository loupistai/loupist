import { attentionKey, type AttentionGuard, type AttentionItem, type AttentionResolution, type AttentionSnapshot } from "../../contracts/attention";
import type { HandoffResolution } from "../../contracts/generated";
import type { JournalRecord } from "../../contracts/knowledge";
import type { MockBridgeState } from "./state";
import type { MockScheduledTasks } from "./scheduled";
import { commandError } from "./commandError";

export type AttentionSeed = Omit<AttentionItem, "scope"> & Partial<Pick<AttentionItem, "scope">>;
type Disposition = AttentionResolution["disposition"];
// Mirrors chat::approvals::APPROVAL_WAIT for mock live turns.
export const liveRequestTtlMs = 5 * 60_000;

function handoffDisposition(resolution: HandoffResolution): Disposition | undefined {
  if (resolution.outcome === "pending") return;
  return resolution.outcome === "declined" || resolution.outcome === "expired" ? resolution.outcome : "settled";
}
/** In-memory counterpart of the host projection for previews and rendered tests. */
export class MockAttention {
  readonly epoch = crypto.randomUUID();
  seeds: AttentionSeed[] = [];
  private current?: AttentionSnapshot;
  private committing = false;
  private listeners = new Set<(snapshot: AttentionSnapshot) => void>();
  private readonly acknowledgments = new Set<string>();
  private readonly removedOwners = new Set<string>();

  constructor(private state: MockBridgeState, private tasks: MockScheduledTasks, private handoffs: Map<string, HandoffResolution>) {}

  subscribe(handler: (value: AttentionSnapshot) => void, ready: () => void) {
    this.listeners.add(handler);
    ready();
    return () => { this.listeners.delete(handler); };
  }

  guard(input: Partial<AttentionGuard>) {
    if (this.committing) throw commandError("stale_revision", "Another attention decision is being committed.");
    if (input.snapshot_epoch === undefined && input.snapshot_revision === undefined) return;
    const snapshot = this.read();
    if (input.snapshot_epoch !== snapshot.epoch || input.snapshot_revision !== snapshot.revision) {
      throw commandError("stale_revision", "The waiting item changed. Reload and try again.");
    }
  }

  acknowledge(item: AttentionItem) { this.acknowledgments.add(attentionKey(item)); }

  forgetOwner(owner: string) {
    this.removedOwners.add(owner);
    this.seeds = this.seeds.filter(item => item.kind === "savedKeyPermission" || item.loupistId !== owner);
    this.read();
  }

  async commitTogether<T>(write: () => Promise<T>) {
    this.read();
    this.committing = true;
    try { return await write(); }
    finally { this.committing = false; this.read(); }
  }

  read() {
    if (this.committing && this.current) return structuredClone(this.current);
    const now = Date.now();
    const today = new Date(now);
    const calendarDay = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
    const rows = new Map<string, AttentionItem>();
    const storedRecords = new Set<string>();
    const record = (item: AttentionSeed) => JSON.stringify([item.loupistId, item.kind, item.recordId]);
    const previous = this.current;
    const retained = (item: AttentionItem) => item.scope === "global" || !this.removedOwners.has(item.loupistId);
    const resolutions = new Map((previous?.resolved ?? []).filter(row => retained(row.item)).map(row => [attentionKey(row.item), row]));
    const tasks = this.state.loupists.flatMap(owner => this.tasks.list({ loupist_id: owner.id }));
    const handoffs: AttentionSnapshot["handoffs"] = {};
    const add = (item: AttentionItem, disposition?: Disposition, atMs?: number) => {
      if (item.kind === "checkDue" && item.dueDate) {
        const due = Date.parse(item.dueDate.slice(0, 10) + "T00:00:00Z");
        const days = (due - calendarDay) / 86_400_000;
        if (!Number.isFinite(days) || days > 7) return;
        item.daysUntilDue = days;
      }
      storedRecords.add(record(item));
      const key = attentionKey(item);
      const expiry = !item.offer?.dismissalPending && item.expiresAtMs !== undefined && item.expiresAtMs <= now;
      if (this.acknowledgments.has(key)) disposition = "settled";
      if (disposition || expiry) {
        const old = resolutions.get(key);
        resolutions.set(key, { item, disposition: disposition ?? "expired", atMs: atMs ?? old?.atMs ?? (expiry ? item.expiresAtMs! : now) });
        rows.delete(key);
      } else {
        rows.set(key, item);
        resolutions.delete(key);
      }
    };

    for (const owner of this.state.loupists) {
      const knowledge = this.state.knowledgeStores[owner.id] as { journals?: JournalRecord[] } | undefined;
      for (const entry of knowledge?.journals ?? []) {
        if (entry.archived || entry.outcome || !entry.check?.byDate) continue;
        const date = entry.check.byDate.slice(0, 10);
        add({ kind: "checkDue", scope: { loupist: owner.id }, loupistId: owner.id, loupistName: owner.name,
          recordId: entry.journalId, title: entry.check.claim.trim() || entry.judgment, dueDate: date, atMs: Date.parse(date + "T00:00:00") });
      }
      for (const row of this.tasks.attentionRows(owner.id, owner.name)) {
        const task = row.kind === "proposal" ? tasks.find(task => task.loupist_id === owner.id && task.id === row.recordId) : undefined;
        if (task?.declined_in_visit !== undefined) add(row, "declinedThisVisit", task.declined_at_ms ?? task.updated_at_ms);
        else add(row);
      }
      for (const [key, row] of this.handoffs) {
        if (!key.startsWith(owner.id + "\0")) continue;
        const task = tasks.find(task => task.loupist_id === owner.id && (task.id === row.task_id || (row.task_id && task.confirmed_proposal_id === row.task_id)));
        let current = row;
        if (row.outcome === "pending" && (row.expires_at_ms ?? Infinity) <= now) {
          current = { ...row, outcome: "expired" };
        } else if (task && ["proposed", "active", "paused", "completed"].includes(row.outcome)) {
          const outcome = task.declined_in_visit !== undefined ? "declined" : task.awaiting_confirmation ? "proposed" : task.status;
          current = { ...row, task_id: task.id, outcome };
        }
        (handoffs[owner.id] ??= []).push(current);
      }
      for (const thread of this.state.threads[owner.id] ?? []) {
        for (const message of thread.messages) {
          const common = { scope: { loupist: owner.id }, loupistId: owner.id, loupistName: owner.name, chatId: thread.id, messageId: message.id };
          for (const question of message.progress?.questions ?? []) {
            add({ ...common, kind: "question", question, recordId: question.requestId, title: question.question, atMs: question.requestedAtMs,
              runId: message.liveRunId, expiresAtMs: question.requestedAtMs + liveRequestTtlMs },
              question.state === "waiting" ? undefined : question.state);
          }
          for (const approval of message.progress?.approvals ?? []) {
            add({ ...common, kind: "interactiveApproval", approval, recordId: approval.requestId, title: approval.toolName, atMs: approval.requestedAtMs,
              connectionId: approval.connectionId, connectionName: approval.connectionName, toolName: approval.toolName,
              runId: message.liveRunId, expiresAtMs: approval.requestedAtMs + liveRequestTtlMs },
              approval.state === "waiting" ? undefined : approval.state === "declined" || approval.state === "expired" ? approval.state : "answered");
          }
          for (const receipt of message.schedule_receipts ?? []) {
            if (!("question" in receipt)) continue;
            const forward = handoffs[owner.id]?.find(row => row.handoff_id === receipt.task_id);
            if (!forward) continue;
            add({ ...common, kind: "handoffQuestion", recordId: receipt.task_id, chatId: `home-${owner.id}`, messageId: forward.post_id,
              title: receipt.question, questionKind: receipt.question_kind, atMs: Date.parse(message.created_at), expiresAtMs: forward.expires_at_ms },
              handoffDisposition(forward));
          }
          const ask = message.ask;
          if (ask) add({ ...common, kind: "ask", ask, recordId: ask.id, title: ask.question, atMs: ask.createdAtMs, expiresAtMs: ask.expiresAtMs },
            ask.dismissed ? "declined" : ask.choice !== undefined ? "answered" : undefined, ask.resolvedAtMs);
          for (const offer of message.offers ?? []) {
            add({ ...common, kind: "offer", offer, recordId: offer.id, title: `${offer.assetName} · ${offer.preset}`, atMs: offer.createdAtMs,
              dueDate: offer.resultsDate, expiresAtMs: Math.min(offer.expiresAtMs, offer.runAtMs ?? Infinity) },
              offer.dismissed && !offer.dismissalPending ? "declined" : offer.taskId ? "answered" : undefined, offer.resolvedAtMs);
          }
        }
      }
    }
    // The stored post owns the occurrence if an older fixture also seeded it.
    for (const seed of this.seeds) {
      if (storedRecords.has(record(seed))) continue;
      if (seed.kind === "proposal" || seed.kind === "triggerUpdate") continue;
      const forward = handoffs[seed.loupistId]?.find(row => row.handoff_id === seed.recordId);
      const item: AttentionItem = { ...seed,
        scope: seed.scope ?? (seed.kind === "savedKeyPermission" ? "global" : { loupist: seed.loupistId }) };
      if (forward && item.kind === "handoffQuestion") {
        item.expiresAtMs = forward.expires_at_ms;
        add(item, handoffDisposition(forward));
      } else if (item.question && item.question.state !== "waiting") {
        add(item, item.question.state);
      } else if (item.approval && item.approval.state !== "waiting") {
        add(item, item.approval.state === "declined" || item.approval.state === "expired" ? item.approval.state : "answered");
      } else if ((item.offer?.dismissed && !item.offer.dismissalPending) || item.ask?.dismissed) add(item, "declined", item.offer?.resolvedAtMs ?? item.ask?.resolvedAtMs);
      else if (item.offer?.taskId || item.ask?.choice !== undefined) add(item, "answered", item.offer?.resolvedAtMs ?? item.ask?.resolvedAtMs);
      else add(item);
    }
    for (const item of previous?.items ?? []) {
      const key = attentionKey(item);
      if (!retained(item) || rows.has(key) || resolutions.has(key)) continue;
      const task = tasks.find(row => row.loupist_id === item.loupistId && row.id === item.recordId);
      let disposition: Disposition = "settled";
      if (item.kind === "proposal" && task?.declined_in_visit !== undefined) disposition = "declinedThisVisit";
      else if (item.expiresAtMs !== undefined && item.expiresAtMs <= now) disposition = "expired";
      resolutions.set(key, { item, disposition, atMs: now });
    }
    const next: AttentionSnapshot = { epoch: this.epoch, revision: previous?.revision ?? 0, unavailableScopes: [],
      items: [...rows.values()], tasks, handoffs, resolved: [...resolutions.values()].slice(-512) };
    if (!previous || JSON.stringify(next) !== JSON.stringify(previous)) {
      next.revision++;
      this.current = structuredClone(next);
      for (const listener of this.listeners) listener(structuredClone(next));
    }
    return structuredClone(this.current!);
  }
}
