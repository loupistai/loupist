import { refreshAttention, useAttentionState } from "../../app/useAttention";
import type { LoupistBridge, ScheduledTask } from "../../types";

export function useScheduledTaskSnapshot(bridge: LoupistBridge | undefined, owner: string | undefined, taskId: string) {
  const { snapshot, error } = useAttentionState(bridge);
  const partial = snapshot?.unavailableScopes.some(scope => typeof scope === "object" && scope.loupist === owner);
  const task = snapshot?.tasks.find(row => row.loupist_id === owner && (row.id === taskId || row.confirmed_proposal_id === taskId))
    ?? (snapshot && !partial && !error ? null : undefined);
  return { task, readFailed: Boolean(error || partial), reload: () => bridge && refreshAttention(bridge) };
}

/** Confirmation increments the task revision and separately records the draft it approved. */
export function proposalWasReplaced(
  receipt: { task_id: string; revision: number; awaiting_confirmation?: boolean },
  task: Pick<ScheduledTask, "id" | "revision" | "awaiting_confirmation" | "confirmed_proposal_id" | "confirmed_proposal_revision">,
) {
  if (!receipt.awaiting_confirmation) return false;
  if (task.awaiting_confirmation) return task.revision !== receipt.revision;
  return task.confirmed_proposal_revision !== undefined && (
    (task.confirmed_proposal_id ?? task.id) !== receipt.task_id || task.confirmed_proposal_revision !== receipt.revision
  );
}
