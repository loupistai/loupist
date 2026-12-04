import { formatNumber } from "@/i18n/format";
import i18n, { useTranslation } from "@/i18n";
import { useEffect, useRef, useState } from "react";
import { CheckIcon, XIcon } from "lucide-react";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { Textarea } from "@/components/ui/textarea";
import type { BotInboxHold, BotInboxState, ModelCatalog } from "../../types";
import type { ChatSubmission } from "../../chat/submission";
import { MEMORY_BUSY, REPLY_FAILED, REPLY_STOPPED, type QueueHold } from "../../chat/draftSession";
import { AsOfTag } from "./ComposerAsOf";

const t = i18n.getFixedT(null, "chat");

export type BotQueuedItem = ChatSubmission & {
  inboxState?: BotInboxState;
  holdReason?: BotInboxHold | null;
  attachmentCount?: number;
  userMessageId?: string | null;
  mutating?: boolean;
};

export type BotQueueControls = {
  items: readonly BotQueuedItem[];
  models: ModelCatalog["models"];
  holdReason?: QueueHold;
  offline: boolean;
  canSendNow: boolean;
  claimingId?: string | null;
  /** Durable user_message_id -> client_uuid mapping so admitted turns reuse the queued turn's React key. */
  userMessageToClientUuid?: ReadonlyMap<string, string>;
  editingDrafts?: Readonly<Record<string, string>>;
  onBeginEdit?: (id: string) => boolean;
  onEditDraftChange?: (id: string, draft: string) => void;
  onCancelEdit?: (id: string) => void;
  onRemove: (id: string) => void;
  onEdit: (id: string, text: string) => void;
  onSendNow: (id: string) => void;
};

type Props = {
  item: BotQueuedItem;
  isFirstHeld: boolean;
  modelName: string | null;
  holdReason?: QueueHold;
  offline: boolean;
  canSendNow: boolean;
  claiming?: boolean;
  editDraft?: string;
  waitingQuestion: boolean;
  waitingApproval: boolean;
  onBeginEdit?: () => boolean;
  onEditDraftChange?: (draft: string) => void;
  onCancelEdit?: () => void;
  onEdit: (text: string) => void;
  onRemove: () => void;
  onSendNow: () => void;
};

