import i18n from "@/i18n";
import { formatNumber } from "@/i18n/format";
import { useState } from "react";
import type {
  ChatApproval,
  ChatEvidenceRef,
  ChatFailureKind,
  ChatMessage,
  ChatProgress,
  ChatProgressItem,
  ChatQuestion,
  MemoryRef,
  NumberCheck,
} from "../types";
import { answerSources, type AnswerSource } from "./answerSources";
import { exactMemoryReads, isInlineWorkEvidence } from "./memoryActivity";
import { deriveReplyPhase, isSavingPhase, type ReplyPhaseView } from "./replyPhase";
import { actionLabel, isActionItem, visibleTarget, withoutIdentifiers } from "./runStatus";
import { buildTrail, isTrailStep, stepGlyph, trailDuration, trailSummary, type TrailGlyph, type TrailView } from "./stepTrail";

const t = i18n.getFixedT(null, "chat");

/** A run with no new progress for this long reads as "Still working" instead of a frozen label. */
export const STALL_AFTER_MS = 15_000;

/** A note under this many characters, in one paragraph, gives its place to the next text (DIRECTION 4.1). */
const SHORT_NOTE_CHARS = 280;

/** Seconds before the automatic retry after the first and second busy answer when the provider gave no hint; the third asks to try later. */
export const BUSY_RETRY_SECONDS = [20, 40] as const;

type ActionItem = Extract<ChatProgressItem, { kind: "tool" | "system" }>;

export type TurnInput = {
  message: ChatMessage;
  customConnections?: boolean;
  now: number;
  /** When the host last reported a step, phase, plan or approval change; streamed text does not count. */
  lastActivityAt: number;
  /** A local stop was requested and the host has not confirmed it. */
  stopping: boolean;
  /** Busy answers in a row in this Chat, counting this one, and whether this one can be retried. */
  retry: { attempt: number; offered: boolean };
  /**
   * The host finished, but the answer's last words are still being revealed:
   * the turn reads as running (Writing) until they are, at most 400 ms.
   */
  holding?: boolean;
};

/** Exactly one state applies; the live line and the footer derive from it. */
export type TurnState =
  | { kind: "running" }
  /** An approval or a question waits for the user. */
  | { kind: "awaiting_approval" }
  | { kind: "stopping" }
  | { kind: "saving" }
  | { kind: "complete" }
  | { kind: "stopped"; kept: "steps_and_text" | "steps_and_draft" | "steps" | "text" | "draft" | "nothing" }
  /** A busy answer counting down to its own retry (`retryPending`) has not failed yet. */
  | { kind: "failed"; failure: ChatFailureKind; retryPending: boolean };

/** The answer, or a note: text a tool call followed. */
export type ProseTone = "answer" | "note";

/** The glyph before the live label and before a step in the timeline (DIRECTION 6.3). */
export type StepGlyph = TrailGlyph;
export type LiveGlyph = StepGlyph | "phase" | "writing" | "stopping" | "waiting";

/** The one present-tense line of a running turn. */
export type LiveLine = {
  /** Changes when the label or target changes; "+N" and the clock are not part of it. */
  key: string;
  glyph: LiveGlyph;
  label: string;
  target: string | null;
  /** Other steps running beside the one named. */
  more: number;
  sheen: boolean;
  /**
   * `step` holds its label for a moment after the step ends, so a quick next step never reads "Thinking".
   * Between steps, `note` is the latest note's last sentence and `batch` the last finished batch of
   * steps, whichever came last; neither turns into "Still working".
   */
  kind: "starting" | "thinking" | "still" | "step" | "note" | "batch" | "writing" | "waiting" | "stopping";
  /**
   * On a `note` line: what the reply's own footer shows when the note itself is on the page
   * above it, so the sentence is not said twice. Thinking, then Still working after 15 s.
   */
  besideNote?: LiveLine;
};

export type LedgerView = {
  /** The trail's collapsed line: what was read, computed and kept, what did not work, and how long it took once settled. */
  text: string;
  settled: boolean;
};

