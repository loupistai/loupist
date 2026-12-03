import { createContext, useCallback, useMemo } from "react";
import type { LoupistBridge, ScheduledTaskListItem } from "../../types";
import { refreshAttention, useAttentionState } from "../../app/useAttention";

type Tasks = ReadonlyMap<string, ScheduledTaskListItem>;
export const BotScheduleTasks = createContext<{ tasks?: Tasks; unavailable?: boolean; refresh?: () => void }>({});

export function useBotScheduleTasks(bridge: LoupistBridge | undefined, owner: string) {
  const { snapshot, error } = useAttentionState(bridge);
  const unavailable = Boolean(error || snapshot?.unavailableScopes.some(scope => typeof scope === "object" && scope.loupist === owner));
  const tasks = useMemo(() => {
    if (!snapshot) return undefined;
    return new Map(snapshot.tasks.filter(task => task.loupist_id === owner).map(task => [task.id, task]));
  }, [snapshot, owner]);
  const refresh = useCallback(() => { if (bridge) refreshAttention(bridge); }, [bridge]);
  return useMemo(() => ({ tasks, unavailable, refresh }), [tasks, unavailable, refresh]);
}
