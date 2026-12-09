import { useCallback, useEffect, useRef, useState } from "react";
import type { LoupistBridge, ScheduledRun } from "../types";
import type { ChatSessions } from "./useChatSessions";
import { isEmptyChatThreadId } from "./emptyChat";

const windowVisible = () => document.visibilityState !== "hidden";

export const ACTIVE_POLL_MS = 2_000;
export const IDLE_POLL_MS = 30_000;

/** Discover native work without changing the selected Chat, draft or reader. */
export function useScheduledRuns(bridge: LoupistBridge, loupistId: string | null, chat: ChatSessions) {
  const tracked = useRef(new Map<string, ScheduledRun>());
  const inboxVersionRef = useRef(new Map<string, number>());
  const syncedVersionRef = useRef(new Map<string, number>());
  const [activity, setActivity] = useState<{ loupistId: string; titles: string[] } | null>(null);
  const { chatRegistry, runRegistry, setThreadsForLoupist, threadsByLoupistRef, activeThreadIdsRef, setActiveThreadForLoupist, readWorkspace } = chat;

  const hasPendingInbox = useCallback(
    (id: string) =>
      (inboxVersionRef.current.get(id) ?? 0) > (syncedVersionRef.current.get(id) ?? 0),
    [],
  );

  const markInboxDirty = useCallback((id: string) => {
    inboxVersionRef.current.set(id, (inboxVersionRef.current.get(id) ?? 0) + 1);
  }, []);

  /** Reads the Loupist's chats again; resolves with the ids the host has now. */
  const refreshThreads = useCallback(async (id: string) => {
    const versionAtStart = inboxVersionRef.current.get(id) ?? 0;
    // Captured before the read, so a session opened while it is in flight is not
    // treated as one the host deleted. A running turn's refresh must not close it.
    const presentAtRead = new Set((threadsByLoupistRef.current[id] ?? []).map((thread) => thread.id));
    const workspace = await readWorkspace(id);
    const known = new Set(workspace.threads.map((thread) => thread.id));
    const active = activeThreadIdsRef.current[id];
    // A session the host deleted (a scheduled run's, gone with its run or task) is not left open empty.
    const gone = Boolean(active && !isEmptyChatThreadId(active) && !known.has(active) && !chatRegistry.isActive(id, active)
      && presentAtRead.has(active));
    setThreadsForLoupist(id, (current) => {
      const canonical = workspace.threads.map((thread) => chatRegistry.reconcile(thread));
      const kept = current.filter((thread) => !known.has(thread.id) && (
        chatRegistry.isActive(id, thread.id) || !presentAtRead.has(thread.id)
      ));
      return [...canonical, ...kept];
    });
    if (gone && activeThreadIdsRef.current[id] === active) setActiveThreadForLoupist(id, null);
    const synced = syncedVersionRef.current.get(id) ?? 0;
    if (versionAtStart > synced) {
      syncedVersionRef.current.set(id, versionAtStart);
    }
    return known;
  }, [readWorkspace, chatRegistry, setThreadsForLoupist, threadsByLoupistRef, activeThreadIdsRef, setActiveThreadForLoupist]);

  useEffect(() => {
    if (!loupistId) return;
    let active = true;
    let polling = false;
    let repoll = false;
    let hasRunning = false;
    let lastPollFailed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refreshActiveAfterHostWrite = () =>
      refreshThreads(loupistId).then(
        () => {
          if (active && windowVisible() && hasPendingInbox(loupistId)) {
            scheduleNextPoll();
          }
        },
        () => {
          if (active && windowVisible()) {
            scheduleNextPoll();
          }
        },
      );
    const scheduleNextPoll = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!active || !windowVisible()) return;
      const delay = hasRunning || runRegistry.hasMemoryWaiters || hasPendingInbox(loupistId) || lastPollFailed
        ? ACTIVE_POLL_MS
        : IDLE_POLL_MS;
      timer = setTimeout(() => void poll(), delay);
    };
    const poll = async () => {
      if (!active || !windowVisible()) return;
      if (polling) {
        repoll = true;
        return;
      }
      clearTimeout(timer);
      timer = undefined;
      polling = true;
      const checkingMemory = runRegistry.hasMemoryWaiters;
      if (checkingMemory) void runRegistry.hydrateLoupist(loupistId);
      try {
        const runs = await bridge.scheduledTasksActivity({ loupist_id: loupistId });
        if (!active) return;
        lastPollFailed = false;
        const running = runs.filter((run) => run.status === "running");
        hasRunning = running.length > 0;
        const titles = running.map((run) => run.task_title);
        setActivity(current => {
          if (!titles.length) return null;
          if (current?.loupistId === loupistId && current.titles.length === titles.length
            && current.titles.every((title, index) => title === titles[index])) return current;
          return { loupistId, titles };
        });
        const previous = [...tracked.current.values()].filter((run) => run.loupist_id === loupistId);
        const changed = previous.length !== runs.length || runs.some((run) => {
          const saved = tracked.current.get(run.run_id);
          return !saved || saved.status !== run.status || saved.thread_id !== run.thread_id;
        });
        for (const run of running) chatRegistry.resumeScheduled(run);
        if (!checkingMemory && running.length > 0) void runRegistry.hydrateLoupist(loupistId);
        if (!windowVisible()) return;
        if (changed || hasPendingInbox(loupistId)) {
          await refreshThreads(loupistId);
          if (!active) return;
          // A failed refresh must leave the previous receipt set intact so the
          // next poll retries even when no run was ever observed live.
          for (const [id, run] of tracked.current) if (run.loupist_id === loupistId) tracked.current.delete(id);
          for (const run of runs) tracked.current.set(run.run_id, run);
        }
      } catch {
        lastPollFailed = true;
        // Retain run identities and retry; a discovery failure is not completion.
      } finally {
        polling = false;
        if (repoll && active && windowVisible()) {
          repoll = false;
          void poll();
        } else {
          scheduleNextPoll();
        }
      }
    };
    const flushOtherDirtyProfiles = () => {
      if (!windowVisible()) return;
      for (const [id, threads] of Object.entries(threadsByLoupistRef.current)) {
        if (id === loupistId || !threads || !hasPendingInbox(id)) continue;
        void refreshThreads(id).catch(() => undefined);
      }
    };
    const visibilityChanged = () => {
      if (windowVisible()) {
        void poll();
        flushOtherDirtyProfiles();
      } else {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const focused = () => {
      if (windowVisible()) {
        void poll();
        flushOtherDirtyProfiles();
      }
    };
    if (windowVisible()) void poll();
    document.addEventListener("visibilitychange", visibilityChanged);
    window.addEventListener("focus", focused);
    const stopWaiters = runRegistry.onMemoryWaiter?.(() => {
      if (active && windowVisible()) scheduleNextPoll();
    });
    const unsubscribe = bridge.onInboxChanged(event => {
      if (event.loupistId === loupistId) {
        markInboxDirty(loupistId);
        if (!windowVisible()) return;
        refreshActiveAfterHostWrite();
        void poll();
      } else if (threadsByLoupistRef.current[event.loupistId]) {
        markInboxDirty(event.loupistId);
        if (windowVisible()) {
          void refreshThreads(event.loupistId).catch(() => undefined);
        }
      }
    });
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibilityChanged);
      window.removeEventListener("focus", focused);
      stopWaiters?.();
      unsubscribe();
    };
  }, [bridge, chatRegistry, hasPendingInbox, loupistId, markInboxDirty, refreshThreads, runRegistry, threadsByLoupistRef]);

  return { refreshThreads, runningTitles: activity?.loupistId === loupistId ? activity.titles : undefined };
}
