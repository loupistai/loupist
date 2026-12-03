import i18n from "@/i18n";
import { formatNumber } from "@/i18n/format";
import { connectionText } from "@/lib/connectionCopy";
import type { ChatEvidenceRef, ChatMessage, ChatProgressItem } from "../types";
import { evidenceProvenance, evidenceTitle, sourceIdentityLabel } from "./evidence";
import { readNounFor, stepVerb } from "./progressLabels";
import { emptyResult, isActionItem, visibleTarget, withoutIdentifiers } from "./runStatus";

/** Group and reason keys are built from kinds at runtime, so they are not typed literals. */
const t = i18n.getFixedT(null, "chat") as unknown as (key: string, options?: Record<string, unknown>) => string;

type ActionItem = Extract<ChatProgressItem, { kind: "tool" | "system" }>;
type Note = Extract<ChatProgressItem, { kind: "commentary" }>;

/** What a step was, in the order an investor asks about a reply. `problem` holds what did not work. */
export const TRAIL_KINDS = ["data", "web", "lens", "memory", "file", "search", "calculation", "kept", "made", "setup", "other", "problem"] as const;
export type TrailKind = (typeof TRAIL_KINDS)[number];
type OwnKind = Exclude<TrailKind, "problem">;

export type TrailGlyph = "chart" | "table" | "search" | "calculate" | "finance" | "memory" | "web" | "files" | "artifact" | "capability" | "compute" | "system";

const kinds = (kind: OwnKind, ...tools: string[]) => tools.map((tool) => [tool, kind] as const);

/** Every catalog tool's kind (`stepTrail.test.ts` fails when one is missing). */
export const TOOL_KINDS: ReadonlyMap<string, OwnKind> = new Map([
  ...kinds("data", "fx_rate", "worldbank_series", "defillama_read", "krx_daily_quote", "kis_dividend_calendar", "kis_read", "dart_filing_read", "dart_major_report",
    "dart_ownership", "dart_dividends", "dart_report_items", "dart_financials", "asset_page_read"),
  ...kinds("web", "web_fetch"),
  ...kinds("lens", "lens_read"),
  ...kinds("memory", "world_read", "world_changes", "chat_history", "conversation_memory", "world_job"),
  ...kinds("file", "read", "workspace_capture", "pasted_capture", "dataset_import", "ls", "artifact_read", "artifact_list", "chart_query", "script_read", "script_list",
    "schedule_read", "schedule_list", "run_results_list"),
  ...kinds("search", "web_search", "lens_search", "world_search", "asset_lookup", "kis_operation_search", "kis_symbol_lookup", "dart_company_lookup", "dart_filing_search", "find", "grep"),
  ...kinds("calculation", "run_python", "calculate", "dataset_describe", "dataset_query"),
  ...kinds("kept", "source_save", "note_save", "journal_save", "journal_review", "principle_save", "lens_file", "world_schema_update", "loupist_setup", "price_read_save",
    "thesis_update", "bot_memory", "script_save"),
  ...kinds("made", "write", "edit", "artifact_publish", "chart_publish", "grid_publish", "dataset_export"),
  ...kinds("setup", "capability_load", "connection_setup", "interface_labels"),
  ...kinds("other", "ask_user", "bot_offer", "ask_later", "research_open", "schedule_quiet", "schedule_create", "schedule_handoff", "schedule_update",
    "schedule_set_status", "schedule_delete", "schedule_run_now", "schedule_stop", "trigger_save", "learning_handoff", "learning_program_save",
    "attention_list", "attention_resolve", "attention_dismiss"),
]);

const toolBase = (tool: string | undefined) => tool?.split("__").at(-1);

/** A catalog tool by its table; any other tool by what the host says it did. */
export function stepKind(item: ActionItem): OwnKind {
  if (item.kind === "system") return "other";
  const known = TOOL_KINDS.get(item.toolName ?? "");
  if (known) return known;
  const { category, operation } = item;
  if (operation === "search") return "search";
  if (operation === "calculate" || category === "compute") return "calculation";
  if (category === "finance" && (operation === "read" || operation === "list")) return "data";
  if (category === "web" && operation === "read") return "web";
  if (category === "memory") return operation === "read" || operation === "list" ? "memory" : "kept";
  if (category === "files" || category === "artifact") return operation === "read" || operation === "list" ? "file" : "made";
  if (category === "capability") return item.source?.kind === "connector" && operation === "read" ? "data" : "setup";
  return "other";
}

