import i18n, { type resources } from "@/i18n";
import type { AssetPricePoint, AssetReferenceFields, AssetStoredPrice } from "../../contracts/assets";
import type { TaskSubject } from "../../contracts/generated/scheduled_tasks/types";
import type { ScheduledTaskListItem } from "../../types";
import { listingExchange } from "../assets/listingExchange";
import { scheduledTaskTitle, unreadableTask } from "./scheduledPresentation";

type SecurityType = keyof typeof resources.en.briefings.following.securityType;
const types = new Map<string, SecurityType>([
  ["common stock", "commonStock"],
  ["preferred stock", "preferredStock"], ["preference", "preferredStock"],
  ["etf", "etf"], ["exchange traded fund", "etf"], ["exchange traded funds", "etf"],
  ["etp", "etp"], ["etf/etp", "etp"], ["exchange traded product", "etp"],
  ["etn", "etn"],
  ["adr", "americanDepositaryReceipt"], ["gdr", "globalDepositaryReceipt"],
  ["depositary receipt", "depositaryReceipt"], ["depositary receipts", "depositaryReceipt"],
  ["canadian dr", "canadianDepositaryReceipt"], ["cedear", "cedear"],
  ["reit", "reit"], ["fund", "fund"], ["mutual fund", "mutualFund"],
  ["index", "index"], ["equity index", "equityIndex"],
  ["bond", "bond"], ["bond/note", "bond"], ["note", "note"],
  ["priv placement", "privatePlacement"],
  ["warrant", "warrant"], ["right", "right"], ["unit", "unit"],
  ["unit investment trust", "unitInvestmentTrust"], ["partnership shares", "partnershipShares"],
  ["future", "future"], ["single stock future", "singleStockFuture"],
  ["option", "option"], ["equity option", "equityOption"],
  ["us domestic", "usDomesticBond"], ["canadian", "canadianBond"],
]);

/** Format generic listing labels with the interface language, keeping the provider's reference fields intact. */
export function listingLabel(language: string) {
  const t = i18n.getFixedT(language, "briefings");
  return (fields: AssetReferenceFields) => {
    const { exchange } = listingExchange(fields, language);
    const type = fields.securityType?.trim();
    const key = type && types.get(type.toLowerCase());
    return [fields.ticker?.trim(), exchange, key ? t(`following.securityType.${key}`) : type].filter(Boolean).join(" · ") || null;
  };
}

const subjectAsset = (subject: TaskSubject) => "asset" in subject ? subject.asset : null;

function taskCovers(task: Pick<ScheduledTaskListItem, "subjects" | "trigger">, assetId: string) {
  if (task.subjects?.some(subject => subjectAsset(subject) === assetId)) return true;
  const ids = task.trigger?.args.asset_ids;
  return Array.isArray(ids) && ids.includes(assetId);
}

export type FollowingBadge = { kind: "check" | "watch" | "daily"; count: number; failing: boolean };

/** Whether a task is the active, confirmed single-asset Track daily preset for this asset. */
export function isTrackDailyForAsset(
  task: Pick<ScheduledTaskListItem, "status" | "kind" | "preset" | "subjects" | "awaiting_confirmation">,
  assetId: string,
): boolean {
  return (
    task.status === "active"
    && !task.awaiting_confirmation
    && task.kind === "learning"
    && task.preset === "asset-daily"
    && task.subjects?.length === 1
    && subjectAsset(task.subjects[0]!) === assetId
  );
}

/** Active single-asset Track daily preset task(s) for this asset, shared by the badge and Unfollow. */
export function trackDailyFor(assetId: string, tasks: readonly ScheduledTaskListItem[]): ScheduledTaskListItem[] {
  return tasks.filter(task => isTrackDailyForAsset(task, assetId));
}

