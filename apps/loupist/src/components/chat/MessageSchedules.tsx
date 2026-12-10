import { useCurrentVisit } from "../../app/loupistVisit";
import i18n, { useTranslation } from "@/i18n";
import { useGo } from "../navigation/Open";
import { formatDateTime } from "@/i18n/format";
import { useContext, useState, type ReactNode } from "react";
import { ChevronRightIcon } from "lucide-react";
import type { QuestionReceipt } from "../../contracts/generated";
import type { ScheduleReceipt, ScheduledTaskListItem } from "../../types";
import { cadenceLabel, scheduledTaskTitle, tellsYouKey, unreadableTask } from "../briefings/scheduledPresentation";
import { Button } from "../ui/button";
import { TriggerCard } from "./TriggerCard";
import { ProposalPrompt } from "./ProposalPrompt";
import { LearningProgramCard } from "./LearningProgramCard";
import { BotScheduleTasks } from "./BotScheduleTasks";
import { useChatExecution } from "./ChatExecutionContext";
import { dismissAttentionItem, undoProposalDecline } from "../../app/attentionActions";
import { ResolutionTime } from "./ResolutionTime";
import { useAttentionRecord } from "./attentionRecord";
import { submitAttention, useAttentionState } from "../../app/useAttention";
import { useChatAction } from "./useChatAction";
import { proposalWasReplaced, useScheduledTaskSnapshot } from "./useScheduledTaskSnapshot";
import { forwardedQuestion } from "../../chat/handoffResolution";
import { isLearningHandoffQuestion } from "../../chat/learningHandoff";
import "@/styles/bot-cards.css";

const t = i18n.getFixedT(null, "chat");

type TaskReceipt = Exclude<ScheduleReceipt, { question: string }>;
const statuses = (): Record<TaskReceipt["status"], string> => ({
  active: t("messageSchedules.active"), paused: t("messageSchedules.paused"), completed: t("messageSchedules.completed"),
});

export function MessageSchedules({ receipts, onChangeDraft }: {
  receipts: readonly ScheduleReceipt[];
  onChangeDraft?: (text: string) => void;
}) {
  useTranslation("chat");
  const go = useGo();
  const onOpen = go ? (taskId: string) => go({ kind: "schedule", taskId, ...(taskId.startsWith("bot-handoff-") && { handoffReceipt: true }) }) : undefined;
  const onOpenPost = go ? (postId: string, questionDraft?: { id: string; text: string }) => go({ kind: "bot-post", postId, ...(questionDraft && { questionDraft }) }) : undefined;
  const scope = useChatExecution();
  const { tasks: botTasks, unavailable, refresh } = useContext(BotScheduleTasks);
  const currentTask = (id: string) => botTasks
    ? botTasks.get(id) ?? [...botTasks.values()].find(task => task.confirmed_proposal_id === id) ?? (unavailable ? undefined : null)
    : undefined;
  const historicalTask = (receipt: TaskReceipt) => {
    const task = currentTask(receipt.task_id);
    const current = task ? { ...receipt, task_id: task.id, status: task.status, schedule: task.schedule, next_run_at_ms: task.next_run_at_ms } : receipt;
    const status = task === null ? t("messageSchedules.deleted") : receiptStatus(current);
    const handedOff = scope?.surface === "session" && receipt.action === "created" && receipt.task_id.startsWith("bot-handoff-");
    const next = current.next_run_at_ms && current.status === "active" && task !== null
      ? t("messageSchedules.nextRun", { date: formatDateTime(current.next_run_at_ms) }) : undefined;
    return <ScheduleCard key={receipt.task_id} receipt={current} onOpen={onOpen} status={handedOff ? t("messageSchedules.handedToBot", { status }) : status}
      detail={next} gone={task === null || current.action === "deleted"} />;
  };
  if (!receipts.length) return null;
  return <div className="message-schedules" aria-label={t("messageSchedules.scheduledTasks")}>
    {receipts.map((receipt) => "question" in receipt ? <QuestionReceiptCard
      key={receipt.task_id}
      receipt={receipt}
      botTasks={botTasks}
      onOpenTask={onOpen}
      onOpenPost={onOpenPost}
    /> : scope?.surface === "bot"
      ? <BotTaskCard key={receipt.task_id} receipt={receipt} onChangeDraft={onChangeDraft} onChanged={refresh} task={currentTask(receipt.task_id)} onOpen={onOpen} />
      : receipt.action === "created" && receipt.awaiting_confirmation
      ? receipt.program
        ? <LearningProgramCard key={`${receipt.task_id}:${receipt.revision}`} receipt={receipt} onOpen={onOpen} />
        : <ProposalCard key={`${receipt.task_id}:${receipt.revision}`} receipt={receipt} onOpen={onOpen} />
      : historicalTask(receipt))}
  </div>;
}

