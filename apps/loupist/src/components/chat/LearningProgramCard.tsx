import { useEffect, useId, useState } from "react";
import { CalendarClockIcon, ChevronDownIcon } from "lucide-react";
import { useTranslation } from "@/i18n";
import { formatDateTime, formatNumber } from "@/i18n/format";
import { errorMessage } from "../../lib/errors";
import { assetTicker } from "../../contracts/assets";
import type { ScheduleReceipt, ScheduledTaskListItem } from "../../types";
import { useCurrentVisit } from "../../app/loupistVisit";
import { useAssetNames } from "../assets/assetName";
import { Button } from "../ui/button";
import { dismissAttentionItem, undoProposalDecline } from "../../app/attentionActions";
import { ResolutionTime } from "./ResolutionTime";
import { useAttentionRecord } from "./attentionRecord";
import { submitAttention } from "../../app/useAttention";
import { useChatAction } from "./useChatAction";
import { proposalWasReplaced, useScheduledTaskSnapshot } from "./useScheduledTaskSnapshot";
import { ProposalPrompt } from "./ProposalPrompt";
import { useChatExecution } from "./ChatExecutionContext";
import {
  learningBudgetText, learningCapReached, learningPresetText, learningDeliveryText, learningDepthText,
  learningKeepsText, learningReportText, learningScopeText, localCadenceLabel, subjectChipModel,
} from "../briefings/scheduledPresentation";

type TaskReceipt = Exclude<ScheduleReceipt, { question: string }>;

/**
 * A learning program proposed or active in chat. Preserves learning-program identity
 * across awaiting, active, paused, and completed states. Turn on confirms the exact
 * displayed revision; "first run started" appears only when a real run exists.
 */
type LearningProgramCardProps = {
  receipt: TaskReceipt;
  /** Canonical task snapshot from BotScheduleTasks when already loaded. */
  task?: ScheduledTaskListItem;
  onOpen?: (taskId: string) => void;
  onChanged?: () => void;
  onChangeDraft?: (text: string) => void;
};

export function LearningProgramCard(props: LearningProgramCardProps) {
  const scope = useChatExecution();
  const visit = useCurrentVisit(scope?.loupistId ?? "")?.id;
  return <LearningProgramReview key={JSON.stringify([scope?.loupistId, scope?.threadId, scope?.active, visit, props.receipt.task_id, props.receipt.revision])}
    {...props} visit={visit} />;
}