/** Active checks, watches and a daily learning task for one followed asset. */
export function followingBadges(assetId: string, tasks: readonly ScheduledTaskListItem[]): FollowingBadge[] {
  const active = tasks.filter(task => task.status === "active");
  const checks = active.filter(task => Boolean(task.trigger) && taskCovers(task, assetId));
  const watches = active.filter(task => {
    const watched = task.kind !== "learning" && Boolean(task.preset) && taskCovers(task, assetId);
    const custom = task.kind !== "learning" && !task.trigger && task.subjects?.some(subject => subjectAsset(subject) === assetId);
    return watched || custom;
  });
  const daily = trackDailyFor(assetId, active);
  const badges: FollowingBadge[] = [];
  if (checks.length) badges.push({ kind: "check", count: checks.length, failing: checks.some(task => task.trigger?.state === "failing") });
  if (watches.length) badges.push({ kind: "watch", count: watches.length, failing: false });
  if (daily.length) badges.push({ kind: "daily", count: 1, failing: false });
  return badges;
}

function assetTaskRank(task: ScheduledTaskListItem) {
  if (task.awaiting_confirmation) return 0;
  if (task.latest_run?.status === "running" || task.status === "active") return 1;
  return 2;
}

/**
 * Live scheduled tasks attached to one asset: matches `subjects.asset`, `trigger.args.asset_ids`,
 * and case-insensitive `subjects.name`. Excludes unreadable, declined, briefing, and completed rows.
 */
export function assetTasksFor(
  assetId: string,
  tasks: readonly ScheduledTaskListItem[],
  assetName?: string | null,
): ScheduledTaskListItem[] {
  const normalizedName = assetName?.trim().toLowerCase() || "";
  return tasks
    .filter(task => {
      if (unreadableTask(task) || task.declined_in_visit !== undefined || task.kind === "briefing" || task.status === "completed") {
        return false;
      }
      if (taskCovers(task, assetId)) return true;
      return Boolean(normalizedName)
        && Boolean(task.subjects?.some(subject => "name" in subject && subject.name.trim().toLowerCase() === normalizedName));
    })
    .sort((left, right) =>
      assetTaskRank(left) - assetTaskRank(right)
      || scheduledTaskTitle(left.kind, left.title, left.edition, left.preset).localeCompare(scheduledTaskTitle(right.kind, right.title, right.edition, right.preset)),
    );
}

const exchangeZones: Record<string, string> = Object.fromEntries(
  Object.entries({
    "America/New_York": [
      "US", "USA", "UA", "UN", "UQ", "UW", "NASDAQ", "NYSE", "AMEX", "ARCA", "NYSEARCA",
      "BATS", "CBOE", "NMS", "NGM", "NCM", "NYQ", "ASE", "PCX", "XNAS", "XNYS", "XASE", "ARCX",
    ],
    "Asia/Seoul": ["KR", "KS", "KP", "KQ", "KRX", "KOSPI", "KOSDAQ", "KONEX", "KSC", "KOE", "XKRX"],
    "Asia/Tokyo": ["JP", "JT", "XTKS"],
    "Europe/London": ["LN", "XLON"],
  }).flatMap(([zone, exchanges]) => exchanges.map(exchange => [exchange, zone])),
);

function tradingDay(date: string, exchange?: string | null) {
  const civil = /^(\d{4})[-/]?(\d{2})[-/]?(\d{2})(?:$|[T ])/u.exec(date);
  if (!civil) return "";
  const zone = exchangeZones[exchange?.trim().toUpperCase() ?? ""];
  if (zone && /(?:Z|[+-]\d{2}:?\d{2})$/iu.test(date)) {
    const instant = Date.parse(date);
    if (!Number.isFinite(instant)) return "";
    const parts = new Intl.DateTimeFormat("en", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(instant);
    return ["year", "month", "day"].map(key => parts.find(part => part.type === key)?.value).join("-");
  }
  return civil.slice(1).join("-");
}

/** Find the last available close strictly before the quote's listing session. */
export function priceChange(price: Pick<AssetStoredPrice, "value" | "date">, points: readonly AssetPricePoint[], exchange?: string | null) {
  const day = tradingDay(price.date, exchange);
  let previous: { value: number; date: string } | undefined;
  let previousDay = "";
  for (const point of points) {
    const candidate = tradingDay(point.date, exchange);
    if (candidate > previousDay && candidate < day && point.close !== undefined && Number.isFinite(point.close)) {
      previous = { date: point.date, value: point.close };
      previousDay = candidate;
    }
  }
  if (!previous) return null;
  const delta = price.value - previous.value;
  const percent = previous.value === 0 ? null : delta / Math.abs(previous.value);
  return { delta, percent, date: previous.date };
}
