import i18n, { useTranslation } from "@/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import type { LoupistCreateRequest, LoupistImportRequest, LoupistBridge, LoupistSummary } from "../types";
import { errorMessage } from "../lib/errors";
import { EMPTY_CHAT_THREAD_ID, emptyChatThread, isEmptyChatThreadId } from "./emptyChat";
import type { ChatSessions } from "./useChatSessions";

type LoupistDirectoryDeps = {
  chat: ChatSessions;
  /** Closes native browser tabs and drops all workspace sessions of a loupist. */
  removeLoupistSessions: (loupistId: string) => Promise<void>;
  /** Hides the workspace panel. */
  closeWorkspace: () => void;
  /** Invoked when a loupist selection starts (e.g. to close thread dialogs). */
  onSelectionStarted: () => void;
  onFolderReconnected?: () => void;
};

function withoutDeleted(
  items: readonly LoupistSummary[],
  deletedIds: ReadonlySet<string>,
): LoupistSummary[] {
  return deletedIds.size === 0 ? items as LoupistSummary[] : items.filter((item) => !deletedIds.has(item.id));
}

/** Merges an older list snapshot with newer local membership changes without dropping additions or resurrecting deletions. */
function mergeListSnapshot(
  current: readonly LoupistSummary[],
  snapshot: readonly LoupistSummary[],
  deletedIds: ReadonlySet<string>,
): LoupistSummary[] {
  const currentById = new Map(current.map((item) => [item.id, item]));
  const merged = snapshot
    .filter((item) => !deletedIds.has(item.id))
    .map((item) => currentById.get(item.id) ?? item);
  for (const item of current) {
    // `current` can still hold an id that this session already deleted; a stale
    // snapshot must not put that Loupist back into the switcher.
    if (deletedIds.has(item.id) || merged.some((existing) => existing.id === item.id)) continue;
    merged.push(item);
  }
  return merged;
}