export type TurnSegment =
  | { kind: "prose"; key: string; text: string; tone: ProseTone; streaming: boolean; checks?: NumberCheck[]; short?: boolean }
  | {
      kind: "ledger";
      key: string;
      ledger: LedgerView;
      /** The steps by kind, apart by attempt, with what did not work explained. */
      trail: TrailView;
      /** Every counted step and note of the turn, in order; the plan and approvals. */
      progress: ChatProgress;
      /** Calculations and queries whose result opens inline under the step. */
      evidence: ChatEvidenceRef[];
      /** Distinct citation subjects the turn's steps read. */
      sources: AnswerSource[];
      memoryReads: MemoryRef[];
      live: boolean;
    }
  /** A chart or table card, where its publish step started. `chartBlocks`/`gridBlocks` decide its state. */
  | { kind: "card"; key: string; itemId: string; tool: "chart_publish" | "grid_publish" }
  | { kind: "question"; key: string; question: ChatQuestion }
  | { kind: "approval"; key: string; approval: ChatApproval };

/** How a settled turn ended, when not well. A busy answer carries the seconds until it retries itself. */
export type RunState =
  | { kind: "stopped"; label: string }
  | { kind: "failed"; failure: ChatFailureKind; retryInSeconds?: number; kept: boolean };

export type TurnFooter =
  | { kind: "live"; line: LiveLine; sinceMs: number }
  | {
      kind: "settled";
      /** Distinct citation subjects of the whole answer, numbered in this order. */
      sources: AnswerSource[];
      /**
       * What Copy copies: every note left on the page and the answer, in the
       * order the page shows them; null when the page shows no prose.
       */
      copyText: string | null;
      runState: RunState | null;
    };

export type TurnStatus = {
  /** The reply's phase, from the one machine (`replyPhase.ts`); `state` and the footer follow it. */
  phase: ReplyPhaseView;
  state: TurnState;
  footer: TurnFooter;
};
export type TurnView = TurnStatus & { segments: TurnSegment[]; announce: string };

type Ledger = Extract<TurnSegment, { kind: "ledger" }>;

/**
 * A message's answer text: the one place that decides it, for the live answer, a
 * stored or reopened reply, Copy, Copy as Markdown, the Chat export and print.
 * Rust stores only the model's final messages as `content`; working text between
 * tool calls is progress, never here. The host's markers are not answer: a stopped
 * reply's "Response stopped." (S4: it keeps its steps and any text so far) and a
 * failed reply's placeholder, which the run state explains instead.
 */
export function answerText(message: ChatMessage): string {
  if (message.role !== "assistant") return message.content;
  if (isFailurePlaceholder(message)) return "";
  if (message.status !== "aborted") return message.content;
  const content = message.content.trimEnd();
  if (content === "Response stopped.") return "";
  return content.replace(/\r?\n(?:\r?\n)*Response stopped\.$/u, "").trimEnd();
}

/**
 * The host's terminal placeholder, explained by the run state instead of shown as prose.
 * Rust marks it, for stored replies too (`ChatMessageDto.placeholder`).
 */
function isFailurePlaceholder(message: ChatMessage) {
  return message.role === "assistant" && message.status === "error" && message.placeholder === true;
}

const startedAt = (message: ChatMessage) => message.progress?.startedAtMs ?? Date.parse(message.created_at);

/** The plan and the question line stand for their steps; they are not counted and have no row. */
const isCounted = isTrailStep;
const isCardTool = (tool: string | undefined): tool is "chart_publish" | "grid_publish" => tool === "chart_publish" || tool === "grid_publish";

/** Changes whenever the host reports a step, prose/commentary delta, phase, plan, or approval change. */
function activityKey(message: ChatMessage | undefined): string {
  if (!message) return "";
  const progress = message.progress;
  const items = (progress?.items ?? []).flatMap((item) =>
    isActionItem(item)
      ? [`${item.id}:${item.status}:${item.outputRevision ?? 0}`]
      : item.kind === "commentary"
        ? [`c:${item.id}:${item.text.length}`]
        : []);
  const plan = (progress?.plan?.items ?? []).map((item) => `${item.id}:${item.status}`);
  const approvals = (progress?.approvals ?? []).map((approval) => `${approval.requestId}:${approval.state}`);
  const questions = (progress?.questions ?? []).map((question) => `${question.requestId}:${question.state}`);
  const proseLength = answerText(message).length;
  return `${message.phase ?? ""}|${proseLength}|${items.join(",")}|${plan.join(",")}|${approvals.join(",")}|${questions.join(",")}`;
}

