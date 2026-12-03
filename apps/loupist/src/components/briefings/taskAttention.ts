import type { AttentionItem } from "../../contracts/attention";
import type { ScheduledTask } from "../../types";

const taskKinds = new Set<AttentionItem["kind"]>(["proposal", "taskPaused", "triggerFailing", "triggerUpdate", "watchQuiet", "watchLoud"]);

/** Schedule, asset, and conversation controls act on the displayed task revision. */
export function taskAttentionFor(items: readonly AttentionItem[], task: ScheduledTask) {
  return items.find(item => taskKinds.has(item.kind) && item.loupistId === task.loupist_id
    && item.recordId === task.id && item.expectedRevision === task.revision);
}
