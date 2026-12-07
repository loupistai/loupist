import i18n, { resources } from "@/i18n";
import { thinkingLabel, runChoiceLabel } from "../../lib/modelSelection";
import { connectionText } from "@/lib/connectionCopy";
import { isWindowsPlatform } from "@/lib/platform";
import type { ChatToolRefusal } from "../../contracts/chat";
import type { SkippedTool } from "../../contracts/scheduled";
import type { LearningBudget, LearningProgram, LearningScope, TaskTrigger, WatchPreset } from "../../contracts/generated";
import { formatDate, formatDateTime, formatNumber, formatRelative, formatTime } from "@/i18n/format";
import type { ScheduledCadence, ScheduledTaskListItem } from "../../types";
import factChangesPreset from "../../../agent/watch-presets/fact-changes.json";

export { editableSubjectChips, scheduledTaskTitle, subjectChipModel } from "../../lib/scheduledLabels";

const [factChangesPrefix, factChangesSuffix] = factChangesPreset.terms.split("{assets}") as [string, string];
// presets.rs caps saved terms by Unicode code points.
const PRESET_TERMS_LIMIT = 160;

/** The host saves the bundled terms in English, with the selected asset names filled in. */
export function localizeTriggerSummary(summary: string, preset?: WatchPreset | null): string {
  if (preset !== "fact-changes" || !summary.startsWith(factChangesPrefix)) return summary;
  let suffixLength = factChangesSuffix.length;
  if (!summary.endsWith(factChangesSuffix)) {
    if ([...summary].length !== PRESET_TERMS_LIMIT) return summary;
    // Find the longest part of the template's ending that survived the cap.
    suffixLength -= 1;
    while (suffixLength > 1 && !summary.endsWith(factChangesSuffix.slice(0, suffixLength))) suffixLength -= 1;
    if (suffixLength <= 1) return summary;
  }
  const assets = summary.slice(factChangesPrefix.length, summary.length - suffixLength);
  return i18n.t("briefings:schedule.preset.factChanges.summary", {
    assets: assets === "every asset the user follows" ? i18n.t("briefings:schedule.preset.factChanges.allFollowed") : assets,
  });
}

/** Locale key a bundled check shows until a saved `when_met_summary` replaces it. */
const PRESET_WHEN_MET_KEY = {
  "price-move": "schedule.preset.priceMove.whenMet",
  "fact-changes": "schedule.preset.factChanges.whenMet",
} as const satisfies Partial<Record<WatchPreset, string>>;

const PRESET_WHEN_MET_KEYS = new Set<string>(Object.values(PRESET_WHEN_MET_KEY));

/**
 * The one line under "When it is met". A saved sentence wins. A preset key, or a
 * trigger saved before the field, uses that preset's locale line. Anything else
 * is one generic line.
 */
export function whenMetSummary(stored: string | null | undefined, preset?: WatchPreset | null) {
  const line = stored?.trim() ?? "";
  if (line && !PRESET_WHEN_MET_KEYS.has(line)) return line;
  if (line === PRESET_WHEN_MET_KEY["price-move"] || preset === "price-move") {
    return i18n.t("briefings:schedule.preset.priceMove.whenMet");
  }
  if (line === PRESET_WHEN_MET_KEY["fact-changes"] || preset === "fact-changes") {
    return i18n.t("briefings:schedule.preset.factChanges.whenMet");
  }
  return i18n.t("briefings:schedule.check.whenMetGeneric");
}

/** A task with a check tells the user when that check is met, whatever its report policy. */
export function tellsYouKey(task: { trigger?: unknown; report?: string | null }) {
  if (task.trigger) return "schedule.whenCheckMet" as const;
  return task.report === "when_met" ? "schedule.whenMet" as const : "schedule.everyRun" as const;
}

/** A learning program stays learning. A task with a check is a check. Other tasks are scheduled research. */
export function taskKindKey(task: { kind: string; trigger?: unknown }) {
  if (task.kind === "learning") return "schedule.kind.learning" as const;
  if (task.kind !== "briefing" && task.trigger) return "schedule.kind.check" as const;
  return "schedule.kind.custom" as const;
}

