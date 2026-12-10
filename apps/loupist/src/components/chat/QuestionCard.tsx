import { CheckCircle2Icon, CircleMinusIcon } from "lucide-react";
import { clockLabel, useNow } from "../../chat/runStatus";
import i18n, { useTranslation } from "@/i18n";
import { useEffect, useId, useRef, useState } from "react";
import { submitAttention } from "../../app/useAttention";
import { committedRequest, useAttentionRecord } from "./attentionRecord";
import { ResolutionTime } from "./ResolutionTime";
import type { LoupistBridge } from "../../types";
import type { ChatQuestion } from "../../contracts/chat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

const t = i18n.getFixedT(null, "chat");

const MAX_TEXT_CHARS = 500;

type Answer = { choice: number } | { text: string };

/** Requests answered from inside their waiting card while it held focus. */
const answeredFromCard = new WeakMap<HTMLElement, string>();

/**
 * Called as the user answers a waiting card (a question or an approval). Its buttons go away when
 * it settles, so the settled line takes focus in their place instead of leaving it on the page.
 * Returns the undo for an answer that did not go through.
 */
export function keepFocusOnSettle(requestId: string, card: HTMLElement | null) {
  const parent = card?.parentElement;
  if (parent && card?.contains(document.activeElement)) answeredFromCard.set(parent, requestId);
  return () => { if (parent) answeredFromCard.delete(parent); };
}

/** The settled line of a request answered from its focused card takes focus when it appears. */
export function useSettledFocus<T extends HTMLElement>(requestId: string) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const parent = ref.current?.parentElement;
    if (!parent || answeredFromCard.get(parent) !== requestId) return;
    answeredFromCard.delete(parent);
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused.isConnected) return;
    ref.current?.focus({ preventScroll: true });
  }, [requestId]);
  return ref;
}

/**
 * Answering collapses the card to one line. The turn keeps the height it has
 * now while the reply runs (`--turn-hold`, chat.css), so the scroll range never
 * shrinks under the reader: the line settles in place and the reply continues
 * below it. Returns the release, for an answer that did not go through.
 */
export function holdTurnHeight(node: HTMLElement | null): () => void {
  const turn = node?.closest<HTMLElement>(".turn");
  if (!turn) return () => {};
  const height = Math.ceil(turn.getBoundingClientRect().height);
  turn.style.setProperty("--turn-hold", `${height}px`);
  // A glide may have grown the turn with an inline minimum (conversation.tsx `reserve`), which outranks chat.css.
  const inline = turn.style.minHeight;
  if (inline && Number.parseFloat(inline) < height) turn.style.minHeight = `${height}px`;
  return () => {
    turn.style.removeProperty("--turn-hold");
    if (inline) turn.style.minHeight = inline;
  };
}

function WaitingQuestion({ question, onAnswer, busy, identity }: { question: ChatQuestion; onAnswer: (answer: Answer) => Promise<void>; busy: boolean; identity: string }) {
  const nowMs = useNow(true);
  const cardRef = useRef<HTMLElement>(null);
  const [failed, setFailed] = useState(false);
  const [text, setText] = useState("");
  const otherId = useId();
  const answer = async (value: Answer) => {
    const forget = keepFocusOnSettle(identity, cardRef.current);
    setFailed(false);
    const release = holdTurnHeight(cardRef.current);
    try {
      await onAnswer(value);
    } catch {
      forget();
      release();
      setFailed(true);
    }
  };
  const own = text.trim();
  // The rail's "Needs your OK" row scrolls here and moves focus to the card, never to a button.
  return <section ref={cardRef} className="question-card" data-attention-key={identity} data-request-id={question.requestId} tabIndex={-1}
    aria-label={t("questionCard.label", { question: question.question })}>
    <header>
      <strong>{t("questionCard.title")}</strong>
      <span className="question-card-clock">{t("questionCard.waiting", { time: clockLabel(nowMs - question.requestedAtMs) })}</span>
    </header>
    <p className="question-card-text">{question.question}</p>
    <div className="question-card-options" role="group" aria-label={t("questionCard.options")}>
      {question.options.map((option, index) => {
        const recommended = question.recommended === index;
        return <Button key={index} type="button" variant="outline" className="question-card-option" data-recommended={recommended || undefined}
          disabled={busy} onClick={() => void answer({ choice: index })}>
          <span className="question-card-option-label">
            {option.label}
            {recommended ? <span className="question-card-tag">{t("questionCard.recommended")}</span> : null}
          </span>
          {option.description ? <span className="question-card-option-description">{option.description}</span> : null}
        </Button>;
      })}
    </div>
    <form className="question-card-other" onSubmit={(event) => { event.preventDefault(); if (own && !busy) void answer({ text: own }); }}>
      <label htmlFor={otherId} className="question-card-note">{t("questionCard.other")}</label>
      <div className="question-card-other-row">
        <Input id={otherId} value={text} maxLength={MAX_TEXT_CHARS} disabled={busy} autoComplete="off"
          placeholder={t("questionCard.placeholder")} onChange={(event) => setText(event.target.value)} />
        <Button type="submit" variant="outline" disabled={busy || !own}>{t("questionCard.send")}</Button>
      </div>
    </form>
    {failed ? <p role="alert" className="question-card-error">{t("questionCard.error")}</p> : null}
  </section>;
}

