import { scheduledModelRows, type ScheduledModelRow } from "./scheduledPresentation";
import { whatsNewLinkText, whatsNewRows } from "../map/whatsNew";
import { readKnowledgeMap } from "../../knowledge/mapRead";
import { briefingFailure } from "./briefingFailure";
import { ChatMapProvider } from "../workspace/ChatMapContext";
import { attentionKey, isAttentionUnavailable, refreshAttention, submitAttention, useAttentionState } from "../../app/useAttention";
import type { AttentionItem } from "../../contracts/attention";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useTranslation } from "@/i18n";
import { formatDate, formatNumber, formatTime } from "@/i18n/format";
import type { TriggerEvaluation } from "../../contracts/generated";
import type { GrowthEvent, KnowledgeMap } from "../../contracts/knowledge";
import type { BriefingContext, ChatMessage, LoupistSummary, LoupistBridge, InboxItem, ScheduledRun, ScheduledTask, ScheduledTaskListItem, ModelCatalog } from "@/types";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ChevronRightIcon, PlusIcon, PrinterIcon } from "lucide-react";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { LoginItemHint } from "./LoginItemHint";
import { isMacPlatform } from "../../lib/platform";
import { taskAttentionFor } from "./taskAttention";
import { ScheduleTaskControls } from "./ScheduleTaskControls";
import { LearningProgramActions } from "./LearningProgramActions";
import { TriggerSummaryContent } from "../chat/TriggerCard";
import { useTriggerReview } from "../chat/useTriggerReview";
import { useCurrentVisit } from "../../app/loupistVisit";
import { Disclosure } from "../ui/disclosure";
import { ChatMessageCard } from "../chat/ChatMessageCard";
import { MemorySaveWarning } from "../chat/ChatReceipt";
import { ChatExecutionProvider } from "../chat/ChatExecutionContext";
import { useUsageSummary } from "../settings/UsageSettings";
import { assetTicker } from "../../contracts/assets";
import { useAssetNames } from "../assets/assetName";
import { useGo } from "../navigation/Open";
import type { LearnedDigest } from "../../contracts/lens";
import { allowanceHeader, canApproveTrigger, holdSentence, learnedOutcomeText, learnedThingCount, learningBudgetText, learningDeliveryText, learningDepthText, learningPresetText, learningKeepsText, learningReportText, learningRowOutcome, learningScopeText, localizeTriggerError, localizeTriggerReading, relativeRun, runNowRefusal, runUndoText, runUsageText, runsNewestFirst, scheduledTaskTitle, SCHEDULE_SECTIONS, scheduleSection, skippedSavedKeyLabel, skippedToolNames, stoppedForBudget, subjectChipModel, taskKindKey, taskRowOutcome, unreadableTask, cadenceLabel, cadencePhrase, friendlyTimeZone, runWording } from "./scheduledPresentation";
import { revealFocused } from "../../lib/revealFocused";
import { printReader } from "../print/printDocuments";
import { OpenProvider } from "../navigation/Open";
import type { ChatDestination, Open, OpenHow } from "../../chat/navigation";
import "@/styles/briefings.css";

type Props = { onOpenModelSettings?: () => void; bridge: LoupistBridge; loupist: LoupistSummary; theme: "light" | "dark";
  /** True when a shell layer (asset page, settings, etc.) covers the mounted Schedule stage. */
  covered?: boolean;
  /** Provider status for each task's model: an account at its plan limit or needing reconnect makes the task wait. */
  modelCatalog?: ModelCatalog | null; initialRunId?: string; initialTaskId?: string; initialRun?: ScheduledRun;
  /** Opens what a run's answer cites beside that run's own Chat. */
  open: (run: InboxItem, to: ChatDestination, how?: OpenHow) => Promise<void>;
  onOpenMap?: (disputedEntityIds?: string[]) => void;
  /** Opens the run's own session; resolves false when that session is gone. */
  onInitialConsumed?: () => void; onOpenChat: (item: InboxItem) => Promise<boolean>;
  /** Puts a request into Home's composer (never sends): creating a task or changing its time or prompt is a conversation. */
  onAskHome?: (text: string) => void };

/** The reader works on inbox items; run history arrives as stored runs. */
type ReadableRun = InboxItem & {
  memorySaveSkip?: ScheduledRun["memory_save_skip"];
  discardedMemoryItems?: ScheduledRun["discarded_memory_items"];
  usage?: ScheduledRun["usage"];
  budget?: ScheduledRun["budget"];
  undo?: ScheduledRun["undo"];
};

export const inboxItemOf = (run: ScheduledRun): ReadableRun => ({
  memorySaveSkip: run.memory_save_skip,
  discardedMemoryItems: run.discarded_memory_items,
  usage: run.usage, budget: run.budget, undo: run.undo,
  briefingContext: run.briefing_context ?? null, error: run.error ?? null,
  runId: run.run_id, taskId: run.task_id, kind: run.kind, title: run.task_title,
  status: run.status, summary: run.summary, startedAtMs: run.started_at_ms,
  finishedAtMs: run.finished_at_ms ?? null, readAtMs: run.read_at_ms, threadId: run.thread_id ?? null,
  messageId: run.message_id, skippedTools: run.skipped_tools,
});

const HISTORY_ROWS = 10;
const SCHEDULE_SPLIT_MIN_WIDTH = 824;

/** Active shows tasks that are on, waiting for confirmation, or running. */
function taskListed(task: ScheduledTaskListItem, filter: "active" | "all") {
  return unreadableTask(task) || filter === "all" || task.status === "active" || Boolean(task.awaiting_confirmation) || task.latest_run?.status === "running";
}
function taskRank(task: ScheduledTaskListItem) {
  if (task.awaiting_confirmation) return 0;
  if (task.latest_run?.status === "running" || task.status === "active") return 1;
  if (task.status === "paused") return 2;
  return 3;
}

/** A run's answer opens what it cites beside the Chat that made it. */
function RunLinks({ run, open, children }: { run: InboxItem; open: Props["open"]; children: React.ReactNode }) {
  const openInRun = useCallback<Open>((to, how) => open(run, to, how), [open, run]);
  return <OpenProvider open={openInRun} externalLinks={!run.threadId}>{children}</OpenProvider>;
}