export type ScheduleSection = "checks" | "research" | "learning";

/** Checks, scheduled research, then learning. The same order under Active and All. */
export const SCHEDULE_SECTIONS = ["checks", "research", "learning"] as const satisfies readonly ScheduleSection[];

export function scheduleSection(task: { kind: string; trigger?: unknown }): ScheduleSection {
  if (task.kind === "learning") return "learning";
  if (task.kind !== "briefing" && task.trigger) return "checks";
  return "research";
}

/** Wording for a learning run or a scheduled research run. */
export function runWording(kind: string): "learning" | "custom" {
  if (kind === "learning") return "learning";
  return "custom";
}

export type ArgumentRow = { key: string; label: string; value: string };
type TriggerArgContext = { scriptName?: string | null; preset?: WatchPreset | null };

/**
 * Excludes empty values and legacy parameters that do not apply to the check
 * script/preset (for example, `band_percent` persisted on older `fact-changes`
 * / `world-change` checks).
 */
export function isTriggerArgRelevant(key: string, value: unknown, context?: TriggerArgContext): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string" && !value.trim()) return false;
  if (Array.isArray(value) && value.length === 0) return false;
  if (typeof value === "object" && !Array.isArray(value) && Object.keys(value as Record<string, unknown>).length === 0) return false;
  if (key === "band_percent" && (
    context?.preset === "fact-changes"
    || context?.scriptName === "world-change"
    || context?.scriptName === "fact-changes"
  )) {
    return false;
  }
  return true;
}

/** Extracts display labels for asset list arguments when resolved names are ready. */
export function triggerAssetChips(
  key: string,
  raw: unknown,
  names: ReadonlyMap<string, string> | null,
): string[] | null {
  if (key === "asset_ids") {
    if (names === null) return null;
    const ids = Array.isArray(raw) ? raw.flatMap(item => (typeof item === "string" && item.trim() ? [item] : [])) : [];
    if (!ids.length) return null;
    const removed = i18n.t("briefings:schedule.check.removedAsset");
    return ids.map(id => names.get(id) ?? removed);
  }
  if (key === "asset_names") {
    if (Array.isArray(raw)) {
      const items = raw.flatMap(item => (typeof item === "string" && item.trim() ? [item.trim()] : []));
      return items.length ? items : null;
    }
    if (typeof raw === "string" && raw.trim()) return [raw.trim()];
  }
  return null;
}

/** Label and value rows for a check's arguments. `asset_ids` use asset names. */
export function triggerArgumentRows(
  args: Record<string, unknown>,
  names: ReadonlyMap<string, string> | null,
  context?: TriggerArgContext,
): ArgumentRow[] {
  return Object.entries(args)
    .filter(([key, value]) => isTriggerArgRelevant(key, value, context))
    .map(([key, value]) => ({
      key,
      label: key === "asset_ids" || key === "asset_names" ? i18n.t("briefings:schedule.check.assets") : key,
      value: key === "asset_ids" ? assetIdList(value, names) : argumentValue(value),
    }));
}

function assetIdList(value: unknown, names: ReadonlyMap<string, string> | null) {
  const ids = Array.isArray(value) ? value.flatMap(item => typeof item === "string" ? [item] : []) : [];
  if (names === null) return ids.join(", ");
  const removed = i18n.t("briefings:schedule.check.removedAsset");
  return ids.map(id => names.get(id) ?? removed).join(", ");
}

function argumentValue(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.map(item => typeof item === "string" || typeof item === "number" || typeof item === "boolean" ? String(item) : JSON.stringify(item)).join(", ");
  }
  if (value == null) return "";
  return JSON.stringify(value);
}

/** Days a dry run says the check would have been met, with the reading it returned. */
export function metDryRunDays<T extends { outcome: string }>(days: readonly T[]) {
  return days.filter(day => day.outcome === "met");
}