function settledSummary(question: ChatQuestion): {
  answered: boolean;
  label: string;
  value: string;
} {
  const answer = question.answer;
  if (question.state === "answered" && answer) {
    return {
      answered: true,
      label: t("questionCard.answeredLabel"),
      value: "choice" in answer ? question.options[answer.choice]?.label ?? "" : answer.text,
    };
  }
  const assumed = question.recommended === undefined ? undefined : question.options[question.recommended]?.label;
  return {
    answered: false,
    label: t("questionCard.unansweredLabel"),
    value: assumed ? t("questionCard.unansweredContinued", { option: assumed }) : t("questionCard.unansweredAssumedDetail"),
  };
}

/**
 * One question the agent asked mid-reply (`ask_user`): a waiting card with the
 * options, the recommended one first in emphasis, and a free-text answer; once
 * answered or expired it settles into a compact framed confirmation row. The
 * host resumes the reply on the answer, and a question nobody answers continues
 * with the recommended option.
 */
export function QuestionCard({ question, bridge, loupistId }: { question: ChatQuestion; bridge: LoupistBridge; loupistId: string }) {
  useTranslation("chat");
  const { item, resolved, key, busy } = useAttentionRecord(bridge, loupistId, "question", question.requestId, { atMs: question.requestedAtMs });
  if (item && key) {
    return <WaitingQuestion key={key} question={item.question ?? question} busy={busy} identity={key}
      onAnswer={async answer => { await submitAttention(bridge, item, guard => bridge.chatQuestionAnswer({
        loupist_id: loupistId, request_id: question.requestId, ...answer, ...guard,
      })); }} />;
  }
  const committed = resolved && committedRequest(resolved.item.question ?? question, resolved.disposition);
  const terminal = committed && committed.state !== "waiting" ? committed : question;
  if (terminal.state === "waiting") return <p tabIndex={-1} className="question-line" data-request-id={question.requestId}>{question.question}</p>;
  return <SettledQuestion question={terminal} identity={key ?? question.requestId} at={resolved?.atMs} />;
}

function SettledQuestion({ question, identity, at }: { question: ChatQuestion; identity: string; at?: number }) {
  const ref = useSettledFocus<HTMLDivElement>(identity);
  const summary = settledSummary(question);
  const prompt = question.question.trim();
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="question-line"
      data-state={question.state}
      data-request-id={question.requestId}
      title={prompt || undefined}
    >
      <span className="question-line-badge">
        {summary.answered ? <CheckCircle2Icon aria-hidden="true" /> : <CircleMinusIcon aria-hidden="true" />}
        <span>{summary.label}</span>
      </span>
      <span className="question-line-answer">{summary.value}</span>
      <ResolutionTime at={at} />
      {prompt ? <span className="question-line-prompt">{prompt}</span> : null}
    </div>
  );
}

export function QuestionCards({ questions, bridge, loupistId }: { questions: readonly ChatQuestion[]; bridge: LoupistBridge; loupistId: string }) {
  if (!questions.length) return null;
  return <div className="question-cards">
    {questions.map(question => <QuestionCard key={question.requestId} question={question} bridge={bridge} loupistId={loupistId} />)}
  </div>;
}