/** When the host last reported progress for this message, on this renderer's clock. */
export function useLastActivity(message: ChatMessage | undefined): number {
  const key = activityKey(message);
  const [changed, setChanged] = useState(() => ({ key, at: Date.now() }));
  if (changed.key !== key) setChanged({ key, at: Date.now() });
  return changed.at;
}

export { stepGlyph };

/** "34s", "1m 12s" (KO "34초", "1분 12초"). */
export const receiptDuration = trailDuration;

function keptByStop(message: ChatMessage, content: string): Extract<TurnState, { kind: "stopped" }>["kept"] {
  const items = message.progress?.items ?? [];
  const steps = items.some((item) => isActionItem(item) && item.status === "succeeded");
  const text = content.trim().length > 0;
  const draft = items.some((item) => item.kind === "commentary" && item.text.trim().length > 0);
  if (steps && text) return "steps_and_text";
  if (steps && draft) return "steps_and_draft";
  if (steps) return "steps";
  if (text) return "text";
  return draft ? "draft" : "nothing";
}

/** What a stopped reply kept (S4), in the reader's words. */
function stoppedLabel(kept: Extract<TurnState, { kind: "stopped" }>["kept"], items: readonly ChatProgressItem[]) {
  const steps = items.filter((item) => isActionItem(item) && item.status === "succeeded").length;
  const values = { count: steps, formattedCount: formatNumber(steps) };
  switch (kept) {
    case "steps_and_text": return t("chatMessageCard.stoppedKept", values);
    case "steps_and_draft": return t("chatMessageCard.stoppedKeptStepsAndDraft", values);
    case "steps": return t("chatMessageCard.stoppedKeptSteps", values);
    case "text": return t("chatMessageCard.stoppedKeptText");
    case "draft": return t("chatMessageCard.stoppedKeptDraft");
    case "nothing": return t("chatMessageCard.stoppedBeforeTheAnswerFinished");
  }
}

/** The turn's state, as the phase names it (`replyPhase.ts` decides the phase; nothing here reads the status again). */
function deriveState({ message, retry }: TurnInput, content: string, { phase, stopping, needsYou }: ReplyPhaseView): TurnState {
  if (phase === "failed") {
    const retryPending = message.failure_kind === "rate_limited" && retry.offered && retry.attempt <= BUSY_RETRY_SECONDS.length;
    return { kind: "failed", failure: message.failure_kind ?? "other", retryPending };
  }
  if (phase === "stopped") return { kind: "stopped", kept: keptByStop(message, content) };
  if (isSavingPhase(phase)) return { kind: "saving" };
  if (phase === "done") return { kind: "complete" };
  if (stopping) return { kind: "stopping" };
  return needsYou ? { kind: "awaiting_approval" } : { kind: "running" };
}

/** A URL as a short readable name: its host, without "www.". Nothing when it has none. */
const shortUrl = (url: string) => {
  try { return new URL(/^www\./iu.test(url) ? `https://${url}` : url).hostname.replace(/^www\./iu, ""); } catch { return ""; }
};

/** A bare URL becomes its host; punctuation that ends the sentence stays. */
const bareUrl = (match: string) => {
  const [, url = match, tail = ""] = /^(.*?)([.,;:!?]*)$/su.exec(match) ?? [];
  return `${shortUrl(url)}${tail}`;
};

/**
 * One line of a note as the live line shows it: only what a reader of the
 * rendered note sees. Links show their label (a reference definition line is
 * dropped), an HTML anchor its inner text, an autolink or a bare URL its host;
 * other HTML tags, emphasis and block markers go; one space between words.
 * A link's target is never shown or announced.
 */