/** One rule for the live line and the trail's rows. */
export function stepGlyph(item: ActionItem): TrailGlyph {
  const tool = item.kind === "tool" ? item.toolName : undefined;
  if (tool === "chart_publish") return "chart";
  if (tool === "grid_publish") return "table";
  if (item.operation === "search") return "search";
  if (item.operation === "calculate" || tool === "run_python") return "calculate";
  return item.category;
}

const isIdentifier = (value: string) => /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u.test(value);
/** "^IXIC,^SOX,NVDA": symbols the host joined with bare commas. */
const symbolList = (value: string) => /^[^\s,]+(?:,[^\s,]+)+$/u.test(value) ? value.split(",") : null;
const SYMBOLS_SHOWN = 3;

export type StepDescription = {
  kind: OwnKind;
  glyph: TrailGlyph;
  /** The step in words, in its present tense while it runs. */
  verb: string;
  /** What it read, computed, kept or made, when the host or the evidence names it. */
  object?: string;
  /** The whole object where `object` is a shortened list. */
  objectTitle?: string;
  /** Publisher, date, where it was read from: quiet, after the object. */
  detail?: string;
  /** The connection a market-data read came through, by its display name. */
  source?: string;
  /** The source this step read, which opens where a citation of it opens. */
  opens?: ChatEvidenceRef;
  /** The tool has no label of its own; `verb` is a sentence about its kind. */
  fallback: boolean;
};

/**
 * A step as the trail draws it. The object comes from the step's retained result
 * (a source's title, once) or from the host's target, with the connection's name
 * and tool names taken out and a connection's operation id read as words; symbols
 * read as a short list.
 */
export function describeStep(item: ActionItem, evidence: readonly ChatEvidenceRef[] = []): StepDescription {
  const kind = stepKind(item);
  const { text: verb, fallback } = stepVerb(item);
  const source = item.kind === "tool" && item.source?.kind === "connector" ? connectionText(item.source.name.trim()) : undefined;
  const description: StepDescription = { kind, glyph: stepGlyph(item), verb, source, fallback };
  const named = evidence.find((result) => result.title.trim() && (result.url || result.memory_origin || kind === "lens" || kind === "web"));
  if (named && (kind === "web" || kind === "lens" || kind === "memory")) {
    const origin = evidenceProvenance(named);
    const publisher = kind === "web" || named.memory_origin ? sourceIdentityLabel(named) : "";
    const title = evidenceTitle(named);
    return { ...description, opens: named, object: title, detail: [publisher !== title ? publisher : "", origin.dateLabel, origin.route].filter(Boolean).join(" · ") || undefined };
  }
  const parts = (visibleTarget(item.target) ?? "").split(" · ").map((part) => part.trim()).filter(Boolean)
    // The connection's name is the group's; the host repeats it at the head of the target.
    .filter((part, index) => !(index === 0 && item.kind === "tool" && item.source?.kind === "connector" && part === item.source.name.trim()))
    // A connection's operation id names the dataset; it reads as words, never as a key.
    .flatMap((part) => {
      const pieces = part.split(/,\s*/u);
      if (!pieces.some(isIdentifier)) return [connectionText(part)];
      const named = pieces.flatMap((piece) => !isIdentifier(piece) ? [piece] : readNounFor(piece) ?? (source ? [piece.replaceAll("_", " ")] : []));
      return named.length ? [named.join(", ")] : [];
    });
  if (item.kind === "system" || !parts.length) return description;
  const [first, ...rest] = parts as [string, ...string[]];
  const symbols = symbolList(first);
  if (symbols) {
    const shown = symbols.slice(0, SYMBOLS_SHOWN).join(", ");
    const object = symbols.length > SYMBOLS_SHOWN ? t("trail.symbols", { shown, formattedCount: formatNumber(symbols.length - SYMBOLS_SHOWN) }) : shown;
    return { ...description, object, objectTitle: symbols.join(", "), detail: rest.join(" · ") || undefined };
  }
  return { ...description, object: first, detail: rest.join(" · ") || undefined };
}

