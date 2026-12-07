import { useEffect, useState } from "react";
import { useTranslation } from "@/i18n";
import { connectionText } from "@/lib/connectionCopy";
import { formatNumber } from "@/i18n/format";
import type { TaskTrigger, TriggerActiveHours, WatchPreset } from "../../contracts/generated";
import type { LoupistBridge, ScheduledCadence } from "../../types";
import { canApproveTrigger, localizeTriggerError, localizeTriggerReading, metDryRunDays, triggerArgumentRows, whenMetSummary } from "../briefings/scheduledPresentation";
import { humanizeToolName } from "../connections/custom/toolTitle";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { useCurrentVisit } from "../../app/loupistVisit";
import { useChatExecution } from "./ChatExecutionContext";
import { useAttentionRecord } from "./attentionRecord";
import { submitAttention } from "../../app/useAttention";
import { useChatAction } from "./useChatAction";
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

// Estimate the reads on a day when this check actually runs.
function projectedDailyReads(schedule: ScheduledCadence, reads: number, hours?: TriggerActiveHours) {
  if (schedule.kind !== "interval") return reads;
  const day = 24 * 60;
  const minutes = (time: string) => {
    const [hour, minute] = time.split(":").map(Number);
    return hour * 60 + minute;
  };
  const active = hours ? (day + minutes(hours.end) - minutes(hours.start)) % day : day;
  return Math.max(Math.ceil(active / schedule.every_minutes), 1) * reads;
}

function humanizeArgKey(key: string, label: string, tChat: (key: string, opts?: Record<string, unknown>) => string): string {
  if (label !== key) return label;
  const known: Record<string, string> = {
    threshold_pct: tChat("triggerArgs.thresholdPct"),
    threshold_percent: tChat("triggerArgs.thresholdPct"),
    threshold: tChat("triggerArgs.threshold"),
    window_days: tChat("triggerArgs.windowDays"),
    lookback_days: tChat("triggerArgs.lookbackDays"),
    direction: tChat("triggerArgs.direction"),
    metric: tChat("triggerArgs.metric"),
    field: tChat("triggerArgs.field"),
    symbol: tChat("triggerArgs.symbol"),
    symbols: tChat("triggerArgs.symbols"),
    ticker: tChat("triggerArgs.symbol"),
    tickers: tChat("triggerArgs.symbols"),
    currency: tChat("triggerArgs.currency"),
  };
  if (Object.hasOwn(known, key)) return known[key]!;
  return key.replaceAll("_", " ").replace(/^\w/u, (ch) => ch.toUpperCase());
}

function summarizeStructuredValue(
  value: unknown,
  tChat: (key: string, opts?: Record<string, unknown>) => string,
  depth = 0,
): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "number" && Number.isFinite(value)) return formatNumber(value);
  if (typeof value === "boolean") return value ? tChat("triggerArgs.yes") : tChat("triggerArgs.no");
  if (typeof value === "string") return value.length > 80 ? `${value.slice(0, 79)}…` : value;
  if (Array.isArray(value)) {
    if (!value.length) return "—";
    const allPrimitive = value.every((item) => item === null || (typeof item !== "object" && typeof item !== "function"));
    if (allPrimitive && depth === 0) {
      const shown = value.slice(0, 3).map((item) => summarizeStructuredValue(item, tChat, depth + 1));
      return value.length > 3
        ? `${shown.join(", ")} (+${formatNumber(value.length - 3)})`
        : shown.join(", ");
    }
    return tChat("triggerArgs.itemCount", { count: value.length, formattedCount: formatNumber(value.length) });
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (!entries.length) return "—";
    if (depth >= 1) {
      return tChat("triggerArgs.fieldCount", { count: entries.length, formattedCount: formatNumber(entries.length) });
    }
    const shown = entries.slice(0, 3).map(([k, v]) => `${humanizeArgKey(k, k, tChat)}: ${summarizeStructuredValue(v, tChat, depth + 1)}`);
    return entries.length > 3
      ? `${shown.join(" · ")} (+${formatNumber(entries.length - 3)})`
      : shown.join(" · ");
  }
  return String(value);
}

