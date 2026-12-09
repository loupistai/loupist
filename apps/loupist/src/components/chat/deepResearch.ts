import i18n from "@/i18n";
import { formatNumber } from "@/i18n/format";
import type { ChatArtifactRef, ChatDeepResearch, ChatMessage, ChatSendRequest, DeepResearchMinutes, TurnBudget } from "../../contracts/chat";
import type { ComposerChip } from "../../chat/composerChips";
import { removeTextSpans, type ComposerInlineReference, type TextSpan } from "../../chat/composerInlineReferences";
import { explicitSkillMentionSpans, type ProtectedTextRange } from "../../chat/composerMentions";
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
export type { TurnBudget };
export type DeepOutcome = ChatDeepResearch["outcome"];
/** The stored reply's `deep` object. Absent means an ordinary reply. */
export type DeepReply = ChatDeepResearch;
/** How a message is deep research: a new request with the chip's limit, or Continue, whose message the host composes. */
export type DeepResearchSend = NonNullable<ChatSubmission["deepResearch"]>;

export function deepReport(message?: ChatMessage | null) {
  if (!message?.deep) return undefined;
  const documents = message.artifact_refs?.filter(ref => ref.kind === "markdown") ?? [];
  const ref = message.deep.primaryReportRef;
  if (ref) return documents.find(doc => doc.artifact_id === ref.artifact_id && doc.revision === ref.revision && doc.digest === ref.digest);
  // Older completed replies did not identify their primary report.
  return message.deep.outcome === "finished" && documents.length === 1 ? documents[0] : undefined;
}

const OUTCOMES: readonly DeepOutcome[] = ["finished", "limit", "stopped", "failed"];

/** Exact UTF-16 source spans for effective `$deep-research` / `$skill:deep-research` mentions outside protected ranges. */
export function deepResearchMentionSpans(
  prompt: string,
  protectedRanges?: readonly ProtectedTextRange[],
): TextSpan[] {
  return explicitSkillMentionSpans(prompt, protectedRanges)
    .filter((span) => span.name === DEEP_RESEARCH_SKILL_ID)
    .map(({ start, end }) => ({ start, end }));
}

/** Whether a message's text effectively selects the Skill, aligned with Rust host admission. */
export const selectsDeepResearch = (
  prompt: string,
  protectedRanges?: readonly ProtectedTextRange[],
) => deepResearchMentionSpans(prompt, protectedRanges).length > 0;

/**
 * Strip effective `$deep-research` mentions outside protected inline reference ranges,
 * collapsing at most one adjacent horizontal space while preserving line breaks.
 */
export function withoutDeepResearchMentions(
  prompt: string,
  protectedRanges: readonly ProtectedTextRange[] = [],
): string {
  const spans = deepResearchMentionSpans(prompt, protectedRanges);
  if (!spans.length) return prompt;
  const syntheticRefs: ComposerInlineReference[] = protectedRanges.map((range, index) => ({
    key: `protected:${index}`,
    kind: "protected",
    text: prompt.slice(range.start, range.end),
    start: range.start,
    end: range.end,
  }));
  return removeTextSpans(prompt, spans, syntheticRefs, { collapseSpace: true }).prompt;
}

/**
 * The request field a message carries: the chip's limit when its text selects the Skill,
 * nothing otherwise, so a message whose chip was removed is an ordinary request.
 */
