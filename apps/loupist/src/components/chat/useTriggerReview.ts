import { useEffect, useState } from "react";
import { useTranslation } from "@/i18n";
import { connectionText } from "@/lib/connectionCopy";
import { formatNumber } from "@/i18n/format";
import type { TaskTrigger, TriggerActiveHours, WatchPreset } from "../../contracts/generated";
import type { LoupistBridge, ScheduledCadence } from "../../types";
import { canApproveTrigger, localizeTriggerError, localizeTriggerReading, localizeTriggerSummary, metDryRunDays, triggerArgumentRows, triggerAssetChips, whenMetSummary } from "../briefings/scheduledPresentation";
import { humanizeToolName } from "../connections/custom/toolTitle";
import { useAttentionRecord } from "./attentionRecord";
import { submitAttention } from "../../app/useAttention";
import { useChatAction } from "./useChatAction";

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
    band_percent: tChat("triggerArgs.bandPercent"),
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
  if ((key === "band_percent" || key === "threshold_pct" || key === "threshold_percent") && typeof raw === "number" && Number.isFinite(raw)) {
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

type TriggerReviewArg = {
  key: string;
  label: string;
  value: string;
  displayLabel: string;
  displayValue: string;
  chips: string[] | null;
};

type UseTriggerReviewInput = {
  trigger: TaskTrigger;
  bridge: LoupistBridge;
  loupistId: string;
  taskId: string;
  revision: number;
  schedule: ScheduledCadence;
  preset?: WatchPreset | null;
  onChanged?: () => void;
  visit?: number;
  active?: boolean;
};

/** Shared state, filtered metadata rows, and bridge actions for a check's review surface. */
export function useTriggerReview({
  trigger,
  bridge,
  loupistId,
  taskId,
  revision,
  schedule,
  preset,
  onChanged,
  visit,
  active = true,
}: UseTriggerReviewInput) {
  const { t } = useTranslation("briefings");
  const { t: tChat } = useTranslation("chat");
  const capture = useChatAction(bridge, loupistId, visit);
  const [code, setCode] = useState<string | null>(null);
  const [instructions, setInstructions] = useState(false);
  const [assetLookup, setAssetLookup] = useState<AssetLookupState>(() => ({ status: typeof bridge.assetsList === "function" ? "loading" : "failed", names: new Map() }));
  const [busyAction, setBusyAction] = useState<"approve" | "test" | "code" | "revert" | null>(null);
  const [failed, setFailed] = useState(false);
  const [tested, setTested] = useState<string | null>(null);
  const { item, busy: submitting, key } = useAttentionRecord(
    bridge,
    loupistId,
    trigger.pending ? "triggerUpdate" : trigger.state === "failing" ? "triggerFailing" : "proposal",
    taskId,
    { revision },
  );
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
  const summary = localizeTriggerSummary(configuration?.summary ?? trigger.summary, preset);
  const whenMet = whenMetSummary(configuration?.when_met_summary ?? trigger.when_met_summary, preset);
  const rawArgs = configuration?.args ?? {};
  const resolvedNames = assetLookup.status === "ready" ? assetLookup.names : null;
  const args: TriggerReviewArg[] = triggerArgumentRows(rawArgs, resolvedNames, {
    scriptName: trigger.script.name,
    preset,
  }).map((row) => ({
    ...row,
    displayLabel: humanizeArgKey(row.key, row.label, tChat),
    displayValue: humanizeArgValue(row.key, rawArgs[row.key], row.value, assetLookup, tChat),
    chips: triggerAssetChips(row.key, rawArgs[row.key], resolvedNames),
  }));
  const toolDisplay = configuration?.tools.map((tool) => {
    const title = humanizeToolName(tool.name);
    const provider = tool.provider ? connectionText(tool.provider) : "";
    return provider ? `${title} (${provider})` : title;
  }).join(", ") ?? "";
  const metDays = dry ? metDryRunDays(dry.days) : [];
  const version = trigger.pending?.version ?? trigger.script.version;
  const sha = trigger.pending?.sha256 ?? trigger.script.sha256;
  const pending = trigger.state === "proposed" || Boolean(trigger.pending);
  const waiting = Boolean(item) && pending;
  const canApprove = canApproveTrigger(trigger) !== null;
  const canRevert = trigger.approved_versions.length > 1;
  const dailyReads = configuration && configuration.reads_per_check > 0
    ? t(schedule.kind === "weekly" || configuration.active_hours ? "schedule.check.runDayReads" : "schedule.check.dailyReads", {
        count: projectedDailyReads(schedule, configuration.reads_per_check, configuration.active_hours),
      })
    : null;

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
        const result = item
          ? await submitAttention(bridge, item, guard => bridge.scheduledTriggerTest({ ...review, ...guard }))
          : await bridge.scheduledTriggerTest(review);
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

  return {
    key,
    item,
    state: trigger.state,
    hasPending: Boolean(trigger.pending),
    busy,
    busyAction,
    failed,
    tested,
    code,
    instructions,
    setInstructions,
    act,
    dry,
    configuration,
    summary,
    whenMet,
    args,
    rawArgs,
    toolDisplay,
    dailyReads,
    metDays,
    version,
    pending,
    waiting,
    canApprove,
    canRevert,
    scores,
    notComparable,
    trigger,
  };
}

export type TriggerReviewModel = ReturnType<typeof useTriggerReview>;
