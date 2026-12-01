import i18n, { useTranslation } from "@/i18n";
import { formatDateTime, formatNumber } from "@/i18n/format";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { answerSourceRow, answerSources, type AnswerSource } from "../../chat/answerSources";
import { evidencePresentation } from "../../chat/evidence";
import { focusForKeyboard } from "../../lib/inputModality";
import type { ChatMessage } from "../../types";
import { useOpenProps } from "../navigation/Open";
import { PanelFilter, PanelIndexHead, PanelSummary, FILTER_FROM } from "./PanelSummary";

const t = i18n.getFixedT(null, "chat");

/** Answers shown at once; "Show earlier answers" adds as many again. */
export const SOURCE_ANSWERS_PAGE = 10;

export type SourceGroup = {
  /** The answer's message id. */
  id: string;
  /** The question the answer replied to; a host post has none and is headed by its time. */
  question?: string;
  createdAt: string;
  running: boolean;
  sources: AnswerSource[];
};

/** The sources each answer of the conversation rests on, newest answer first, in the answer's own numbering. */
export function sourceGroups(messages: readonly ChatMessage[]): SourceGroup[] {
  const groups: SourceGroup[] = [];
  let question: string | undefined;
  for (const message of messages) {
    if (message.role === "user") { question = message.content.trim().split("\n")[0]; continue; }
    if (message.role !== "assistant") continue;
    const sources = answerSources(message);
    if (sources.length) groups.push({ id: message.id, question, createdAt: message.created_at, running: message.status === "streaming", sources });
    question = undefined;
  }
  return groups.reverse();
}

const matches = (source: AnswerSource, loupistId: string, query: string) => {
  const { title, provenance } = answerSourceRow(source, loupistId);
  return `${title}\n${provenance.attribution ?? ""}`.toLocaleLowerCase().includes(query);
};

function SourceIndexRow({ source, number, loupistId, current }: { source: AnswerSource; number: number; loupistId: string; current: boolean }) {
  const { title, to, citations, provenance } = answerSourceRow(source, loupistId);
  // The same destination the answer's own Sources list opens, so both are one act.
  const link = useOpenProps(to);
  const meta = [provenance.attribution, citations ?? evidencePresentation(source.evidence).label, provenance.dateLabel].filter(Boolean).join(" · ");
  const body = <>
    <span className="source-index-number" aria-hidden="true">{formatNumber(number)}</span>
    <span className="work-row-text"><strong title={title}>{title}</strong>{meta ? <small>{meta}</small> : null}</span>
  </>;
  return <li>{link.available
    ? <button type="button" className="work-row source-index-row" data-source-evidence={source.evidence.id} aria-current={current ? "true" : undefined} {...link.props}>{body}</button>
    : <div className="work-row source-index-row" data-source-evidence={source.evidence.id} aria-current={current ? "true" : undefined}>{body}</div>}</li>;
}

/**
 * The Sources tab without a reader open: what each answer rests on. A running answer is
 * the first group and grows at its end; a reader who has scrolled past it keeps their place.
 */