export type TrailState = "running" | "ok" | "empty" | "stopped" | "skipped" | "failed" | "paused" | "refused";

export type TrailProblem = {
  /** What went wrong, in plain words. */
  cause: string;
  /** What the stored steps prove about it; absent for a rule's refusal, which explains itself. */
  consequence?: string;
  outcome: "retried" | "later" | "unused" | "rule";
};

export type TrailStep = {
  item: ActionItem;
  description: StepDescription;
  evidence: ChatEvidenceRef[];
  state: TrailState;
  problem?: TrailProblem;
  /** Present when the host stamped both ends. */
  durationMs?: number;
  /** Reads a Python run made (`origin: "python"`), under its row. */
  children: { id: string; glyph: TrailGlyph; label: string; status: ActionItem["status"] }[];
};

export type TrailGroup = {
  /** Stable while the reply streams: the kind and, for market data, the source. */
  key: string;
  kind: TrailKind;
  label: string;
  steps: TrailStep[];
  /** The step running now, when this group holds one. */
  running?: TrailStep;
};

export type TrailRun = { key: string; groups: TrailGroup[]; stepCount: number; durationMs?: number };

export type TrailCounts = { steps: number; read: number; computed: number; kept: number; problems: number };

export type TrailView = { runs: TrailRun[]; notes: Note[]; counts: TrailCounts };

/** A step that took this long says so; quicker ones carry no duration. */
export const SLOW_STEP_MS = 5_000;

const READ_KINDS: ReadonlySet<TrailKind> = new Set(["data", "web", "lens", "memory", "file"]);
const HIDDEN_TOOLS = new Set(["plan_update", "ask_user"]);
const PUBLISH_TOOLS = new Set(["grid_publish", "chart_publish", "artifact_publish"]);
const REFUSAL_REASONS = { protected_path: "protectedPath", outside_workspace: "outsideWorkspace" } as const;
const sameTool = (a: string, b: string | undefined) => !!b && (a === b || b.endsWith(`__${a}`) || a.endsWith(`__${b}`));

/** Steps the trail counts: not a Python run's own reads, the plan or a question. */
export const isTrailStep = (item: ChatProgressItem): item is ActionItem =>
  isActionItem(item) && !(item.kind === "tool" && (item.origin === "python" || (item.toolName && HIDDEN_TOOLS.has(item.toolName))));

function stepState(item: ActionItem): TrailState {
  if (item.status === "running") return "running";
  if (item.status === "succeeded") return "ok";
  if (item.status === "stopped" || item.status === "skipped") return item.status;
  if (emptyResult(item)) return "empty";
  if (item.kind === "tool" && item.refusal === "untrusted_text_paused") return "paused";
  return item.kind === "tool" && item.refusal ? "refused" : "failed";
}

/**
 * A publish or revise step that failed for an artifact the reply already shows:
 * the card keeps the earlier version, unless a later publish of that title worked.
 */
function revisionKeptEarlier(item: ActionItem, message: ChatMessage) {
  if (item.kind !== "tool" || !PUBLISH_TOOLS.has(toolBase(item.toolName) ?? "")) return false;
  const title = item.target?.trim();
  if (!title) return false;
  const steps = message.progress?.items ?? [];
  const later = steps.slice(steps.findIndex((candidate) => candidate.id === item.id) + 1);
  if (later.some((candidate) => candidate.kind === "tool" && candidate.status === "succeeded"
    && PUBLISH_TOOLS.has(toolBase(candidate.toolName) ?? "") && candidate.target?.trim() === title)) return false;
  const shown = [
    ...(message.artifact_refs ?? []).map((artifact) => artifact.title),
    ...(message.status === "streaming" ? (message.staged_artifacts ?? []).map((view) => view.artifact.title) : []),
  ];
  return shown.some((shownTitle) => shownTitle.trim() === title);
}