/** The pinned version and hash a check can approve, or null until a dry run passes. */
export function canApproveTrigger(trigger: TaskTrigger): { version: number; sha256: string } | null {
  const dry = trigger.pending ? trigger.pending.test : trigger.proposal_test;
  const ok = Boolean(
    dry?.scores && !dry.error
    && (dry.today_outcome === "met" || dry.today_outcome === "not_met")
    && (!trigger.pending || trigger.pending.configuration),
  );
  if (!ok) return null;
  const target = trigger.pending ?? trigger.script;
  return { version: target.version, sha256: target.sha256 };
}

export const unreadableTask = (task: { prompt: string; last_error: string | null }) =>
  task.prompt === "" && task.last_error === "unreadable_task";

export function skippedToolNames(tools: readonly SkippedTool[]) {
  return {
    ordinary: tools.filter(tool => tool.reason !== "keychain_permission_required").map(tool => tool.name),
    savedKeys: tools.filter(tool => tool.reason === "keychain_permission_required").map(tool => tool.name),
  };
}

export function skippedSavedKeyNames(refusals: readonly ChatToolRefusal[] = []) {
  return refusals.filter(refusal => refusal.reason === "saved_key_permission").map(refusal => refusal.connection_name);
}

export function skippedSavedKeyLabel(names: readonly string[] = []) {
  return names.length ? i18n.t(isWindowsPlatform() ? "briefings:skippedSavedKeysWindows" : "briefings:skippedSavedKeys", { names: names.map(connectionText).join(", ") }) : null;
}

export const weekdays = () => Array.from({ length: 7 }, (_, day) => formatDate(new Date(2023, 0, 1 + day), { weekday: "short", year: undefined, month: undefined, day: undefined }));
const WEEKDAY_PRESET = [1, 2, 3, 4, 5];
export function friendlyTimeZone(timeZone: string, locale = "en") {
  const language = locale.toLowerCase() === "en-xa" ? "en" : locale;
  try {
    const name = new Intl.DateTimeFormat(language, { timeZone, timeZoneName: "long" }).formatToParts(new Date()).find(part => part.type === "timeZoneName")?.value;
    if (!name || name === timeZone || /^(?:GMT|UTC)\b/i.test(name)) return timeZone;
    return name;
  } catch {
    return timeZone;
  }
}
const isWeekdays = (days: number[]) => [...days].sort((left, right) => left - right).join(",") === WEEKDAY_PRESET.join(",");
const clockLabel = (hour: number, minute: number) => formatTime(new Date(2000, 0, 1, hour, minute));
const scheduledTime = (at: number | null | undefined, timezone?: string) => at == null ? "—" : formatDateTime(at, { dateStyle: "medium", timeStyle: "short", ...(timezone ? { timeZone: timezone } : {}) });
export const cadencePhrase = (schedule: ScheduledCadence) => {
  if (schedule.kind === "once") return i18n.t("briefings:presentation.once", { time: scheduledTime(schedule.at_ms) });
  if (schedule.kind === "interval") return i18n.t("briefings:presentation.interval", { count: schedule.every_minutes, countLabel: formatNumber(schedule.every_minutes) });
  const clock = clockLabel(schedule.hour, schedule.minute);
  if (schedule.kind === "daily") return i18n.t("briefings:presentation.daily", { clock });
  const days = [...schedule.days].sort((left, right) => left - right);
  if (isWeekdays(days)) return i18n.t("briefings:presentation.weekdays", { clock });
  if (days.length === 7) return i18n.t("briefings:presentation.everyDay", { clock });
  const labels = weekdays();
  if (days.length === 1) return i18n.t("briefings:presentation.weekly", { day: labels[days[0]], clock });
  return i18n.t("briefings:presentation.selectedDays", { days: days.map((day) => labels[day]).filter(Boolean).join(", "), clock });
};
export const cadenceLabel = (schedule: ScheduledCadence) => {
  if (schedule.kind !== "daily" && schedule.kind !== "weekly") return cadencePhrase(schedule);
  // People read "Korean Standard Time", not an IANA id.
  return i18n.t("briefings:presentation.zonedCadence", { cadence: cadencePhrase(schedule), timezone: friendlyTimeZone(schedule.timezone, i18n.language) });
};
/** Compact cadence that drops the time zone suffix when it already matches the viewer's local zone. */
export function localCadenceLabel(
  schedule: ScheduledCadence,
  localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
) {
  if ((schedule.kind === "daily" || schedule.kind === "weekly") && localTimeZone && schedule.timezone === localTimeZone) {
    return cadencePhrase(schedule);
  }
  return cadenceLabel(schedule);
}
/** Exact calendar day number in `timezone` (immune to 23h/25h DST transitions and UI locale). */
function zonedDayNumber(ms: number, timezone?: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    ...(timezone ? { timeZone: timezone } : {}),
  }).formatToParts(ms);
  const year = Number(parts.find(part => part.type === "year")?.value);
  const month = Number(parts.find(part => part.type === "month")?.value);
  const day = Number(parts.find(part => part.type === "day")?.value);
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

