import i18n from "@/i18n";
import type { TaskSubject } from "../contracts/generated";

const HOST_BRIEFING_TITLE = "Briefings";
const HOST_EVENING_TITLE = "Evening briefing";

/** Keep saved task names and translate the briefing titles supplied by the host. */
export function scheduledTaskTitle(kind: string, title: string, edition?: string | null) {
  const saved = title.trim();
  if (kind === "briefing" && (edition === "evening" || saved === HOST_EVENING_TITLE)) return i18n.t("briefings:evening");
  if (kind === "briefing" && (!saved || saved === HOST_BRIEFING_TITLE)) return i18n.t("briefings:schedule.kind.briefing");
  return title;
}

type SubjectChipModel = { key: string; label: string; assetId?: string };

/** Three subject chips on a row, then a count. A missing asset has a label and no link. */
export function subjectChipModel(subjects: readonly TaskSubject[] | undefined, names: ReadonlyMap<string, string>, limit = 3): { shown: SubjectChipModel[]; extra: number } {
  const removed = i18n.t("briefings:schedule.check.removedAsset");
  const all = (subjects ?? []).map((subject, index): SubjectChipModel => {
    if ("asset" in subject) {
      const label = names.get(subject.asset);
      return { key: `asset:${subject.asset}`, label: label || removed, ...(label ? { assetId: subject.asset } : {}) };
    }
    if ("name" in subject) return { key: `name:${index}`, label: subject.name };
    if ("world" in subject) return { key: `world:${subject.world}`, label: i18n.t("briefings:schedule.learning.subjectWorld") };
    const id = "lens" in subject ? subject.lens : String(index);
    return { key: `lens:${id}`, label: i18n.t("briefings:schedule.learning.subjectLens") };
  });
  const cap = Math.max(0, limit);
  return { shown: all.slice(0, cap), extra: Math.max(0, all.length - cap) };
}