const DEFINITION = /^ {0,3}\[([^\]\n]+)\]:[ \t]*\S+.*$/gmu;
/** Removes HTML tags until none is left, so a tag written around another (`<<b>script>`) leaves no tag behind. */
const withoutTags = (value: string) => {
  let text = value;
  for (let before = ""; before !== text;) {
    before = text;
    text = text.replace(/<\/?[A-Za-z][^>]*>/gu, "");
  }
  return text;
};
const lineText = (value: string) => {
  const defined = new Set([...value.matchAll(DEFINITION)].map(([, label]) => label!.trim().toLowerCase()));
  const linked = value
    .replace(DEFINITION, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/gu, "$1")
    // A shortcut reference, `[label]` with a definition of its own.
    .replace(/\[([^\]]+)\](?![[(])/gu, (match, label: string) => defined.has(label.trim().toLowerCase()) ? label : match)
    .replace(/<a\b[^>]*>([\s\S]*?)<\/a\s*>/giu, "$1")
    .replace(/<((?:https?|ftp):[^\s<>]+)>/giu, (_match, url: string) => shortUrl(url))
    .replace(/<(?:mailto:)?([^\s@<>]+@[^\s@<>]+)>/giu, "$1");
  return withoutTags(linked)
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>()]+/giu, bareUrl)
    .replace(/\*\*|__|`/gu, "")
    .replace(/^\s*(?:#{1,6}|[-*+>]|\d+[.)])\s+/gmu, "")
    .replace(/\s+/gu, " ")
    .trim();
};

/** The last sentence of a note, split by the interface language's own sentence rules. */
function lastSentence(text: string): string {
  const plain = lineText(text);
  if (!plain || typeof Intl.Segmenter !== "function") return plain;
  const sentences = [...new Intl.Segmenter(i18n.language, { granularity: "sentence" }).segment(plain)]
    .map((part) => part.segment.trim()).filter(Boolean);
  return sentences.at(-1) ?? plain;
}

/** Steps of one tool (or one host operation) belong to the same batch. */
const batchKey = (item: ActionItem) => item.kind === "tool" ? `tool:${item.toolName ?? item.action}` : `system:${item.operation}`;

/**
 * The reply's last action between steps: its latest note's last sentence, or
 * the last finished batch, whichever came last. A batch is the trailing run
 * of steps that finished well and called the same tool, since the last note or
 * the last step of another tool; a step that failed or stopped names nothing
 * done and is passed over without ending the run.
 */
function lastAction(items: readonly ChatProgressItem[], message: ChatMessage, content: string) {
  const { draft } = message;
  const trimmedContent = content.trim();
  const trailingDraft = items.at(-1)?.kind === "commentary" ? items.at(-1) : undefined;
  // The answer's own draft, once its settled text has grown or a trailing commentary mirrors the answer, is not a note.
  const noteOf = (item: Extract<ChatProgressItem, { kind: "commentary" }>) => {
    if (item.id === draft?.id && draft.settled && content.length > draft.answerLength) return "";
    const cleaned = withoutIdentifiers(item.text);
    if (item === trailingDraft && trimmedContent && cleaned.trim() === trimmedContent) return "";
    return lastSentence(cleaned);
  };
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === "commentary") {
      const sentence = noteOf(item);
      if (sentence) return { kind: "note" as const, sentence };
      continue;
    }
    if (!isCounted(item) || item.status !== "succeeded") continue;
    const key = batchKey(item);
    let count = 0;
    for (let earlier = index; earlier >= 0; earlier -= 1) {
      const other = items[earlier]!;
      if (other.kind === "commentary") {
        // A note the reader can see ends the run; an empty one is not there.
        if (noteOf(other)) break;
        continue;
      }
      if (!isCounted(other) || other.status !== "succeeded") continue;
      if (batchKey(other) !== key) break;
      count += 1;
    }
    return { kind: "batch" as const, item, count };
  }
  return null;
}

/** The live line's state table (DIRECTION 4.3); the first match wins. Dwell and the 800 ms hold are the line's own. */
function liveLine(state: TurnState, { message, now, lastActivityAt, holding }: TurnInput, content: string, phase: ReplyPhaseView): LiveLine {
  const line = (kind: LiveLine["kind"], glyph: LiveGlyph, label: string, extra: Partial<LiveLine> = {}): LiveLine => {
    const target = extra.target ?? null;
    return { kind, glyph, label, target, more: extra.more ?? 0, sheen: extra.sheen ?? true, key: `${label}|${target ?? ""}` };
  };
  if (state.kind === "stopping") return line("stopping", "stopping", t("chatView.stopping"), { sheen: false });
  if (state.kind === "awaiting_approval") return line("waiting", "waiting", t("turn.waitingForYou"), { sheen: false });
  const stalled = now - lastActivityAt >= STALL_AFTER_MS;
  const items = message.progress?.items ?? [];
  const running = holding ? [] : items.filter((item): item is ActionItem => isCounted(item) && item.status === "running");
  const newest = running.at(-1);
  if (newest) {
    const target = stalled ? t("turn.stillWorking") : visibleTarget(newest.target) ?? null;
    return line("step", stepGlyph(newest), actionLabel(newest), { target, more: running.length - 1 });
  }
  if (phase.phase === "writing") {
    return stalled ? line("still", "phase", t("turn.stillWorking")) : line("writing", "writing", t("turn.writing"));
  }
  // Between steps, expire a held note or waiting phase to Still working when the stream
  // truly goes silent (both in Bot where notes are hidden and in Research where notes show on page).
  if (stalled) return line("still", "phase", t("turn.stillWorking"));
  const last = lastAction(items, message, content);
  if (last?.kind === "note") {
    return { ...line("note", "phase", last.sentence), besideNote: line("thinking", "phase", t("turn.thinking")) };
  }
  if (phase.phase === "waiting" && !message.phase) return line("starting", "phase", t("turn.starting"));
  return line("thinking", "phase", t("turn.thinking"));
}

function runState(state: TurnState, { message, retry }: TurnInput, content: string): RunState | null {
  if (state.kind === "stopped") return { kind: "stopped", label: stoppedLabel(state.kept, message.progress?.items ?? []) };
  if (state.kind !== "failed") return null;
  const retryInSeconds = state.retryPending ? message.retry_after_seconds ?? BUSY_RETRY_SECONDS[retry.attempt - 1] ?? BUSY_RETRY_SECONDS[0] : undefined;
  const kept = state.failure !== "store_failed" && (
    (message.progress?.items ?? []).some((item) => isCounted(item) && item.status === "succeeded")
    || Boolean(content.trim())
  );
  return { kind: "failed", failure: state.failure, retryInSeconds, kept };
}

function status(input: TurnInput) {
  const { message } = input;
  const content = answerText(message);
  const phase = deriveReplyPhase(input);
  const state = deriveState(input, content, phase);
  const footer: TurnFooter = state.kind === "complete" || state.kind === "saving" || state.kind === "stopped" || state.kind === "failed"
    ? {
        kind: "settled",
        sources: answerSources(message),
        copyText: content || null,
        runState: runState(state, input, content),
      }
    : { kind: "live", line: liveLine(state, input, content, phase), sinceMs: startedAt(message) };
  return { phase, state, footer, content };
}

/** The state and footer alone, for a reader that redraws every second (the status pill). */
export function deriveTurnStatus(input: TurnInput): TurnStatus {
  const { phase, state, footer } = status(input);
  return { phase, state, footer };
}

/** A note is short when it is one paragraph under 280 characters: no blank line, heading, list, quote, table or fence. */
export const isShortNote = (text: string) => {
  const trimmed = text.trim();
  return trimmed.length < SHORT_NOTE_CHARS && !/\n\s*\n/u.test(trimmed) && !/(?:^|\n)\s*(?:#|[-*+>]\s|\d+[.)]\s|\||```|~~~)/u.test(trimmed);
};