export function relativeRun(at: number | null | undefined, now = Date.now(), timezone?: string) {
  if (at == null) return "—";
  const zone = timezone ? { timeZone: timezone } : {};
  const time = formatDateTime(at, { timeStyle: "short", ...zone });
  const dayDiff = zonedDayNumber(at, timezone) - zonedDayNumber(now, timezone);
  if (dayDiff === 0 || dayDiff === 1 || dayDiff === -1) {
    const relative = formatRelative(dayDiff, "day");
    return i18n.t("briefings:presentation.relativeTime", { day: relative.charAt(0).toUpperCase() + relative.slice(1), time });
  }
  if (dayDiff > 1 && dayDiff < 6) {
    return i18n.t("briefings:presentation.relativeTime", {
      day: formatDate(at, { weekday: "long", year: undefined, month: undefined, day: undefined, ...zone }),
      time,
    });
  }
  return scheduledTime(at, timezone);
}

/** Weekday 06:30. Activation replaces the preset's UTC fallback with the host's local zone. */
export const LEARNING_DEFAULT_DAYS = [1, 2, 3, 4, 5];
export const LEARNING_DEFAULT_HOUR = 6;
export const LEARNING_DEFAULT_MINUTE = 30;

export function learningDefaultCadence(timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC") {
  return cadenceLabel({ kind: "weekly", days: [...LEARNING_DEFAULT_DAYS], hour: LEARNING_DEFAULT_HOUR, minute: LEARNING_DEFAULT_MINUTE, timezone: timeZone });
}

export type AllowanceBucket = { limit: number; used: number; state: string };

/** The Schedule header line for today's background allowance. Warning ink is only the 80% line. */
export function allowanceHeader(bucket: AllowanceBucket | null | undefined): { tone: "warning" | "plain"; text: string } | null {
  if (!bucket || bucket.limit <= 0 || bucket.state === "off" || bucket.state === "ok") return null;
  if (bucket.state === "reached" || bucket.used >= bucket.limit) return { tone: "plain", text: i18n.t("briefings:schedule.learning.allowanceWaiting") };
  if (bucket.state !== "warning") return null;
  const pct = Math.min(99, Math.max(0, Math.round((Number(bucket.used) * 100) / bucket.limit)));
  return { tone: "warning", text: i18n.t("briefings:schedule.learning.allowanceUsed", { pct: formatNumber(pct) }) };
}

/** Why a held task or source is waiting. Allowance and the provider limits each have one sentence. */
export function holdSentence(reason: string | null | undefined): string | null {
  if (reason === "allowance" || reason === "daily_allowance") return i18n.t("briefings:schedule.learning.allowanceWaiting");
  if (reason === "out_of_credit") return i18n.t("settings:usage.allowance.outOfCreditUnnamed");
  if (reason === "plan_limit") return i18n.t("briefings:schedule.learning.holdPlan");
  return null;
}

