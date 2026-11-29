import type { ChatMessage } from "../types";
import { RUNTIME_STOP_MARKER } from "./ai-sdk";
import { isActionItem } from "./runStatus";

/**
 * The phase of a reply (docs/ui/chat-answer.md#phases). One function decides it,
 * from the reply as the stream and the store left it; every component that draws
 * a running reply takes the phase from here and reads no status of its own.
 */
export type ReplyPhase =
  /** The reply runs and has no step, note or text yet. */
  | "waiting"
  /** A step or a note exists and the answer is not being written. */
  | "working"
  /** The host writes text and no step runs. A tool call after it turns the text into a note. */
  | "writing"
  /** The answer is stored and its Memory save is running. */
  | "saving"
  /** The save waits for another conversation of the same Loupist. */
  | "saving_blocked"
  | "done"
  | "stopped"
  | "failed";

export type ReplyPhaseInput = {
  message: ChatMessage;
  /** Stop was pressed and the host has not confirmed it. */
  stopping?: boolean;
  /** The host finished, and the answer's last words are still being revealed. */
  holding?: boolean;
  /** Approvals of custom connections are shown, so a waiting one waits for the reader. */
  customConnections?: boolean;
};

export type ReplyPhaseView = {
  phase: ReplyPhase;
  /** The host is still producing the reply: `waiting`, `working` or `writing`. */
  running: boolean;
  /** On a running phase: Stop was pressed. */
  stopping: boolean;
  /** On a running phase: a question or an approval waits for the reader. */
  needsYou: boolean;
};

const RUNNING: ReadonlySet<ReplyPhase> = new Set(["waiting", "working", "writing"]);
export const isRunningPhase = (phase: ReplyPhase) => RUNNING.has(phase);
export const isSavingPhase = (phase: ReplyPhase) => phase === "saving" || phase === "saving_blocked";

function phaseOf({ message, holding }: ReplyPhaseInput): ReplyPhase {
  if (message.status === "error") return "failed";
  if (message.status === "aborted") return "stopped";
  if (message.memorySaving) return message.memorySaving.waiting_for_other_chat ? "saving_blocked" : "saving";
  if (message.status !== "streaming" && !holding) return "done";
  if (holding) return "writing";
  const items = message.progress?.items ?? [];
  const stepRuns = items.some((item) => isActionItem(item) && item.status === "running");
  if (message.phase === "writing" && !stepRuns) return "writing";
  // The runtime writes its stop marker as the text of a stopped reply that had none, one update before it marks the
  // reply stopped; that is not text of the answer.
  return items.length || message.content && message.content !== RUNTIME_STOP_MARKER ? "working" : "waiting";
}

export function deriveReplyPhase(input: ReplyPhaseInput): ReplyPhaseView {
  const phase = phaseOf(input);
  const running = isRunningPhase(phase);
  const progress = input.message.progress;
  const needsYou = running && (
    (progress?.questions ?? []).some((question) => question.state === "waiting")
    || Boolean(input.customConnections) && (progress?.approvals ?? []).some((approval) => approval.state === "waiting")
  );
  return { phase, running, stopping: running && Boolean(input.stopping), needsYou };
}

/** The phase of an assistant reply with no local run state; for places that only need to know whether it runs or saves. */
export const replyPhaseOf = (message: ChatMessage | undefined): ReplyPhase | null =>
  message?.role === "assistant" ? phaseOf({ message }) : null;

type Transition = `${ReplyPhase}>${ReplyPhase}`;

/**
 * The one mark that tells the reader about a transition: one change, in one place.
 * - `trail-arrives`: the trail's line fades in above the live line; the label is replaced in place.
 * - `answer-begins`: the first words fade in above the live line; the label becomes Writing.
 * - `text-becomes-note`: a tool call followed the text, so the text is a note and the label names the step.
 * - `starts-over`: the reply starts over (another model answers, or Try again): its content goes, its shell stays.
 * - `saving-begins`: the live line gives its slot to the settled row, which holds the saving line.
 * - `saving-text-replaced`: the saving line's text is replaced in place.
 * - `saving-arrives`: a save that waits on its own: the saving line fades in at the receipt's place in the settled row.
 * - `receipt-arrives`: the receipt fades in where the saving line was.
 * - `settled-row-arrives`: the live line fades out and the settled row fades in, in the same slot.
 * - `stopped-line`: reveal stops at once; the quiet stopped line takes the slot.
 * - `error-appended`: the error block is appended under what was kept.
 */
export type PhaseMark =
  | "trail-arrives" | "answer-begins" | "text-becomes-note" | "starts-over" | "saving-begins" | "saving-text-replaced"
  | "saving-arrives" | "receipt-arrives" | "settled-row-arrives" | "stopped-line" | "error-appended";

/**
 * Every transition the machine allows, with its mark. A transition that is not
 * listed here is a bug in the stream or in the derivation; `replyPhase.test.ts`
 * replays scripted streams and fails on one.
 */
export const PHASE_MARKS: Readonly<Partial<Record<Transition, PhaseMark>>> = {
  "waiting>working": "trail-arrives",
  "waiting>writing": "answer-begins",
  "working>writing": "answer-begins",
  "writing>working": "text-becomes-note",
  "working>waiting": "starts-over",
  "writing>waiting": "starts-over",
  "waiting>saving": "saving-begins",
  "working>saving": "saving-begins",
  "writing>saving": "saving-begins",
  "waiting>saving_blocked": "saving-begins",
  "working>saving_blocked": "saving-begins",
  "writing>saving_blocked": "saving-begins",
  "saving>saving_blocked": "saving-text-replaced",
  "saving_blocked>saving": "saving-text-replaced",
  "saving>done": "receipt-arrives",
  "saving_blocked>done": "receipt-arrives",
  "waiting>done": "settled-row-arrives",
  "working>done": "settled-row-arrives",
  "writing>done": "settled-row-arrives",
  "done>saving": "saving-arrives",
  "done>saving_blocked": "saving-arrives",
  "waiting>stopped": "stopped-line",
  "working>stopped": "stopped-line",
  "writing>stopped": "stopped-line",
  "saving>stopped": "stopped-line",
  "saving_blocked>stopped": "stopped-line",
  "waiting>failed": "error-appended",
  "working>failed": "error-appended",
  "writing>failed": "error-appended",
  "saving>failed": "error-appended",
  "saving_blocked>failed": "error-appended",
  "stopped>waiting": "starts-over",
  "failed>waiting": "starts-over",
};

/** The mark for a transition, or null when the machine does not allow it. A phase to itself is no transition. */
export const phaseMark = (from: ReplyPhase, to: ReplyPhase): PhaseMark | null => PHASE_MARKS[`${from}>${to}`] ?? null;