type AssetLookupState = { status: "loading" | "ready" | "failed"; names: ReadonlyMap<string, string> };

function humanizeArgValue(
  key: string,
  raw: unknown,
  fallback: string,
  assetLookup: AssetLookupState,
  tChat: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (key === "asset_ids" && assetLookup.status !== "ready") {
    const count = Array.isArray(raw) ? raw.length : 0;
    if (count > 0) {
      return assetLookup.status === "loading"
        ? tChat("triggerArgs.loadingAssets", { count, formattedCount: formatNumber(count) })
        : tChat("triggerArgs.assetsUnavailable", { count, formattedCount: formatNumber(count) });
    }
    return fallback;
  }
  if ((key === "threshold_pct" || key === "threshold_percent") && typeof raw === "number" && Number.isFinite(raw)) {
    return `${formatNumber(raw)}%`;
  }
  if ((key === "window_days" || key === "lookback_days") && typeof raw === "number" && Number.isFinite(raw)) {
    return tChat("triggerArgs.daysValue", { count: raw, formattedCount: formatNumber(raw) });
  }
  if (key !== "asset_ids" && raw && typeof raw === "object") {
    return summarizeStructuredValue(raw, tChat, 0);
  }
  return fallback;
}

function TriggerReview({ trigger, bridge, loupistId, taskId, revision, schedule, prompt, preset, onChanged, onChangeDraft, visit, active }: TriggerCardProps & { visit?: number; active: boolean }) {
  const { t } = useTranslation("briefings");
  const { t: tChat } = useTranslation("chat");
  const capture = useChatAction(bridge, loupistId, visit);
  const [code, setCode] = useState<string | null>(null);
  const [instructions, setInstructions] = useState(false);
  const [assetLookup, setAssetLookup] = useState<AssetLookupState>(() => ({ status: typeof bridge.assetsList === "function" ? "loading" : "failed", names: new Map() }));
  const [busyAction, setBusyAction] = useState<"approve" | "test" | "code" | "revert" | null>(null);
  const [failed, setFailed] = useState(false);
  const [tested, setTested] = useState<string | null>(null);
  const { item, busy: submitting, key } = useAttentionRecord(bridge, loupistId,
    trigger.pending ? "triggerUpdate" : trigger.state === "failing" ? "triggerFailing" : "proposal", taskId, { revision });
  const busy = busyAction !== null || submitting;
  useEffect(() => {
    if (typeof bridge.assetsList !== "function") {
      setAssetLookup({ status: "failed", names: new Map() });
      return undefined;
    }
    let live = true;
    setAssetLookup({ status: "loading", names: new Map() });
    void Promise.resolve(bridge.assetsList({ loupistId })).then(rows => {
      if (!live) return;
      if (!rows) { setAssetLookup({ status: "failed", names: new Map() }); return; }
      setAssetLookup({ status: "ready", names: new Map(rows.map(row => [row.assetId, row.name])) });
    }).catch(() => { if (live) setAssetLookup({ status: "failed", names: new Map() }); });
    return () => { live = false; };
  }, [bridge, loupistId]);
  const dry = trigger.pending ? trigger.pending.test : trigger.proposal_test;
  const configuration = trigger.pending?.configuration ?? (!trigger.pending ? trigger : undefined);
  const summary = configuration?.summary ?? trigger.summary;
  const whenMet = whenMetSummary(configuration?.when_met_summary ?? trigger.when_met_summary, preset);
  const rawArgs = configuration?.args ?? {};
  const args = triggerArgumentRows(rawArgs, assetLookup.status === "ready" ? assetLookup.names : null).map((row) => ({
    ...row,
    displayLabel: humanizeArgKey(row.key, row.label, tChat),
    displayValue: humanizeArgValue(row.key, rawArgs[row.key], row.value, assetLookup, tChat),
  }));
  const toolDisplay = configuration?.tools.map((tool) => {
    const title = humanizeToolName(tool.name);
    const provider = tool.provider ? connectionText(tool.provider) : "";
    return provider ? `${title} (${provider})` : title;
  }).join(", ") || "—";
  const metDays = dry ? metDryRunDays(dry.days) : [];
  const version = trigger.pending?.version ?? trigger.script.version;
  const sha = trigger.pending?.sha256 ?? trigger.script.sha256;
  const pending = trigger.state === "proposed" || Boolean(trigger.pending);
  const waiting = Boolean(item) && pending;
  const canApprove = canApproveTrigger(trigger) !== null;
  const act = async (action: "approve" | "test" | "code" | "revert") => {
    if (!active || busy) return;
    const current = capture();
    if (!current()) return;
    const review = { loupist_id: loupistId, task_id: taskId, expected_revision: revision, version, sha256: sha };
    setBusyAction(action);
    setFailed(false);
    try {
      if (action === "code") {
        if (code !== null) { setCode(null); return; }
        const view = await bridge.scheduledTriggerGet({ loupist_id: loupistId, task_id: taskId, version });
        if (!current()) return;
        if (view.version !== version || view.sha256 !== sha) throw new Error();
        setCode(view.code);
      } else if (action === "test") {
        const result = item ? await submitAttention(bridge, item, guard => bridge.scheduledTriggerTest({ ...review, ...guard })) : await bridge.scheduledTriggerTest(review);
        if (!current()) return;
        if (result.version !== version || result.sha256 !== sha) throw new Error();
        setTested(localizeTriggerReading(result.reading) || localizeTriggerError(result.error) || t(`schedule.checkOutcome.${result.outcome}`));
        onChanged?.();
      } else if (action === "revert") {
        const prior = trigger.approved_versions.at(-2) ?? trigger.approved_versions.at(-1);
        if (!prior) return;
        if (item) await submitAttention(bridge, item, guard => bridge.scheduledTriggerRevert({ loupistId, taskId, toVersion: prior.version, ...guard }));
        else await bridge.scheduledTriggerRevert({ loupistId, taskId, toVersion: prior.version });
        if (current()) onChanged?.();
      } else {
        if (!item) return;
        await submitAttention(bridge, item, guard => bridge.scheduledTriggerApprove({ ...review, ...guard }));
        if (current()) onChanged?.();
      }
    } catch {
      if (current()) setFailed(true);
    } finally {
      if (current()) setBusyAction(null);
    }
  };
  const savedScores = dry?.scores;
  const baseline = savedScores && "baseline" in savedScores ? savedScores.baseline : undefined;
  // Older comparisons pooled past pins. A saved score must name the approved
  // pin still shown beside the pending candidate.
  const scores = trigger.pending && trigger.approved && baseline && typeof baseline === "object"
    && "version" in baseline && baseline.version === trigger.approved.version
    && "sha256" in baseline && baseline.sha256 === trigger.approved.sha256
    ? savedScores : undefined;
  const notComparable = scores ? scores.days.length - scores.compared : 0;
  return <div className="trigger-review" data-trigger-state={trigger.state} data-attention-key={key} tabIndex={-1}>
    <dl className="schedule-delivery">
      <div><dt>{t("schedule.checks")}</dt><dd>{summary}</dd></div>
      {args.map(row => <div key={row.key}><dt>{row.displayLabel}</dt><dd>{row.displayValue}</dd></div>)}
      <div><dt>{t("schedule.check.reads")}</dt><dd>{toolDisplay}</dd></div>
      {configuration && configuration.reads_per_check > 0 && <div><dt>{t("schedule.check.runs")}</dt><dd>{t(schedule.kind === "weekly" || configuration.active_hours ? "schedule.check.runDayReads" : "schedule.check.dailyReads", { count: projectedDailyReads(schedule, configuration.reads_per_check, configuration.active_hours) })}</dd></div>}
      {dry && <div><dt>{t("schedule.check.dryRun")}</dt><dd>
        {dry.error ? localizeTriggerError(dry.error) : t(dry.today_met ? "schedule.check.todayMet" : "schedule.check.todayNot", { reading: localizeTriggerReading(dry.today_reading) })}
        {dry.unreplayed > 0 ? ` ${t("schedule.check.unreplayed", { count: dry.unreplayed })}` : ""}
        {dry.fired_on.length > 0 ? ` ${t("schedule.check.firedOn", { count: dry.fired_on.length, replayed: dry.replayed })}` : ""}
        {metDays.length > 0 && <ul aria-label={t("schedule.check.metDays")}>{metDays.map(day =>
          <li key={day.date}><time dateTime={day.date}>{day.date}</time> {localizeTriggerReading(day.reading)}</li>)}</ul>}
      </dd></div>}
      <div><dt>{t("schedule.check.whenMet")}</dt><dd>{whenMet}</dd></div>
    </dl>
    {prompt?.trim() && <div className="trigger-instructions">
      <Button size="sm" variant="ghost" aria-expanded={instructions} onClick={() => setInstructions(open => !open)}>
        {instructions ? t("schedule.check.hideInstructions") : t("schedule.check.showInstructions")}
      </Button>
      {instructions && <p data-trigger-instructions>{prompt}</p>}
    </div>}
    {scores && scores.compared > 0 && <p>{t("schedule.check.scores", { previousMet: scores.previous_met, nextMet: scores.next_met, compared: scores.compared })}</p>}
    {notComparable > 0 && <p>{t("schedule.check.notComparable", { count: notComparable })}</p>}
    <p>{t("schedule.check.dailyRunLimit")}</p>
    {trigger.state === "failing" && trigger.last?.error && <p role="status">{t("schedule.check.stopped", { title: trigger.summary, error: localizeTriggerError(trigger.last.error) })}</p>}
    {trigger.last?.outcome === "no_data" && <p role="status">{t("schedule.check.couldNotRead", { time: new Date(trigger.last.at_ms).toLocaleTimeString() })}</p>}
    {trigger.last?.outcome === "rate_limited" && <p role="status">{t("schedule.check.waitingRate")}</p>}
    {trigger.last?.outcome === "stale" && <p role="status">{trigger.last.as_of ? t("schedule.check.stale", { date: trigger.last.as_of }) : t("schedule.checkOutcome.stale")}</p>}
    {tested && <p role="status">{tested}</p>}
    {code !== null && <div data-trigger-technical>
      {Object.keys(rawArgs).length > 0 && <pre data-trigger-raw-args>{JSON.stringify(rawArgs, null, 2)}</pre>}
      {configuration?.tools.length ? <p className="briefings-meta" data-trigger-raw-tools>{configuration.tools.map((tool) => tool.provider ? `${tool.name} (${tool.provider})` : tool.name).join(", ")}</p> : null}
      <pre data-trigger-code>{code}</pre>
    </div>}
    {waiting && !canApprove && <p className="trigger-step-hint" role="status" data-trigger-step={busyAction === "test" ? "testing" : dry?.error ? "error" : "test-required"}>
      {busyAction === "test" ? <><Spinner aria-hidden="true" role={undefined} />{t("schedule.check.testingHint")}</>
        : dry?.error ? t("schedule.check.testErrorHint")
        : t("schedule.check.testFirstHint")}
    </p>}
    <div className="message-schedule-actions">
      {waiting && <Button size="sm" disabled={busy || !canApprove} onClick={() => void act("approve")}>{trigger.pending ? t("schedule.check.update", { version }) : t("schedule.turnOn")}</Button>}
      {onChangeDraft && <Button size="sm" variant="ghost" onClick={() => onChangeDraft(t("schedule.changePrompt", { title: summary }))}>{t("schedule.check.change")}</Button>}
      <Button size="sm" variant={waiting && !canApprove ? "outline" : "ghost"} disabled={busy || (pending && !item)} onClick={() => void act("test")}>{busyAction === "test" ? <Spinner aria-hidden="true" role={undefined} /> : null}{t("schedule.check.testNow")}</Button>
      <Button size="sm" variant="ghost" disabled={busy} aria-expanded={code !== null} onClick={() => void act("code")}>{code !== null ? t("schedule.check.hideCode") : t("schedule.check.viewCode")}</Button>
      {trigger.approved_versions.length > 1 && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act("revert")}>{t("schedule.check.revert")}</Button>}
    </div>
    {failed && <p role="alert">{t("schedule.statusFailed")}</p>}
  </div>;
}
