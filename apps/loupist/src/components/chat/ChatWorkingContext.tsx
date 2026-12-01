import { formatDateTime } from "@/i18n/format";
import i18n, { useTranslation } from "@/i18n";
import { knowledgeLocationFromReference } from "../../knowledge/location";
import { bodyWithoutRepeatedTitle } from "../../knowledge/reading";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { FileTextIcon, MessageSquareIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { SafeMessageResponse } from "./SafeMessageResponse";
import { OpenProvider, useGo, useOpen, useOpenDismissing } from "../navigation/Open";
import { errorMessage } from "../../lib/errors";
import { isEmptyChatThreadId } from "../../app/emptyChat";
import type { LoupistBridge, WorkingNote } from "../../types";
import { useChatWorkingNote, workingNoteEvidence } from "../workspace/ChatWorkingNoteContext";

const t = i18n.getFixedT(null, "chat");

type Props = {
  bridge: LoupistBridge;
  loupistId: string;
  chatId: string;
  isRunning: boolean;
  updateKey: string;
  onAskForChange: () => void;
  children: ReactNode;
};

const savedAt = (value: number) => formatDateTime(value, { dateStyle: "medium", timeStyle: "short" });

/** Mounted per conversation, so a delayed response cannot replace another chat's note. */
export function ChatWorkingContext({ bridge, loupistId, chatId, isRunning, updateKey,
  onAskForChange, children }: Props) {
  useTranslation("chat");
  const parent = useOpen();
  const go = useGo();
  const shared = useChatWorkingNote();
  const useShared = Boolean(shared && shared.loupistId === loupistId && shared.chatId === chatId);
  const [localNote, setLocalNote] = useState<WorkingNote | null>(null);
  const [readerOpen, setReaderOpen] = useState(false);
  // Whatever the note opens shows beside the chat, so the note steps out of the way first.
  const open = useOpenDismissing(useCallback(() => setReaderOpen(false), []));
  const [localError, setLocalError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const generation = useRef(0);
  // "Ask for a change" puts the request in the composer once the note has closed: while it is open, its focus
  // trap would pull focus back, and closing would return it to the note's button.
  const asking = useRef(false);

  // Register the composer focus/draft handler with the shared provider so the Work side panel's
  // "Ask for a change" action focuses this chat's composer without opening a modal dialog.
  useEffect(() => {
    if (!useShared || !shared) return;
    shared.registerAskForChange(onAskForChange);
    return () => shared.registerAskForChange(null);
  }, [useShared, shared, onAskForChange]);

  useEffect(() => {
    if (useShared) return;
    const ticket = ++generation.current;
    if (isRunning) return;
    if (!chatId || isEmptyChatThreadId(chatId)) return;
    void bridge.knowledgeWorkingNotes({ loupistId, chatId })
      .then((page) => {
        if (ticket !== generation.current) return;
        setLocalNote(page.current);
        setLocalError(null);
      }).catch((cause) => {
        if (ticket === generation.current) setLocalError(errorMessage(cause, t("chatWorkingContext.couldNotLoadTheWorkingNote")));
      });
    return () => { generation.current += 1; };
  }, [useShared, bridge, loupistId, chatId, isRunning, updateKey, refresh]);

  const note = useShared ? shared!.note : localNote;
  const error = useShared ? shared!.error : localError;
  const retry = useShared ? shared!.refresh : () => setRefresh((value) => value + 1);
  const evidence = workingNoteEvidence(note);
  const openNote = () => {
    if (useShared && go && note) {
      go({ kind: "working-note", recordId: note.researchId });
      return;
    }
    setReaderOpen(true);
  };

  return (
    <div className="chat-working-context">
      {note ? <div className="working-context-tabs">
        <Button size="sm" variant="ghost" onClick={openNote}><FileTextIcon />{t("chatWorkingContext.workingNote")}</Button>
      </div> : null}
      {error ? <div className="working-context-error" role="alert">{error}<Button variant="ghost" size="sm" onClick={retry}>{t("chatWorkingContext.tryAgain")}</Button></div> : null}
      <div className="working-context-conversation">{children}</div>
      {!useShared ? <Dialog open={readerOpen} onOpenChange={setReaderOpen}>
        <DialogContent className="working-note-dialog sm:max-w-2xl" onCloseAutoFocus={(event) => {
          if (!asking.current) return;
          asking.current = false;
          event.preventDefault();
          onAskForChange();
        }}>
          <DialogHeader><DialogTitle>{note?.title ?? t("chatWorkingContext.workingNote")}</DialogTitle>
          <DialogDescription>{t("chatWorkingContext.theCurrentResearchNoteForThisConversation")}</DialogDescription></DialogHeader>
          {note ? <article className="working-note" aria-label={t("chatWorkingContext.workingNote")}>
            <span className="working-note-date">{t("chatWorkingContext.updatedDate", { date: savedAt(note.recordedAtMs) })}</span>
            {note.changeSummary.trim() ? <p className="note-change-summary">{note.changeSummary}</p> : null}
            <OpenProvider open={open}><SafeMessageResponse key={note.researchId} text={bodyWithoutRepeatedTitle(note.title, note.markdown)} isAnimating={false} /></OpenProvider>
            {evidence.length ? <section aria-label={t("chatWorkingContext.noteEvidence")}><h3>{t("chatWorkingContext.evidenceUsed")}</h3><ul>{evidence.map(({ reference, label }) => <li key={`${reference.kind}:${reference.recordId}:${reference.revisionId}:${reference.objectId}`}>
              <Button variant="link" disabled={!parent} onClick={() => void open({ kind: "memory", location: knowledgeLocationFromReference(loupistId, reference), title: label }).catch(() => undefined)}>{label}</Button>
            </li>)}</ul></section> : null}
          </article> : null}
          {error ? <p className="working-context-error" role="alert">{error}</p> : null}
          {note ? <div className="working-note-actions">
              <Button variant="ghost" size="sm" onClick={() => { asking.current = true; setReaderOpen(false); }}><MessageSquareIcon />{t("chatWorkingContext.askForAChange")}</Button>
            </div> : null}
        </DialogContent>
      </Dialog> : null}
    </div>
  );
}
