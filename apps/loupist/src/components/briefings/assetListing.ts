import i18n, { type resources } from "@/i18n";
import type { AssetPage, AssetReferenceFields } from "../../contracts/assets";
import type { TaskSubject } from "../../contracts/generated/scheduled_tasks/types";
import type { ChatThread, ScheduledTaskListItem } from "../../types";
import { readSentence } from "../assets/assetText";
import { rowsFromFeed, worldChangeStatus } from "../assets/worldChanges";
import { listingExchange } from "../assets/listingExchange";
import { formatRowPreview } from "./briefFormat";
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
  return (fields: AssetReferenceFields, hideCommonStock = false) => {
    const { exchange } = listingExchange(fields, language);
    const type = fields.securityType?.trim();
    const key = type && types.get(type.toLowerCase());
    return [fields.ticker?.trim(), exchange, hideCommonStock && key === "commonStock" ? null : key ? t(`following.securityType.${key}`) : type].filter(Boolean).join(" · ") || null;
  };
}

/**
 * Clean subject label for Chat drafts: includes the ticker in parentheses when distinct from
 * the display name, without appending raw exchange codes (e.g. KP, KS, US).
 */
export function questionSubject(name: string, ticker?: string | null) {
  const cleanName = name.trim();
  const cleanTicker = ticker?.trim();
  if (!cleanTicker) return cleanName;
  if (cleanName.toLowerCase() === cleanTicker.toLowerCase()) return cleanName;
  if (cleanName.toLowerCase().includes(`(${cleanTicker.toLowerCase()})`)) return cleanName;
  return `${cleanName} (${cleanTicker})`;
}

/** Concise 1-line highlight of what the agent has learned about an asset, or null when none yet. */
export function assetRowHighlight(
  page: AssetPage | null | undefined,
  options?: { assetNames?: readonly string[]; language?: string },
): string | null {
  if (!page) return null;
  if (page.read?.latestMove) {
    const text = formatRowPreview(readSentence(page.read).text, options);
    if (text) return text;
  }
  const feedRows = rowsFromFeed(page.sinceRead?.changes ?? [], page.sinceRead?.lens ?? []);
  for (const feed of feedRows) {
    const cleaned = formatRowPreview(feed.proposition, options);
    if (!cleaned) continue;
    const combined = [worldChangeStatus(feed), cleaned].filter(Boolean).join(" · ");
    if (combined) return combined;
  }
  const firstReason = formatRowPreview(page.reasons[0]?.text, options);
  return firstReason || null;
}

function matchesTicker(title: string, ticker: string): boolean {
  const escaped = ticker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(title);
}

/** Related non-home research sessions linked via notes, tasks, memory/evidence refs, or title. */
export function relatedResearchSessions(
  threads: readonly ChatThread[],
  input: {
    assetId: string;
    name: string;
    rawName?: string;
    ticker?: string | null;
    aliases?: readonly string[];
    entityId?: string | null;
    originChatIds?: readonly (string | undefined)[];
    taskThreadIds?: readonly (string | null | undefined)[];
    limit?: number;
  },
): ChatThread[] {
  const linkedIds = new Set(
    [...(input.originChatIds ?? []), ...(input.taskThreadIds ?? [])]
      .filter((id): id is string => typeof id === "string" && id.trim().length > 0),
  );
  const nameNeedles = [...new Set(
    [input.name, input.rawName, ...(input.aliases ?? [])]
      .map(value => value?.trim().toLowerCase() ?? "")
      .filter(value => value.length >= 2),
  )];
  const ticker = input.ticker?.trim() ?? "";
  const entityId = input.entityId?.trim() ?? "";
  const seen = new Set<string>();
  const matched: ChatThread[] = [];
  for (const thread of threads) {
    if (thread.home || seen.has(thread.id)) continue;
    const byId = linkedIds.has(thread.id);
    const byMessage = !byId && thread.messages.some(message =>
      message.memory_refs?.some(ref =>
        Boolean(entityId) && (ref.knowledge?.objectId === entityId || ref.knowledge?.recordId === entityId),
      ) || message.evidence_refs?.some(ref =>
        ref.tool_name === "asset_page_read" && ref.excerpt.includes(input.assetId),
      ),
    );
    const titleLower = thread.title.toLowerCase();
    const byTitle = !byId && !byMessage && (
      nameNeedles.some(needle => titleLower.includes(needle))
      || (ticker.length >= 2 && matchesTicker(thread.title, ticker))
    );
    if (byId || byMessage || byTitle) {
      seen.add(thread.id);
      matched.push(thread);
    }
  }
  return matched
    .sort((left, right) => (Date.parse(right.updated_at) || 0) - (Date.parse(left.updated_at) || 0))
    .slice(0, input.limit ?? 5);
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
  assetName?: string | readonly (string | null | undefined)[] | null,
): ScheduledTaskListItem[] {
  const candidates = Array.isArray(assetName) ? assetName : [assetName];
  const normalizedNames = new Set(
    candidates
      .map(value => (typeof value === "string" ? value.trim().toLowerCase() : ""))
      .filter(Boolean),
  );
  return tasks
    .filter(task => {
      if (unreadableTask(task) || task.declined_in_visit !== undefined || task.kind === "briefing" || task.status === "completed") {
        return false;
      }
      if (taskCovers(task, assetId)) return true;
      return normalizedNames.size > 0
        && Boolean(task.subjects?.some(subject => "name" in subject && normalizedNames.has(subject.name.trim().toLowerCase())));
    })
    .sort((left, right) =>
      assetTaskRank(left) - assetTaskRank(right)
      || scheduledTaskTitle(left).localeCompare(scheduledTaskTitle(right)),
    );
}