function LearningProgramReview({ receipt, task: knownTask, onOpen, onChanged, onChangeDraft, visit }: LearningProgramCardProps & { visit?: number }) {
  const { t } = useTranslation("chat");
  const { t: schedule } = useTranslation("briefings");
  const scope = useChatExecution();
  const bridge = scope?.bridge;
  const owner = scope?.loupistId;
  const capture = useChatAction(bridge, owner, visit);
  const nameOf = useAssetNames(bridge, owner ?? "", Boolean((knownTask?.subjects ?? receipt.subjects)?.length));
  const { task: fetchedTask, readFailed, reload } = useScheduledTaskSnapshot(bridge, owner, receipt.task_id);
  const { item, resolved, busy: submitting } = useAttentionRecord(bridge, owner, "proposal", receipt.task_id, { revision: receipt.revision });
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [allSubjects, setAllSubjects] = useState(false);
  const chipsId = useId();
  const [pausing, setPausing] = useState(false);
  const [notice, setNotice] = useState<"cap" | null>(null);
  const [cap, setCap] = useState(0);
  const [failed, setFailed] = useState(false);

  const busy = submitting || pausing;
  const task = fetchedTask === undefined ? knownTask : fetchedTask;
  const latestRun = task?.latest_run;

  useEffect(() => {
    if (!bridge || !owner || scope?.active === false) return;
    let live = true;
    void bridge.assetsList({ loupistId: owner }).then(rows => {
      if (!live) return;
      setNames(new Map(rows.map(row => [row.assetId, nameOf({
        name: row.name, assetId: row.assetId, symbol: assetTicker(row) ?? undefined, market: row.reference?.exchange,
      })])));
    }).catch(() => undefined);
    return () => { live = false; };
  }, [bridge, owner, scope?.active, nameOf]);

  const program = task?.program ?? receipt.program;
  const subjects = task?.subjects ?? receipt.subjects;
  const preset = learningPresetText(program?.preset);
  const brief = task?.prompt?.trim() ?? "";
  const chips = subjectChipModel(subjects, names, Infinity).shown;
  const visibleChips = allSubjects ? chips : chips.slice(0, 3);
  const gone = task === null;
  const loading = Boolean(scope) && task === undefined;
  const replaced = task != null && proposalWasReplaced(receipt, task);
  const declined = task?.declined_in_visit !== undefined;
  const confirmed = task != null && !task.awaiting_confirmation && !replaced;
  const active = confirmed && task.status === "active";
  const paused = confirmed && task.status === "paused";
  const completed = confirmed && task.status === "completed";
  const awaiting = Boolean(item) && !gone && !replaced && !declined && !confirmed;
  const hasRealRun = Boolean(latestRun || task?.last_run_at_ms != null);
  const cadence = localCadenceLabel(task?.schedule ?? receipt.schedule);
  const nextRunText = active && task.next_run_at_ms != null
    ? t("messageSchedules.nextRun", { date: formatDateTime(task.next_run_at_ms) })
    : undefined;
  const reportText = learningReportText(task?.report ?? receipt.report);
  const deliveryText = learningDeliveryText(task?.delivery?.to ?? receipt.delivery?.to);
  const detailFields = program ? [
    [schedule("schedule.learning.depthLabel"), learningDepthText(program.depth)],
    [schedule("schedule.learning.sources"), learningScopeText(program.scope)],
    [schedule("schedule.learning.keeps"), learningKeepsText(program.keeps)],
    [schedule("schedule.learning.reports"), reportText],
    [schedule("schedule.learning.delivers"), deliveryText],
  ].filter((row): row is [string, string] => Boolean(row[1])) : [];
  const budget = learningBudgetText(task?.budget ?? receipt.budget);
  const hasDetails = Boolean(brief || detailFields.length || budget);

  const statusBadge = gone ? t(receipt.awaiting_confirmation ? "messageSchedules.discarded" : "messageSchedules.deleted")
    : resolved?.disposition === "expired" ? t("messageSchedules.expired")
    : replaced ? t("messageSchedules.replaced")
    : active ? (hasRealRun ? t("messageSchedules.learningProgram.on") : t("messageSchedules.active"))
    : paused ? t("messageSchedules.paused")
    : completed ? t("messageSchedules.completed")
    : declined ? t("messageSchedules.notTurnedOn")
    : awaiting ? t("messageSchedules.awaiting")
    : null;
  const statusTone: "active" | "warning" | "neutral" = active ? "active"
    : awaiting || notice === "cap" ? "warning"
    : "neutral";
  const statusNotice = replaced ? t("messageSchedules.learningProgram.replaced")
    : notice === "cap" ? t("messageSchedules.learningProgram.cap", { count: cap, formattedCount: formatNumber(cap) })
    : declined ? t("messageSchedules.learningProgram.notNow")
    : null;

  // Never offer unconditional Turn on while task state is unknown/failed or for already-confirmed paused/completed programs.
  const canConfirm = awaiting && !loading && !failed && !readFailed && notice !== "cap" && Boolean(scope?.active);
  const changeLabel = scope?.surface === "bot" ? schedule("schedule.check.change") : schedule("schedule.learning.askChange");

  const refresh = async () => {
    if (knownTask) onChanged?.();
    else await reload();
  };

  const act = async (action: "confirm" | "pause" | "decline" | "undo") => {
    if (!bridge || !owner || !scope?.active || busy || !task) return;
    const current = capture();
    if (!current()) return;
    setFailed(false);
    setNotice(null);
    try {
      if (action === "decline" && item && visit !== undefined) await dismissAttentionItem(bridge, item);
      if (action === "undo" && resolved && visit !== undefined) await undoProposalDecline(bridge, resolved.item, visit);
      if (action === "confirm" && item) await submitAttention(bridge, item, guard => bridge.scheduledTaskConfirm({
        loupist_id: owner, task_id: receipt.task_id, expected_revision: receipt.revision, ...guard,
      }));
      if (action === "pause") {
        setPausing(true);
        await bridge.scheduledTaskSetStatus({ loupist_id: owner, task_id: task.id, expected_revision: task.revision, status: "paused" });
        reload();
      }
      if (current()) onChanged?.();
    } catch (cause) {
      if (!current()) return;
      const reached = action === "confirm" ? learningCapReached(errorMessage(cause, "")) : null;
      if (reached !== null) { setCap(reached); setNotice("cap"); }
      else setFailed(true);
    } finally {
      if (current()) setPausing(false);
    }
  };

  const stateTag = gone ? (receipt.awaiting_confirmation ? "discarded" : "deleted") : replaced ? "replaced" : notice ?? (active ? "on" : paused ? "paused" : completed ? "completed" : declined ? "paused" : "awaiting");
  return <article className="message-schedule learning-program-card" aria-label={t("messageSchedules.taskLabel", { title: receipt.title })} data-learning-proposal={stateTag}>
    <div className={`message-schedule-open message-schedule-head ${gone || replaced ? "message-schedule-gone" : ""}`}>
      <span className="message-schedule-summary">
        <span className="learning-program-kicker">{preset ? t("messageSchedules.learningProgram.kickerPreset", { preset }) : t("messageSchedules.learningProgram.kicker")}</span>
        <strong className="message-schedule-title" title={receipt.title}>{receipt.title}</strong>
      </span>
      <span className="message-schedule-head-meta">
        {statusBadge ? <span className="message-schedule-status" data-tone={statusTone}>{statusBadge}</span> : null}
        {onOpen && !gone && !replaced ? <Button type="button" variant="ghost" size="sm" className="message-schedule-open-btn" onClick={() => onOpen(task?.id ?? receipt.task_id)}>{schedule("schedule.open")}</Button> : null}
      </span>
    </div>
    {!item && <ResolutionTime at={resolved?.atMs} />}
    {statusNotice ? <p className="learning-program-notice" data-tone={notice === "cap" ? "warning" : "neutral"}>{statusNotice}</p> : null}
    {program && !gone && !replaced ? <div className="learning-program-body">
      <div className="learning-program-schedule">
        <CalendarClockIcon className="learning-program-schedule-icon" aria-hidden="true" />
        <span className="learning-program-schedule-text">
          <span className="learning-program-cadence">{cadence}</span>
          {nextRunText ? <><span className="learning-program-next" aria-hidden="true"> · </span><span className="learning-program-next">{nextRunText}</span></> : null}
        </span>
      </div>
      <div className="learning-program-meta">
        {chips.length ? <ul id={chipsId} className="learning-program-chips" aria-label={schedule("schedule.learning.about")}>
          {visibleChips.map(chip => <li key={chip.key}><span className="learning-program-chip">{chip.label}</span></li>)}
          {chips.length > 3 && <li><button type="button" className="learning-program-chip" aria-controls={chipsId} aria-expanded={allSubjects}
            aria-label={allSubjects ? schedule("schedule.learning.fewerSubjects") : schedule("schedule.learning.showSubjects", { count: chips.length - 3, formattedCount: formatNumber(chips.length - 3) })}
            onClick={() => setAllSubjects(open => !open)}>
            {allSubjects ? schedule("schedule.showLess") : schedule("schedule.learning.moreSubjects", { formattedCount: formatNumber(chips.length - 3) })}
          </button></li>}
        </ul> : null}
        <span className="learning-program-fact">{reportText} · {deliveryText}</span>
      </div>
      {awaiting && brief ? <ProposalPrompt prompt={brief} /> : null}
      {hasDetails ? <details className="learning-program-details">
        <summary className="learning-program-details-summary">
          <span>{t("messageSchedules.learningProgram.details")}</span>
          <ChevronDownIcon aria-hidden="true" />
        </summary>
        <div className="learning-program-details-body">
          {brief && !awaiting ? <section className="learning-program-details-brief" aria-label={t("messageSchedules.learningProgram.what")}>
            <h3 className="schedule-section-label">{t("messageSchedules.learningProgram.what")}</h3>
            <p className="learning-program-details-prompt">{brief}</p>
          </section> : null}
          <dl className="learning-program-details-grid">
            {detailFields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
            {budget ? <div><dt>{schedule("schedule.learning.budgetLabel")}</dt><dd>{budget}</dd></div> : null}
          </dl>
        </div>
      </details> : null}
    </div> : null}
    {canConfirm ? <div className="message-schedule-actions">
      <Button type="button" size="sm" disabled={busy} onClick={() => void act("confirm")}>{t("messageSchedules.turnOn")}</Button>
      {onChangeDraft ? <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onChangeDraft(schedule("schedule.changePrompt", { title: receipt.title }))}>{changeLabel}</Button> : null}
      <Button type="button" size="sm" variant="ghost" disabled={busy || visit === undefined} onClick={() => void act("decline")}>{schedule("standing.notNow")}</Button>
    </div> : declined && task?.declined_in_visit === visit && resolved && visit !== undefined ? <div className="message-schedule-actions">
      <Button type="button" size="sm" variant="ghost" disabled={busy || readFailed} onClick={() => void act("undo")}>{t("messageSchedules.undoDecline")}</Button>
      {failed && <span role="alert">{t("messageSchedules.couldNotChange")}</span>}
    </div> : (active || paused) && scope ? <div className="message-schedule-actions">
      {active ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void act("pause")}>{schedule("schedule.pause")}</Button> : null}
      {onChangeDraft ? <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onChangeDraft(schedule("schedule.changePrompt", { title: receipt.title }))}>{changeLabel}</Button> : null}
      {failed ? <span role="alert">{schedule("schedule.statusFailed")}</span> : null}
    </div> : failed || readFailed ? <div className="message-schedule-actions">
      <span role="alert">{t("messageSchedules.couldNotChange")} <Button variant="ghost" size="sm" onClick={() => { setFailed(false); void refresh(); }}>{schedule("retry")}</Button></span>
    </div> : null}
  </article>;
}
