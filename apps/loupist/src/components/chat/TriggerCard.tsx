import { ChevronRightIcon } from "lucide-react";
import { useTranslation } from "@/i18n";
import type { TaskTrigger, WatchPreset } from "../../contracts/generated";
import type { LoupistBridge, ScheduledCadence } from "../../types";
import { localizeTriggerError, localizeTriggerReading, localizeTriggerSummary } from "../briefings/scheduledPresentation";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { useCurrentVisit } from "../../app/loupistVisit";
import { useChatExecution } from "./ChatExecutionContext";
import { useTriggerReview, type TriggerReviewModel } from "./useTriggerReview";
import "@/styles/bot-cards.css";

/** Proposal, update and code for a check. Turn on pins the hash the host will run. */
type TriggerCardProps = {
  trigger: TaskTrigger;
  bridge: LoupistBridge;
  loupistId: string;
  taskId: string;
  revision: number;
  schedule: ScheduledCadence;
  prompt?: string;
  /** Preset of the task, so a trigger saved before `when_met_summary` can use its locale line. */
  preset?: WatchPreset | null;
  dismissAction?: React.ReactNode;
  onChanged?: () => void;
  onChangeDraft?: (text: string) => void;
};

export function TriggerCard(props: TriggerCardProps) {
  const scope = useChatExecution();
  const visit = useCurrentVisit(props.loupistId)?.id;
  const displayed = props.trigger.pending ?? props.trigger.script;
  return <TriggerReview key={JSON.stringify([props.loupistId, scope?.threadId, scope?.active, visit, props.taskId, props.revision, displayed.version, displayed.sha256])}
    {...props} visit={visit} active={scope?.active ?? true} />;
}

/** Shared summary fields, instructions disclosure, and technical code preview for a check. */
export function TriggerSummaryContent({
  review,
  prompt,
  showDailyLimit = true,
  compactCodeHeader = false,
}: {
  review: TriggerReviewModel;
  prompt?: string;
  showDailyLimit?: boolean;
  compactCodeHeader?: boolean;
}) {
  const { t } = useTranslation("briefings");
  const {
    summary, args, toolDisplay, dailyReads, dry, metDays, whenMet,
    instructions, setInstructions, scores, notComparable,
    code, rawArgs, configuration, act, busy,
  } = review;

  const reading = dry ? localizeTriggerReading(dry.today_reading, dry.today_display).trim() : "";
  const replayed = dry?.replay_mode === "replayed" || dry?.replay_mode === undefined;
  return <>
    <dl className="schedule-delivery schedule-kv-list">
      <div><dt>{t("schedule.checks")}</dt><dd>{summary}</dd></div>
    </dl>
    {args.length > 0 && <dl className="schedule-check-args schedule-kv-list">
      {args.map(row => <div key={row.key}>
        <dt>{row.displayLabel}</dt>
        <dd>{row.chips?.length
          ? <ul className="schedule-asset-chips" aria-label={row.displayLabel}>
              {row.chips.map((label, index) => <li key={`${label}:${index}`} className="schedule-subject-chip">{label}</li>)}
            </ul>
          : row.displayValue}
        </dd>
      </div>)}
    </dl>}
    <dl className="schedule-delivery schedule-kv-list">
      {toolDisplay ? <div><dt>{t("schedule.check.reads")}</dt><dd>{toolDisplay}</dd></div> : null}
      {dailyReads ? <div><dt>{t("schedule.check.runs")}</dt><dd>{dailyReads}</dd></div> : null}
      {dry && <div><dt>{t("schedule.check.dryRun")}</dt><dd>
        {review.failedTest ? localizeTriggerError(dry.error, dry.error_code) || t(`schedule.checkOutcome.${dry.today_outcome}`)
          : reading ? t(dry.today_outcome === "met" ? "schedule.check.todayMet" : "schedule.check.todayNot", { reading })
          : t(dry.today_outcome === "met" ? "schedule.check.todayMetBare" : "schedule.check.todayNotBare")}
        {dry.replay_mode === "live_only" && ` · ${t("schedule.check.liveOnly")}`}
        {dry.replay_mode === "single_day" && ` · ${t("schedule.check.singleDay")}`}
        {replayed && !review.failedTest && dry.unreplayed > 0 ? ` ${t("schedule.check.unreplayed", { count: dry.unreplayed })}` : ""}
        {dry.fired_on.length > 0 ? ` ${t("schedule.check.firedOn", { count: dry.fired_on.length, replayed: dry.replayed })}` : ""}
        {metDays.length > 0 && <ul className="schedule-met-days" aria-label={t("schedule.check.metDays")}>{metDays.map(day =>
          <li key={day.date}><time dateTime={day.date}>{day.date}</time> {localizeTriggerReading(day.reading, day.display)}</li>)}</ul>}
      </dd></div>}
      <div><dt>{t("schedule.check.whenMet")}</dt><dd>{whenMet}</dd></div>
    </dl>
    {prompt?.trim() && <div className="trigger-instructions">
      <button type="button" className="schedule-disclosure-toggle" aria-expanded={instructions} onClick={() => setInstructions(open => !open)}>
        <ChevronRightIcon className="schedule-disclosure-chevron" aria-hidden="true" />
        <span>{instructions ? t("schedule.check.hideInstructions") : t("schedule.check.showInstructions")}</span>
      </button>
      {instructions && <p className="schedule-disclosure-body" data-trigger-instructions>{prompt}</p>}
    </div>}
    {scores && scores.compared > 0 && <p className="briefings-meta trigger-note">{t("schedule.check.scores", { previousMet: scores.previous_met, nextMet: scores.next_met, compared: scores.compared })}</p>}
    {notComparable > 0 && <p className="briefings-meta trigger-note">{t("schedule.check.notComparable", { count: notComparable })}</p>}
    {showDailyLimit && <p className="briefings-meta trigger-note">{review.runLimit}</p>}
    {code !== null && <div className="trigger-technical" data-trigger-technical>
      {compactCodeHeader ? <div className="trigger-technical-head">
        <span className="briefings-meta">{t("schedule.check.viewCode")}</span>
        <Button type="button" size="sm" variant="ghost" disabled={busy} aria-expanded="true" onClick={() => void act("code")}>{t("schedule.check.hideCode")}</Button>
      </div> : null}
      {Object.keys(rawArgs).length > 0 && <pre data-trigger-raw-args>{JSON.stringify(rawArgs, null, 2)}</pre>}
      {configuration?.tools.length ? <p className="briefings-meta" data-trigger-raw-tools>{configuration.tools.map((tool) => tool.provider ? `${tool.name} (${tool.provider})` : tool.name).join(", ")}</p> : null}
      <pre data-trigger-code>{code}</pre>
    </div>}
  </>;
}