/**
 * 4-state owner-scoped HandoffResolution card:
 * - pending: routes directly to Bot home post (`post_id`), never Schedule
 * - proposed / active / paused / completed: routes to current `task_id`
 * - declined / deleted / expired / legacy unknown: settled disposition without perpetual "Answer in Bot" CTA;
 *   never navigates to a deleted `task_id` (only navigates to `task_id` on declined when still in current tasks).
 */
function QuestionReceiptCard({ receipt, botTasks, onOpenTask, onOpenPost }: {
  receipt: QuestionReceipt;
  botTasks?: ReadonlyMap<string, ScheduledTaskListItem>;
  onOpenTask?: (taskId: string) => void;
  onOpenPost?: (postId: string, questionDraft?: { id: string; text: string }) => void;
}) {
  const scope = useChatExecution();
  const { snapshot } = useAttentionState(scope?.bridge);
  const { item, outcome, resolution, settledAt } = forwardedQuestion(snapshot, scope?.loupistId, receipt.task_id, receipt.resolution);
  const title = isLearningHandoffQuestion(receipt) ? t("learningHandoff.title") : receipt.title;
  const postId = resolution?.post_id || receipt.task_id;

  if (outcome === "pending") {
    return <article className="message-schedule" data-handoff-outcome="pending">
      <button type="button" className="message-schedule-open" disabled={!onOpenPost} onClick={() => onOpenPost?.(postId, { id: receipt.task_id, text: item?.title ?? receipt.question })}>
        <strong>{title}</strong><span>{t("messageSchedules.needsTime")}</span><ChevronRightIcon aria-hidden="true" />
      </button>
    </article>;
  }

  if ((outcome === "proposed" || outcome === "active" || outcome === "paused" || outcome === "completed") && resolution?.task_id) {
    const label = outcome === "proposed" ? t("messageSchedules.awaiting") : statuses()[outcome];
    const targetId = resolution.task_id;
    return <article className="message-schedule" data-handoff-outcome={outcome}>
      <button type="button" className="message-schedule-open" disabled={!onOpenTask} onClick={() => onOpenTask?.(targetId)}>
        <strong>{title}</strong><span>{label}</span><ChevronRightIcon aria-hidden="true" />
      </button>
      <ResolutionTime at={settledAt} />
    </article>;
  }

  if (outcome === "declined") {
    const stillPresentTask = resolution?.task_id && botTasks?.has(resolution.task_id) ? resolution.task_id : null;
    return <article className="message-schedule" data-handoff-outcome="declined">
      {stillPresentTask && onOpenTask ? <button type="button" className="message-schedule-open" onClick={() => onOpenTask(stillPresentTask)}>
        <strong>{title}</strong><span>{t("messageSchedules.notTurnedOn")}</span><ChevronRightIcon aria-hidden="true" />
      </button> : onOpenPost ? <button type="button" className="message-schedule-open" onClick={() => onOpenPost(postId)}>
        <strong>{title}</strong><span>{t("messageSchedules.notTurnedOn")}</span><ChevronRightIcon aria-hidden="true" />
      </button> : <div className="message-schedule-open message-schedule-gone">
        <strong>{title}</strong><span>{t("messageSchedules.notTurnedOn")}</span>
      </div>}
      <ResolutionTime at={settledAt} />
    </article>;
  }

  if (outcome === "deleted" || outcome === "expired") {
    const label = outcome === "deleted" ? t("messageSchedules.deleted") : t("messageSchedules.expired");
    return <article className="message-schedule" data-handoff-outcome={outcome}>
      <div className="message-schedule-open message-schedule-gone">
        <strong>{title}</strong><span>{label}</span>
      </div>
      <ResolutionTime at={settledAt} />
    </article>;
  }

  // Legacy unknown outcome: neutral link to the original Bot post (never a perpetual "Answer in Bot" CTA).
  return <article className="message-schedule" data-handoff-outcome="unknown">
    {onOpenPost ? <button type="button" className="message-schedule-open" onClick={() => onOpenPost(postId)}>
      <strong>{title}</strong><span>{t("thread.open")}</span><ChevronRightIcon aria-hidden="true" />
    </button> : <div className="message-schedule-open message-schedule-gone">
      <strong>{title}</strong>
    </div>}
  </article>;
}