/**
 * Everything an assistant turn shows, in the order it happened: notes, one
 * ledger for every step of the turn (where the first step happened), cards
 * where their publish step started, questions and approvals where they were
 * asked, the answer, and a footer slot that keeps its height from the live
 * line to the settled action row. New things are appended; nothing is
 * inserted above what is on screen, except that a short note gives its place
 * to the text that follows it.
 */
export function deriveTurnView(input: TurnInput): TurnView {
  const { message } = input;
  const { phase, state, footer, content } = status(input);
  const progress = message.progress;
  const startedAtMs = startedAt(message);
  const items = progress?.items ?? [];
  const streaming = phase.running && message.status === "streaming";
  const running = footer.kind === "live";
  const evidenceRefs = message.evidence_refs ?? [];
  const lastItem = items.at(-1);
  // The draft is the answer while the host writes it, under the key the answer
  // keeps. Once its settled text has grown the answer, the live copy, which may
  // still be listed for one update, is not drawn again. A draft that closed
  // unsettled (a tool call followed, or the final text came another way) and
  // any older commentary stay notes, wherever a removal leaves them.
  const { draft, answer_key: answerKey } = message;
  const trimmedContent = content.trim();
  const trailingDraft = lastItem?.kind === "commentary" ? lastItem : undefined;
  const settledCopy = (item: ChatProgressItem) =>
    item.kind === "commentary" && (
      (item.id === draft?.id && draft.settled && content.length > draft.answerLength) ||
      (item === trailingDraft && Boolean(trimmedContent) && withoutIdentifiers(item.text).trim() === trimmedContent)
    );
  const liveDraft = streaming && message.phase === "writing" && lastItem?.kind === "commentary" && lastItem.id === draft?.id && !settledCopy(lastItem)
    ? lastItem : undefined;

  const segments: TurnSegment[] = [];
  const pushProse = (segment: Extract<TurnSegment, { kind: "prose" }>) => {
    const last = segments.at(-1);
    // Only where the ledger's timeline keeps it: a turn with no steps keeps its note on the page.
    if (last?.kind === "prose" && last.tone === "note" && last.short && segments.some((segment) => segment.kind === "ledger")) segments.pop();
    segments.push(segment);
  };
  // Notes and counted steps, in the order they happened: the ledger's timeline.
  const timeline: ChatProgressItem[] = [];
  let ledger: Ledger | undefined;
  const placeLedger = (at = segments.length) => {
    if (ledger) return ledger;
    ledger = {
      kind: "ledger",
      key: "activity",
      ledger: { text: "", settled: false },
      trail: { runs: [], notes: [], counts: { steps: 0, read: 0, computed: 0, kept: 0, problems: 0 } },
      progress: { startedAtMs, finishedAtMs: progress?.finishedAtMs ?? null, items: timeline },
      evidence: [], sources: [], memoryReads: [], live: running,
    };
    segments.splice(at, 0, ledger);
    return ledger;
  };
  const questions = progress?.questions ?? [];
  const approvals = (progress?.approvals ?? []).filter(approval => input.customConnections || approval.state !== "waiting");
  const placedQuestions = new Set<string>();
  const placedApprovals = new Set<string>();
  const placeAsks = (itemId: string) => {
    for (const question of questions) if (question.itemId === itemId && !placedQuestions.has(question.requestId)) {
      placedQuestions.add(question.requestId);
      segments.push({ kind: "question", key: `question:${question.requestId}`, question });
    }
    for (const approval of approvals) if (approval.itemId === itemId && !placedApprovals.has(approval.requestId)) {
      placedApprovals.add(approval.requestId);
      segments.push({ kind: "approval", key: `approval:${approval.requestId}`, approval });
    }
  };
  for (const item of items) {
    if (item.kind === "commentary") {
      const text = withoutIdentifiers(item.text);
      if (item === liveDraft) {
        const combined = !trimmedContent ? text : text.trim() && trimmedContent !== text.trim() ? `${content}\n\n${text}` : content;
        pushProse({ kind: "prose", key: answerKey ?? item.id, text: combined, tone: "answer", streaming: true });
      } else if (!settledCopy(item) && text.trim()) {
        // Every note is listed in the timeline, whether it stays on the page or gives its place.
        timeline.push(item);
        pushProse({ kind: "prose", key: item.id, text, tone: "note", streaming: false, short: isShortNote(text) });
      }
      continue;
    }
    const step: ActionItem = item;
    if (isCounted(step)) {
      placeLedger();
      timeline.push(step);
      if (step.kind === "tool" && isCardTool(step.toolName)) segments.push({ kind: "card", key: `card:${step.id}`, itemId: step.id, tool: step.toolName });
    } else if (item.kind === "tool" && item.toolName === "plan_update" && progress?.plan) placeLedger();
    placeAsks(item.id);
  }
  const memoryReads = exactMemoryReads(message.memory_refs).map(({ ref }) => ref);
  // Results a citation reveals in the work trace need a ledger even when no step names them.
  const workResults = evidenceRefs.some((result) => isInlineWorkEvidence(result, message.memory_refs));
  if (progress?.plan || memoryReads.length || workResults) {
    // A plan or Memory reads with no step of their own go before the live answer, where they stay once it settles.
    const answerAt = segments.findIndex((segment) => segment.kind === "prose" && segment.tone === "answer");
    const placedLedger = placeLedger(answerAt < 0 ? segments.length : answerAt);
    placedLedger.progress.plan = progress?.plan;
    placedLedger.memoryReads = memoryReads;
  }
  // A question or approval no step names is appended where it was asked: the end of the turn so far.
  for (const question of questions) if (!placedQuestions.has(question.requestId)) segments.push({ kind: "question", key: `question:${question.requestId}`, question });
  for (const approval of approvals) if (!placedApprovals.has(approval.requestId)) segments.push({ kind: "approval", key: `approval:${approval.requestId}`, approval });
  if (!liveDraft && content) {
    pushProse({ kind: "prose", key: answerKey ?? "answer", text: content, tone: "answer", streaming, checks: message.number_checks });
  }
  if (ledger) {
    // The turn's numbered sources, the list the footer's Sources (n) and the activity sheet show,
    // so the receipt counts the same thing; a source no step's results name is still one the answer cites.
    ledger.sources = footer.kind === "settled" ? footer.sources : answerSources(message);
    ledger.evidence = evidenceRefs.filter((result) => isInlineWorkEvidence(result, message.memory_refs));
    const durationMs = progress?.finishedAtMs != null ? progress.finishedAtMs - startedAtMs : message.performance?.totalMs;
    // Notes still shown on the page stay out of the trail's Notes group so the same paragraph never
    // renders twice back-to-back; notes replaced by later text move into the trail (chat-answer.md).
    const onPageNotes = new Set(segments.flatMap((segment) => segment.kind === "prose" && segment.tone === "note" ? [segment.key] : []));
    ledger.trail = buildTrail(message, timeline.filter((item) => item.kind !== "commentary" || !onPageNotes.has(item.id)));
    const live = running || state.kind === "saving";
    const text = trailSummary(ledger.trail, live ? { kind: "running" } : { kind: state.kind === "stopped" ? "stopped" : "settled", durationMs })
      || t("chatProgressTimeline.consultedNotes", { count: ledger.memoryReads.length, formattedCount: formatNumber(ledger.memoryReads.length) });
    ledger.ledger = { text, settled: !live };
  }

  const announce = footer.kind === "live"
    ? [footer.line.label, footer.line.target].filter(Boolean).join(" · ")
    : ledger ? ledger.ledger.text : "";
  // Copy takes every piece of prose the page shows, in order: notes that stayed on the page, then the answer.
  // A short note that gave its place to the text after it is read in the timeline, not on the page.
  // Each piece is copied as written: its outer indentation can be Markdown (code, a nested list).
  const settled = footer.kind === "settled"
    ? { ...footer, copyText: segments.flatMap((segment) => segment.kind === "prose" && segment.text.trim() ? [segment.text] : []).join("\n\n") || null }
    : footer;
  return { phase, state, segments, footer: settled, announce };
}
