import { ArrowUpRightIcon } from "lucide-react";
import i18n, { useTranslation } from "@/i18n";
import { skippedSavedKeyLabel, skippedSavedKeyNames } from "../briefings/scheduledPresentation";
import { useOpenProps } from "../navigation/Open";
import { formatNumber } from "@/i18n/format";
import { cleanHandoffPreview } from "../../chat/handoffPreview";
import { learnedSummary } from "../../chat/receipt";
import type { ChatMessage, HomeHandoff } from "../../types";
import { BotPostBody, MetaLine } from "./BotPost";
import { MemorySaveWarning } from "./ChatReceipt";
import "@/styles/bot-cards.css";

const t = i18n.getFixedT(null, "chat");

/** How a session ended without an answer. The done badge covers an ordinary end. */
const endedLabel = (handoff: HomeHandoff) => handoff.stopReason === "interrupted" ? t("thread.handoffInterrupted")
  : handoff.status === "failed" ? t("thread.handoffFailed")
  : handoff.status === "stopped" ? t("thread.handoffStopped")
  : null;

/**
 * The host's own words for a finished session with no prose to preview, written in English for
 * the history. The card header already says it, in the interface language.
 */
const hostCaption = (handoff: HomeHandoff, content: string) => {
  const text = content.trim();
  return ["Session ended", "Researched"].some(prefix =>
    text === `${prefix}: ${handoff.title}.` || (handoff.connectionId && text === `${prefix}: Look into it.`));
};

/**
 * Bot's post for a session it handed off, once that session ends: a clearly framed result card
 * naming the research session up front, its cleanly trimmed answer preview, what it learned (or
 * how it ended and why), and a prominent Open action. A session at work posts nothing here: it is
 * followed, guided and stopped in its own session.
 */
export function ThreadHandoff({ message, loupistName }: { message: ChatMessage; loupistName: string }) {
  useTranslation("chat");
  const handoff = message.handoff!;
  const open = useOpenProps({ kind: "chat", threadId: handoff.chatId });
  const done = handoff.status === "done";
  // The same count and words as the session answer's receipt.
  const skippedSavedKeys = skippedSavedKeyLabel(skippedSavedKeyNames(message.tool_refusals));
  const skipped = handoff.memorySaveSkip;
  const learned = skipped ? undefined : learnedSummary(handoff.learned)?.sections;
  const rawPreview = done && !hostCaption(handoff, message.content) ? message.content.trim() : "";
  const preview = rawPreview ? cleanHandoffPreview(rawPreview) : "";
  const ended = endedLabel(handoff);
  const badge = done ? t("thread.handoffDoneBadge") : ended;
  // The host stopped it without running, or the app quit while it ran: say why.
  const reason = handoff.status === "stopped" && handoff.stopReason ? handoff.stopReason : null;
  const at = Date.parse(message.created_at);
  const footItems = [
    done ? { key: "ended", node: t("thread.sessionEndedShort") } : null,
    learned ? { key: "learned", node: t("chatReceipt.learned", { count: learned, formattedCount: formatNumber(learned) }) } : null,
  ].filter(Boolean);
  return <article className="message assistant thread-delivery thread-handoff" data-bot-post="" data-status={handoff.status} aria-label={t("thread.handoffLabel", { title: handoff.title })}>
    <BotPostBody loupistName={loupistName} at={at}>
      <div className="bot-card thread-handoff-card" data-status={handoff.status}>
        <div className="bot-card-kicker thread-handoff-kicker">
          {badge ? (
            <span className="bot-card-tag" data-tone={done ? undefined : handoff.status === "failed" ? "warning" : "neutral"}>
              {badge}
            </span>
          ) : null}
          {open.available ? (
            <button type="button" className="thread-handoff-open" {...open.props}>
              <span>{t("thread.open")}</span>
              <ArrowUpRightIcon aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <h3 className="thread-handoff-title">{handoff.title}</h3>
        {open.failed && <p className="inline-error" role="alert">{t("link.sessionUnavailable")}</p>}
        {preview ? <p className="thread-delivery-text thread-handoff-preview">{preview}</p> : null}
        {handoff.answerUnavailable && <p className="thread-delivery-source">{t("thread.answerUnavailable")}</p>}
        {handoff.digestUnavailable && <p className="thread-delivery-source">{t("thread.digestUnavailable")}</p>}
        {skippedSavedKeys && <p className="thread-delivery-source">{skippedSavedKeys}</p>}
        <MemorySaveWarning reason={skipped} items={handoff.discardedMemoryItems} />
        {reason ? <p className="thread-delivery-text" data-stop-reason={reason}>{t(`thread.stopped.${reason}`)}</p> : null}
        {footItems.length > 0 ? (
          <div className="bot-card-foot">
            <MetaLine className="thread-delivery-source" items={footItems} />
          </div>
        ) : null}
      </div>
    </BotPostBody>
  </article>;
}