function BotTaskCard({ receipt, task, onOpen, onChanged, onChangeDraft }: {
  onChangeDraft?: (text: string) => void;
  onChanged?: () => void; receipt: TaskReceipt; task?: ScheduledTaskListItem | null; onOpen?: (taskId: string) => void;
}) {
  const scope = useChatExecution();
  if (task === null) return <ScheduleCard receipt={receipt} status={t(receipt.awaiting_confirmation ? "messageSchedules.discarded" : "messageSchedules.deleted")} gone />;
  if (!task) return <ScheduleCard receipt={receipt} onOpen={onOpen} showCadence={false} gone={false} />;
  if (unreadableTask(task)) return <ScheduleCard receipt={receipt} status={i18n.t("briefings:schedule.unreadableTask")} showCadence={false} />;
  const current = { ...receipt, task_id: task.id, revision: task.revision, title: scheduledTaskTitle(task), schedule: task.schedule,
    terms: task.terms, delivery: task.delivery, report: task.report, preset: task.preset, trigger: task.trigger ?? receipt.trigger };
  if (task.trigger && receipt.awaiting_confirmation && !task.replaces && scope) {
    return <ProposalCard receipt={receipt} task={task} onOpen={onOpen} onChanged={onChanged} onChangeDraft={onChangeDraft} />;
  }
  if (task.trigger && !task.replaces && scope) {
    return <ScheduleCard receipt={current} onOpen={onOpen} status={task.awaiting_confirmation ? t("messageSchedules.awaiting") : statuses()[task.status]}>
      <TriggerCard trigger={task.trigger} bridge={scope.bridge} loupistId={task.loupist_id} taskId={task.id} revision={task.revision} schedule={task.schedule} prompt={task.prompt} preset={task.preset} onChanged={onChanged} onChangeDraft={onChangeDraft} />
    </ScheduleCard>;
  }
  // Keep learning-program identity across awaiting, active, paused, and completed states so
  // `when_new` / `on_condition` never falls through to generic WatchTerms ("every run").
  if (task.kind === "learning" || task.program || receipt.program) {
    return <LearningProgramCard
      key={`${task.id}:${receipt.revision}:${task.revision}`}
      receipt={{
        ...receipt,
        title: current.title,
        schedule: task.schedule,
        program: task.program ?? receipt.program,
        budget: task.budget ?? receipt.budget,
        subjects: task.subjects ?? receipt.subjects,
        report: task.report ?? receipt.report,
        delivery: task.delivery ?? receipt.delivery,
      }}
      task={task}
      onOpen={onOpen}
      onChanged={onChanged}
      onChangeDraft={onChangeDraft}
    />;
  }
  if (proposalWasReplaced(receipt, task)) {
    return <ScheduleCard receipt={receipt} status={t("messageSchedules.replaced")} gone />;
  }
  if (task.awaiting_confirmation && receipt.awaiting_confirmation) {
    return <ProposalCard receipt={current} task={task} onOpen={onOpen} onChanged={onChanged} onChangeDraft={onChangeDraft} />;
  }
  if (task.terms || task.report || task.preset) {
    return <WatchReceipt receipt={current} task={task} onOpen={onOpen} onChanged={onChanged} onChangeDraft={onChangeDraft} />;
  }
  const next = task.status === "active" && task.next_run_at_ms != null
    ? t("messageSchedules.nextRun", { date: formatDateTime(task.next_run_at_ms) }) : undefined;
  return <ScheduleCard receipt={current} onOpen={onOpen} status={statuses()[task.status]} detail={next} gone={false} />;
}