export function WorkspaceSources({ messages, loupistId, currentEvidenceId, focusCurrent, focusMessageId, focusNonce, onFocused }: {
  messages: readonly ChatMessage[];
  loupistId: string;
  /** The source the reader last showed: its row is marked. */
  currentEvidenceId?: string;
  /** "All sources" was just chosen from the keyboard: the marked row takes focus. */
  focusCurrent?: boolean;
  /** Answer message id requested from a docked answer footer's Sources trigger. */
  focusMessageId?: string;
  focusNonce?: number;
  onFocused?: () => void;
}) {
  useTranslation("chat");
  const [query, setQuery] = useState("");
  const [answers, setAnswers] = useState(SOURCE_ANSWERS_PAGE);
  const [pendingFocus, setPendingFocus] = useState<{ messageId: string; nonce: number } | null>(null);
  const groups = useMemo(() => sourceGroups(messages), [messages]);
  const total = groups.reduce((sum, group) => sum + group.sources.length, 0);
  const needle = query.trim().toLocaleLowerCase();
  const matchingGroups = groups
    .map((group) => ({ ...group, rows: group.sources.map((source, index) => ({ source, number: index + 1 })).filter(({ source }) => !needle || matches(source, loupistId, needle)) }))
    .filter((group) => group.rows.length);
  const activeFocusId = pendingFocus?.messageId ?? focusMessageId;
  const targetIndex = activeFocusId ? matchingGroups.findIndex((group) => group.id === activeFocusId) : -1;
  const visibleLimit = targetIndex >= answers ? targetIndex + 1 : answers;
  const shownGroups = matchingGroups.slice(0, visibleLimit);
  const matched = matchingGroups.reduce((sum, group) => sum + group.rows.length, 0);

  // When an explicit footer Sources request arrives for an answer hidden by the active filter,
  // clear the conflicting filter first so the requested answer's group becomes visible and focusable.
  useEffect(() => {
    if (!focusMessageId) return;
    const nonce = focusNonce ?? 0;
    const existsInAll = groups.some((group) => group.id === focusMessageId);
    if (!existsInAll) return;
    const existsInFiltered = matchingGroups.some((group) => group.id === focusMessageId);
    if (!existsInFiltered && query.trim()) setQuery("");
    setPendingFocus({ messageId: focusMessageId, nonce });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- triggers strictly on a new explicit focus request.
  }, [focusMessageId, focusNonce]);

  const root = useRef<HTMLDivElement>(null);
  // Sources arriving in the running group must not move rows the reader has scrolled to under it.
  const anchor = useRef<{ height: number; firstBottom: number } | null>(null);
  const runningCount = groups[0]?.running ? groups[0].sources.length : 0;
  useLayoutEffect(() => {
    const scroller = root.current;
    const first = root.current?.querySelector<HTMLElement>("[data-source-group]");
    if (!scroller || !first) { anchor.current = null; return; }
    const height = scroller.scrollHeight;
    const previous = anchor.current;
    if (previous && height > previous.height && scroller.scrollTop >= previous.firstBottom) scroller.scrollTop += height - previous.height;
    anchor.current = { height: scroller.scrollHeight, firstBottom: first.offsetTop + first.offsetHeight };
  }, [runningCount]);

  useEffect(() => {
    const row = currentEvidenceId ? [...root.current?.querySelectorAll<HTMLElement>("[data-source-evidence]") ?? []].find((item) => item.dataset.sourceEvidence === currentEvidenceId) : undefined;
    row?.scrollIntoView?.({ block: "nearest" });
    if (!focusCurrent) return;
    focusForKeyboard(row);
    onFocused?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the index appears or its marked row changes.
  }, [currentEvidenceId, focusCurrent]);

  useEffect(() => {
    if (!pendingFocus) return;
    const groupEl = [...root.current?.querySelectorAll<HTMLElement>("[data-source-group]") ?? []].find(
      (element) => element.dataset.sourceGroup === pendingFocus.messageId,
    );
    if (!groupEl) return;
    groupEl.scrollIntoView?.({ block: "start" });
    const firstInteractive = groupEl.querySelector<HTMLElement>("button, [tabindex]");
    if (firstInteractive) focusForKeyboard(firstInteractive);
    else {
      const heading = groupEl.querySelector<HTMLElement>("h3");
      if (heading) {
        if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
        heading.focus({ preventScroll: true });
      }
    }
    setPendingFocus(null);
    onFocused?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once the requested group is mounted (including after filter clear).
  }, [pendingFocus, shownGroups]);

  if (!total) return <div className="artifact-empty workspace-empty"><p>{t("sidePanel.sources.empty")}</p></div>;
  return <div ref={root} className="work-list source-index">
    <PanelIndexHead>
      <PanelSummary>{needle
        ? t("sidePanel.sources.filtered", { shown: formatNumber(matched), total: formatNumber(total) })
        : t("sidePanel.sources.summary", { count: total, formattedCount: formatNumber(total) })}</PanelSummary>
      {total > FILTER_FROM ? <PanelFilter label={t("sidePanel.filter.sources")} value={query} onChange={setQuery} /> : null}
    </PanelIndexHead>
    {needle && !matched ? <p className="panel-no-match" role="status">{t("sidePanel.sources.noMatch", { query: query.trim() })}</p> : null}
    {shownGroups.map((group) => {
      const headingId = `source-group-${group.id}`;
      return <section key={group.id} className="source-group" data-source-group={group.id} aria-labelledby={headingId}>
        <h3 id={headingId}>
          <span className="source-group-question">{group.question || t("sidePanel.sources.postedAt", { time: formatDateTime(new Date(group.createdAt)) })}</span>
          <small>{group.running ? <><Spinner /> {t("sidePanel.sources.reading")}</> : t("sidePanel.sources.groupCount", { count: group.sources.length, formattedCount: formatNumber(group.sources.length) })}</small>
        </h3>
        <ul aria-labelledby={headingId}>
          {group.rows.map(({ source, number }) => <SourceIndexRow key={source.evidence.id} source={source} number={number} loupistId={loupistId} current={source.evidence.id === currentEvidenceId} />)}
        </ul>
      </section>;
    })}
    {matchingGroups.length > answers ? <Button type="button" variant="ghost" size="sm" className="work-more" onClick={() => setAnswers((value) => value + SOURCE_ANSWERS_PAGE)}>{t("sidePanel.sources.showEarlier")}</Button> : null}
  </div>;
}
