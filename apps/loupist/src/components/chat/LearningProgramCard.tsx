import { useEffect, useState } from "react";
import { CalendarClockIcon, ChevronDownIcon } from "lucide-react";
import { useTranslation } from "@/i18n";
import { formatDateTime, formatNumber } from "@/i18n/format";
import { errorMessage } from "../../lib/errors";
import { assetTicker } from "../../contracts/assets";
import type { ScheduleReceipt, ScheduledTask, ScheduledTaskListItem } from "../../types";
import { useCurrentVisit } from "../../app/loupistVisit";
import { useAssetNames } from "../assets/assetName";
import { Button } from "../ui/button";
import { settleAttention } from "../app/NeedsAttention";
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
export function LearningProgramCard({ receipt, task: knownTask, onOpen, onChanged, onChangeDraft }: {
  receipt: TaskReceipt;
  /** Canonical task snapshot from BotScheduleTasks when already loaded. */
  task?: ScheduledTaskListItem;
  onOpen?: (taskId: string) => void;
  onChanged?: () => void;
  onChangeDraft?: (text: string) => void;
}) {
  const { t } = useTranslation("chat");
  const { t: schedule } = useTranslation("briefings");
  const scope = useChatExecution();
  const visit = useCurrentVisit(scope?.loupistId ?? "");
  const nameOf = useAssetNames(scope?.bridge, scope?.loupistId ?? "", Boolean((knownTask?.subjects ?? receipt.subjects)?.length));
  const [fetchedTask, setFetchedTask] = useState<ScheduledTask | null | undefined>(undefined);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<"cap" | "replaced" | null>(null);
  const [cap, setCap] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!scope || knownTask) return undefined;
    let live = true;
    void scope.bridge.scheduledTaskGet({ loupist_id: scope.loupistId, task_id: receipt.task_id })
      .then(found => {
        if (!live) return;
        setFetchedTask(found);
        setFailed(false);
        if (found && found.awaiting_confirmation && receipt.awaiting_confirmation && found.revision !== receipt.revision) {
          setNotice("replaced");
        }
      })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [scope, receipt.task_id, receipt.revision, receipt.awaiting_confirmation, knownTask]);

  const task = knownTask ?? fetchedTask;
  const latestRun = knownTask?.latest_run ?? null;

  useEffect(() => {
    if (!scope) return undefined;
    let live = true;
    void scope.bridge.assetsList({ loupistId: scope.loupistId }).then(rows => {
      if (!live) return;
      setNames(new Map(rows.map(row => [row.assetId, nameOf({
        name: row.name, assetId: row.assetId, symbol: assetTicker(row) ?? undefined, market: row.reference?.exchange,
      })])));
    }).catch(() => undefined);
    return () => { live = false; };
  }, [scope, nameOf]);

  const program = task?.program ?? receipt.program;
  const subjects = task?.subjects ?? receipt.subjects;
  const preset = learningPresetText(program?.preset);
  const brief = task?.prompt?.trim() ?? "";
  const chips = subjectChipModel(subjects, names, 3);
  const gone = task === null;
  const loading = Boolean(scope) && task === undefined && !failed;
  const replaced = notice === "replaced" || (task != null && task.awaiting_confirmation && receipt.awaiting_confirmation && task.revision !== receipt.revision);
  const declined = task?.declined_in_visit !== undefined;
  const confirmed = task != null && !task.awaiting_confirmation && !replaced;
  const active = confirmed && task.status === "active";
  const paused = confirmed && task.status === "paused";
  const completed = confirmed && task.status === "completed";
  const awaiting = !gone && !replaced && !declined && !confirmed && (task ? task.awaiting_confirmation : receipt.awaiting_confirmation);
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

  const statusBadge = gone ? t("messageSchedules.deleted")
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
  const canConfirm = awaiting && !loading && !failed && notice !== "cap" && Boolean(scope);
  const changeLabel = scope?.surface === "bot" ? schedule("schedule.check.change") : schedule("schedule.learning.askChange");

  const refresh = async (clearFailure = true) => {
    if (!scope) return undefined;
    try {
      const found = await scope.bridge.scheduledTaskGet({ loupist_id: scope.loupistId, task_id: receipt.task_id });
      setFetchedTask(found);
      if (clearFailure) setFailed(false);
      if (found && found.revision !== receipt.revision) setNotice("replaced");
      else if (found && found.revision === receipt.revision && notice === "replaced") setNotice(null);
      return found;
    } catch {
      setFailed(true);
      return undefined;
    }
  };

  const turnOn = async () => {
    if (!scope || busy || !canConfirm) return;
    setBusy(true); setFailed(false); setNotice(null);
    try {
      // Always confirm against the displayed receipt revision so a stale receipt cannot silently approve a newer revision.
      const next = await scope.bridge.scheduledTaskConfirm({ loupist_id: scope.loupistId, task_id: receipt.task_id, expected_revision: receipt.revision });
      setFetchedTask(next);
      settleAttention({ kind: "proposal", loupistId: scope.loupistId, recordId: receipt.task_id, title: receipt.title });
      onChanged?.();
    } catch (cause) {
      const reached = learningCapReached(errorMessage(cause, ""));
      if (reached !== null) { setCap(reached); setNotice("cap"); }
      else setFailed(true);
      // Refresh current state without clearing the confirm failure banner until the user retries.
      const found = await refresh(false);
      if (reached === null && found && found.revision !== receipt.revision) setNotice("replaced");
    } finally { setBusy(false); }
  };

  const pause = async () => {
    if (!scope || !task || busy) return;
    setBusy(true); setFailed(false);
    try {
      const next = await scope.bridge.scheduledTaskSetStatus({ loupist_id: scope.loupistId, task_id: task.id, expected_revision: task.revision, status: "paused" });
      setFetchedTask(next);
      onChanged?.();
    } catch {
      setFailed(true);
    } finally { setBusy(false); }
  };

  const notNow = async () => {
    if (!scope || busy) return;
    setBusy(true); setFailed(false);
    try {
      await scope.bridge.scheduledProposalSetDeclined({
        loupist_id: scope.loupistId, task_id: receipt.task_id, visit: visit?.openedAtMs ?? Date.now(), declined: true,
      });
      await refresh();
      settleAttention({ kind: "proposal", loupistId: scope.loupistId, recordId: receipt.task_id, title: receipt.title });
      onChanged?.();
    } catch { setFailed(true); }
    finally { setBusy(false); }
  };

  const stateTag = gone ? "deleted" : replaced ? "replaced" : notice ?? (active ? "on" : paused ? "paused" : completed ? "completed" : declined ? "paused" : "awaiting");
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
        {chips.shown.length ? <ul className="learning-program-chips" aria-label={schedule("schedule.learning.about")}>
          {chips.shown.map(chip => <li key={chip.key}><span className="learning-program-chip">{chip.label}</span></li>)}
          {chips.extra > 0 ? <li><span className="learning-program-chip">{schedule("schedule.learning.moreSubjects", { formattedCount: formatNumber(chips.extra) })}</span></li> : null}
        </ul> : null}
        <span className="learning-program-fact">{reportText} · {deliveryText}</span>
      </div>
      {awaiting && brief ? <p className="learning-program-brief-preview">{brief}</p> : null}
      {hasDetails ? <details className="learning-program-details">
        <summary className="learning-program-details-summary">
          <span>{t("messageSchedules.learningProgram.details")}</span>
          <ChevronDownIcon aria-hidden="true" />
        </summary>
        <div className="learning-program-details-body">
          {brief ? <section className="learning-program-details-brief" aria-label={t("messageSchedules.learningProgram.what")}>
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
      <Button type="button" size="sm" disabled={busy} onClick={() => void turnOn()}>{t("messageSchedules.turnOn")}</Button>
      {onChangeDraft ? <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onChangeDraft(schedule("schedule.changePrompt", { title: receipt.title }))}>{changeLabel}</Button> : null}
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void notNow()}>{schedule("standing.notNow")}</Button>
      {failed ? <span role="alert">{t("messageSchedules.couldNotChange")} <Button variant="ghost" size="sm" onClick={() => void refresh()}>{schedule("retry")}</Button></span> : null}
    </div> : (active || paused) && scope ? <div className="message-schedule-actions">
      {active ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void pause()}>{schedule("schedule.pause")}</Button> : null}
      {onChangeDraft ? <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onChangeDraft(schedule("schedule.changePrompt", { title: receipt.title }))}>{changeLabel}</Button> : null}
      {failed ? <span role="alert">{schedule("schedule.statusFailed")}</span> : null}
    </div> : failed ? <div className="message-schedule-actions">
      <span role="alert">{t("messageSchedules.couldNotChange")} <Button variant="ghost" size="sm" onClick={() => void refresh()}>{schedule("retry")}</Button></span>
    </div> : null}
  </article>;
}
