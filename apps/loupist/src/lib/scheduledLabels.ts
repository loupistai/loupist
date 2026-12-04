import i18n from "@/i18n";
import type { TaskSubject } from "../contracts/generated";

const HOST_BRIEFING_TITLE = "Briefings";
const HOST_EVENING_TITLE = "Evening briefing";

/** Translate host titles while preserving titles edited by the user. */
export function scheduledTaskTitle(kind: string, title: string, edition?: string | null, preset?: string | null) {
  const saved = title.trim();
  if (preset === "morning-summary" && saved === "Morning overnight summary") return i18n.t("briefings:schedule.morningStarter.title");
  if (kind === "briefing") {
    if (saved === HOST_EVENING_TITLE || ((!saved || saved === HOST_BRIEFING_TITLE) && edition === "evening")) {
      return i18n.t("briefings:legacyTitle.evening");
    }
    if (!saved || saved === HOST_BRIEFING_TITLE) return i18n.t("briefings:legacyTitle.morning");
  }
  return title;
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