export function BotQueuedTurn({
  item,
  isFirstHeld,
  modelName,
  holdReason,
  offline,
  canSendNow,
  claiming = false,
  editDraft,
  waitingQuestion,
  waitingApproval,
  onBeginEdit,
  onEditDraftChange,
  onCancelEdit,
  onEdit,
  onRemove,
  onSendNow,
}: Props) {
  useTranslation("chat");
  const isInterrupted = item.inboxState === "interrupted";
  const isClaiming = claiming
    || item.inboxState === "claiming"
    || item.inboxState === "admitted"
    || item.inboxState === "completed"
    || item.inboxState === "stopped"
    || item.inboxState === "failed";
  const actionsDisabled = isClaiming || Boolean(item.mutating);
  const sessionControlled = Boolean(onBeginEdit && onEditDraftChange);
  const [localEditing, setLocalEditing] = useState(false);
  const [localDraft, setLocalDraft] = useState(item.text);
  const editing = !isInterrupted && (sessionControlled ? editDraft !== undefined : localEditing);
  const draft = sessionControlled ? (editDraft ?? item.text) : localDraft;
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);

  useEffect(() => {
    if (editing) {
      editorRef.current?.focus();
      editorRef.current?.setSelectionRange(draft.length, draft.length);
    } else if (returnFocus.current) {
      returnFocus.current = false;
      editButtonRef.current?.focus();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- places the caret when editing opens, not on every keystroke.
  }, [editing]);

  const updateDraft = (next: string) => {
    if (sessionControlled) onEditDraftChange!(next);
    else setLocalDraft(next);
  };

  const cancelEdit = () => {
    returnFocus.current = true;
    if (sessionControlled) {
      onCancelEdit?.();
    } else {
      setLocalDraft(item.text);
      setLocalEditing(false);
    }
  };

  const totalAttachments = Math.max(item.files.length, item.attachmentCount ?? 0);

  const commit = () => {
    if (isClaiming) return;
    const next = draft.trim();
    if (!next && totalAttachments === 0) return;
    returnFocus.current = true;
    onEdit(next);
    if (!sessionControlled) setLocalEditing(false);
  };

  const beginEdit = () => {
    if (actionsDisabled || isInterrupted) return;
    if (sessionControlled) {
      onBeginEdit!();
    } else {
      setLocalDraft(item.text);
      setLocalEditing(true);
    }
  };

  const imageFiles = item.files.filter((file) => file.mediaType.startsWith("image/") && file.url);
  const otherFilesCount = Math.max(0, totalAttachments - imageFiles.length);
  const effectiveHold: BotInboxHold | QueueHold =
    item.holdReason !== undefined ? item.holdReason : (holdReason ?? null);
  const isHeld = item.inboxState ? item.inboxState === "held" : Boolean(holdReason && holdReason !== MEMORY_BUSY);

  const statusText = isInterrupted
    ? t("botQueued.interruptedRecovery")
    : isClaiming
      ? t("botQueued.starting")
      : isHeld
        ? effectiveHold === "offline"
          ? t("botQueued.waitingOffline")
          : effectiveHold === "reply_stopped" || effectiveHold === REPLY_STOPPED
            ? t("botQueued.pausedStopped")
            : effectiveHold === "reply_failed" || effectiveHold === REPLY_FAILED
              ? t("botQueued.pausedFailed")
              : effectiveHold === "interrupted"
                ? t("botQueued.pausedInterrupted")
                : effectiveHold === "setup_failed"
                  ? t("botQueued.pausedSetupFailed")
                  : effectiveHold === "history_changed"
                    ? t("botQueued.pausedHistoryChanged")
                    : typeof effectiveHold === "string" && effectiveHold
                      ? effectiveHold
                      : t("botQueued.pausedStopped")
        : waitingQuestion
          ? t("botQueued.waitingForAnswer")
          : waitingApproval
            ? t("botQueued.waitingForApproval")
            : offline
              ? t("botQueued.waitingOffline")
              : effectiveHold === MEMORY_BUSY
                ? t("chatView.waitingForMemory")
                : t("botQueued.upNext");

  const displayText = item.text || (isInterrupted ? t("botQueued.interruptedTurnFallback") : "");

  const contextParts = [
    modelName === null ? t("chatPendingQueue.unavailableModel") : "",
    item.privateChat ? t("chatPendingQueue.memoryOff") : "",
    otherFilesCount > 0 ? t("chatPendingQueue.files", { count: otherFilesCount, formattedCount: formatNumber(otherFilesCount) }) : "",
    item.pins.length > 0 ? t("chatPendingQueue.pins", { count: item.pins.length, formattedCount: formatNumber(item.pins.length) }) : "",
    item.selectedArtifact ? t("chatPendingQueue.selectedWork") : "",
  ].filter(Boolean);

  const showResume = isFirstHeld && isHeld && !offline && canSendNow && !isClaiming;
  const statusIsLive = waitingQuestion || waitingApproval || isHeld || isInterrupted;

  return (
    <article className="message user" data-turn-message="" data-bot-queued-message="">
      {imageFiles.length > 0 ? (
        <div className="sent-images" aria-label={t("chatMessageCard.messageAttachments")}>
          {imageFiles.map((file, index) => (
            <span key={`${file.filename ?? "image"}-${index}`} className="sent-image" title={file.filename ?? t("chatComposer.attachmentName")}>
              <img src={file.url} alt="" />
            </span>
          ))}
        </div>
      ) : null}
      <Message from="user" className="max-w-full">
        <MessageContent className="message-content overflow-visible">
          {editing ? (
            <div className="bot-queued-edit-box">
              <Textarea
                ref={editorRef}
                className="bot-queued-editor"
                aria-label={t("chatPendingQueue.queuedMessageText")}
                value={draft}
                onChange={(event) => updateDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    commit();
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    cancelEdit();
                  }
                }}
              />
              <div className="bot-queued-edit-actions">
                <button
                  type="button"
                  aria-label={t("chatPendingQueue.saveQueuedMessage")}
                  onClick={commit}
                  disabled={(!draft.trim() && totalAttachments === 0) || isClaiming}
                >
                  <CheckIcon aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label={t("chatPendingQueue.cancelEdit")}
                  onClick={cancelEdit}
                >
                  <XIcon aria-hidden="true" />
                </button>
              </div>
            </div>
          ) : (
            <>
              {item.asOf ? <div className="message-as-of"><AsOfTag asOf={item.asOf} kind="request" /></div> : null}
              {displayText ? <p className="message-user-text">{displayText}</p> : null}
            </>
          )}
        </MessageContent>
      </Message>
      <div className="bot-queued-meta" data-print="omit">
        <span className="bot-queued-status" role={statusIsLive ? "status" : undefined}>
          {statusText}
        </span>
        {contextParts.length > 0 ? <span className="bot-queued-context">{contextParts.join(" · ")}</span> : null}
        {!editing && !isInterrupted ? (
          <div className="bot-queued-actions">
            {showResume ? (
              <button type="button" className="bot-queued-action bot-queued-resume" disabled={actionsDisabled} onClick={onSendNow}>
                {t("botQueued.sendNow")}
              </button>
            ) : null}
            <button
              ref={editButtonRef}
              type="button"
              className="bot-queued-action"
              aria-label={t("chatPendingQueue.editQueuedMessage")}
              disabled={actionsDisabled}
              onClick={beginEdit}
            >
              {t("chatMessageCard.edit")}
            </button>
            <button
              type="button"
              className="bot-queued-action"
              aria-label={t("chatPendingQueue.removeQueuedMessage")}
              disabled={actionsDisabled}
              onClick={onRemove}
            >
              {t("botQueued.remove")}
            </button>
          </div>
        ) : null}
      </div>
    </article>
  );
}