/** A manual request may reach the allowance before a stored hold is visible. */
export function runNowRefusal(cause: unknown): string | null {
  if (!cause || typeof cause !== "object") return null;
  const coded = cause as { code?: unknown; detail?: unknown };
  if (coded.code !== "conflict" || !coded.detail || typeof coded.detail !== "object") return null;
  const detail = coded.detail as { action?: unknown; hold?: { reason?: unknown } };
  if (detail.action !== "ask_first") return null;
  return holdSentence(typeof detail.hold?.reason === "string" ? detail.hold.reason : null);
}

type UsageRun = {
  status: string;
  quiet?: boolean;
  usage?: { requests?: number | null } | null;
  budget?: { requests?: number; outcome?: string | null } | null;
};

/** A refused or cancelled budget stopped at its request limit. */
export function stoppedForBudget(outcome: string | null | undefined) {
  return outcome === "refused" || outcome === "cancelled";
}

/** "{requests} requests · {outcome}". A refused or cancelled budget stops at its request limit. */
export function runUsageText(run: UsageRun): string | null {
  const recorded = run.usage?.requests;
  const requests = typeof recorded === "number" ? recorded : run.budget?.requests;
  if (typeof requests !== "number" || !Number.isFinite(requests)) return null;
  const outcome = run.budget?.outcome;
  const key = stoppedForBudget(outcome) ? "briefings:schedule.learning.usageOutcome.limit"
    : run.status === "running" ? "briefings:schedule.learning.usageOutcome.running"
    : run.status === "failed" || run.status === "interrupted" ? "briefings:schedule.learning.usageOutcome.failed"
    : run.quiet ? "briefings:schedule.learning.usageOutcome.quiet"
    : "briefings:schedule.learning.usageOutcome.finished";
  return i18n.t("briefings:schedule.learning.usage", {
    count: requests,
    formattedCount: formatNumber(requests),
    outcome: i18n.t(key),
  });
}

export type LearningRunSnapshot = {
  status: string;
  hold?: { reason?: string | null } | null;
  latest_run?: {
    status?: string | null;
    quiet?: boolean;
    summary?: string | null;
    budget?: { outcome?: string | null } | null;
  } | null;
};

/**
 * The one last-outcome line for a learning row. A running program, a hold, another
 * program already running, and a budget stop each win over the run's summary.
 */
export function learningRowOutcome(task: LearningRunSnapshot, anotherRunning: boolean): string | null {
  const run = task.latest_run;
  if (run?.status === "running") return i18n.t("briefings:schedule.runningNow");
  const held = holdSentence(task.hold?.reason);
  if (held) return held;
  if (anotherRunning && task.status === "active") return i18n.t("briefings:schedule.learning.waitingOther");
  if (stoppedForBudget(run?.budget?.outcome)) return i18n.t("briefings:schedule.learning.stoppedLimit");
  if (run && (run.status === "failed" || run.status === "interrupted")) return i18n.t("briefings:failure.title.learning");
  if (run?.quiet && run.status === "succeeded") return i18n.t("briefings:schedule.quiet");
  const summary = run?.summary?.trim();
  return summary || null;
}

const STATIC_TRIGGER_READINGS = {
  "no asset beyond the band": "briefings:schedule.checkReading.noAssetBeyondBand",
  "no level crossed": "briefings:schedule.checkReading.noLevelCrossed",
  "no volume spike": "briefings:schedule.checkReading.noVolumeSpike",
  "no new item": "briefings:schedule.checkReading.noNewItem",
  "no new fact": "briefings:schedule.checkReading.noNewFact",
  "recorded the starting point": "briefings:schedule.checkReading.recordedStartingPoint",
} as const;
type StaticTriggerReadingKey = (typeof STATIC_TRIGGER_READINGS)[keyof typeof STATIC_TRIGGER_READINGS];