/** One-time and recurring work, with task controls and a reader for saved results. */
export function ScheduleView({ onOpenModelSettings, modelCatalog, bridge, loupist, theme, covered = false, initialRun, initialRunId, initialTaskId, onInitialConsumed, onOpenChat, open, onOpenMap, onAskHome }: Props) {
  const { t, i18n } = useTranslation("briefings");
  const attention = useAttentionState(bridge);
  const tasks = useMemo(() => attention.snapshot?.tasks.filter(task => task.loupist_id === loupist.id) ?? [], [attention.snapshot?.tasks, loupist.id]);
  // Nothing is open until the user picks a task or a deep link names one.
  const [focusTaskId, setFocusTaskId] = useState<string | null>(initialTaskId ?? null);
  const [focusExplicit, setFocusExplicit] = useState(Boolean(initialTaskId));
  const [history, setHistory] = useState<Record<string, ScheduledRun[]>>({});
  const [checkHistory, setCheckHistory] = useState<{ loupistId: string; taskId: string; rows: TriggerEvaluation[] }>();
  const [selected, setSelected] = useState<ReadableRun | null>(null);
  const [filter, setFilter] = useState<"active" | "all">("active");
  const [starterState, setStarterState] = useState<"adding" | "failed" | null>(null);
  const [confirmErrorId, setConfirmErrorId] = useState<string | null>(null);
  const loading = !attention.snapshot && !attention.error;
  const [detailError, setError] = useState(false);
  const error = detailError || Boolean(attention.error || attention.snapshot?.unavailableScopes.some(scope => typeof scope === "object" && scope.loupist === loupist.id));
  const [message, setMessage] = useState<ChatMessage | null>(null);
  const [readerError, setReaderError] = useState<string | null>(null);
  const [readerLoading, setReaderLoading] = useState(false);
  // "Print or save as PDF…" prints the reader as drawn now (shell-briefings §2.6).
  const readerRef = useRef<HTMLElement>(null);
  const viewRef = useRef<HTMLElement>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);
  const lastFocusedDetailRef = useRef<string | null>(null);
  const [isNarrow, setIsNarrow] = useState(false);
  useEffect(() => {
    const node = viewRef.current;
    if (!node) return undefined;
    const measure = (width: number) => {
      if (width > 0) setIsNarrow(width < SCHEDULE_SPLIT_MIN_WIDTH);
    };
    measure(node.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width ?? node.getBoundingClientRect().width;
      measure(width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const [printFailed, setPrintFailed] = useState(false);
  useEffect(() => { setPrintFailed(false); }, [selected]);
  const [readerRevision, setReaderRevision] = useState(0);
  const [readerReadyRunId, setReaderReadyRunId] = useState<string | null>(null);
  // A run that failed is tried again by running its task now; reloading would only show the same failure.
  // Keyed to the originating reader visit so a late reply for run A never hijacks task/run B (P2-07).
  const readerVisitRef = useRef(0);
  const [rerunState, setRerunState] = useState<{ visit: number; runId: string; status: "starting" | "failed"; refusal: string | null } | null>(null);
  // A run's session goes with the run, so a reader opened before that finds none.
  const [continuedSession, setContinuedSession] = useState<string | null>(null);
  const [sessionGone, setSessionGone] = useState(false);
  const visitKey = `${focusExplicit ? focusTaskId ?? "" : ""}:${selected?.runId ?? ""}`;
  const lastVisitKey = useRef(visitKey);
  if (lastVisitKey.current !== visitKey) {
    lastVisitKey.current = visitKey;
    readerVisitRef.current += 1;
  }
  const currentVisit = readerVisitRef.current;
  useEffect(() => { setSessionGone(false); }, [selected?.runId]);
  const activeRerun = selected && rerunState && rerunState.visit === currentVisit && rerunState.runId === selected.runId ? rerunState : null;
  const rerun = activeRerun?.status ?? null;
  const runRefusal = activeRerun?.refusal ?? null;
  const failure = briefingFailure(selected?.error || readerError, message?.failure_kind);
  // Resolve the selected run’s own task by exact taskId, including paused tasks.
  const selectedTask = selected
    ? (tasks.find(task => task.id === selected.taskId) ?? null)
    : null;
  const running = tasks.filter(task => task.latest_run?.status === "running");

  const load = useCallback(() => {
    setError(false);
    return refreshAttention(bridge);
  }, [bridge]);

  const loadHistory = useCallback(async (taskId: string) => {
    try { const runs = await bridge.scheduledTaskRuns({ loupist_id: loupist.id, task_id: taskId }); setHistory(current => ({ ...current, [taskId]: runs })); }
    catch { setError(true); }
  }, [bridge, loupist.id]);
  useEffect(() => {
    if (focusTaskId && tasks.some(task => task.id === focusTaskId && !unreadableTask(task))) void loadHistory(focusTaskId);
  }, [focusTaskId, loadHistory, tasks]);
  const checkTask = tasks.find(task => task.id === focusTaskId && task.trigger);
  const checkTaskId = checkTask?.id;
  useEffect(() => {
    if (!checkTaskId) return;
    let current = true;
    void bridge.scheduledTriggerEvaluations({ loupist_id: loupist.id, task_id: checkTaskId }).then(
      rows => { if (current) setCheckHistory({ loupistId: loupist.id, taskId: checkTaskId, rows }); },
      () => { if (current) setError(true); },
    );
    return () => { current = false; };
  }, [bridge, checkTaskId, loupist.id, tasks]);
  const evaluations = checkHistory?.loupistId === loupist.id && checkHistory.taskId === focusTaskId
    ? checkHistory.rows : undefined;
  const continueInChat = (item: InboxItem) => void onOpenChat(item).then(opened => {
    if (opened) return;
    setSessionGone(true); void load(); if (focusTaskId) void loadHistory(focusTaskId);
  }).catch(() => undefined);
  // A run left open while it runs (Run now): the refreshed task list and history carry its
  // result, so the reader takes the new snapshot and loads the answer.
  useEffect(() => {
    if (!selected) return;
    // One list may be a read behind the other; a settled copy wins over a running one.
    // A copy that already carries the stored undo wins over one fetched before that marker existed.
    const copies = [...tasks.flatMap(task => task.latest_run ? [task.latest_run] : []), ...Object.values(history).flat()]
      .filter(run => run.run_id === selected.runId);
    const settled = copies.find(run => run.status !== "running") ?? copies[0];
    const fresh = copies.find(run => run.undo) ?? settled;
    if (!fresh || (fresh.status === selected.status && fresh.message_id === selected.messageId && fresh.memory_save_skip === selected.memorySaveSkip &&
      fresh.discarded_memory_items?.length === selected.discardedMemoryItems?.length &&
      fresh.usage?.requests === selected.usage?.requests && fresh.budget?.outcome === selected.budget?.outcome &&
      fresh.undo?.undone === selected.undo?.undone && fresh.undo?.kept === selected.undo?.kept)) return;
    const next = inboxItemOf(fresh);
    setSelected(current => current?.runId === next.runId ? { ...next, readAtMs: current.readAtMs ?? next.readAtMs } : current);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reconciles on each refresh, keyed on the open run's id and state.
  }, [tasks, history, selected?.runId, selected?.status, selected?.messageId, selected?.memorySaveSkip, selected?.discardedMemoryItems?.length, selected?.usage?.requests, selected?.budget?.outcome, selected?.undo?.undone, selected?.undo?.kept]);

  // A run opened from a notification or a Thread message: O(1) owner-scoped point lookup (P2-06).
  useEffect(() => {
    if (loading || !initialRunId) return;
    let active = true;
    const open = async () => {
      if (initialRun?.run_id === initialRunId) {
        setSelected(inboxItemOf(initialRun)); setFocusTaskId(initialRun.task_id); setFocusExplicit(true);
        return;
      }
      const found = bridge.inboxRunGet
        ? await bridge.inboxRunGet({ loupistId: loupist.id, runId: initialRunId })
        : await (async () => {
            let cursor: string | null | undefined;
            for (let page = 0; page < 10; page += 1) {
              const result = await bridge.inboxList({ loupistId: loupist.id, cursor, limit: 100 });
              const hit = result.items.find(item => item.runId === initialRunId);
              if (hit) return hit;
              cursor = result.nextCursor;
              if (!cursor) break;
            }
            return null;
          })();
      if (found) {
        const runs = await bridge.scheduledTaskRuns({ loupist_id: loupist.id, task_id: found.taskId }).catch(() => []);
        const run = runs.find(record => record.run_id === found.runId);
        if (active) { setSelected(run ? inboxItemOf(run) : found); setFocusTaskId(found.taskId); setFocusExplicit(true); }
        return;
      }
      if (active) setError(true);
    };
    void open().catch(() => { if (active) setError(true); }).finally(() => { if (active) onInitialConsumed?.(); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- consumed once after loading; later refreshes do not reopen it.
  }, [loading, initialRunId, initialRun]);
  useEffect(() => {
    if (loading || !initialTaskId || initialRunId) return;
    setFocusTaskId(initialTaskId); setFocusExplicit(true);
    const opened = tasks.find(task => task.id === initialTaskId);
    if (opened && !taskListed(opened, "active")) setFilter("all");
    document.querySelector(`[data-schedule-task="${CSS.escape(initialTaskId)}"]`)?.scrollIntoView({ block: "nearest" });
    onInitialConsumed?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- consumed once after loading; a later task list must not refocus it.
  }, [loading, initialTaskId]);

  // Arm the 1-second unread acknowledgement dwell ONLY while the reader is exposed and showing actual content (P2-15).
  useEffect(() => {
    if (covered || !selected || selected.readAtMs !== null || selected.status === "running") return;
    if (readerLoading || readerReadyRunId !== selected.runId) return;
    const isCovered = () => covered || Boolean(viewRef.current?.closest("[inert], [aria-hidden='true']"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
    const sync = () => {
      clear();
      if (document.visibilityState === "hidden" || isCovered()) return;
      timer = setTimeout(() => {
        if (document.visibilityState === "hidden" || isCovered()) return;
        void bridge.inboxMarkRead({ loupistId: loupist.id, runIds: [selected.runId] })
          .then(() => setSelected(current => current && current.runId === selected.runId ? { ...current, readAtMs: Date.now() } : current))
          .catch(() => setError(true));
      }, 1000);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    const observer = typeof MutationObserver !== "undefined" ? new MutationObserver(sync) : null;
    if (observer) {
      for (let node: HTMLElement | null = viewRef.current; node; node = node.parentElement) {
        observer.observe(node, { attributes: true, attributeFilter: ["inert", "aria-hidden"] });
      }
    }
    return () => {
      clear();
      document.removeEventListener("visibilitychange", sync);
      observer?.disconnect();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on exposure, run, read state, and rendered readiness.
  }, [bridge, loupist.id, covered, selected?.runId, selected?.readAtMs, selected?.status, readerLoading, readerReadyRunId]);
  useEffect(() => {
    setMessage(null); setReaderError(null); setReaderReadyRunId(null); if (!selected) { setReaderLoading(false); return; }
    let active = true; setReaderLoading(true);
    const runId = selected.runId;
    const failedRun = selected.status === "failed" || selected.status === "interrupted";
    void bridge.loupistSelect(loupist.id).then(workspace => {
      if (!active) return;
      const thread = workspace.threads.find(thread => thread.id === selected.threadId);
      setContinuedSession(thread?.messages.some(item => item.role === "user" && !item.scheduled) ? thread.id : null);
      const answer = thread?.messages.find(message => message.id === selected.messageId) ?? null;
      setMessage(answer && selected.memorySaveSkip
        ? { ...answer, memory_update: { status: "no_change", commitId: null, changes: [], skipReason: selected.memorySaveSkip,
          discardedMemoryItems: selected.discardedMemoryItems ?? answer.memory_update?.discardedMemoryItems } }
        : answer);
      if (failedRun) setReaderError(selected.error || answer?.content || t("failed"));
      // An empty successful run (no failure, no answer message, no non-empty summary) must not mark read.
      const hasPresentedContent = failedRun || Boolean(answer) || Boolean(selected.summary?.trim());
      if (hasPresentedContent) setReaderReadyRunId(runId);
    }).catch(() => { if (active) setReaderError(t("loadError")); }).finally(() => { if (active) setReaderLoading(false); });
    return () => { active = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the run’s id, status and answer, not the object.
  }, [bridge, loupist.id, selected?.runId, selected?.status, selected?.messageId, selected?.summary, selected?.memorySaveSkip, selected?.discardedMemoryItems, readerRevision, t]);

  // The answer's cards (grids, conflicts, charts) read their artifacts in the run's own Chat.
  const executionScope = useMemo(() => selected?.threadId
    ? { bridge, loupistId: loupist.id, threadId: selected.threadId, surface: "session" as const, theme, active: true }
    : null, [bridge, loupist.id, selected?.threadId, theme]);
  const selectedTitle = selected ? scheduledTaskTitle({ ...selectedTask, kind: selected.kind, title: selected.title }) : "";
  const runKind = runWording;
  const usage = useUsageSummary(bridge, 1, true);
  const allowance = allowanceHeader(usage?.allowance.background);
  const learningRunning = usage?.allowance.learningRunning === true;
  // A learning program with no subjects still edits followed assets, so the editor needs the same map.
  const needsNames = tasks.some(task => task.kind === "learning" || Boolean(task.subjects?.length));
  const nameOf = useAssetNames(bridge, loupist.id, needsNames);
  const [assetRows, setAssetRows] = useState<Awaited<ReturnType<LoupistBridge["assetsList"]>>>([]);
  useEffect(() => {
    if (!needsNames) return;
    let live = true;
    void bridge.assetsList({ loupistId: loupist.id }).then(rows => { if (live) setAssetRows(rows); }).catch(() => {});
    return () => { live = false; };
  }, [bridge, loupist.id, needsNames]);
  const assetNames = useMemo(() => new Map(assetRows.map(row => [row.assetId, nameOf({ name: row.name, assetId: row.assetId, symbol: assetTicker(row) ?? undefined, market: row.reference?.exchange })] as const)), [assetRows, nameOf]);
  const go = useGo();
  /** Why a run failed, when it is known; an unknown failure is said by the title alone, with Details beside it. */
  const failureReason = (kind: ReturnType<typeof briefingFailure>) => kind === "generic" ? null : t(`failure.${kind}`);
  const lastFailure = (task: ScheduledTaskListItem) => {
    const reason = failureReason(briefingFailure(task.latest_run?.error ?? task.last_error));
    return reason ? t("schedule.lastFailedReason", { reason }) : t("schedule.lastFailed");
  };
  const listed = (task: ScheduledTaskListItem) => taskListed(task, filter);
  // A task on an account that cannot answer right now waits instead of failing (providers spec §3.1).
  const waiting = (task: ScheduledTask) => {
    if (task.status !== "active") return null;
    const provider = task.model_selection?.model?.provider;
    const status = [...modelCatalog?.providers ?? [], ...modelCatalog?.custom_providers ?? []].find(option => option.id === provider)?.status;
    return status?.notice?.kind === "plan_limit" ? t("schedule.waitingPlan") : status?.state === "needs_reconnect" ? t("schedule.waitingReconnect") : null;
  };
  const taskStatus = (task: ScheduledTask) => attention.snapshot?.resolved.some(entry => entry.disposition === "expired" && entry.item.kind === "proposal"
    && entry.item.loupistId === task.loupist_id && entry.item.recordId === task.id && entry.item.expectedRevision === task.revision)
    ? t("standing.expired") : task.awaiting_confirmation
    ? t(task.replaces ? "schedule.status.updateAwaiting" : "schedule.status.awaiting")
    : waiting(task) ?? t(`schedule.status.${task.status}`);
  const taskStatusTone = (task: ScheduledTask): "warning" | "active" | "neutral" => {
    const expired = attention.snapshot?.resolved.some(entry => entry.disposition === "expired" && entry.item.kind === "proposal"
      && entry.item.loupistId === task.loupist_id && entry.item.recordId === task.id && entry.item.expectedRevision === task.revision);
    if (expired || task.awaiting_confirmation) return "warning";
    if (task.status === "paused" || task.status === "completed") return "neutral";
    return waiting(task) ? "warning" : "active";
  };
  const nextRun = (task: ScheduledTask) => task.status === "active" && task.next_run_at_ms
    ? t("schedule.next", { time: relativeRun(task.next_run_at_ms, Date.now(), task.schedule.kind === "weekly" || task.schedule.kind === "daily" ? task.schedule.timezone : undefined) })
    : null;
  const ordered = tasks.filter(task => task.declined_in_visit === undefined).sort((a, b) => taskRank(a) - taskRank(b) || (a.next_run_at_ms ?? Number.MAX_SAFE_INTEGER) - (b.next_run_at_ms ?? Number.MAX_SAFE_INTEGER) || scheduledTaskTitle(a).localeCompare(scheduledTaskTitle(b)));
  const rows = ordered.filter(listed);
  const hiddenByFilter = rows.length < ordered.length;
  const focusTask = !focusExplicit ? null : ordered.find(task => task.id === focusTaskId && !unreadableTask(task)) ?? null;
  const readerOpen = Boolean(selected) || Boolean(focusTask);
  const detailKey = selected ? `run:${selected.runId}` : focusTask ? `task:${focusTask.id}` : null;
  // Move keyboard focus into the detail heading on entry (list click, run open, or notification deep link).
  useEffect(() => {
    if (!detailKey) {
      lastFocusedDetailRef.current = null;
      return;
    }
    if (covered || lastFocusedDetailRef.current === detailKey) return;
    if (viewRef.current?.closest("[inert], [aria-hidden='true']")) return;
    const heading = detailHeadingRef.current;
    if (!heading) return;
    lastFocusedDetailRef.current = detailKey;
    heading.focus({ preventScroll: true });
  }, [detailKey, covered]);
  // One time zone for every timed task is named once in the header instead of on each row.
  const zones = new Set(ordered.flatMap(task => task.schedule.kind === "daily" || task.schedule.kind === "weekly" ? [task.schedule.timezone] : []));
  const sharedZone = zones.size === 1 ? [...zones][0]! : null;
  const cadence = (task: ScheduledTask) => sharedZone ? cadencePhrase(task.schedule) : cadenceLabel(task.schedule);
  const openTask = (task: ScheduledTask) => { setSelected(null); setFocusTaskId(task.id); setFocusExplicit(true); };
  const runFailed = selected?.status === "failed" || selected?.status === "interrupted";
  const taskRunning = Boolean(selected && tasks.find(task => task.id === selected.taskId)?.latest_run?.status === "running");
  const closeRun = useCallback((runId?: string) => {
    setSelected(null);
    requestAnimationFrame(() => {
      const target = runId ? viewRef.current?.querySelector<HTMLElement>(`[data-schedule-run="${CSS.escape(runId)}"]`) : null;
      (target ?? detailHeadingRef.current ?? viewRef.current?.querySelector<HTMLElement>(".schedule-task-detail h2, .schedule-task-detail .briefings-back"))?.focus?.({ preventScroll: true });
    });
  }, []);
  const closeTask = useCallback((taskId?: string | null) => {
    setFocusExplicit(false);
    setSelected(null);
    requestAnimationFrame(() => {
      const rowButton = taskId ? viewRef.current?.querySelector<HTMLElement>(`[data-schedule-task="${CSS.escape(taskId)}"] button.schedule-task-summary`) : null;
      (rowButton ?? viewRef.current?.querySelector<HTMLElement>(".schedule-list button.schedule-task-summary, .schedule-filter [role='radio'][aria-checked='true'], .schedule-list button"))?.focus?.({ preventScroll: true });
    });
  }, []);
  /** Runs the failed run's task once more; completion navigation and errors stay scoped to this visit (P2-07). */
  const runAgain = async (run: InboxItem) => {
    const originVisit = readerVisitRef.current;
    setRerunState({ visit: originVisit, runId: run.runId, status: "starting", refusal: null });
    try {
      await bridge.scheduledTaskRunNow({ loupist_id: loupist.id, task_id: run.taskId });
      void load(); void loadHistory(run.taskId);
      if (readerVisitRef.current !== originVisit) return;
      setRerunState(null);
      setSelected(null); setFocusTaskId(run.taskId); setFocusExplicit(true);
    } catch (cause) {
      if (readerVisitRef.current !== originVisit) return;
      setRerunState({ visit: originVisit, runId: run.runId, status: "failed", refusal: runNowRefusal(cause) });
    }
  };

  const confirmRow = async (task: ScheduledTaskListItem, item: AttentionItem) => {
    const pin = task.trigger && !task.replaces ? canApproveTrigger(task.trigger) : null;
    if (task.trigger && !task.replaces && !pin) return;
    setConfirmErrorId(null);
    const request = { loupist_id: loupist.id, task_id: task.id, expected_revision: task.revision };
    try {
      await submitAttention(bridge, item, guard => pin
        ? bridge.scheduledTriggerApprove({ ...request, version: pin.version, sha256: pin.sha256, ...guard })
        : bridge.scheduledTaskConfirm({ ...request, ...guard }));
    } catch {
      setConfirmErrorId(task.id);
    }
  };
  const runRow = (run: ScheduledRun) => {
    const failed = run.status === "failed" || run.status === "interrupted";
    const budgetStop = stoppedForBudget(run.budget?.outcome);
    // A check that found nothing to report posted nothing, so it never waits to be read.
    const quiet = run.quiet && run.status === "succeeded";
    const unread = run.read_at_ms === null && run.status !== "running" && !quiet;
    return <li key={run.run_id}><button type="button" className="briefings-item" data-schedule-run={run.run_id} aria-current={selected?.runId === run.run_id || undefined} data-unread={unread} data-quiet={quiet || undefined} onClick={() => { setSelected(inboxItemOf(run)); setFocusExplicit(true); }}>
      <span className="briefings-item-heading">{unread && <><span className="briefings-unread" aria-hidden="true" /><span className="sr-only">{t("unread")}</span></>}<strong>{formatDate(run.started_at_ms, { month: "short", day: "numeric", year: undefined })}</strong><time>{formatTime(run.started_at_ms)}</time>{quiet ? <span className="schedule-run-quiet">{t("schedule.quiet")}</span> : null}</span>
      <span className="briefings-summary" data-failed={failed && !budgetStop}>{run.status === "running" ? <><Spinner />{t(`preparingBody.${runKind(run.kind)}`)}</> : budgetStop ? t("schedule.learning.stoppedLimit") : failed ? t(`failure.title.${runKind(run.kind)}`) : run.summary}</span>
    </button></li>;
  };
  const rowState = (task: ScheduledTaskListItem) => task.awaiting_confirmation || task.status !== "active" || waiting(task) ? taskStatus(task) : null;
  const taskRow = (task: ScheduledTaskListItem) => {
    if (unreadableTask(task)) return <li key={task.id} className="schedule-task" data-schedule-task={task.id} data-status="unreadable">
      <div className="schedule-task-summary"><strong>{t("schedule.unreadableTask")}</strong><span className="briefings-meta">{task.id}</span></div>
    </li>;
    const title = scheduledTaskTitle(task);
    const next = nextRun(task);
    const state = rowState(task);
    const latestRun = task.latest_run;
    const latestQuiet = Boolean(latestRun?.quiet && latestRun.status === "succeeded");
    const hasUnread = Boolean(latestRun && latestRun.read_at_ms === null && latestRun.status !== "running" && !latestQuiet);
    const outcome = taskRowOutcome(task, learningRunning);
    const current = focusTask?.id === task.id;
    const showState = state && !(outcome && task.status === "active" && !task.awaiting_confirmation && !waiting(task));
    const approvableTrigger = task.trigger && !task.replaces ? canApproveTrigger(task.trigger) : null;
    const waitingItem = taskAttentionFor(attention.items, task);
    const proposal = waitingItem?.kind === "proposal" ? waitingItem : undefined;
    const submitting = proposal && attention.submitting.has(attentionKey(proposal));
    const canQuickConfirm = proposal && (
      (!task.trigger || Boolean(task.replaces))
        ? (task.schedule.kind !== "once" || task.schedule.at_ms > Date.now())
        : approvableTrigger !== null
    );
    return <li key={task.id} className="schedule-task" data-schedule-task={task.id} data-kind={task.kind} data-status={task.awaiting_confirmation ? "awaiting" : task.status} data-hold={task.hold?.reason} data-unread={hasUnread || undefined} data-current={current || undefined}>
      <div className="schedule-task-row">
        <button type="button" className="schedule-task-summary" aria-current={current || undefined} onClick={() => openTask(task)}>
          <span className="schedule-task-heading">{hasUnread && <span className="briefings-unread" aria-hidden="true" />}<strong title={title}>{title}</strong>{hasUnread && <span className="sr-only">{t("unread")}</span>}{showState ? <span className="schedule-status-pill schedule-task-status" data-tone={taskStatusTone(task)}>{state}</span> : null}</span>
          <span className="briefings-meta">{cadence(task)}{next ? ` · ${next}` : ""}</span>
          {outcome ? <span className="briefings-summary" data-learning-outcome={task.kind === "learning" || undefined} data-task-outcome data-failed={outcome.failed || undefined}>{outcome.text}</span> : null}
        </button>
        {proposal ? <div className="schedule-task-quick">
          {canQuickConfirm
            ? <Button type="button" size="sm" data-schedule-inline-confirm disabled={submitting || Boolean(attention.error) || isAttentionUnavailable(attention.snapshot, proposal)} onClick={() => void confirmRow(task, proposal)}>{submitting ? <Spinner aria-hidden="true" role={undefined} /> : null}{t("schedule.turnOn")}</Button>
            : <Button type="button" size="sm" variant="outline" data-schedule-inline-review onClick={() => openTask(task)}>{t("schedule.review")}</Button>}
        </div> : <ChevronRightIcon className="schedule-task-chevron" aria-hidden="true" />}
      </div>
      {confirmErrorId === task.id ? <p role="alert" className="inline-error schedule-task-error">{t("schedule.statusFailed")}</p> : null}
      {task.subjects?.length ? <SubjectChips subjects={task.subjects} names={assetNames} onOpenAsset={go ? (assetId, name) => go({ kind: "asset", target: { loupistId: loupist.id, assetId, name } }) : undefined} /> : null}
    </li>;
  };
  const sectionNames = { checks: t("schedule.checks"), research: t("schedule.kind.custom"), learning: t("schedule.kind.learning") };
  const sectionRows = SCHEDULE_SECTIONS.flatMap(section => {
    const items = rows.filter(task => scheduleSection(task) === section);
    return items.length ? [
      <li key={`${section}-heading`} className="schedule-section-label" data-schedule-section={section}>
        <h3><span className="schedule-section-name">{sectionNames[section]}</span><span className="schedule-section-count" aria-hidden="true">{formatNumber(items.length)}</span></h3>
      </li>,
      ...items.map(taskRow),
    ] : [];
  });
  const activeCount = ordered.filter(task => taskListed(task, "active")).length;
  const introductory = !ordered.length && !readerOpen;
  const listShown = !introductory && rows.length > 0;
  const listCovered = isNarrow && readerOpen;
  const skipped = skippedToolNames(selected?.skippedTools ?? []);
  const skippedSavedKeys = skippedSavedKeyLabel(skipped.savedKeys);

  return <section ref={viewRef} className="briefings-view schedule-view" aria-label={t("schedule.title")} onKeyDown={event => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.closest('[role="dialog"], [role="listbox"], [role="menu"], [data-slot="select-content"], form, input, textarea, select')) return;
    if (selected) { event.preventDefault(); closeRun(selected.runId); }
    else if (focusTask) { event.preventDefault(); closeTask(focusTask.id); }
  }}>
    {error && <p role="alert" className="briefings-error">{t("loadError")} <Button variant="ghost" onClick={() => void load()}>{t("retry")}</Button></p>}
    {loading ? <div className="briefings-layout"><div className="schedule-list"><p className="schedule-loading" role="status"><Spinner aria-hidden="true" role={undefined} />{t("loading")}</p></div></div> : <div className="briefings-layout" data-narrow={isNarrow || undefined} data-run-open={Boolean(selected) || undefined} data-intro={introductory || undefined} data-reader-open={readerOpen || undefined} data-empty={(!listShown && !selected) || undefined}>
      <div className="schedule-list" inert={listCovered || undefined} aria-hidden={listCovered || undefined}>
        {ordered.length ? <header className="schedule-list-header">
          <div className="schedule-list-toolbar">
            <SegmentedControl className="schedule-filter" value={filter} onValueChange={value => setFilter(value as typeof filter)} aria-label={t("schedule.filterLabel")} data-schedule-filter={filter}>
              <SegmentedControlItem value="active">
                <span>{t("schedule.filterActive")}</span>
                <span className="schedule-filter-count" aria-hidden="true">{formatNumber(activeCount)}</span>
              </SegmentedControlItem>
              <SegmentedControlItem value="all">
                <span>{t("schedule.filterAll")}</span>
                <span className="schedule-filter-count" aria-hidden="true">{formatNumber(ordered.length)}</span>
              </SegmentedControlItem>
            </SegmentedControl>
            {onAskHome ? <Button type="button" variant="outline" size="sm" className="schedule-new-btn" data-schedule-new onClick={() => onAskHome("")}>
              <PlusIcon aria-hidden="true" /><span>{t("schedule.newSchedule")}</span>
            </Button> : null}
          </div>
          {(sharedZone || allowance) ? <div className="schedule-list-meta">
            {sharedZone ? <p className="briefings-meta">{friendlyTimeZone(sharedZone, i18n.language)}</p> : null}
            {allowance ? <p className="briefings-meta schedule-allowance" data-tone={allowance.tone} role="status">{allowance.text}</p> : null}
          </div> : null}
        </header> : null}
        {running.length ? <section aria-label={t("schedule.running")}>
          <h2 className="schedule-section-label">{t("schedule.running")}</h2>
          <ul className="schedule-running">{running.map(task => <li key={task.id}>
            <Spinner /><span className="schedule-running-title">{scheduledTaskTitle(task)}</span>
            <time>{formatTime(task.latest_run!.started_at_ms)}</time>
            <Button variant="ghost" size="sm" onClick={() => { setFocusTaskId(task.id); setSelected(inboxItemOf(task.latest_run!)); setFocusExplicit(true); }}>{t("schedule.open")}</Button>
          </li>)}</ul>
        </section> : null}
        {isMacPlatform() && <LoginItemHint bridge={bridge} active={tasks.some(task => task.status === "active")} />}
        <section aria-label={t("schedule.tasks")}>
          {listShown ? <h2 className="sr-only">{t("schedule.tasks")}</h2> : null}
          {introductory ? <div className="schedule-empty">
            <h2>{t("schedule.emptyTitle")}</h2>
            <div className="schedule-options">
              <div className="start-option-card schedule-option">
                <h3>{t("schedule.morningStarter.title")}</h3>
                <p>{t("schedule.morningStarter.description")}</p>
                <Button type="button" variant="outline" data-schedule-morning-starter disabled={starterState === "adding"} onClick={() => {
                  setStarterState("adding");
                  void bridge.scheduledTaskFromPreset({ loupistId: loupist.id, preset: "morning-summary" })
                    .then(async () => { await load(); setStarterState(null); }, () => setStarterState("failed"));
                }}>{starterState === "adding" ? <Spinner aria-hidden="true" role={undefined} /> : null}{t("schedule.morningStarter.add")}</Button>
                {starterState === "failed" && <p role="alert" className="inline-error">{t("schedule.statusFailed")}</p>}
              </div>
              <div className="start-option-card schedule-option">
                <h3>{t("schedule.ownTask")}</h3>
                <p>{t("schedule.ownDescription", { example: t("schedule.ownExample") })}</p>
                <Button type="button" variant="outline" data-schedule-ask-starter disabled={!onAskHome} onClick={() => onAskHome?.(t("schedule.ownExample"))}>{t("schedule.askBot")}</Button>
              </div>
            </div>
          </div>
            : <>{!rows.length && hiddenByFilter ? <div className="briefings-empty"><h3>{t("schedule.noActiveTitle")}</h3>
              <Button type="button" variant="outline" onClick={() => setFilter("all")}>{t("schedule.showAll")}</Button></div> : null}
            {rows.length > 0 ? <ul className="schedule-tasks">{sectionRows}</ul> : null}
          </>}
        </section>
      </div>
      <div className="briefings-reader-scroll" onFocus={revealFocused}>{selected ? <article className="briefings-reader" data-read={selected.readAtMs !== null} ref={readerRef}><Button variant="ghost" className="briefings-back" data-print="omit" onClick={() => closeRun(selected.runId)}>{t("schedule.backTo", { title: focusTask ? scheduledTaskTitle(focusTask) : t("schedule.title") })}</Button><header><h2 ref={detailHeadingRef} tabIndex={-1}>{selectedTitle}</h2><p className="briefings-meta">{formatDate(selected.startedAtMs)} · {formatTime(selected.startedAtMs)} · {loupist.name}</p></header>
        {selected.kind === "learning" ? <LearningRunNote bridge={bridge} loupistId={loupist.id} run={selected} /> : null}
        {selected.briefingContext?.changed ? <BriefingSections bridge={bridge} loupistId={loupist.id} context={selected.briefingContext} nextRun={selectedTask ? nextRun(selectedTask) : null} skipped={skipped.ordinary} skippedSavedKeys={skippedSavedKeys}
          onOpenMap={onOpenMap} onOpenCheck={(journalId, title) => void open(selected, { kind: "memory", location: { loupistId: loupist.id, surface: "note", objectId: journalId, selection: { kind: "journal", journalId } }, title })} /> : null}
        {readerLoading ? <p className="schedule-loading" role="status"><Spinner aria-hidden="true" role={undefined} />{t("loading")}</p> : readerError ? <div role="alert" className="briefings-failure"><h3>{t(`failure.title.${runKind(selected.kind)}`)}</h3>{failureReason(failure) ? <p>{failureReason(failure)}</p> : null}{failure === "auth" && onOpenModelSettings ? <Button variant="link" onClick={onOpenModelSettings}>{t("failure.models")}</Button> : null}<Disclosure className="briefings-failure-details" title={t("failure.details")}><pre>{readerError}</pre></Disclosure>
          {runFailed ? <Button data-briefing-run-again disabled={rerun === "starting" || taskRunning} onClick={() => void runAgain(selected)}>{rerun === "starting" || taskRunning ? <Spinner /> : null}{taskRunning ? t("schedule.runningNow") : t("schedule.runNow")}</Button>
            : <Button onClick={() => setReaderRevision(value => value + 1)}>{t("retry")}</Button>}
          {rerun === "failed" ? <p className="inline-error" role="alert">{runRefusal ?? t("schedule.runNowFailed")}</p> : null}
          </div> : message ? <ChatMapProvider bridge={bridge} loupistId={loupist.id} chatId={selected.threadId ?? ""} messages={[message]} onOpen={() => onOpenMap ? onOpenMap() : continueInChat(selected)}><RunLinks run={selected} open={open}><ChatExecutionProvider value={executionScope}><ChatMessageCard showIdentity={false} scheduleRun={selected.kind === "learning"} message={message} loupistId={loupist.id} chatId={selected.threadId ?? undefined} loupistName={loupist.name} workspacePath={loupist.workspace_path} onReadAttachment={async (messageId, attachmentId) => (await bridge.chatAttachmentRead(loupist.id, selected.threadId!, messageId, attachmentId)).data_url} /></ChatExecutionProvider></RunLinks></ChatMapProvider> : <>
          <p>{selected.status === "running" ? t(`preparingBody.${runKind(selected.kind)}`) : selected.summary}</p>
          <MemorySaveWarning reason={selected.memorySaveSkip} items={selected.discardedMemoryItems} />
        </>}
        {!selected.briefingContext?.changed && skippedSavedKeys ? <p className="briefings-meta">{skippedSavedKeys}</p> : null}
        {(selected.briefingContext || skipped.ordinary.length > 0) && <Disclosure title={t("checked")}>
          {selected.briefingContext && <><p>{t("companies", { symbols: selected.briefingContext.symbols.join(", ") || t("noCompanies") })}</p><p>{t("principles", { count: selected.briefingContext.principlesChecked })}</p><p>{t("facts", { count: selected.briefingContext.newFacts })}</p></>}
          {skipped.ordinary.length > 0 && <p>{t("skipped", { names: skipped.ordinary.join(", ") })}</p>}
        </Disclosure>}
        <div className="briefings-actions" data-print="omit">
          {sessionGone ? <p className="briefings-meta" role="status">{t("schedule.sessionRemoved")}</p>
            : selected.threadId && !readerLoading && <Button variant="ghost" className="briefings-continue" onClick={() => continueInChat(selected)}>{t(continuedSession === selected.threadId ? "schedule.openSession" : "continue")}</Button>}
          {message && !readerLoading && !readerError ? <Button variant="ghost" data-briefing-print onClick={() => {
            const reader = readerRef.current;
            if (!reader) return;
            setPrintFailed(false);
            void printReader(reader, `${selectedTitle} · ${formatDate(selected.startedAtMs)}`).catch(() => setPrintFailed(true));
          }}><PrinterIcon aria-hidden="true" />{t("print")}</Button> : null}
          {printFailed ? <span className="briefings-print-error" role="alert">{t("printFailed")}</span> : null}
        </div>
      </article> : focusTask ? (() => {
        const title = scheduledTaskTitle(focusTask);
        const statusText = taskStatus(focusTask);
        const statusTone = taskStatusTone(focusTask);
        const rawKindLabel = t(taskKindKey(focusTask));
        const kindLabel = rawKindLabel === title ? null : rawKindLabel;
        const cadenceText = cadence(focusTask);
        const nextRunText = nextRun(focusTask);
        const modelRows = scheduledModelRows(focusTask);
        const hasLiveTrigger = Boolean(focusTask.trigger && !focusTask.replaces);
        const runningNow = focusTask.latest_run?.status === "running";
        const holdMessage = focusTask.kind !== "learning" ? holdSentence(focusTask.hold?.reason) : null;
        const emptyWatch = focusTask.last_error === "nothing_left_to_watch";
        const hasLastFailure = Boolean(focusTask.latest_run && ["failed", "interrupted"].includes(focusTask.latest_run.status) && !stoppedForBudget(focusTask.latest_run.budget?.outcome));
        const statusBanner = (holdMessage || emptyWatch || hasLastFailure) ? <>
          {holdMessage ? <p className="briefings-meta schedule-status-banner" data-hold={focusTask.hold?.reason}>{holdMessage}</p> : null}
          {emptyWatch ? <p className="briefings-meta schedule-status-banner" role="status">{t("schedule.emptyWatch")}</p> : null}
          {hasLastFailure ? <p className="inline-error schedule-task-error schedule-status-banner" role="status">{lastFailure(focusTask)}{briefingFailure(focusTask.latest_run!.error ?? focusTask.last_error) === "auth" && onOpenModelSettings ? <> <Button variant="link" onClick={onOpenModelSettings}>{t("failure.models")}</Button></> : null}</p> : null}
        </> : null;

        const handleChanged = () => { void load(); void loadHistory(focusTask.id); };
        const handleDeleted = () => {
          const remaining = rows.find(item => item.id !== focusTask.id);
          setFocusTaskId(null);
          closeTask(remaining?.id ?? null);
          void load();
        };

        const historySections = <>
          {focusTask.trigger ? (
            <section className="schedule-detail-card schedule-history-card" aria-label={t("schedule.checkHistory")}>
              <div className="schedule-card-header">
                <h3 className="schedule-card-title">{t("schedule.checkHistory")}</h3>
              </div>
              {evaluations?.length ? <ol className="schedule-history" aria-label={t("schedule.checkHistory")}>
                {evaluations.slice(0, HISTORY_ROWS).map((evaluation, index) => <li key={`${evaluation.at_ms}:${index}`} className="schedule-evaluation" data-trigger-last={index === 0 || undefined}>
                  <span className="briefings-item-heading">
                    <strong>{t(`schedule.checkOutcome.${evaluation.outcome}`)}</strong>
                    <time dateTime={new Date(evaluation.at_ms).toISOString()}>{formatDate(evaluation.at_ms)} · {formatTime(evaluation.at_ms)}</time>
                  </span>
                  {(() => {
                    const readingText = (evaluation.error_code || evaluation.outcome === "error" ? localizeTriggerError(evaluation.error, evaluation.error_code) : "") || localizeTriggerReading(evaluation.reading, evaluation.evidence);
                    return readingText ? <span className="briefings-summary">{readingText}</span> : null;
                  })()}
                </li>)}
              </ol> : evaluations ? <p className="briefings-meta schedule-empty-note">{t("schedule.noChecks")}</p>
                : !error && <p role="status" className="briefings-meta schedule-empty-note">{t("loading")}</p>}
            </section>
          ) : null}
          {(!focusTask.trigger || runsNewestFirst(history[focusTask.id] ?? []).length > 0) ? (
            <section className="schedule-detail-card schedule-history-card" aria-label={t("schedule.runs")}>
              <div className="schedule-card-header">
                <h3 className="schedule-card-title">{t("schedule.runs")}</h3>
              </div>
              {runsNewestFirst(history[focusTask.id] ?? []).length
                ? <ol className="schedule-history" aria-label={t("schedule.history", { title })}>{runsNewestFirst(history[focusTask.id] ?? []).slice(0, HISTORY_ROWS).map(runRow)}</ol>
                : <p className="briefings-meta schedule-empty-note">{t("schedule.noRuns")}</p>}
            </section>
          ) : null}
        </>;

        if (hasLiveTrigger) {
          const displayed = focusTask.trigger!.pending ?? focusTask.trigger!.script;
          const checkKey = JSON.stringify([loupist.id, focusTask.id, focusTask.revision, displayed.version, displayed.sha256]);
          return (
            <ScheduleCheckDetail
              key={checkKey}
              bridge={bridge}
              focusTask={focusTask}
              title={title}
              running={runningNow}
              isNarrow={isNarrow}
              closeTask={closeTask}
              detailHeadingRef={detailHeadingRef}
              statusLabel={statusText}
              statusTone={statusTone}
              kindLabel={kindLabel}
              cadenceText={cadenceText}
              nextRunText={nextRunText}
              statusBanner={statusBanner}
              modelRows={modelRows}
              onAskHome={onAskHome}
              onChanged={handleChanged}
              onDeleted={handleDeleted}
            >
              {historySections}
            </ScheduleCheckDetail>
          );
        }

        // A prompt that only repeats the title says nothing new; any other prompt is labelled as the request.
        const customPrompt = (focusTask.kind === "custom" || focusTask.kind === "briefing") && focusTask.prompt?.trim() && ![focusTask.title.trim(), title.trim()].includes(focusTask.prompt.trim())
          ? <div className="schedule-task-prompt-section"><h3 className="schedule-card-subtitle">{t("schedule.prompt")}</h3><p className="schedule-task-prompt">{focusTask.prompt}</p></div> : null;

        const learningSummary = focusTask.kind === "learning" ? (
          <section className="schedule-detail-card schedule-summary-card" aria-label={t("schedule.summarySection")}>
            <div className="schedule-card-header">
              <h3 className="schedule-card-title">{t("schedule.summarySection")}</h3>
              <LearningProgramActions key={focusTask.id} bridge={bridge} task={focusTask} names={assetNames} onChanged={handleChanged} />
            </div>
            <LearningProgram task={focusTask} when={cadenceText} names={assetNames} onOpenAsset={go ? (assetId, name) => go({ kind: "asset", target: { loupistId: loupist.id, assetId, name } }) : undefined} anotherRunning={learningRunning} />
          </section>
        ) : null;

        const subtitleParts = [kindLabel, cadenceText, nextRunText].filter(Boolean);

        return <article className="briefings-reader schedule-task-detail" aria-label={title}>
          {isNarrow ? <Button variant="ghost" className="briefings-back" onClick={() => closeTask(focusTask.id)}>{t("schedule.back")}</Button> : null}
          <header className="schedule-detail-header">
            <div className="schedule-detail-heading">
              <h2 ref={detailHeadingRef} tabIndex={-1}>{title}</h2>
              <p className="briefings-meta schedule-detail-subtitle">
                <span className="schedule-status-pill" data-tone={statusTone}>{statusText}</span>
                {subtitleParts.length ? <>
                  <span className="schedule-subtitle-sep" aria-hidden="true">· </span>
                  <span>{subtitleParts.join(" · ")}</span>
                </> : null}
              </p>
            </div>
          </header>
          <ScheduleTaskControls
            key={focusTask.id}
            bridge={bridge}
            task={focusTask}
            title={title}
            running={runningNow}
            onAskHome={onAskHome}
            modelRows={modelRows}
            summarySection={learningSummary}
            prompt={customPrompt}
            statusBanner={statusBanner}
            onChanged={handleChanged}
            onDeleted={handleDeleted}
          />
          {historySections}
        </article>;
      })() : !introductory ? <div className="schedule-empty-reader"><p>{t("schedule.selectPrompt")}</p></div> : null}</div>
    </div>}
  </section>;
}

/** Sections the host computed when the briefing ran; the narrative follows unparsed. */
function BriefingSections({ bridge, loupistId, context, nextRun, skipped, skippedSavedKeys, onOpenMap, onOpenCheck }: {
  bridge: LoupistBridge; loupistId: string; context: BriefingContext; nextRun: string | null; skipped: string[]; skippedSavedKeys: string | null;
  onOpenMap?: (disputedEntityIds?: string[]) => void; onOpenCheck: (journalId: string, title: string) => void;
}) {
  const { t, i18n } = useTranslation("briefings");
  const { t: tKnowledge } = useTranslation("knowledge");
  // Stored summaries are English; rows speak the interface language through the Map's names and relations.
  const [map, setMap] = useState<KnowledgeMap | null>(null);
  // A followed asset the briefing names by its ticker reads as its saved name; the list is read again on `assets-changed`.
  const [names, setNames] = useState<Record<string, string>>({});
  const [followedRevision, setFollowedRevision] = useState(0);
  useEffect(() => bridge.onAssetsChanged?.(() => setFollowedRevision(value => value + 1)), [bridge]);
  useEffect(() => {
    let live = true;
    void readKnowledgeMap(bridge, loupistId).then(next => { if (live) setMap(next); }).catch(() => {});
    void Promise.resolve().then(() => bridge.assetsList({ loupistId })).then(rows => {
      if (live) setNames(Object.fromEntries(rows.flatMap(row => row.reference?.ticker?.trim() ? [[row.reference.ticker.trim(), row.name]] : [])));
    }).catch(() => {});
    return () => { live = false; };
  }, [bridge, loupistId, followedRevision]);
  const rowText = (row: NonNullable<BriefingContext["changed"]>["rows"][number]) => {
    if (row.kind === "source_retained" || !row.subjectId) return row.summary;
    const event: GrowthEvent = { eventId: `${row.kind}:${row.subjectId}`, loupistId, atMs: 0, kind: row.kind as GrowthEvent["kind"], subjectId: row.subjectId, recordId: null, originChatId: null, originMessageId: null, actor: "loupist", summary: row.summary, beforeSummary: null, afterSummary: null };
    const link = whatsNewRows([event], map, i18n.language)[0]?.link;
    return link ? whatsNewLinkText(link, tKnowledge) : row.summary;
  };
  const changed = context.changed!;
  const quiet = !changed.names && !changed.relations && !changed.conflicts;
  const ahead = context.ahead ?? [];
  return <div className="briefing-sections">
    <section aria-labelledby="briefing-changed"><h3 id="briefing-changed" className="schedule-section-label">{t("sections.changed")}</h3>
      {quiet ? <p>{t("changed.none")}</p> : <>
        <p className="gg-num">{t("changed.totals", {
          names: t("changed.names", { count: changed.names, formattedCount: formatNumber(changed.names) }),
          relations: t("changed.relations", { count: changed.relations, formattedCount: formatNumber(changed.relations) }),
          conflicts: t("changed.conflicts", { count: changed.conflicts, formattedCount: formatNumber(changed.conflicts) }),
        })}</p>
        {changed.rows.length ? <ul className="briefing-changes">{changed.rows.map((row, index) => <li key={`${row.kind}:${row.subjectId ?? index}`}>
          <span>{rowText(row)}</span> <small>{t(row.kind === "claim_disputed" ? "changed.conflict" : row.kind === "source_retained" ? "changed.source" : "changed.new")}</small>
          {row.kind === "claim_disputed" && context.disputedEntityIds.length && onOpenMap ? <> <Button variant="link" className="briefing-row-link" onClick={() => onOpenMap(context.disputedEntityIds)}>{t("changed.seeOnMap")}</Button></> : null}
        </li>)}</ul> : null}
        {changed.conflicts && context.disputedEntityIds.length && onOpenMap ? <Button variant="link" className="briefings-conflicts" data-briefings-conflicts onClick={() => onOpenMap(context.disputedEntityIds)}>{t("conflictingEvidence", { count: context.disputedEntityIds.length })}</Button> : null}
      </>}
    </section>
    {context.symbols.length ? <section aria-labelledby="briefing-companies"><h3 id="briefing-companies" className="schedule-section-label">{t("sections.companies")}</h3>
      <p>{context.symbols.map(symbol => names[symbol.split(":")[0]!] ?? symbol).join(" · ")}</p>
    </section> : null}
    {ahead.length || nextRun || skipped.length || skippedSavedKeys ? <section aria-labelledby="briefing-ahead"><h3 id="briefing-ahead" className="schedule-section-label">{t("sections.ahead")}</h3>
      <ul className="briefing-ahead">
        {ahead.map(check => <li key={check.journalId}><Button variant="link" onClick={() => onOpenCheck(check.journalId, check.title)}>{check.byDate ? t("ahead.checkDue", { date: formatDate(Date.parse(`${check.byDate}T00:00:00`), { month: "short", day: "numeric", year: undefined }), title: check.title }) : check.title}</Button></li>)}
        {nextRun ? <li>{nextRun}</li> : null}
        {skipped.length ? <li>{t("ahead.skipped", { names: skipped.join(", ") })}</li> : null}
        {skippedSavedKeys ? <li>{skippedSavedKeys}</li> : null}
      </ul>
    </section> : null}
    {context.backgroundRuns?.length ? <section aria-labelledby="briefing-background"><h3 id="briefing-background" className="schedule-section-label">{t("sections.background")}</h3>
      <ul className="briefing-ahead">{context.backgroundRuns.map(run => <li key={run.runId}>{run.task}</li>)}</ul>
    </section> : null}
  </div>;
}

function SubjectChips({ subjects, names, onOpenAsset, limit = 3 }: {
  subjects?: ScheduledTask["subjects"];
  names: ReadonlyMap<string, string>;
  onOpenAsset?: (assetId: string, name: string) => void;
  limit?: number;
}) {
  const { t } = useTranslation("briefings");
  const { shown, extra } = subjectChipModel(subjects, names, limit);
  if (!shown.length) return null;
  return <ul className="schedule-subject-chips">
    {shown.map(chip => <li key={chip.key}>{chip.assetId && onOpenAsset
      ? <button type="button" className="schedule-subject-chip" onClick={() => onOpenAsset(chip.assetId!, chip.label)}>{chip.label}</button>
      : <span className="schedule-subject-chip">{chip.label}</span>}</li>)}
    {extra > 0 ? <li className="schedule-subject-chip" data-subject-more>{t("schedule.learning.moreSubjects", { formattedCount: formatNumber(extra) })}</li> : null}
  </ul>;
}

function LearningProgram({ task, when, names, onOpenAsset, anotherRunning }: {
  task: ScheduledTaskListItem;
  when: string;
  names: ReadonlyMap<string, string>;
  onOpenAsset?: (assetId: string, name: string) => void;
  anotherRunning: boolean;
}) {
  const { t } = useTranslation("briefings");
  const [expanded, setExpanded] = useState(false);
  const brief = task.prompt?.trim() ?? "";
  const long = brief.split("\n").length > 6 || brief.length > 420;
  const outcome = learningRowOutcome(task, anotherRunning);
  const depth = task.program ? learningDepthText(task.program.depth) : null;
  const sources = task.program ? learningScopeText(task.program.scope) : null;
  const keeps = task.program ? learningKeepsText(task.program.keeps) : null;
  const budget = learningBudgetText(task.budget);
  const preset = learningPresetText(task.program?.preset);
  const fields: Array<[string, string]> = [
    ...(preset ? [[t("schedule.learning.preset.label"), preset] as [string, string]] : []),
    [t("schedule.learning.when"), when],
    ...(depth ? [[t("schedule.learning.depthLabel"), depth] as [string, string]] : []),
    ...(sources ? [[t("schedule.learning.sources"), sources] as [string, string]] : []),
    ...(keeps ? [[t("schedule.learning.keeps"), keeps] as [string, string]] : []),
    [t("schedule.learning.reports"), learningReportText(task.report)],
    [t("schedule.learning.delivers"), learningDeliveryText(task.delivery?.to)],
    ...(budget ? [[t("schedule.learning.budgetLabel"), budget] as [string, string]] : []),
  ];
  return <div className="schedule-learning-program">
    {outcome ? <p className="briefings-meta" data-learning-outcome>{outcome}</p> : null}
    {brief ? <section aria-label={t("schedule.learning.what")}>
      <h3 className="schedule-section-label">{t("schedule.learning.what")}</h3>
      <p className="schedule-learn-brief" data-expanded={expanded || undefined}>{brief}</p>
      {long && !expanded ? <Button variant="link" size="sm" onClick={() => setExpanded(true)}>{t("schedule.showAll")}</Button> : null}
    </section> : null}
    {task.subjects?.length ? <section aria-label={t("schedule.learning.about")}>
      <h3 className="schedule-section-label">{t("schedule.learning.about")}</h3>
      <SubjectChips subjects={task.subjects} names={names} onOpenAsset={onOpenAsset} limit={task.subjects.length} />
    </section> : null}
    <dl className="schedule-learning-fields">{fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
  </div>;
}

const LEARNED_CHIP_LIMIT = 8;

function LearningRunNote({ bridge, loupistId, run }: { bridge: LoupistBridge; loupistId: string; run: ReadableRun }) {
  const { t } = useTranslation("briefings");
  const [retry, setRetry] = useState(0);
  const [undo, setUndo] = useState(run.undo ?? null);
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState(false);
  const [showAllLearned, setShowAllLearned] = useState(false);
  const [digest, setDigest] = useState<LearnedDigest[] | "loading" | "error">(run.messageId ? "loading" : []);
  useEffect(() => { setUndo(run.undo ?? null); }, [run.undo]);
  useEffect(() => {
    if (!run.messageId) { setDigest([]); return; }
    let live = true;
    setDigest("loading");
    void bridge.memoryLearned({ loupistId, messageIds: [run.messageId] }).then(
      rows => { if (live) setDigest(rows); },
      () => { if (live) setDigest("error"); },
    );
    return () => { live = false; };
  }, [bridge, loupistId, run.messageId, retry]);
  const usage = runUsageText(run);
  const undoRun = async () => {
    if (!run.messageId || undoing) return;
    setUndoing(true); setUndoError(false);
    try {
      const result = await bridge.memoryMessageUndo({ loupistId, messageId: run.messageId });
      setUndo(current => result.undone === 0 && result.kept === 0 && current ? current : result);
      setRetry(value => value + 1);
    } catch { setUndoError(true); }
    finally { setUndoing(false); }
  };
  const pages = Array.isArray(digest) ? digest.find(item => item.messageId === run.messageId)?.pages ?? [] : [];
  const things = learnedThingCount(pages);
  const titled = pages.filter((page) => page.title.trim());
  const shown = showAllLearned ? titled : titled.slice(0, LEARNED_CHIP_LIMIT);
  const extra = titled.length - shown.length;
  const learnedLabel = things > 0 ? t("schedule.learning.learned", { count: things, formattedCount: formatNumber(things) }) : "";
  const showBar = Boolean(usage || undo || run.messageId);
  return <div className="schedule-learning-run">
    {showBar ? <div className="schedule-run-bar">
      {usage ? <p className="briefings-meta" data-learning-usage>{usage}</p> : null}
      {undo ? <p role="status" data-learning-undo>{runUndoText(undo.kept)}</p> : run.messageId ? <div className="briefings-actions">
        <Button variant="outline" size="sm" disabled={undoing} onClick={() => void undoRun()}>{undoing ? <Spinner /> : null}{t("schedule.learning.undo")}</Button>
        {undoError ? <span role="alert">{t("loadError")} <Button variant="ghost" size="sm" onClick={() => void undoRun()}>{t("retry")}</Button></span> : null}
      </div> : null}
    </div> : null}
    {digest === "loading" ? <p role="status">{t("loading")}</p> : null}
    {digest === "error" ? <p role="alert">{t("loadError")} <Button variant="ghost" size="sm" onClick={() => setRetry(value => value + 1)}>{t("retry")}</Button></p> : null}
    {things > 0 ? <section className="schedule-learned-card" aria-label={learnedLabel}>
      <p className="schedule-learned-count">{learnedLabel}</p>
      {shown.length ? <ul className="schedule-learned">{shown.map((page, index) => {
        const outcome = learnedOutcomeText(page.outcomes);
        return <li key={`${page.recordId}:${index}`} className="schedule-subject-chip"><span>{page.title}</span>{outcome ? <span className="briefings-meta">· {outcome}</span> : null}</li>;
      })}
      {extra > 0 ? <li><button type="button" className="schedule-subject-chip schedule-learned-more" onClick={() => setShowAllLearned(true)}>{t("schedule.learning.moreSubjects", { formattedCount: formatNumber(extra) })}</button></li> : null}
      </ul> : null}
    </section> : null}
  </div>;
}

function ScheduleCheckDetail({
  bridge,
  focusTask,
  title,
  running,
  isNarrow,
  closeTask,
  detailHeadingRef,
  statusLabel,
  statusTone,
  kindLabel,
  cadenceText,
  nextRunText,
  statusBanner,
  modelRows,
  onAskHome,
  onChanged,
  onDeleted,
  children,
}: {
  bridge: LoupistBridge;
  focusTask: ScheduledTaskListItem;
  title: string;
  running: boolean;
  isNarrow: boolean;
  closeTask: (taskId?: string | null) => void;
  detailHeadingRef: RefObject<HTMLHeadingElement | null>;
  statusLabel: string;
  statusTone: "warning" | "active" | "neutral";
  kindLabel: string | null;
  cadenceText: string;
  nextRunText: string | null;
  statusBanner: ReactNode;
  modelRows: ScheduledModelRow[];
  onAskHome?: (text: string) => void;
  onChanged: () => void;
  onDeleted: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation("briefings");
  const visit = useCurrentVisit(focusTask.loupist_id)?.id;
  const triggerReview = useTriggerReview({
    trigger: focusTask.trigger!,
    bridge,
    loupistId: focusTask.loupist_id,
    taskId: focusTask.id,
    revision: focusTask.revision,
    schedule: focusTask.schedule,
    preset: focusTask.preset,
    onChanged,
    visit,
  });
  const summarySection = (
    <section className="schedule-detail-card schedule-summary-card" aria-label={t("schedule.summarySection")}>
      <div className="schedule-card-header">
        <h3 className="schedule-card-title">{t("schedule.summarySection")}</h3>
      </div>
      <TriggerSummaryContent review={triggerReview} prompt={focusTask.prompt} showDailyLimit={false} compactCodeHeader />
    </section>
  );
  const subtitleParts = [kindLabel, cadenceText, nextRunText, triggerReview.runLimit].filter(Boolean);

  return <article className="briefings-reader schedule-task-detail" aria-label={title}>
    {isNarrow ? <Button variant="ghost" className="briefings-back" onClick={() => closeTask(focusTask.id)}>{t("schedule.back")}</Button> : null}
    <div className="trigger-review schedule-trigger-detail" data-trigger-state={triggerReview.state} data-attention-key={triggerReview.key} tabIndex={-1}>
      <header className="schedule-detail-header">
        <div className="schedule-detail-heading">
          <h2 ref={detailHeadingRef} tabIndex={-1}>{title}</h2>
          <p className="briefings-meta schedule-detail-subtitle">
            <span className="schedule-status-pill" data-tone={statusTone}>{statusLabel}</span>
            {subtitleParts.length ? <>
              <span className="schedule-subtitle-sep" aria-hidden="true">· </span>
              <span>{subtitleParts.join(" · ")}</span>
            </> : null}
          </p>
        </div>
      </header>
      <ScheduleTaskControls
        bridge={bridge}
        task={focusTask}
        title={title}
        running={running}
        onAskHome={onAskHome}
        triggerReview={triggerReview}
        modelRows={modelRows}
        summarySection={summarySection}
        statusBanner={statusBanner}
        onChanged={onChanged}
        onDeleted={onDeleted}
      />
    </div>
    {children}
  </article>;
}