/** Why a failed step failed: a rule's own words, else its failure kind. */
function problemCause(item: ActionItem, message: ChatMessage): { cause: string; rule?: true } {
  if (item.kind === "tool" && item.refusal) {
    if (item.refusal === "sec_contact_required") return { cause: `${i18n.t("connections:catalog.sec_edgar_contact_email")}. ${i18n.t("connections:readiness.setupNote")}.`, rule: true };
    return { cause: item.refusal === "untrusted_text_paused" ? t("activitySheet.reason.paused") : t(`chatProgressTimeline.refused.${REFUSAL_REASONS[item.refusal]}`), rule: true };
  }
  const refusal = item.kind === "tool" ? message.tool_refusals?.find((candidate) => sameTool(candidate.tool_name, item.toolName)) : undefined;
  if (refusal) return { cause: t(`activitySheet.reason.refusal.${refusal.reason}`), rule: true };
  if (revisionKeptEarlier(item, message)) return { cause: t("activitySheet.reason.revisionNotApplied"), rule: true };
  if (item.failureReason === "unreachable") return { cause: t("trail.cause.unreachable") };
  if (item.failureReason === "timeout") return { cause: t("trail.cause.timeout") };
  if (item.failureReason === "invalid_input") return { cause: t("trail.cause.invalidInput") };
  if (message.offline_reads && (item.category === "finance" || item.category === "web" || (item.kind === "tool" && item.source?.kind === "connector"))) return { cause: t("trail.cause.unreachable") };
  return { cause: t("trail.cause.error") };
}

const groupKey = (step: TrailStep) => step.description.kind === "data" ? `data:${step.description.source ?? ""}` : step.description.kind;

/**
 * What the stored steps prove about a failure: a later step of the same tool and
 * target worked (it was tried again), a later step of the same kind and source
 * worked, or neither, in which case the answer has no result of it to use. The host
 * does not say which step replaced a failed one, so the middle case states only the fact.
 */
function problemOutcome(step: TrailStep, later: readonly TrailStep[]): TrailProblem["outcome"] {
  const { item } = step;
  const worked = later.filter((candidate) => candidate.state === "ok");
  const target = item.target?.trim();
  if (item.kind === "tool" && target && worked.some((candidate) => candidate.item.kind === "tool" && candidate.item.toolName === item.toolName && candidate.item.target?.trim() === target)) return "retried";
  return worked.some((candidate) => groupKey(candidate) === groupKey(step)) ? "later" : "unused";
}

function groupLabel(kind: TrailKind, steps: readonly TrailStep[]): string {
  const values = { count: steps.length, formattedCount: formatNumber(steps.length) };
  const source = steps[0]?.description.source;
  return kind === "data" && source ? t("trail.group.dataFrom", { ...values, source }) : t(`trail.group.${kind}`, values);
}

function runGroups(steps: readonly TrailStep[]): TrailGroup[] {
  const byKey = new Map<string, TrailStep[]>();
  for (const step of steps) {
    const key = step.problem ? "problem" : groupKey(step);
    const members = byKey.get(key);
    if (members) members.push(step); else byKey.set(key, [step]);
  }
  const rank = (key: string) => TRAIL_KINDS.indexOf(key.split(":")[0] as TrailKind);
  return [...byKey.entries()]
    // Stable: market data keeps the order its sources were first read in.
    .sort(([left], [right]) => rank(left) - rank(right))
    .map(([key, members]) => {
      const kind = key.split(":")[0] as TrailKind;
      return { key, kind, label: groupLabel(kind, members), steps: members, running: [...members].reverse().find((step) => step.state === "running") };
    });
}

/**
 * A reply's trail: its steps by kind, apart by attempt when the host retried the
 * model request, with what did not work explained, and the notes written between
 * steps. `items` is the turn's timeline (counted steps and notes) when the caller
 * already derived it.
 */
