import i18n from "@/i18n";
import { formatNumber } from "@/i18n/format";
import { title as factChanges } from "../../agent/watch-presets/fact-changes.json";
import { title as filingsAndResults } from "../../agent/watch-presets/filings-and-results.json";
import { title as morningSummary } from "../../agent/watch-presets/morning-summary.json";
import { title as priceMove } from "../../agent/watch-presets/price-move.json";
import { title as resultsFollowUp } from "../../agent/watch-presets/results-follow-up.json";
import { title as thesisLines } from "../../agent/watch-presets/thesis-lines.json";
import { title as weekInReview } from "../../agent/watch-presets/week-in-review.json";
import type { LearningPresetId, TaskSubject, WatchPreset } from "../contracts/generated";
import type { ScheduledTask } from "../types";
import { LEARNING_PRESETS, limitLearningPresetTitle } from "./learningPresets";

const HOST_BRIEFING_TITLE = "Briefings";
const HOST_EVENING_TITLE = "Evening briefing";

const WATCH_TITLES = {
  "fact-changes": [factChanges, "briefings:schedule.factChanges"],
  "filings-and-results": [filingsAndResults, "briefings:schedule.presetTitle.filings-and-results"],
  "morning-summary": [morningSummary, "briefings:schedule.morningStarter.title"],
  "price-move": [priceMove, "briefings:schedule.priceMoves"],
  "results-follow-up": [resultsFollowUp, "briefings:schedule.presetTitle.results-follow-up"],
  "thesis-lines": [thesisLines, "briefings:schedule.presetTitle.thesis-lines"],
  "week-in-review": [weekInReview, "briefings:schedule.presetTitle.week-in-review"],
} as const satisfies Record<Exclude<WatchPreset, "asset-daily">, readonly [string, string]>;

type TitleDetails = { kind: string; title: string; program?: { preset?: string } }
  & Partial<Pick<ScheduledTask, "edition" | "preset" | "prompt">>;

// The stored brief provides the original slot value, even if the asset was
// renamed or removed. Matching the expanded title keeps user edits verbatim.
const LEARNING_TITLES = new Map(Object.entries(LEARNING_PRESETS).map(([id, { title, brief }]) => {
  const slot = title.match(/\{\w+\}/)?.[0];
  const pattern = brief.split(/(\{\w+\})/).map((part, index) =>
    index % 2 === 0 ? part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : part === slot ? "(.+)" : ".+",
  ).join("");
  return [id, { title, slot, brief: new RegExp(`^${pattern}$`, "u") }] as const;
}));

/** Translate host titles while preserving titles edited by the user. */
export function scheduledTaskTitle({ kind, title, edition, preset, program, prompt }: TitleDetails): string {
  const watch = preset && preset !== "asset-daily" ? WATCH_TITLES[preset] : undefined;
  if (watch && title === watch[0]) return i18n.t(watch[1]);
  const learningId = kind === "learning" ? program?.preset ?? preset : undefined;
  const learning = learningId ? LEARNING_TITLES.get(learningId) : undefined;
  if (learning?.slot && prompt) {
    const value = learning.brief.exec(prompt)?.[1];
    if (value && title === limitLearningPresetTitle(learning.title.replace(learning.slot, () => value))) {
      return limitLearningPresetTitle(i18n.t(`briefings:schedule.learningTitle.${learningId as LearningPresetId}`, { value }));
    }
  }
  if (kind === "briefing") {
    const defaultTitle = !title.trim() || title === HOST_BRIEFING_TITLE;
    if (title === HOST_EVENING_TITLE || (defaultTitle && edition === "evening")) {
      return i18n.t("briefings:legacyTitle.evening");
    }
    if (defaultTitle) return i18n.t("briefings:legacyTitle.morning");
  }
  return title;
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
export function localizeTriggerReading(reading: string | null | undefined, evidence?: unknown): string {
  if (evidence && typeof evidence === "object" && "reading_key" in evidence) {
    const key = evidence.reading_key;
    if (key === "noAssetBeyondBand" || key === "noLevelCrossed" || key === "noVolumeSpike"
      || key === "noNewItem" || key === "noNewFact" || key === "recordedStartingPoint") {
      return i18n.t(`briefings:schedule.checkReading.${key}`);
    }
    if (key === "recordedListedItems" && "reading_params" in evidence) {
      const params = evidence.reading_params;
      if (params && typeof params === "object" && "count" in params && typeof params.count === "number") {
        return i18n.t("briefings:schedule.checkReading.recordedListedItems", { count: params.count, formattedCount: formatNumber(params.count) });
      }
    }
  }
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

export type SubjectChipModel = { key: string; label: string; index: number; assetId?: string };

function subjectChipEntry(
  subject: TaskSubject,
  index: number,
  names: ReadonlyMap<string, string>,
  removed: string,
): SubjectChipModel {
  if ("asset" in subject) {
    const label = names.get(subject.asset);
    return { key: `asset:${subject.asset}:${index}`, label: label || removed, index, ...(label ? { assetId: subject.asset } : {}) };
  }
  if ("name" in subject) {
    return { key: `name:${index}`, label: subject.name, index };
  }
  if ("world" in subject) {
    return { key: `world:${index}`, label: i18n.t("briefings:schedule.learning.subjectWorld"), index };
  }
  return { key: `lens:${index}`, label: i18n.t("briefings:schedule.learning.subjectLens"), index };
}

/**
 * Editable subject chips keeping a strict 1-to-1 identity and original index with
 * `subjects` (no display deduplication) so removing a chip removes the exact entry.
 */
export function editableSubjectChips(
  subjects: readonly TaskSubject[] | undefined,
  names: ReadonlyMap<string, string>,
): SubjectChipModel[] {
  const removed = i18n.t("briefings:schedule.check.removedAsset");
  return (subjects ?? []).map((subject, index) => subjectChipEntry(subject, index, names, removed));
}

/** Three unique display subject chips on a row, then a count. Deduplicates case-insensitively with Unicode NFC normalization. */
export function subjectChipModel(
  subjects: readonly TaskSubject[] | undefined,
  names: ReadonlyMap<string, string>,
  limit = 3,
): { shown: SubjectChipModel[]; extra: number } {
  const seenLabels = new Set<string>();
  const all: SubjectChipModel[] = [];
  for (const chip of editableSubjectChips(subjects, names)) {
    const normalized = chip.label.normalize("NFC").trim().toLocaleLowerCase();
    if (!normalized || seenLabels.has(normalized)) continue;
    seenLabels.add(normalized);
    all.push(chip);
  }
  const cap = Math.max(0, limit);
  return { shown: all.slice(0, cap), extra: Math.max(0, all.length - cap) };
}