function TriggerReview({ trigger, bridge, loupistId, taskId, revision, schedule, prompt, preset, onChanged, onChangeDraft, dismissAction, visit, active }: TriggerCardProps & { visit?: number; active: boolean }) {
  const { t } = useTranslation("briefings");
  const review = useTriggerReview({ trigger, bridge, loupistId, taskId, revision, schedule, preset, onChanged, visit, active });
  const {
    key, item, busy, busyAction, failed, tested, code, act,
    failedTest, summary, version, pending, waiting, canApprove, canRevert,
  } = review;

  return <div className="trigger-review" data-trigger-state={trigger.state} data-attention-key={key} tabIndex={-1}>
    <TriggerSummaryContent review={review} prompt={prompt} />
    {trigger.state === "failing" && (trigger.last?.error || trigger.last?.error_code) && <p className="briefings-meta trigger-note" role="status">{t("schedule.check.stopped", { title: localizeTriggerSummary(trigger.summary, preset), error: localizeTriggerError(trigger.last.error, trigger.last.error_code) })}</p>}
    {trigger.last?.outcome === "no_data" && <p className="briefings-meta trigger-note" role="status">{t("schedule.check.couldNotRead", { time: new Date(trigger.last.at_ms).toLocaleTimeString() })}</p>}
    {trigger.last?.outcome === "rate_limited" && <p className="briefings-meta trigger-note" role="status">{t("schedule.check.waitingRate")}</p>}
    {trigger.last?.outcome === "stale" && <p className="briefings-meta trigger-note" role="status">{trigger.last.as_of ? t("schedule.check.stale", { date: trigger.last.as_of }) : t("schedule.checkOutcome.stale")}</p>}
    {tested && <p className="briefings-meta trigger-note" role="status">{tested}</p>}
    {waiting && !canApprove && <p className="trigger-step-hint" role="status" data-trigger-step={busyAction === "test" ? "testing" : failedTest ? "error" : "test-required"}>
      {busyAction === "test" ? <><Spinner aria-hidden="true" role={undefined} />{t("schedule.check.testingHint")}</>
        : review.expired ? t("standing.expired")
        : failedTest ? t("schedule.check.testErrorHint")
        : t("schedule.check.testFirstHint")}
    </p>}
    <div className="message-schedule-actions">
      {waiting && <Button size="sm" disabled={busy || !canApprove} onClick={() => void act("approve")}>{trigger.pending ? t("schedule.check.update", { version }) : t("schedule.turnOn")}</Button>}
      {onChangeDraft && <Button size="sm" variant="ghost" onClick={() => onChangeDraft(t("schedule.changePrompt", { title: summary }))}>{t("schedule.check.change")}</Button>}
      <Button size="sm" variant={waiting && !canApprove ? "outline" : "ghost"} disabled={busy || (pending && !item)} onClick={() => void act("test")}>{busyAction === "test" ? <Spinner aria-hidden="true" role={undefined} /> : null}{t("schedule.check.testNow")}</Button>
      <Button size="sm" variant="ghost" disabled={busy} aria-expanded={code !== null} onClick={() => void act("code")}>{code !== null ? t("schedule.check.hideCode") : t("schedule.check.viewCode")}</Button>
      {canRevert && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act("revert")}>{t("schedule.check.revert")}</Button>}
      {dismissAction}
    </div>
    {failed && <p role="alert">{t("schedule.statusFailed")}</p>}
  </div>;
}