function localizeTriggerClause(clause: string): string {
  const trimmed = clause.trim();
  if (!trimmed) return "";
  const staticKey = STATIC_TRIGGER_READINGS[trimmed.toLowerCase() as keyof typeof STATIC_TRIGGER_READINGS] as StaticTriggerReadingKey | undefined;
  if (staticKey) return i18n.t(staticKey);
  const recordedMatch = /^Recorded (\d+) listed items?$/iu.exec(trimmed);
  if (recordedMatch) {
    const count = Number(recordedMatch[1]);
    return i18n.t("briefings:schedule.checkReading.recordedListedItems", {
      count,
      formattedCount: formatNumber(count),
    });
  }
  const crossedMatch = /^(.+?)\s+(above|below)\s+([+-]?\d[\d,]*(?:\.\d+)?(?:e[+-]?\d+)?)$/iu.exec(trimmed);
  if (crossedMatch) {
    const [, name, side, level] = crossedMatch;
    return i18n.t(
      side!.toLowerCase() === "above"
        ? "briefings:schedule.checkReading.crossedAbove"
        : "briefings:schedule.checkReading.crossedBelow",
      { name: name!.trim(), level },
    );
  }
  const volumeMatch = /^(.+?)\s+volume\s+(\d+(?:\.\d+)?)x its median$/iu.exec(trimmed);
  if (volumeMatch) {
    const [, name, ratio] = volumeMatch;
    return i18n.t("briefings:schedule.checkReading.volumeSpike", {
      name: name!.trim(),
      ratio,
    });
  }
  return trimmed;
}

/**
 * Localizes canonical English check readings produced by the bundled Python trigger
 * scripts so status lines never leak raw English phrases (e.g. "No asset beyond the band")
 * into Korean UI. Unrecognized or custom readings pass through unchanged.
 */
export function localizeTriggerReading(reading: string | null | undefined): string {
  const text = reading?.trim() ?? "";
  if (!text) return "";
  const split = /^(.*?)\s*·\s*Unavailable:\s*(.+)$/u.exec(text);
  const main = split ? split[1]! : text;
  const unavailableNames = split?.[2]?.trim();
  const clauses = main.split(/\s*;\s*/u).map(localizeTriggerClause).filter(Boolean);
  const localizedMain = clauses.length ? clauses.join("; ") : main.trim();
  if (!unavailableNames) return localizedMain;
  const suffix = i18n.t("briefings:schedule.checkReading.unavailable", { names: unavailableNames });
  return localizedMain ? `${localizedMain} · ${suffix}` : suffix;
}

type TriggerErrorKey = keyof typeof resources.en.briefings.schedule.checkError;
const hostTriggerErrors = new Map(Object.entries(resources.en.briefings.schedule.checkError)
  .map(([key, message]) => [message, key as TriggerErrorKey] as const));

/** Translate standard host errors, including those stored by earlier versions. */
export function localizeTriggerError(error: string | null | undefined): string {
  const message = error?.trim() ?? "";
  const key = hostTriggerErrors.get(message);
  return key ? i18n.t(`briefings:schedule.checkError.${key}`) : message;
}