function WatchTerms({ receipt }: { receipt: TaskReceipt }) {
  const { t: bt } = useTranslation("briefings");
  return <dl className="schedule-delivery">
    {receipt.terms && <div><dt>{bt("schedule.checks")}</dt><dd>{receipt.terms}</dd></div>}
    <div><dt>{bt("schedule.tellsYou")}</dt><dd>{bt(tellsYouKey(receipt))}</dd></div>
    <div><dt>{bt("schedule.notifies")}</dt><dd>{bt(receipt.delivery?.notify === "now" ? "schedule.notifyNow" : receipt.delivery?.notify === "off" ? "schedule.notifyOff" : receipt.delivery?.notify === "digest" ? "schedule.notifyDigest" : "schedule.notifyInherited")}</dd></div>
  </dl>;
}

function WatchReceipt({ receipt, task, onOpen, onChanged, onChangeDraft }: {
  receipt: TaskReceipt; task: ScheduledTaskListItem; onOpen?: (id: string) => void; onChanged?: () => void; onChangeDraft?: (text: string) => void;
}) {
  const scope = useChatExecution();
  const { t: bt } = useTranslation("briefings");
  const quiet = useAttentionRecord(scope?.bridge, task.loupist_id, "watchQuiet", task.id, { revision: task.revision });
  const loud = useAttentionRecord(scope?.bridge, task.loupist_id, "watchLoud", task.id, { revision: task.revision });
  const [writing, setWriting] = useState(false);
  const busy = writing || quiet.busy || loud.busy;
  const [failed, setFailed] = useState(false);
  const change = async (action: "pause" | "digest") => {
    if (!scope || busy) return;
    setWriting(true); setFailed(false);
    try {
      const request = { loupist_id: task.loupist_id, task_id: task.id, expected_revision: task.revision, status: "paused" as const };
      if (action === "digest" && loud.item) await dismissAttentionItem(scope.bridge, loud.item);
      else if (action === "pause") {
        if (quiet.item) await dismissAttentionItem(scope.bridge, quiet.item);
        else if (loud.item) await submitAttention(scope.bridge, loud.item, guard => scope.bridge.scheduledTaskSetStatus({ ...request, ...guard }));
        else await scope.bridge.scheduledTaskSetStatus(request);
      }
      onChanged?.();
    } catch { setFailed(true); }
    finally { setWriting(false); }
  };
  const checkingFirst = task.status === "active" && task.report === "when_met" &&
    (task.latest_run?.first_run && task.latest_run.status === "running" || task.last_run_at_ms === null);
  const detail = checkingFirst ? t("messageSchedules.firstCheckRunning")
    : task.next_run_at_ms == null ? undefined : t("messageSchedules.nextRun", { date: formatDateTime(task.next_run_at_ms) });
  return <ScheduleCard receipt={receipt} status={statuses()[task.status]} onOpen={onOpen} detail={detail}>
    <WatchTerms receipt={receipt} />
    <div className="message-schedule-actions">
      {scope && task.status === "active" && <Button size="sm" variant="outline" disabled={busy} onClick={() => void change("pause")}>{bt("schedule.pause")}</Button>}
      {scope && loud.item && <Button size="sm" variant="outline" disabled={busy} onClick={() => void change("digest")}>{bt("standing.notifyQuietly")}</Button>}
      {onChangeDraft && <Button size="sm" variant="ghost" onClick={() => onChangeDraft(bt("schedule.changePrompt", { title: task.title }))}>{bt(scope?.surface === "bot" ? "schedule.check.change" : "schedule.changeAsk")}</Button>}
      {failed && <span role="alert">{bt("schedule.statusFailed")}</span>}
    </div>
  </ScheduleCard>;
}

function receiptStatus(receipt: TaskReceipt) {
  if (receipt.action === "deleted") return t("messageSchedules.deleted");
  if (receipt.action === "started") return t("messageSchedules.runStarted");
  if (receipt.action === "stopped") return t("messageSchedules.runStopped");
  return statuses()[receipt.status];
}

