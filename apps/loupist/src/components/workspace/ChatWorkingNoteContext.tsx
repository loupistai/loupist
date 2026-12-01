import { formatDateTime } from "@/i18n/format";
import i18n, { useTranslation } from "@/i18n";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MessageSquareIcon, RefreshCwIcon } from "lucide-react";
import { knowledgeLocationFromReference } from "../../knowledge/location";
import { bodyWithoutRepeatedTitle } from "../../knowledge/reading";
import { errorMessage } from "../../lib/errors";
import { isEmptyChatThreadId } from "../../app/emptyChat";
import type { KnowledgeReference, LoupistBridge, WorkingNote } from "../../types";
import { Button } from "../ui/button";
import { SafeMessageResponse } from "../chat/SafeMessageResponse";
import { useOpen } from "../navigation/Open";

const t = i18n.getFixedT(null, "chat");
const savedAt = (value: number) => formatDateTime(value, { dateStyle: "medium", timeStyle: "short" });

const lensUseLabel = (status: string) =>
  ({
    considered: t("chatWorkingContext.considered"),
    applied: t("chatWorkingContext.applied"),
    adapted: t("chatWorkingContext.adapted"),
    rejected: t("chatWorkingContext.rejected"),
    available: t("chatWorkingContext.available"),
    archived: t("chatWorkingContext.archived"),
    unresolved: t("chatWorkingContext.unresolved"),
  })[status] ?? t("chatWorkingContext.saved");

export type ChatWorkingNoteState = {
  loupistId: string;
  chatId: string;
  note: WorkingNote | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
  askForChange: () => void;
  registerAskForChange: (handler: (() => void) | null) => void;
};

const ChatWorkingNoteContext = createContext<ChatWorkingNoteState | null>(null);

export const useChatWorkingNote = () => useContext(ChatWorkingNoteContext);

/**
 * Subscribes once per active (loupistId, chatId) to the current conversation's Working Note
 * and shares that generation-guarded state between the chat header pill and the Work side panel.
 */