/** One compact outcome line for any scheduled task row (learning, check, research, or briefing). */
export function taskRowOutcome(
  task: ScheduledTaskListItem,
  anotherLearningRunning: boolean,
): { text: string; failed?: boolean } | null {
  if (task.kind === "learning") {
    const text = learningRowOutcome(task, anotherLearningRunning);
    if (!text) return null;
    const run = task.latest_run;
    const failed = Boolean(
      run?.status !== "running"
      && !holdSentence(task.hold?.reason)
      && !(anotherLearningRunning && task.status === "active")
      && !stoppedForBudget(run?.budget?.outcome)
      && run && (run.status === "failed" || run.status === "interrupted"),
    );
    return failed ? { text, failed: true } : { text };
  }
  if (task.latest_run?.status === "running") return { text: i18n.t("briefings:schedule.runningNow") };
  const held = holdSentence(task.hold?.reason);
  if (held) return { text: held };
  if (task.trigger?.state === "failing") return { text: i18n.t("briefings:schedule.check.stoppedShort"), failed: true };
  if (task.awaiting_confirmation) {
    if (task.trigger) return { text: whenMetSummary(task.trigger.when_met_summary, task.preset) };
    const terms = task.terms?.trim();
    if (terms) return { text: terms };
  }
  const evaluation = task.trigger?.last;
  if (evaluation && (!task.latest_run || evaluation.at_ms > task.latest_run.started_at_ms)) {
    const label = i18n.t(`briefings:schedule.checkOutcome.${evaluation.outcome}`);
    const reading = localizeTriggerReading(evaluation.reading) || (evaluation.outcome === "error" ? localizeTriggerError(evaluation.error) : "");
    const text = reading ? `${label} · ${reading}` : label;
    return evaluation.outcome === "error" ? { text, failed: true } : { text };
  }
  const run = task.latest_run;
  if (run) {
    if ((run.status === "failed" || run.status === "interrupted") && !stoppedForBudget(run.budget?.outcome)) {
      return { text: i18n.t(`briefings:failure.title.${runWording(task.kind)}`), failed: true };
    }
    if (run.quiet && run.status === "succeeded") return { text: i18n.t("briefings:schedule.quiet") };
    const summary = run.summary?.trim();
    if (summary) return { text: summary };
  }
  return null;
}

/** Page outcomes the reader can say. Anything else, including a section key, stays off the screen. */
export function learnedOutcomeText(outcomes: readonly { outcome?: string | null }[]): string | null {
  const labels = [...new Set(outcomes.flatMap(item => {
    if (item.outcome === "added") return [i18n.t("briefings:schedule.learning.outcome.added")];
    if (item.outcome === "updated") return [i18n.t("briefings:schedule.learning.outcome.updated")];
    if (item.outcome === "retired") return [i18n.t("briefings:schedule.learning.outcome.retired")];
    return [];
  }))];
  return labels.length ? labels.join(", ") : null;
}

export function learnedThingCount(pages: readonly { title?: string | null; outcomes?: readonly unknown[] }[]): number {
  return pages.reduce((sum, page) => sum + Math.max(page.outcomes?.length ?? 0, page.title?.trim() ? 1 : 0), 0);
}

export function learningScopeText(scope: LearningScope): string {
  const connections = scope.connections === "all_enabled"
    ? i18n.t("briefings:schedule.learning.scope.all")
    : i18n.t("briefings:schedule.learning.scope.some", { count: scope.connections.length, formattedCount: formatNumber(scope.connections.length) });
  const web = i18n.t(scope.web ? "briefings:schedule.learning.scope.webOn" : "briefings:schedule.learning.scope.webOff");
  return `${connections} · ${web}`;
}

export function learningKeepsText(keeps: LearningProgram["keeps"]): string {
  const parts = [
    keeps.sources ? i18n.t("briefings:schedule.learning.keep.sources") : null,
    keeps.lens ? i18n.t("briefings:schedule.learning.keep.lens") : null,
    keeps.asset_reads ? i18n.t("briefings:schedule.learning.keep.reads") : null,
  ].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join(", ") : i18n.t("briefings:schedule.learning.keep.none");
}

export function learningReportText(report: string | null | undefined): string {
  if (report === "every_run") return i18n.t("briefings:schedule.everyRun");
  if (report === "when_met") return i18n.t("briefings:schedule.whenMet");
  if (report === "on_condition") return i18n.t("briefings:schedule.learning.report.condition");
  return i18n.t("briefings:schedule.learning.report.whenNew");
}

export function learningDeliveryText(to: string | null | undefined): string {
  if (to === "none") return i18n.t("briefings:schedule.postSchedule");
  return i18n.t("briefings:schedule.postBot");
}

export function learningBudgetText(budget: LearningBudget | null | undefined): string | null {
  if (!budget) return null;
  return i18n.t("briefings:schedule.learning.budget", { soft: formatNumber(budget.soft), hard: formatNumber(budget.hard) });
}