function ScheduleCard({ receipt, onOpen, status, tone, settledAt, gone = receipt.action === "deleted", detail, showCadence = true, children }: {
  receipt: TaskReceipt; onOpen?: (taskId: string) => void; status?: string; settledAt?: number; tone?: "active" | "warning" | "neutral"; gone?: boolean; detail?: string; showCadence?: boolean; children?: ReactNode;
}) {
  const resolvedTone: "active" | "warning" | "neutral" = tone
    ?? (gone ? "neutral"
      : status === t("messageSchedules.active") ? "active"
      : status === t("messageSchedules.awaiting") || status === t("messageSchedules.updateAwaiting") ? "warning"
      : "neutral");
  const cadence = showCadence && !gone ? cadenceLabel(receipt.schedule) : undefined;
  const summary = <span className="message-schedule-summary">
    <strong className="message-schedule-title" title={receipt.title}>{receipt.title}</strong>
    {(cadence || detail) ? <span className="message-schedule-cadence">
      {cadence ? <span>{cadence}</span> : null}
      {cadence && detail ? <span aria-hidden="true"> · </span> : null}
      {detail ? <span>{detail}</span> : null}
    </span> : null}
  </span>;
  const meta = (status || !gone) ? <span className="message-schedule-head-meta">
    {status ? <span className="message-schedule-status" data-tone={resolvedTone}>{status}</span> : null}
    {!gone ? <ChevronRightIcon aria-hidden="true" /> : null}
  </span> : null;
  return <article className="message-schedule" aria-label={t("messageSchedules.taskLabel", { title: receipt.title })}>
    {gone ? <div className="message-schedule-open message-schedule-head message-schedule-gone">{summary}{meta}</div>
      : <button type="button" className="message-schedule-open message-schedule-head" disabled={!onOpen}
        onClick={() => onOpen?.(receipt.task_id)} title={t("messageSchedules.openTask", { title: receipt.title })}>
        {summary}{meta}
      </button>}
    <ResolutionTime at={settledAt} />
    {children}
  </article>;
}

type ProposalCardProps = {
  receipt: TaskReceipt;
  task?: ScheduledTaskListItem;
  onOpen?: (taskId: string) => void;
  onChanged?: () => void;
  onChangeDraft?: (text: string) => void;
};

function ProposalCard(props: ProposalCardProps) {
  const scope = useChatExecution();
  const visit = useCurrentVisit(scope?.loupistId ?? "")?.id;
  return <ProposalReview key={JSON.stringify([scope?.loupistId, scope?.threadId, scope?.active, visit, props.receipt.task_id, props.receipt.revision])}
    {...props} visit={visit} />;
}