export function buildTrail(message: ChatMessage, items: readonly ChatProgressItem[] = message.progress?.items ?? []): TrailView {
  const evidenceById = new Map((message.evidence_refs ?? []).map((item) => [item.id, item]));
  const all = message.progress?.items ?? [];
  const steps: TrailStep[] = [];
  const runs: TrailStep[][] = [[]];
  const notes: Note[] = [];
  for (const item of items) {
    if (item.kind === "commentary") { if (withoutIdentifiers(item.text).trim()) notes.push(item); continue; }
    if (!isTrailStep(item)) continue;
    if (item.kind === "system" && item.operation === "retry") { runs.push([]); continue; }
    const evidence = item.kind === "tool" ? (item.resultIds ?? []).flatMap((id) => evidenceById.get(id) ?? []) : [];
    const step: TrailStep = {
      item, evidence, description: describeStep(item, evidence), state: stepState(item),
      durationMs: item.finishedAtMs != null && item.finishedAtMs >= item.startedAtMs ? item.finishedAtMs - item.startedAtMs : undefined,
      children: item.kind === "tool" && item.toolName === "run_python" ? all.flatMap((read) =>
        read.kind === "tool" && read.origin === "python" && read.parentStep === item.id ? [{ id: read.id, glyph: stepGlyph(read), label: stepVerb(read).text, status: read.status }] : []) : [],
    };
    steps.push(step);
    runs.at(-1)!.push(step);
  }
  steps.forEach((step, index) => {
    if (step.state !== "failed" && step.state !== "paused" && step.state !== "refused") return;
    const { cause, rule } = problemCause(step.item, message);
    if (rule || step.state !== "failed") { step.problem = { cause, outcome: "rule" }; return; }
    const outcome = problemOutcome(step, steps.slice(index + 1));
    step.problem = { cause, outcome, consequence: t(`trail.consequence.${outcome}`) };
  });
  const filled = runs.filter((run) => run.length);
  const count = (test: (step: TrailStep) => boolean) => steps.filter(test).length;
  return {
    runs: filled.map((run, index) => {
      const ends = run.flatMap((step) => step.item.finishedAtMs ?? []);
      return { key: `run:${index}`, groups: runGroups(run), stepCount: run.length, durationMs: filled.length > 1 && ends.length ? Math.max(...ends) - run[0]!.item.startedAtMs : undefined };
    }),
    notes,
    counts: {
      steps: steps.length,
      read: count((step) => !step.problem && READ_KINDS.has(step.description.kind) && step.state === "ok"),
      computed: count((step) => !step.problem && step.description.kind === "calculation" && step.state === "ok"),
      kept: count((step) => !step.problem && step.description.kind === "kept" && step.state === "ok"),
      problems: count((step) => Boolean(step.problem)),
    },
  };
}

/** "34s", "1m 12s" (KO "34초", "1분 12초"). */
export function trailDuration(milliseconds: number): string {
  const total = Math.max(1, Math.round(milliseconds / 1_000));
  if (total < 60) return t("ledger.seconds", { s: formatNumber(total) });
  return t("ledger.minutes", { m: formatNumber(Math.floor(total / 60)), s: formatNumber(total % 60) });
}

/**
 * The collapsed line: "31 read · 3 computed · 4 kept · 1 did not work · 8m 1s". Only
 * the parts that are not zero; "N steps" when the reply read, computed and kept
 * nothing; the same parts while it runs, without the duration.
 */
export function trailSummary({ counts, runs }: TrailView, end: { kind: "running" } | { kind: "settled" | "stopped"; durationMs?: number }): string {
  const part = (key: string, count: number) => count > 0 ? t(`trail.summary.${key}`, { count, formattedCount: formatNumber(count) }) : "";
  const done = [part("read", counts.read), part("computed", counts.computed), part("kept", counts.kept)].filter(Boolean);
  const duration = end.kind !== "running" && end.durationMs !== undefined
    ? end.kind === "stopped" ? t("trail.summary.stoppedAfter", { duration: trailDuration(end.durationMs) }) : trailDuration(end.durationMs) : "";
  return [
    ...(done.length ? done : [part("steps", counts.steps)]),
    part("problems", counts.problems),
    runs.length > 1 ? part("attempts", runs.length) : "",
    duration,
  ].filter(Boolean).join(" · ");
}