export function deepResearchRequest(
  prompt: string,
  minutes: DeepResearchMinutes,
  protectedRanges?: readonly ProtectedTextRange[],
): DeepResearchRequest | undefined {
  return selectsDeepResearch(prompt, protectedRanges) ? { minutes } : undefined;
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

const MAX_PLAN_PATH_BYTES = 160;
const utf8BytesLength = (value: string) => new TextEncoder().encode(value).length;

/**
 * Matches Rust's `qualifying_plan` (`src-tauri/src/chat/progress.rs:2313-2327`):
 * exact 3-part root-relative non-dot path `outputs/<slug>/plan.md` with no traversal,
 * leading slash, backslashes, or control characters.
 */
export function isQualifyingPlanPath(path: string): boolean {
  if (!path || path.includes("\\") || /\p{Cc}/u.test(path)) return false;
  if (utf8BytesLength(path) > MAX_PLAN_PATH_BYTES) return false;
  const parts = path.split("/");
  if (parts.length !== 3) return false;
  const [root, slug, leaf] = parts;
  return root === "outputs" && Boolean(slug) && !slug.startsWith(".") && leaf === "plan.md";
}

/** The plan the Skill keeps at `outputs/<slug>/plan.md`, among the files a reply wrote. */
export function deepPlanPath(writtenPaths: Iterable<string>): string | undefined {
  let latest: string | undefined;
  for (const path of writtenPaths) if (isQualifyingPlanPath(path)) latest = path;
  return latest;
}

type PlanProgressItem = {
  kind: string;
  status?: string;
  toolName?: string;
  operation?: string;
  filePath?: string;
  createdPaths?: string[];
  finishedAtMs?: number | null;
};

/**
 * Resolve the active research plan for a turn, matching Rust's `ChatProgress::active_plan`
 * (`src-tauri/src/chat/progress.rs:637-662`):
 * 1. Prefer host-authoritative `progress.activePlanPath`.
 * 2. Legacy fallback: rank succeeded write/create steps by maximum `finishedAtMs`
 *    (call order breaks exact-timestamp ties). A `run_python` batch with multiple distinct
 *    qualifying `createdPaths` is ambiguous and refuses to guess. Successful writes always
 *    outrank edits, including subsequent retirement edits to older plans.
 * 3. If no write/create step produced a qualifying plan, fall back to the edit-only
 *    qualifying plan with maximum `finishedAtMs`.
 */
export function resolveDeepPlanPath(
  progress?: { activePlanPath?: string | null; items?: readonly PlanProgressItem[] },
): string | undefined {
  if (progress?.activePlanPath && isQualifyingPlanPath(progress.activePlanPath)) {
    return progress.activePlanPath;
  }
  const items = progress?.items ?? [];
  type Candidate = { path: string | undefined; ambiguous: boolean; finished: number; index: number };
  let bestCreate: Candidate | null = null;
  let bestEdit: Candidate | null = null;
  const beats = (candidate: Candidate, current: Candidate | null) =>
    !current || candidate.finished > current.finished || (candidate.finished === current.finished && candidate.index >= current.index);

  items.forEach((item, index) => {
    if (item.kind !== "tool" || item.status !== "succeeded") return;
    const finished = typeof item.finishedAtMs === "number" && Number.isFinite(item.finishedAtMs) ? item.finishedAtMs : -1;
    if ((item.toolName === "write" || item.operation === "write") && item.filePath && isQualifyingPlanPath(item.filePath)) {
      const candidate: Candidate = { path: item.filePath, ambiguous: false, finished, index };
      if (beats(candidate, bestCreate)) bestCreate = candidate;
    } else if (item.toolName === "run_python" && item.createdPaths?.length) {
      const qualifying = [...new Set(item.createdPaths.filter(isQualifyingPlanPath))];
      if (qualifying.length === 1) {
        const candidate: Candidate = { path: qualifying[0], ambiguous: false, finished, index };
        if (beats(candidate, bestCreate)) bestCreate = candidate;
      } else if (qualifying.length > 1) {
        const candidate: Candidate = { path: undefined, ambiguous: true, finished, index };
        if (beats(candidate, bestCreate)) bestCreate = candidate;
      }
    } else if (item.operation === "edit" && item.filePath && isQualifyingPlanPath(item.filePath)) {
      const candidate: Candidate = { path: item.filePath, ambiguous: false, finished, index };
      if (beats(candidate, bestEdit)) bestEdit = candidate;
    }
  });
  if (bestCreate) {
    const winner = bestCreate as Candidate;
    return winner.ambiguous ? undefined : winner.path;
  }
  return (bestEdit as Candidate | null)?.path;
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

/** The header's clock: elapsed time against the limit (excluding paused intervals), and whether the limit has passed. */
export function deepResearchClock(budget: TurnBudget, nowMs: number) {
  const paused = budget.pausedAtMs != null;
  const effectiveNow = budget.pausedAtMs ?? nowMs;
  const pausedMs = Math.max(0, budget.pausedMs ?? 0);
  const elapsedMs = budget.elapsedMs == null
    ? Math.max(0, effectiveNow - budget.startedAtMs - pausedMs)
    : budget.elapsedMs + (paused ? 0 : Math.max(0, nowMs - (budget.receivedAt ?? nowMs)));
  return {
    elapsedMs,
    overLimit: elapsedMs >= budget.limitMs,
    fraction: budget.limitMs > 0 ? Math.min(1, elapsedMs / budget.limitMs) : 1,
    paused,
  };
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
  const plain = withoutDeepResearchMentions(text).replace(/\s+/gu, " ").trim();
  const chars = [...plain];
  return chars.length <= KEEP_LEARNING_QUESTION_CHARS ? plain : `${chars.slice(0, KEEP_LEARNING_QUESTION_CHARS - 1).join("").trimEnd()}…`;
}

/**
 * The user message that started the research that ended at `replyIndex`: a run of
 * Continues leads back over the unfinished deep research replies before it.
 */
type AncestryMessage = { id?: string; role: string; content: string; steer?: boolean; continued_from?: string };

function researchOrigin(messages: readonly AncestryMessage[], replyIndex: number) {
  let index = replyIndex;
  while (--index >= 0) {
    const request = messages[index]!;
    if (request.role === "assistant") return undefined;
    if (request.role !== "user" || request.steer) continue;
    if (!request.continued_from) return request;
    const parent = messages.findIndex(m => m.id === request.continued_from && m.role === "assistant");
    if (parent < 0 || parent >= index) return undefined;
    index = parent;
  }
}

export function deepResearchOrigin(source_thread_id: string, messages: readonly AncestryMessage[], replyIndex: number, report_artifact_ref: ChatArtifactRef | undefined) {
  const request = researchOrigin(messages, replyIndex);
  return request?.id ? { source_thread_id, origin_user_message_id: request.id, report_artifact_ref } : undefined;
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
