import i18n, { useTranslation } from "@/i18n";
import { useState, type ReactNode } from "react";
import { waitedOnChatTitle } from "../../app/chatTitle";
import { useGo } from "../navigation/Open";
import type { ReplyPhase } from "../../chat/replyPhase";
import type { ChatThread } from "../../types";
import { ContextTitle, titlePlaceholder } from "../ui/context-title";
import { Ticker, TurnGlyph, useArrived } from "./turnMotion";

const t = i18n.getFixedT(null, "chat");

function BlockingChatLink({ thread }: { thread: ChatThread }) {
  const go = useGo();
  const title = waitedOnChatTitle(thread);
  return go
    ? <a href="#" onClick={event => { event.preventDefault(); go({ kind: "chat", threadId: thread.id }); }}>{title}</a>
    : <span>{title}</span>;
}

type SavingProps = {
  phase: Extract<ReplyPhase, "saving" | "saving_blocked">;
  /** The conversation the save waits for, when the host named one. */
  blockingChat?: ChatThread;
  /** Skips this reply's save; absent while the composer holds Skip saving for a save on the stream. */
  onSkip?: () => void;
  skipping?: boolean;
};

/**
 * The saving line (docs/ui/chat-answer.md#saving-and-the-end): one line in the settled
 * row, in the place the receipt takes when the save ends. Its text is replaced in
 * place when the save starts or stops waiting on another conversation; the line
 * itself, its glyph and Skip saving stay where they are.
 */
export function ReplySaving({ phase, blockingChat, onSkip, skipping = false }: SavingProps) {
  useTranslation("chat");
  const arrived = useArrived();
  const blocked = phase === "saving_blocked";
  return <div className="turn-live reply-saving" data-kind="saving" data-sheen="" data-enter={arrived || undefined} role="status">
    <span className="turn-live-glyph" aria-hidden="true"><TurnGlyph glyph="memory" /></span>
    <Ticker id={blocked ? `blocked:${blockingChat?.id ?? ""}` : "saving"} className="turn-live-text reply-saving-text">
      <span className="turn-live-label">
        {blocked
          ? blockingChat
            ? <ContextTitle template={t("memorySaving.waitingForChat", { title: titlePlaceholder })} title={waitedOnChatTitle(blockingChat)}><BlockingChatLink thread={blockingChat} /></ContextTitle>
            : t("memorySaving.waitingForOthers")
          : t("memorySaving.label")}
      </span>
    </Ticker>
    {onSkip ? <button type="button" className="turn-live-skip" title={t("memorySaving.skipDetail")} disabled={skipping} onClick={onSkip}>{t("memorySaving.skip")}</button> : null}
  </div>;
}

/**
 * The place in the settled row that the saving line and then the receipt take. A
 * reply that was seen saving keeps the place's room when the receipt has nothing
 * to say, so the controls after it stay where they were.
 */
export function ReplySaveSlot({ saving, announce, children }: { saving: ReactNode; announce?: boolean; children: ReactNode }) {
  const [held, setHeld] = useState(Boolean(saving));
  if (saving && !held) setHeld(true);
  return <div className="reply-save-slot" aria-live={announce ? "polite" : undefined} data-held={held || undefined} data-saving={saving ? "" : undefined}>{saving || children}</div>;
}