/** Loupist list, selection, and lifecycle actions. */
export function useLoupistDirectory(
  bridge: LoupistBridge,
  { chat, removeLoupistSessions, closeWorkspace, onSelectionStarted, onFolderReconnected }: LoupistDirectoryDeps,
) {
  useTranslation();
  const [loupists, setLoupists] = useState<LoupistSummary[]>([]);
  const [selectedLoupist, setSelectedLoupist] = useState<LoupistSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [failedSelectionId, setFailedSelectionId] = useState<string | null>(null);
  const [mutationBusy, setMutationBusy] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const loupistsRef = useRef(loupists);
  const selectedLoupistRef = useRef(selectedLoupist);
  const listRevisionRef = useRef(0);
  const deletedLoupistIdsRef = useRef(new Set<string>());
  // A list or selection write that landed before this render can still mention a
  // deleted id. Drop it before paint so the header cannot show a removed Loupist.
  const deletedIds = deletedLoupistIdsRef.current;
  if (deletedIds.size > 0 && loupists.some((item) => deletedIds.has(item.id))) {
    const visible = loupists.filter((item) => !deletedIds.has(item.id));
    loupistsRef.current = visible;
    setLoupists(visible);
  } else {
    loupistsRef.current = loupists;
  }
  if (selectedLoupist && deletedIds.has(selectedLoupist.id)) {
    selectedLoupistRef.current = null;
    setSelectedLoupist(null);
  } else {
    selectedLoupistRef.current = selectedLoupist;
  }
  const mutationBusyRef = useRef(false);
  const loupistSelectionRequestRef = useRef(0);
  const desiredLoupistIdRef = useRef<string | null>(null);
  const desiredThreadIdRef = useRef<string | undefined>(undefined);
  const { chatRegistry, runRegistry, pendingSaves, hydrateThreadsForLoupist, setActiveThreadForLoupist, readWorkspace } =
    chat;

  const selectedOwner = selectedLoupist?.id;
  useEffect(() => {
    if (!selectedOwner) return;
    const refresh = () => { void pendingSaves.refreshWaiting(selectedOwner).catch(() => undefined); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [pendingSaves, selectedOwner]);

  const refreshLoupistAvailability = useCallback(
    async (loupistId: string) => {
      const revision = listRevisionRef.current;
      const next = await bridge.loupistList();
      if (listRevisionRef.current !== revision) {
        // A mutation landed while loupistList was in flight; discard the stale snapshot.
        return loupistsRef.current.find((loupist) => loupist.id === loupistId) ?? null;
      }
      const visible = withoutDeleted(next, deletedLoupistIdsRef.current);
      const refreshed = visible.find((loupist) => loupist.id === loupistId) ?? null;
      loupistsRef.current = visible;
      setLoupists(visible);
      if (refreshed && desiredLoupistIdRef.current === loupistId) {
        setSelectedLoupist((current) => {
          const updated = current?.id === loupistId ? refreshed : current;
          selectedLoupistRef.current = updated;
          return updated;
        });
      }
      return refreshed;
    },
    [bridge],
  );

  /** Applies a workspace snapshot recovered by the run registry. */
  const applyRecoveredLoupist = useCallback((loupist: LoupistSummary) => {
    if (desiredLoupistIdRef.current === loupist.id) {
      selectedLoupistRef.current = loupist;
      setSelectedLoupist(loupist);
    }
  }, []);

  const selectLoupist = useCallback(
    async (loupistId: string, threadId?: string) => {
      const requestId = ++loupistSelectionRequestRef.current;
      const changingLoupist = desiredLoupistIdRef.current !== null;
      desiredLoupistIdRef.current = loupistId;
      desiredThreadIdRef.current = threadId;
      setLoading(true);
      setError(null);
      setFailedSelectionId(null);
      setMutationError(null);
      if (changingLoupist) closeWorkspace();
      onSelectionStarted();
      try {
        await pendingSaves.whenListening(loupistId);
        if (requestId !== loupistSelectionRequestRef.current) return;
        const workspace = await readWorkspace(loupistId);
        if (requestId !== loupistSelectionRequestRef.current) return;
        const nextThreads = workspace.threads.map((thread) =>
          chatRegistry.reconcile(thread),
        );
        chatRegistry.ensure(emptyChatThread(loupistId));
        const previousActive = threadId ?? chat.activeThreadIdsRef.current[loupistId];
        // Opening a Loupist lands on its home Thread unless a saved Chat or an
        // unsent new Chat was open there before.
        const home = nextThreads.find((thread) => thread.home)?.id;
        const nextActive = isEmptyChatThreadId(previousActive) || nextThreads.some(
          (thread) => thread.id === previousActive,
        )
          ? (previousActive ?? null)
          : (home ?? nextThreads[0]?.id ?? EMPTY_CHAT_THREAD_ID);
        selectedLoupistRef.current = workspace.loupist;
        setSelectedLoupist(workspace.loupist);
        hydrateThreadsForLoupist(loupistId, nextThreads);
        setActiveThreadForLoupist(loupistId, nextActive);
        return true;
      } catch (cause) {
        if (requestId !== loupistSelectionRequestRef.current) return;
        setError(errorMessage(cause, i18n.t("app:useLoupistDirectory.couldNotOpenThisLoupist")));
        setFailedSelectionId(loupistId);
        return false;
      } finally {
        if (requestId === loupistSelectionRequestRef.current) setLoading(false);
      }
    },
    [
      chat.activeThreadIdsRef,
      readWorkspace,
      chatRegistry,
      pendingSaves,
      closeWorkspace,
      onSelectionStarted,
      setActiveThreadForLoupist,
      hydrateThreadsForLoupist,
    ],
  );

  useEffect(() => {
    let active = true;
    const revision = listRevisionRef.current;
    const restore = async () => {
      if (!active) return;
      try {
        const next = await bridge.loupistList();
        if (!active) return;
        const deleted = deletedLoupistIdsRef.current;
        const resolved = listRevisionRef.current === revision
          ? withoutDeleted(next, deleted)
          : mergeListSnapshot(loupistsRef.current, next, deleted);
        loupistsRef.current = resolved;
        setLoupists((current) => listRevisionRef.current === revision
          ? resolved
          : mergeListSnapshot(current, next, deletedLoupistIdsRef.current));
        // Sample live runs after listing their owners and before restoring the transcript.
        if (resolved.length) await runRegistry.hydrateActivities(resolved.map((loupist) => loupist.id));
        if (!active || desiredLoupistIdRef.current !== null) return;
        const currentList = withoutDeleted(loupistsRef.current, deletedLoupistIdsRef.current);
        let last: unknown;
        try { last = JSON.parse(localStorage.getItem("loupist.lastConversation") ?? "null"); } catch { /* Ignore obsolete preferences. */ }
        const restored = Array.isArray(last) ? currentList.find(item => item.id === last[0] && item.availability.status === "available") : undefined;
        const first = restored ??
          currentList.find((loupist) => loupist.availability.status === "available") ??
          currentList[0];
        if (first) await selectLoupist(first.id, restored && Array.isArray(last) && typeof last[1] === "string" ? last[1] : undefined);
        else setLoading(false);
      } catch (cause) {
        if (!active || desiredLoupistIdRef.current !== null) return;
        setError(errorMessage(cause, i18n.t("app:useLoupistDirectory.couldNotLoadYourLoupists")));
        setLoading(false);
      }
    };
    queueMicrotask(() => { void restore(); });
    return () => {
      active = false;
    };
  }, [bridge, runRegistry, selectLoupist]);

  const addLoupist = async (request: LoupistCreateRequest) => {
    if (mutationBusy || mutationBusyRef.current) return null;
    mutationBusyRef.current = true;
    setLoading(true);
    setMutationBusy(true);
    setMutationError(null);
    try {
      const added = await bridge.loupistCreate(request);
      listRevisionRef.current += 1;
      deletedLoupistIdsRef.current.delete(added.id);
      setLoupists((current) => {
        const updated = current.some((loupist) => loupist.id === added.id)
          ? current.map((loupist) => (loupist.id === added.id ? added : loupist))
          : [...current, added];
        loupistsRef.current = updated;
        return updated;
      });
      await selectLoupist(added.id);
      return added.id;
    } catch (cause) {
      setMutationError(
        errorMessage(cause, i18n.t("app:useLoupistDirectory.couldNotPrepareThisAgent")),
      );
      setLoading(false);
      return null;
    } finally {
      mutationBusyRef.current = false;
      setMutationBusy(false);
    }
  };

  const importLoupist = async (request: LoupistImportRequest) => {
    if (mutationBusy || mutationBusyRef.current) return false;
    mutationBusyRef.current = true;
    setLoading(true);
    setMutationBusy(true);
    setMutationError(null);
    try {
      const imported = await bridge.loupistImport(request);
      listRevisionRef.current += 1;
      deletedLoupistIdsRef.current.delete(imported.id);
      setLoupists((current) => {
        const updated = [...current.filter((loupist) => loupist.id !== imported.id), imported];
        loupistsRef.current = updated;
        return updated;
      });
      await selectLoupist(imported.id);
      return true;
    } catch (cause) {
      setMutationError(errorMessage(cause, i18n.t("onboarding:appDialogs.couldNotImportThisFolder")));
      setLoading(false);
      return false;
    } finally {
      mutationBusyRef.current = false;
      setMutationBusy(false);
    }
  };

  const reconnectLoupist = async (workspace_path: string) => {
    if (!selectedLoupist || mutationBusy || mutationBusyRef.current) return false;
    const loupistId = selectedLoupist.id;
    mutationBusyRef.current = true;
    setMutationBusy(true);
    setMutationError(null);
    try {
      const updated = await bridge.loupistReconnect({ loupist_id: loupistId, workspace_path });
      const activeThread = chat.activeThreadIdsRef.current[loupistId] ?? undefined;
      await removeLoupistSessions(loupistId);
      chat.removeLoupist(loupistId);
      onFolderReconnected?.();
      listRevisionRef.current += 1;
      setLoupists((current) => {
        const next = current.map((item) => item.id === loupistId ? updated : item);
        loupistsRef.current = next;
        return next;
      });
      if (desiredLoupistIdRef.current === loupistId) await selectLoupist(loupistId, activeThread);
      return true;
    } catch (cause) { setMutationError(errorMessage(cause, i18n.t("app:useLoupistDirectory.couldNotReconnectThisFolder"))); return false; }
    finally { mutationBusyRef.current = false; setMutationBusy(false); }
  };

  const deleteLoupist = async () => {
    if (!selectedLoupist || mutationBusy || mutationBusyRef.current) return;
    const loupistAtStart = selectedLoupist;
    mutationBusyRef.current = true;
    setMutationBusy(true);
    setMutationError(null);
    try {
      await bridge.loupistDelete({ loupist_id: loupistAtStart.id });
      await removeLoupistSessions(loupistAtStart.id);
      listRevisionRef.current += 1;
      deletedLoupistIdsRef.current.add(loupistAtStart.id);
      const currentLoupists = loupistsRef.current;
      const deletedIndex = currentLoupists.findIndex((loupist) => loupist.id === loupistAtStart.id);
      const next = currentLoupists.filter((loupist) => loupist.id !== loupistAtStart.id);
      loupistsRef.current = next;
      setLoupists((current) => {
        const filtered = current.filter((loupist) => loupist.id !== loupistAtStart.id);
        loupistsRef.current = filtered;
        return filtered;
      });
      chat.removeLoupist(loupistAtStart.id);

      // Clear the committed deleted Loupist even if a mid-delete switch to another Loupist failed.
      // The ref can disagree with state for one render; the updater still drops this id.
      const selectedId = selectedLoupistRef.current?.id;
      if (selectedId === loupistAtStart.id) {
        selectedLoupistRef.current = null;
        closeWorkspace();
      }
      setSelectedLoupist((current) => {
        if (current?.id !== loupistAtStart.id) return current;
        selectedLoupistRef.current = null;
        return null;
      });

      const desired = desiredLoupistIdRef.current;
      if (desired === loupistAtStart.id || (desired === null && selectedId === loupistAtStart.id)) {
        loupistSelectionRequestRef.current += 1;
        desiredLoupistIdRef.current = null;

        const replacement =
          next[Math.min(Math.max(deletedIndex, 0), next.length - 1)] ?? next[0];
        if (replacement) await selectLoupist(replacement.id);
        else setLoading(false);
      }
    } catch (cause) {
      setMutationError(errorMessage(cause, i18n.t("app:useLoupistDirectory.couldNotDeleteThisAgent")));
    } finally {
      mutationBusyRef.current = false;
      setMutationBusy(false);
    }
  };

  const updateLoupist = useCallback((updated: LoupistSummary) => {
    setLoupists((current) => {
      const next = current.map((loupist) => (loupist.id === updated.id ? updated : loupist));
      loupistsRef.current = next;
      return next;
    });
    if (desiredLoupistIdRef.current === updated.id) {
      selectedLoupistRef.current = updated;
      setSelectedLoupist(updated);
    }
  }, []);

  /** A Loupist Rust created outside this hook (a shared Loupist added as new) joins the list and opens. */
  const adoptLoupist = useCallback((adopted: LoupistSummary) => {
    listRevisionRef.current += 1;
    deletedLoupistIdsRef.current.delete(adopted.id);
    setLoupists((current) => {
      const next = [...current.filter((loupist) => loupist.id !== adopted.id), adopted];
      loupistsRef.current = next;
      return next;
    });
    return selectLoupist(adopted.id);
  }, [selectLoupist]);

  const retrySelection = useCallback(() => {
    const target = failedSelectionId;
    if (!target) return;
    return selectLoupist(target, desiredThreadIdRef.current);
  }, [failedSelectionId, selectLoupist]);

  const keepCurrentLoupist = useCallback(() => {
    desiredLoupistIdRef.current = selectedLoupist?.id ?? null;
    setFailedSelectionId(null);
    setError(null);
  }, [selectedLoupist]);

  const recordLastModel = useCallback((loupistId: string, profileId: string) => {
    setSelectedLoupist((current) => {
      if (current?.id !== loupistId) return current;
      const updated = { ...current, last_model_profile_id: profileId };
      selectedLoupistRef.current = updated;
      return updated;
    });
    setLoupists((current) => {
      const next = current.map((loupist) =>
        loupist.id === loupistId
          ? { ...loupist, last_model_profile_id: profileId }
          : loupist,
      );
      loupistsRef.current = next;
      return next;
    });
  }, []);

  return {
    loupists,
    selectedLoupist,
    loading,
    error,
    failedSelectionId,
    retrySelection,
    keepCurrentLoupist,
    setError,
    mutationBusy,
    mutationError,
    setMutationError,
    desiredLoupistIdRef,
    refreshLoupistAvailability,
    applyRecoveredLoupist,
    selectLoupist,
    addLoupist,
    importLoupist,
    reconnectLoupist,
    deleteLoupist,
    updateLoupist,
    adoptLoupist,
    recordLastModel,
  };
}

export type LoupistDirectory = ReturnType<typeof useLoupistDirectory>;