export function ChatWorkingNoteProvider({
  bridge,
  loupistId,
  chatId,
  isRunning,
  updateKey,
  children,
}: {
  bridge: LoupistBridge;
  loupistId: string;
  chatId: string;
  isRunning: boolean;
  updateKey: string;
  children: ReactNode;
}) {
  useTranslation("chat");
  const [note, setNote] = useState<WorkingNote | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const generation = useRef(0);
  const askHandlerRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    setNote(null);
    setError(null);
  }, [loupistId, chatId]);

  useEffect(() => {
    const ticket = ++generation.current;
    if (isRunning) return;
    if (!loupistId || !chatId || isEmptyChatThreadId(chatId)) {
      setNote(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    void bridge.knowledgeWorkingNotes({ loupistId, chatId })
      .then((page) => {
        if (ticket !== generation.current) return;
        setNote(page.current);
        setError(null);
      })
      .catch((cause) => {
        if (ticket === generation.current) setError(errorMessage(cause, t("chatWorkingContext.couldNotLoadTheWorkingNote")));
      })
      .finally(() => {
        if (ticket === generation.current) setLoading(false);
      });
    return () => { generation.current += 1; };
  }, [bridge, loupistId, chatId, isRunning, updateKey, refreshTick]);

  const refresh = useCallback(() => setRefreshTick((value) => value + 1), []);
  const registerAskForChange = useCallback((handler: (() => void) | null) => {
    askHandlerRef.current = handler;
  }, []);
  const askForChange = useCallback(() => { askHandlerRef.current?.(); }, []);

  const value = useMemo<ChatWorkingNoteState>(() => ({
    loupistId,
    chatId,
    note,
    error,
    loading,
    refresh,
    askForChange,
    registerAskForChange,
  }), [loupistId, chatId, note, error, loading, refresh, askForChange, registerAskForChange]);

  return <ChatWorkingNoteContext.Provider value={value}>{children}</ChatWorkingNoteContext.Provider>;
}

/** Builds the exact Source, World, and Lens references attached to a Working Note. */
export function workingNoteEvidence(note: WorkingNote | null): { reference: KnowledgeReference; label: string }[] {
  if (!note?.inputs) return [];
  return [
    ...(note.inputs.sources ?? []).map((source, index) => ({
      label: source.attribution ? t("chatWorkingContext.attributedSource", { attribution: source.attribution }) : t("chatWorkingContext.numberedSource", { value1: index + 1 }),
      reference: { kind: "source" as const, recordId: source.recordId, revisionId: source.revisionId, objectId: source.spanId, spanId: source.spanId, receiptId: source.receiptId },
    })),
    ...(note.inputs.worlds ?? []).map((world, index) => ({
      label: t("chatWorkingContext.numberedWorld", { value1: index + 1 }),
      reference: { kind: "world" as const, recordId: world.recordId, revisionId: world.revisionId, objectId: world.recordId },
    })),
    ...(note.inputs.lenses ?? []).map((lens, index) => ({
      label: t("chatWorkingContext.numberedLens", { value1: index + 1, value2: lensUseLabel(lens.status) }),
      reference: { kind: "lens" as const, recordId: lens.recordId, revisionId: lens.revisionId, objectId: lens.recordId },
    })),
  ];
}

/** Inline Working Note reader rendered inside the unified Work side panel tab. */
export function WorkspaceWorkingNote({
  bridge,
  loupistId,
  threadId,
  recordId,
  workspacePath,
  onAdvanceRecordId,
  onAskForChange,
}: {
  bridge: LoupistBridge;
  loupistId: string;
  threadId: string;
  /** Optional persisted Working Note record ID; resolved by owner + ID rather than silently substituting a successor. */
  recordId?: string;
  workspacePath?: string;
  /** Advances the Work tab's persisted selection when the user opens the latest note. */
  onAdvanceRecordId?: (recordId: string) => void;
  onAskForChange?: () => void;
}) {
  useTranslation("chat");
  const open = useOpen();
  const shared = useChatWorkingNote();
  const useShared = Boolean(shared && shared.loupistId === loupistId && shared.chatId === threadId);
  const [localCurrent, setLocalCurrent] = useState<WorkingNote | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localLoading, setLocalLoading] = useState(false);
  const [pinnedState, setPinnedState] = useState<{
    key: string;
    note: WorkingNote | null;
    missing: boolean;
    error: string | null;
    loading: boolean;
  } | null>(null);
  const [tick, setTick] = useState(0);
  const generation = useRef(0);
  const pinnedGeneration = useRef(0);

  useEffect(() => {
    if (useShared) return;
    const ticket = ++generation.current;
    if (!loupistId || !threadId || isEmptyChatThreadId(threadId)) {
      setLocalCurrent(null);
      setLocalError(null);
      setLocalLoading(false);
      return;
    }
    setLocalLoading(true);
    void bridge.knowledgeWorkingNotes({ loupistId, chatId: threadId })
      .then((page) => {
        if (ticket !== generation.current) return;
        setLocalCurrent(page.current);
        setLocalError(null);
      })
      .catch((cause) => {
        if (ticket === generation.current) setLocalError(errorMessage(cause, t("chatWorkingContext.couldNotLoadTheWorkingNote")));
      })
      .finally(() => {
        if (ticket === generation.current) setLocalLoading(false);
      });
    return () => { generation.current += 1; };
  }, [useShared, bridge, loupistId, threadId, tick]);

  const currentNote = useShared ? shared!.note : localCurrent;
  const currentError = useShared ? shared!.error : localError;
  const currentLoading = useShared ? shared!.loading : localLoading;

  // When a specific recordId is selected and does not match the thread's current note,
  // resolve it explicitly by owner + ID instead of silently substituting a successor note.
  const needsPinnedLookup = Boolean(recordId && currentNote?.researchId !== recordId);
  const pinnedKey = `${loupistId}\0${recordId ?? ""}`;
  useEffect(() => {
    if (!needsPinnedLookup || !recordId || !loupistId) {
      setPinnedState(null);
      return;
    }
    const ticket = ++pinnedGeneration.current;
    setPinnedState({ key: pinnedKey, note: null, missing: false, error: null, loading: true });
    void bridge.knowledgeWorkingNoteRead({ loupistId, noteId: recordId })
      .then((found) => {
        if (ticket !== pinnedGeneration.current) return;
        setPinnedState({ key: pinnedKey, note: found, missing: false, error: null, loading: false });
      })
      .catch((cause) => {
        if (ticket !== pinnedGeneration.current) return;
        const message = errorMessage(cause, t("chatWorkingContext.couldNotLoadTheWorkingNote"));
        const isMissing = /not found/iu.test(message);
        setPinnedState({ key: pinnedKey, note: null, missing: isMissing, error: message, loading: false });
      });
    return () => { pinnedGeneration.current += 1; };
  }, [bridge, loupistId, needsPinnedLookup, pinnedKey, recordId, tick]);

  const activePinned = needsPinnedLookup && pinnedState?.key === pinnedKey ? pinnedState : null;
  const note = needsPinnedLookup ? (activePinned?.note ?? null) : currentNote;
  const error = needsPinnedLookup ? (activePinned?.error ?? null) : currentError;
  const loading = needsPinnedLookup ? (activePinned?.loading ?? true) : currentLoading;
  const isSuperseded = Boolean(recordId && currentNote && currentNote.researchId !== recordId);
  const refresh = () => {
    if (useShared) shared!.refresh();
    setTick((value) => value + 1);
  };
  const askForChange = onAskForChange ?? (useShared ? shared!.askForChange : undefined);
  const evidence = workingNoteEvidence(note);

  if (error && !note) {
    return (
      <div className="artifact-panel-state" role="alert">
        <strong>{error}</strong>
        {isSuperseded && currentNote && onAdvanceRecordId ? (
          <Button type="button" variant="outline" size="sm" onClick={() => onAdvanceRecordId(currentNote.researchId)}>
            {t("workVersions.backToCurrent")}
          </Button>
        ) : (
          <Button type="button" variant="outline" size="sm" onClick={refresh}>{t("chatWorkingContext.tryAgain")}</Button>
        )}
      </div>
    );
  }
  if (!note) {
    return (
      <div className="artifact-empty workspace-empty">
        <p>{loading ? t("workList.loading") : t("chatWorkingContext.theCurrentResearchNoteForThisConversation")}</p>
      </div>
    );
  }

  return (
    <article className="working-note workspace-working-note" data-working-note-id={note.researchId} aria-label={t("chatWorkingContext.workingNote")}>
      <header className="workspace-working-note-head">
        <div>
          <h2 className="workspace-working-note-title">{note.title || t("chatWorkingContext.workingNote")}</h2>
          <span className="working-note-date">{t("chatWorkingContext.updatedDate", { date: savedAt(note.recordedAtMs) })}</span>
        </div>
        {isSuperseded && currentNote && onAdvanceRecordId ? (
          <Button type="button" variant="ghost" size="sm" onClick={() => onAdvanceRecordId(currentNote.researchId)}>
            {t("workVersions.backToCurrent")}
          </Button>
        ) : null}
        <Button type="button" variant="ghost" size="icon-sm" aria-label={t("workspaceFiles.refreshFiles")} title={t("workspaceFiles.refreshFiles")} disabled={loading} onClick={refresh}>
          <RefreshCwIcon className={loading ? "reader-refreshing" : undefined} />
        </Button>
      </header>
      {note.changeSummary.trim() ? <p className="note-change-summary">{note.changeSummary}</p> : null}
      {error ? <p className="working-context-error" role="alert">{error}</p> : null}
      <div className="workspace-file-markdown">
        <SafeMessageResponse key={note.researchId} text={bodyWithoutRepeatedTitle(note.title, note.markdown)} isAnimating={false} workspacePath={workspacePath} />
      </div>
      {evidence.length ? (
        <section className="workspace-working-note-evidence" aria-label={t("chatWorkingContext.noteEvidence")}>
          <h3>{t("chatWorkingContext.evidenceUsed")}</h3>
          <ul>
            {evidence.map(({ reference, label }) => (
              <li key={`${reference.kind}:${reference.recordId}:${reference.revisionId}:${reference.objectId}`}>
                <Button variant="link" disabled={!open} onClick={() => void open?.({ kind: "memory", location: knowledgeLocationFromReference(loupistId, reference), title: label }).catch(() => undefined)}>{label}</Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {askForChange ? (
        <div className="working-note-actions">
          <Button type="button" variant="ghost" size="sm" onClick={askForChange}>
            <MessageSquareIcon />{t("chatWorkingContext.askForAChange")}
          </Button>
        </div>
      ) : null}
    </article>
  );
}