function ProposalReview({ receipt, task: knownTask, onOpen, onChanged, onChangeDraft, visit }: ProposalCardProps & { visit?: number }) {
  const scope = useChatExecution();
  const bridge = scope?.bridge;
  const owner = scope?.loupistId;
  const capture = useChatAction(bridge, owner, visit);
  const { task: fetchedTask, readFailed, reload } = useScheduledTaskSnapshot(bridge, owner, receipt.task_id);
  const [failed, setFailed] = useState(false);
  const task = fetchedTask === undefined ? knownTask : fetchedTask;
  const check = task?.trigger;
  // Testing a proposal advances its task revision while preserving the displayed script.
  const sameCheck = Boolean(check && !task?.replaces && (!receipt.trigger ||
    (receipt.trigger.script.sha256 === check.script.sha256 && receipt.trigger.script.version === check.script.version)));
  const revision = sameCheck && task ? task.revision : receipt.revision;
  const { item, resolved, busy } = useAttentionRecord(bridge, owner, "proposal", receipt.task_id, { revision });
  const declinedInVisit = task?.declined_in_visit;
  const canUndo = declinedInVisit !== undefined && declinedInVisit === visit && Boolean(resolved);
  const visitDecline = scope?.surface === "bot" || sameCheck || Boolean(receipt.report);
  const canAct = scope?.active && task != null && !readFailed;

  const act = async (action: "confirm" | "discard" | "undo") => {
    if (!bridge || !owner || !scope || !canAct || busy) return;
    const current = capture();
    if (!current()) return;
    setFailed(false);
    try {
      if (action === "undo" && resolved && visit !== undefined) {
        await undoProposalDecline(bridge, resolved.item, visit);
      } else if (item) {
        if (action === "confirm") {
          await submitAttention(bridge, item, guard => bridge.scheduledTaskConfirm({
            loupist_id: owner, task_id: receipt.task_id, expected_revision: receipt.revision, ...guard,
          }));
        } else if (visitDecline) {
          if (visit === undefined) return;
          await dismissAttentionItem(bridge, item);
        } else {
          await submitAttention(bridge, item, guard => bridge.attentionItemDismiss({
            loupist_id: owner, record_id: receipt.task_id, kind: "proposal", expected_revision: revision, ...guard,
          }));
        }
      }
      if (current()) onChanged?.();
    } catch {
      if (current()) setFailed(true);
    }
  };

  const awaitingStatus = task?.replaces ? t("messageSchedules.updateAwaiting") : t("messageSchedules.awaiting");
  if (task === undefined && scope) return <ScheduleCard receipt={receipt} onOpen={onOpen}>
    {readFailed && <div className="message-schedule-actions" role="alert">
      {t("messageSchedules.couldNotChange")} <Button variant="ghost" size="sm" onClick={() => void reload()}>{i18n.t("briefings:retry")}</Button>
    </div>}
  </ScheduleCard>;
  if (task === null) return <ScheduleCard settledAt={resolved?.atMs} receipt={receipt} status={t("messageSchedules.discarded")} gone />;
  if (task && !sameCheck && (check && !task.replaces || proposalWasReplaced(receipt, task))) return <ScheduleCard settledAt={resolved?.atMs} receipt={receipt} status={t("messageSchedules.replaced")} gone />;
  const dismissAction = scope && item && (!task || task.awaiting_confirmation) ? <>
      <Button type="button" size="sm" variant="ghost" disabled={!canAct || busy || (visitDecline && visit === undefined)} onClick={() => void act("discard")}>{visitDecline ? i18n.t("briefings:standing.notNow") : t("messageSchedules.discard")}</Button>
      {failed ? <span role="alert">{t("messageSchedules.couldNotChange")}</span> : null}
  </> : null;
  const triggerReview = sameCheck && check && task && scope ? <TriggerCard trigger={check} bridge={scope.bridge}
    loupistId={task.loupist_id} taskId={task.id} revision={revision} schedule={task.schedule} prompt={task.prompt}
    preset={task.preset} dismissAction={dismissAction} onChanged={onChanged} onChangeDraft={onChangeDraft} /> : null;
  if (task && !task.awaiting_confirmation) {
    const next = task.status === "active" && task.next_run_at_ms ? t("messageSchedules.nextRun", { date: formatDateTime(task.next_run_at_ms) }) : undefined;
    return <ScheduleCard settledAt={resolved?.atMs} receipt={{ ...receipt, task_id: task.id, schedule: task.schedule }} onOpen={onOpen} status={statuses()[task.status]} detail={next}>{triggerReview}</ScheduleCard>;
  }
  if (declinedInVisit !== undefined) return <ScheduleCard settledAt={resolved?.atMs} receipt={receipt} status={t("messageSchedules.notTurnedOn")} gone>
    {canUndo && <div className="message-schedule-actions">
      <Button size="sm" variant="ghost" disabled={!canAct || busy} onClick={() => void act("undo")}>{t("messageSchedules.undoDecline")}</Button>
      {failed && <span role="alert">{t("messageSchedules.couldNotChange")}</span>}
    </div>}
  </ScheduleCard>;
  if (resolved?.disposition === "expired") {
    return <ScheduleCard settledAt={resolved?.atMs} receipt={receipt} status={t("messageSchedules.expired")} gone />;
  }
  return <ScheduleCard receipt={receipt} onOpen={onOpen} status={item ? awaitingStatus : undefined}>
    {triggerReview ?? ((receipt.report || receipt.terms) && <WatchTerms receipt={receipt} />)}
    {!triggerReview && task?.prompt?.trim() && task.prompt.trim() !== receipt.terms?.trim() && <ProposalPrompt prompt={task.prompt} />}
    {scope && item && !triggerReview ? <div className="message-schedule-actions">
      <Button type="button" size="sm" disabled={!canAct || busy} onClick={() => void act("confirm")}>{t("messageSchedules.turnOn")}</Button>
      {onChangeDraft && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onChangeDraft(i18n.t("briefings:schedule.changePrompt", { title: receipt.title }))}>{i18n.t(scope.surface === "bot" ? "briefings:schedule.check.change" : "briefings:schedule.changeAsk")}</Button>}
      {dismissAction}
    </div> : null}
  </ScheduleCard>;
}
