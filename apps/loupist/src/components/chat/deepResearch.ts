import i18n from "@/i18n";
import { formatNumber } from "@/i18n/format";
import type { ChatDeepResearch, ChatSendRequest, ChatStreamEvent, DeepResearchMinutes } from "../../contracts/chat";
import type { ComposerChip } from "../../chat/composerChips";
import type { ChatSubmission } from "../../chat/submission";

const t = i18n.getFixedT(null, "chat");

/**
 * Deep research as a mode of the next message: the composer's chip, the running
 * reply's header and what the stored reply offers after it ends. One module decides
 * each of these so the + menu, the Skill list, the header and the reply agree.
 * The wire names are the host's (`deepResearch`, `turn_budget`, `deep`).
 */

/** The bundled Skill a deep research message selects; its `$` mention is what selects it. */
export const DEEP_RESEARCH_SKILL_ID = "deep-research";
const DEEP_RESEARCH_MENTION = `$${DEEP_RESEARCH_SKILL_ID}`;
/** The chip's time limits, in minutes; Settings › Chat defaults offers the same three. */
export const DEEP_RESEARCH_MINUTES = [15, 30, 60] as const satisfies readonly DeepResearchMinutes[];
export type { DeepResearchMinutes };
/** Chat defaults `deep_research_minutes` when it is absent. */
export const DEFAULT_DEEP_RESEARCH_MINUTES: DeepResearchMinutes = 30;

/** Composer request field: the time limit chosen on the chip. */
export type DeepResearchRequest = NonNullable<ChatSendRequest["deepResearch"]>;
/** Stream event `turn_budget`: when the turn's clock started and how long it may run. */
export type TurnBudget = Extract<ChatStreamEvent, { type: "turn_budget" }>["budget"];
export type DeepOutcome = ChatDeepResearch["outcome"];
/** The stored reply's `deep` object. Absent means an ordinary reply. */
export type DeepReply = ChatDeepResearch;
/** How a message is deep research: a new request with the chip's limit, or Continue, whose message the host composes. */
export type DeepResearchSend = NonNullable<ChatSubmission["deepResearch"]>;

const OUTCOMES: readonly DeepOutcome[] = ["finished", "limit", "stopped", "failed"];

/** Whether a message's text selects the Skill: the chip's mention, or the same mention typed. */
export const selectsDeepResearch = (prompt: string) => prompt.split(/\s+/u).includes(DEEP_RESEARCH_MENTION);

/**
 * The request field a message carries: the chip's limit when its text selects the Skill,
 * nothing otherwise, so a message whose chip was removed is an ordinary request.
 */
export function deepResearchRequest(prompt: string, minutes: DeepResearchMinutes): DeepResearchRequest | undefined {
  return selectsDeepResearch(prompt) ? { minutes } : undefined;
}

/** The composer chip that selects the Skill; the tray draws it as the deep research chip. */
export const deepResearchChip = (minutes?: DeepResearchMinutes): ComposerChip => ({
  key: `skill:${DEEP_RESEARCH_SKILL_ID}`,
  kind: "skill",
  id: DEEP_RESEARCH_SKILL_ID,
  label: t("deep.name"),
  ...(minutes !== undefined ? { minutes } : {}),
});
export const isDeepResearchChip = (chip: ComposerChip) => chip.kind === "skill" && chip.id === DEEP_RESEARCH_SKILL_ID;

/** The user message shown for Continue until the host's own composed message is read back. */
export const deepResearchContinueText = () => `${DEEP_RESEARCH_MENTION} ${t("deep.continueMessage")}`;

/**
 * The stored reply's `deep` object, read at the message boundary: anything that is not
 * a positive limit with a known outcome reads as an ordinary reply.
 */
export function parseDeepReply(value: unknown): DeepReply | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { limitMs, outcome } = value as Record<string, unknown>;
  if (typeof limitMs !== "number" || !Number.isFinite(limitMs) || limitMs <= 0) return undefined;
  const known = OUTCOMES.find((candidate) => candidate === outcome);
  return known ? { limitMs, outcome: known } : undefined;
}

/** The plan the Skill keeps at `outputs/<slug>/plan.md`, among the files a reply wrote. */
export function deepPlanPath(writtenPaths: Iterable<string>): string | undefined {
  for (const path of writtenPaths) if (/(?:^|\/)outputs\/[^/]+\/plan\.md$/u.test(path)) return path;
  return undefined;
}

/** A stored or typed minutes value as one of the chip's limits; anything else is the default. */
export function deepResearchMinutes(value: unknown): DeepResearchMinutes {
  return DEEP_RESEARCH_MINUTES.find((minutes) => minutes === value) ?? DEFAULT_DEEP_RESEARCH_MINUTES;
}

