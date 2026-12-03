import i18n, { useTranslation } from "@/i18n";
import { ArrowDownIcon } from "lucide-react";
import { useState } from "react";
import type { ChatMessage } from "../../types";
import { useConversationScroll, useConversationState } from "../ai-elements/conversation";
import { useExtensionAvailability } from "../../app/extensionAvailability";
import { isRunningPhase, isSavingPhase, replyPhaseOf, type ReplyPhase } from "../../chat/replyPhase";
import { clockLabel, useNow } from "../../chat/runStatus";
import { deriveTurnStatus, useLastActivity } from "../../chat/turnView";

const t = i18n.getFixedT(null, "chat");

export type ChatRunStatus = {
  running: boolean;
  /** A stop was requested and the host has not confirmed it. */
  stopping?: boolean;
};

type Props = {
  /** The latest reply, when it is the latest message. */
  message?: ChatMessage;
  run?: ChatRunStatus;
};

/** The live label and the clock of a running reply; the one part of the control that redraws every second. */
function RunningNews({ message, run }: { message: ChatMessage; run?: ChatRunStatus }) {
  const { customConnections } = useExtensionAvailability();
  const now = useNow(true);
  const lastActivityAt = useLastActivity(message);
  const { footer } = deriveTurnStatus({ message, customConnections: customConnections || message.progress?.approvals?.some(row => row.state === "waiting"), now, lastActivityAt, stopping: Boolean(run?.stopping), retry: { attempt: 1, offered: false } });
  if (footer.kind !== "live") return null;
  const waiting = footer.line.kind === "waiting";
  return <span className="chat-status-pill-label" data-tone={waiting ? "you" : undefined} aria-hidden="true">
    {waiting ? <><span className="turn-live-dot" />{footer.line.label}</>
      // The label gives way with an ellipsis; the clock always stays whole.
      : <><span className="chat-status-pill-text">{footer.line.label}</span>{" · "}<span className="chat-status-pill-clock">{clockLabel(now - footer.sinceMs)}</span></>}
  </span>;
}

/**
 * What is new below, by the phase of the latest reply (docs/ui/chat-answer.md#scroll).
 * A reply that ended while the reader was away says how it ended; one that was
 * already settled when the reader scrolled up has no news.
 */
function news(phase: ReplyPhase, endedWhileAway: boolean): string | null {
  if (isSavingPhase(phase)) return t("memorySaving.label");
  if (phase === "failed") return t("chatStatusPill.failed");
  if (!endedWhileAway) return null;
  if (phase === "done") return t("chatStatusPill.answerReady");
  return phase === "stopped" ? t("chatStatusPill.stopped") : null;
}

/**
 * Jump to latest, in the thread's bottom lane: a strip between the thread and
 * the composer that the thread never scrolls under, so the control covers
 * nothing. It shows only while the end of the latest turn is out of view and
 * the reader is not following it, and says what is new below. Stop stays in
 * the composer.
 */
export function ChatStatusPill({ message, run }: Props) {
  useTranslation("chat");
  const conversation = useConversationScroll();
  const state = useConversationState();
  const phase = replyPhaseOf(message);
  const live = phase !== null && (isRunningPhase(phase) || isSavingPhase(phase));
  // The latest reply was at work while this thread was open and has ended since: the control says how. Tracked by the
  // change, not by id, because a reply takes the store's id when it ends. Clear once the reader reaches the bottom
  // or sends a new prompt so stale "Answer ready" news never persists.
  const [seen, setSeen] = useState({ live, ended: false });
  const nextEnded = !message || !state?.away
    ? false
    : seen.live !== live
      ? seen.live && !live
      : seen.ended;
  if (seen.live !== live || seen.ended !== nextEnded) setSeen({ live, ended: nextEnded });
  const ended = nextEnded;
  if (!conversation || !state?.away) return null;
  const jump = t("chatStatusPill.jumpToLatest");
  const running = phase !== null && isRunningPhase(phase);
  const text = message && phase && !running ? news(phase, ended) : null;
  return (
    <div className="chat-status-pill" data-phase={phase ?? undefined} data-running={running || undefined} data-failed={phase === "failed" || undefined}>
      {message && running ? <RunningNews message={message} run={run} />
        : text ? <span className="chat-status-pill-label" aria-hidden="true">{text}</span> : null}
      <button type="button" className="chat-status-pill-jump" aria-label={jump} title={jump} onClick={conversation.jumpToLatest}>
        <ArrowDownIcon aria-hidden="true" />
        <span className="chat-status-pill-jump-label" aria-hidden="true">{jump}</span>
      </button>
    </div>
  );
}