export function learningDepthText(depth: LearningProgram["depth"] | null | undefined): string | null {
  if (depth === "light") return i18n.t("briefings:schedule.learning.depth.light");
  if (depth === "standard") return i18n.t("briefings:schedule.learning.depth.standard");
  if (depth === "deep") return i18n.t("briefings:schedule.learning.depth.deep");
  return null;
}

/** The host's cap refusal, so the card can say it in the interface language. */
/** The Loupist's cap of active learning programs, when the host refused a turn-on for it; else null. */
export function learningCapReached(message: string): number | null {
  const cap = /up to (\d+) learning programs/iu.exec(message)?.[1];
  return cap ? Number(cap) : null;
}

/** A learning preset's name, for display; null for an id this build does not know (never the raw id). */
export function learningPresetText(preset: string | null | undefined): string | null {
  switch (preset) {
    case "asset-daily": return i18n.t("briefings:schedule.learning.trackDaily");
    case "theme": return i18n.t("briefings:schedule.learning.preset.theme");
    case "company-filings": return i18n.t("briefings:schedule.learning.preset.companyFilings");
    case "macro-series": return i18n.t("briefings:schedule.learning.preset.macroSeries");
    case "question": return i18n.t("briefings:schedule.learning.preset.question");
    case "market": return i18n.t("briefings:schedule.learning.preset.market");
    default: return null;
  }
}

export function runUndoText(kept: number) {
  return i18n.t("briefings:schedule.learning.undid", { count: kept, formattedCount: formatNumber(kept) });
}

export function runsNewestFirst<T extends { started_at_ms: number; id?: string }>(runs: readonly T[]): T[] {
  return [...runs].sort((left, right) => right.started_at_ms - left.started_at_ms || (right.id ?? "").localeCompare(left.id ?? ""));
}

export type ScheduledModelRow = { key: "model" | "effort" | "speed"; label: string; value: string; line: string };

/** Resolves model, reasoning, and speed settings against the active catalog. */
export function scheduledModelRows(task: ScheduledTaskListItem): ScheduledModelRow[] {
  const selection = task.model_selection;
  const name = selection?.model?.name ?? i18n.t(selection?.unavailable_reason === "no_connected_account"
    ? "chat:chatModelMenu.noAccount" : "chat:chatPendingQueue.unavailableModel");
  const modelValue = selection?.is_default && selection.model
    ? i18n.t("briefings:schedule.autoModel", { model: name }) : name;
  const rows: ScheduledModelRow[] = [{
    key: "model",
    label: i18n.t("briefings:schedule.modelLabel"),
    value: modelValue,
    line: i18n.t("briefings:schedule.model", { model: modelValue }),
  }];
  if (!selection?.model) return rows;
  const level = selection.thinking_level;
  const setting = (value: string, inherited: boolean) => inherited
    ? i18n.t("briefings:schedule.defaultValue", { value }) : value;
  if (selection.thinking_levels.length) {
    const value = level && selection.thinking_levels.includes(level)
      ? setting(thinkingLabel(level), !task.thinking_level) : i18n.t("briefings:schedule.unknownSetting");
    rows.push({
      key: "effort",
      label: i18n.t("briefings:schedule.effortLabel"),
      value,
      line: i18n.t("briefings:schedule.effort", { value }),
    });
  }
  const speed = selection.run_controls.find(control => control.id === "performance");
  const choice = speed?.choices.find(option => option.id === selection.run_options.performance);
  if (speed) {
    const value = choice ? setting(runChoiceLabel(speed, choice), !task.run_options?.performance) : i18n.t("briefings:schedule.unknownSetting");
    rows.push({
      key: "speed",
      label: i18n.t("briefings:schedule.speedLabel"),
      value,
      line: i18n.t("briefings:schedule.speed", { value }),
    });
  }
  return rows;
}

/** Only describe controls the host resolved against the current catalog. */
export function scheduledModelSettings(task: ScheduledTaskListItem): string[] {
  return scheduledModelRows(task).map(row => row.line);
}