/** Whole minutes of a limit in milliseconds, for "up to {n} min". */
export const limitMinutes = (limitMs: number) => Math.max(1, Math.round(limitMs / 60_000));

export type DeepResearchAvailability = { available: true } | { available: false; reason: string };

/**
 * Whether the next message can be deep research. The + menu item and the `/` Skill
 * list both ask this, so they are disabled together and give the same reason.
 */
export function deepResearchAvailability({ accountConnected }: { accountConnected: boolean }): DeepResearchAvailability {
  return accountConnected ? { available: true } : { available: false, reason: t("deep.noAccount") };
}

export const deepResearchChipLabel = (minutes: DeepResearchMinutes) => t("deep.chip", { minutes: formatNumber(minutes) });
export const deepResearchOptionLabel = (minutes: DeepResearchMinutes) => t("deep.option", { minutes: formatNumber(minutes) });

/** The header's clock: elapsed time against the limit, and whether the limit has passed. */
export function deepResearchClock(budget: TurnBudget, nowMs: number) {
  const elapsedMs = Math.max(0, nowMs - budget.startedAtMs);
  return { elapsedMs, overLimit: elapsedMs >= budget.limitMs, fraction: budget.limitMs > 0 ? Math.min(1, elapsedMs / budget.limitMs) : 1 };
}

export type DeepAfter = {
  outcome: DeepOutcome;
  /** Continue with the same time again; offered for every outcome but `finished`. */
  continueMinutes: number | null;
  /** The report card and Keep learning about this; only after `finished`. */
  finished: boolean;
};

/** What a stored deep research reply offers once it has ended (the state table's rows after the turn). */
export function deepAfter(deep: DeepReply): DeepAfter {
  const finished = deep.outcome === "finished";
  return { outcome: deep.outcome, continueMinutes: finished ? null : limitMinutes(deep.limitMs), finished };
}

/** What Bot is asked to keep learning about. Nobody parses the plan, so `subjects` and `openQuestions` are empty for now. */
export type DeepResearchTopics = {
  subjects: readonly string[];
  openQuestions: readonly string[];
  /** The text of the user message that started the research. */
  question?: string;
  /** The title of the report document, when it delivered one. */
  reportTitle?: string;
};

/** The question a Bot request quotes: at most this many characters, so one long message cannot crowd out the request. */
export const KEEP_LEARNING_QUESTION_CHARS = 600;

/** The user's question without the Skill's mention, cut to its limit at a character, never inside one. */
export function researchQuestion(text: string): string {
  const plain = text.split(/\s+/u).filter((word) => word && word !== DEEP_RESEARCH_MENTION).join(" ");
  const chars = [...plain];
  return chars.length <= KEEP_LEARNING_QUESTION_CHARS ? plain : `${chars.slice(0, KEEP_LEARNING_QUESTION_CHARS - 1).join("").trimEnd()}…`;
}

/**
 * The user message that started the research that ended at `replyIndex`: a run of
 * Continues leads back over the unfinished deep research replies before it.
 */
export function deepResearchQuestion(messages: ReadonlyArray<{ role: string; content: string; deep?: unknown }>, replyIndex: number): string | undefined {
  let question: string | undefined;
  for (let index = replyIndex - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user") { question = message.content; continue; }
    if (message.role !== "assistant") continue;
    const earlier = parseDeepReply(message.deep);
    if (!earlier || earlier.outcome === "finished") break;
  }
  return question === undefined ? undefined : researchQuestion(question) || undefined;
}

/**
 * The request Keep learning about this sends Bot, as Learn about this does: the
 * lead sentence, the question it researched and the report's title.
 */
export function keepLearningRequest({ subjects, openQuestions, question, reportTitle }: DeepResearchTopics): string {
  const clean = (items: readonly string[]) => [...new Set(items.map((item) => item.replace(/\s+/gu, " ").trim()).filter(Boolean))];
  const lines = [t("deep.keepLearningRequest.lead")];
  const asked = question?.trim();
  const title = reportTitle?.replace(/\s+/gu, " ").trim();
  const named = clean(subjects);
  const open = clean(openQuestions);
  if (asked) lines.push("", t("deep.keepLearningRequest.question"), asked);
  if (title) lines.push("", t("deep.keepLearningRequest.report", { title }));
  if (named.length) lines.push("", t("deep.keepLearningRequest.subjects"), ...named.map((item) => `- ${item}`));
  if (open.length) lines.push("", t("deep.keepLearningRequest.openQuestions"), ...open.map((item) => `- ${item}`));
  return lines.join("\n");
}
