import i18n, { useTranslation } from "@/i18n";
import { formatNumber } from "@/i18n/format";
import { createContext, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronRightIcon, CirclePauseIcon, CircleSlashIcon, CircleStopIcon, TextIcon, TriangleAlertIcon } from "lucide-react";
import type { ChatEvidenceRef, ChatProgressItem, MemoryRef } from "../../types";
import { useOpenProps } from "../navigation/Open";
import { useConversationScroll } from "../ai-elements/conversation";
import { useChatMap } from "../workspace/ChatMapContext";
import { useExtensionAvailability } from "../../app/extensionAvailability";
import { formatAsOf } from "../../chat/asOf";
import { withoutIdentifiers } from "../../chat/runStatus";
import { SLOW_STEP_MS, trailDuration, type TrailGroup, type TrailKind, type TrailRun, type TrailStep, type TrailView } from "../../chat/stepTrail";
import type { StepGlyph } from "../../chat/turnView";
import { ChatActivityDetailView } from "./ChatActivityDetailView";
import { useChatExecution } from "./ChatExecutionContext";
import { ChatToolResult } from "./ChatToolResult";
import { SourceFavicon } from "./SourceFavicon";
import type { RevealedResult } from "./TurnProvider";
import { TurnGlyph, useArrived } from "./turnMotion";
import { ReplyCount } from "./replyMotion";

const t = i18n.getFixedT(null, "chat");

/** The session's ledger and Bot's sheet draw the same trail; each keeps the selectors its native dump reads. */
export type TrailVariant = "ledger" | "sheet";
const TEST_IDS = {
  ledger: { row: "chat-progress-row", action: "chat-progress-action", target: "chat-progress-target" },
  sheet: { row: "activity-step", action: "activity-step-action", target: "activity-step-target" },
} as const;

/** A group longer than this shows `GROUP_HEAD` rows and "Show all N". */
const GROUP_LIMIT = 12;
const GROUP_HEAD = 10;

const GROUP_GLYPHS: Record<Exclude<TrailKind, "problem">, StepGlyph> = {
  data: "finance", web: "web", lens: "memory", memory: "memory", file: "files", search: "search", calculation: "calculate",
  kept: "memory", made: "artifact", setup: "capability", other: "system",
};
/** Kinds whose group line already is the verb of every row in it. */
const ONE_VERB: ReadonlySet<TrailKind> = new Set(["data", "web", "lens"]);

type RowContext = {
  variant: TrailVariant;
  /** The answer's as-of date: a step its source refused under it reads as skipped, never failed. */
  asOf?: string;
  revealedResult?: RevealedResult | null;
  focusItemId?: string | null;
  expandedResults: Set<string>;
  onToggleResult: (id: string) => void;
};
const Rows = createContext<RowContext>({ variant: "ledger", expandedResults: new Set(), onToggleResult: () => {} });

type ActionItem = TrailStep["item"];

/** What the pause turned off for this step, in the user's words. */
const pausedWhat = (item: ActionItem, userSkills: boolean): "instructions" | "instructionsWithSkills" | "site" | "schedule" | "connection" | "other" => {
  const tool = item.kind === "tool" ? item.toolName ?? "" : "";
  if (tool === "write" || tool === "edit") return userSkills ? "instructionsWithSkills" : "instructions";
  if (tool === "web_fetch") return "site";
  if (tool.startsWith("schedule_")) return "schedule";
  if (item.kind === "tool" && (item.source?.kind === "connector" || tool.startsWith("mcp__"))) return "connection";
  return "other";
};

/** A step's source opens where a citation of it opens; a page with no retained result opens as a link. */
function StepObject({ step }: { step: TrailStep }) {
  const { variant } = useContext(Rows);
  const { object, objectTitle, opens } = step.description;
  const href = step.item.href;
  const link = useOpenProps(opens ? { kind: "evidence", evidence: opens } : { kind: "link", url: href ?? "" });
  if (!object) return null;
  const title = objectTitle ?? object;
  if (!link.available || (!opens && !href)) return <span className="chat-progress-target" data-testid={TEST_IDS[variant].target} title={title}>{object}</span>;
  return <button type="button" className="chat-progress-target chat-progress-link" data-testid={TEST_IDS[variant].target} data-trail-open="" title={title} {...link.props}>{object}</button>;
}

/** World names this step read (host-attributed); a click shows them on the chat map. */
function StepNames({ item }: { item: ActionItem }) {
  const chatMap = useChatMap();
  const ids = item.kind === "tool" ? [...new Set(item.entityIds ?? [])] : [];
  if (!ids.length) return null;
  const label = t("chatProgressTimeline.namesTouched", { count: ids.length, formattedCount: formatNumber(ids.length) });
  const onMap = chatMap?.map ? ids.filter((id) => chatMap.map!.nodes.some((node) => node.id === id)) : [];
  if (!chatMap || !onMap.length) return <span className="chat-progress-names">{label}</span>;
  return <button type="button" className="chat-progress-names" aria-label={t("chatProgressTimeline.namesTouchedOnMap", { count: ids.length, formattedCount: formatNumber(ids.length) })} onClick={() => chatMap.select(new Set(onMap))}>{label}</button>;
}

function StepState({ step }: { step: TrailStep }) {
  switch (step.state) {
    case "paused": return <span className="chat-progress-status" data-paused=""><CirclePauseIcon aria-hidden="true" />{t("chatProgressTimeline.paused.status")}</span>;
    case "empty": return <span className="chat-progress-status" data-outcome="empty">{t("chatProgressTimeline.noResult")}</span>;
    case "failed": return <span className="chat-progress-status"><TriangleAlertIcon aria-hidden="true" />{t("chatProgressTimeline.failed")}</span>;
    case "stopped": return <span className="chat-progress-status"><CircleStopIcon aria-hidden="true" />{t("chatProgressTimeline.stopped")}</span>;
    case "skipped": return <span className="chat-progress-status">{t("asOf.stepStatus")}</span>;
    default: return null;
  }
}

/**
 * One step, in the anatomy every kind shares: glyph, verb, object, quiet detail,
 * state. Inside a group that already says the verb, the verb is kept for a screen
 * reader and the native dump and not drawn.
 */
const TrailRow = memo(function TrailRow({ step, grouped, hidden }: { step: TrailStep; grouped: boolean; hidden?: boolean }) {
  const { variant, asOf, revealedResult, focusItemId, expandedResults, onToggleResult } = useContext(Rows);
  const { item, description, evidence, state, problem } = step;
  const { userSkills } = useExtensionAvailability();
  const execution = useChatExecution();
  const conversation = useConversationScroll();
  const arrived = useArrived();
  const row = useRef<HTMLDivElement>(null);
  const detailsId = useId();
  const [open, setOpen] = useState(false);
  const [flash, setFlash] = useState(false);
  const ids = TEST_IDS[variant];
  const skipped = state === "skipped";
  // The source a row's object already opens is not listed again under it.
  const results = evidence.filter((result) => result.id !== description.opens?.id);
  const detailId = item.kind === "tool" ? item.detailId : undefined;
  const canOpen = Boolean((detailId && execution) || results.length || (skipped && asOf));
  const revealedHere = Boolean(revealedResult && evidence.some((result) => result.id === revealedResult.id));
  const quietVerb = grouped && ONE_VERB.has(description.kind) && Boolean(description.object) && !problem;
  const slow = state === "ok" && step.durationMs !== undefined && step.durationMs >= SLOW_STEP_MS ? trailDuration(step.durationMs) : null;
  useEffect(() => {
    if (!focusItemId || item.id !== focusItemId) return;
    setOpen(true);
    row.current?.scrollIntoView?.({ block: "nearest" });
  }, [focusItemId, item.id]);
  useEffect(() => {
    if (!revealedHere) return;
    setOpen(true);
    // "Show step" from a number: bring the step into view and flash it once.
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    row.current?.scrollIntoView?.({ block: "center", behavior: reduced ? "auto" : "smooth" });
    setFlash(true);
    const handle = window.setTimeout(() => setFlash(false), reduced ? 2000 : 1000);
    return () => window.clearTimeout(handle);
  }, [revealedHere, revealedResult?.request]);

  const toggle = () => {
    conversation?.holdScrollPosition();
    if (!open) for (const result of results) if (!expandedResults.has(result.id)) onToggleResult(result.id);
    setOpen(!open);
  };
  const verb = <span className={quietVerb ? "sr-only" : undefined}>{description.verb}</span>;

  return (
    <div
      ref={row} hidden={hidden}
      className={`chat-progress-entry chat-progress-row trail-row reply-row ${item.status}`} data-testid={ids.row}
      data-flash={flash || undefined} data-enter={arrived || undefined} data-trail-state={state}
      data-progress-category={item.category} data-progress-operation={item.operation} data-progress-status={item.status}
      data-progress-action={variant === "sheet" ? description.verb : undefined}
    >
      {skipped
        ? <span className="chat-progress-node" data-status="skipped"><CircleSlashIcon role="img" aria-label={t("asOf.stepStatus")} /></span>
        : <span className="chat-progress-node" aria-hidden="true">{description.opens && description.kind === "web" ? <SourceFavicon evidence={description.opens} /> : <TurnGlyph glyph={description.glyph} />}</span>}
      <div className="chat-progress-copy">
        {canOpen ? (
          <button type="button" className="chat-progress-action chat-progress-inspect" data-testid={ids.action} data-quiet={quietVerb || undefined}
            aria-label={t("chatProgressTimeline.inspectAction", { action: description.verb })} aria-expanded={open} aria-controls={open ? detailsId : undefined} onClick={toggle}>
            {verb}{quietVerb ? <ChevronRightIcon aria-hidden="true" /> : null}
          </button>
        ) : <span className="chat-progress-action" data-testid={ids.action} data-quiet={quietVerb || undefined}>{verb}</span>}
        <StepObject step={step} />
        {description.detail ? <span className="trail-row-detail">{description.detail}</span> : null}
        {(!grouped || problem) && description.source ? <span className="trail-row-detail">{description.source}</span> : null}
        <StepState step={step} />
        {slow ? <span className="chat-progress-duration">{slow}</span> : null}
        <StepNames item={item} />
      </div>
      {/* A security rule, not a failure: said calmly in the step, with no way around it. */}
      {state === "paused" ? <div className="chat-step-paused" role="note">
        <p>{t(`chatProgressTimeline.paused.${pausedWhat(item, userSkills)}`)}</p>
        <p className="chat-step-paused-why">{t("chatProgressTimeline.paused.why")}</p>
      </div> : problem ? <p className="chat-progress-failed-detail" data-trail-outcome={problem.outcome}>{problem.cause}{problem.consequence ? ` ${problem.consequence}` : ""}</p> : null}
      {step.children.length ? <ol className="trail-row-children" aria-label={t("python.reads")}>
        {step.children.map((read) => <li key={read.id} data-progress-status={read.status}>
          <span className="chat-progress-node trail-row-child-glyph" aria-hidden="true"><TurnGlyph glyph={read.glyph} /></span>
          <span>{read.label}</span>
        </li>)}
      </ol> : null}
      {open && skipped && asOf ? <p id={detailsId} className="chat-progress-skipped-detail">{t("asOf.stepRefusedDetail", { date: formatAsOf(asOf) })}</p> : null}
      {open && detailId && execution ? <div id={detailsId} className="chat-execution-detail"><ChatActivityDetailView {...execution} detailId={detailId} outputRevision={item.kind === "tool" ? item.outputRevision : undefined} /></div> : null}
      {open ? results.map((result) => <ChatToolResult key={result.id} evidence={result} expanded={expandedResults.has(result.id)} comparison={revealedResult?.id === result.id ? revealedResult.comparison : undefined}
        focusRequest={revealedResult?.id === result.id ? revealedResult.request : undefined} onToggle={() => onToggleResult(result.id)} />) : null}
    </div>
  );
});

/** A note the turn wrote between steps. */
function NoteRow({ text }: { text: string }) {
  return <div className="chat-progress-entry chat-progress-note">
    <span className="chat-progress-node" aria-hidden="true"><TextIcon /></span>
    <p className="chat-progress-note-text">{text}</p>
  </div>;
}

/** A nested disclosure: a button whose text is its name, and a region that is `hidden` while closed. */
function Fold({ name, open, onToggle, glyph, label, now, kind, children }: {
  name: "group" | "run"; open: boolean; onToggle: () => void; glyph?: ReactNode; label: string; now?: string; kind?: string; children: ReactNode;
}) {
  const { variant } = useContext(Rows);
  const regionId = useId();
  // A fold that takes a single row's place (a repeated step became a counted group) fades in where the row was.
  const arrived = useArrived();
  return <div className={`trail-${name} reply-fold`} data-enter={arrived || undefined} data-trail-kind={kind} data-open={open} data-running={now ? "" : undefined}>
    <button type="button" className="trail-fold" {...{ [`data-trail-${name}`]: "" }} data-activity-expand={variant === "sheet" ? "" : undefined} aria-expanded={open} aria-controls={regionId} onClick={onToggle}>
      <ChevronRightIcon className="trail-fold-chevron" aria-hidden="true" />
      {glyph ? <span className="chat-progress-node" aria-hidden="true">{glyph}</span> : null}
      <ReplyCount value={label} className="trail-fold-label" dwell={false} leave={false}>{label}</ReplyCount>
      {now ? <span className="trail-fold-now">{now}</span> : null}
    </button>
    <div id={regionId} className={`trail-${name}-items`} role="group" aria-label={label} hidden={!open}>{children}</div>
  </div>;
}

function Group({ group, open, onToggle, all, onShowAll }: { group: TrailGroup; open: boolean; onToggle: () => void; all: boolean; onShowAll: () => void }) {
  const [only] = group.steps;
  if (group.steps.length === 1 && only) return <div className="trail-group" data-trail-kind={group.kind} data-single=""><TrailRow step={only} grouped={false} /></div>;
  // Rows that say nothing the group line does not are counted in one line, not listed.
  const told = group.steps.filter((step) => !isBare(step));
  const bare = group.steps.length - told.length;
  const long = told.length > GROUP_LIMIT && !all;
  const shown = new Set(long ? told.slice(0, GROUP_HEAD) : told);
  const glyph = group.kind === "problem" ? <TriangleAlertIcon /> : <TurnGlyph glyph={GROUP_GLYPHS[group.kind]} />;
  return <Fold name="group" kind={group.kind} open={open} onToggle={onToggle} glyph={glyph} label={group.label} now={group.running?.description.verb}>
    {group.steps.map((step) => <TrailRow key={step.item.id} step={step} grouped hidden={!shown.has(step)} />)}
    {long ? <button type="button" className="trail-show-all" data-trail-show-all="" onClick={onShowAll}>{t("trail.showAll", { formattedCount: formatNumber(told.length) })}</button> : null}
    {bare ? <p className="trail-bare" data-trail-bare="">{t(told.length ? "trail.bareMore" : "trail.bareAll", { count: bare, formattedCount: formatNumber(bare) })}</p> : null}
  </Fold>;
}

/** A finished step with no object, detail, result, output or names: its row would only repeat the group's words. */
const isBare = ({ item, description, state, evidence, children }: TrailStep) =>
  state === "ok" && !description.object && !description.detail && !evidence.length && !children.length
  && !(item.kind === "tool" && (item.detailId || item.entityIds?.length));

type Props = {
  trail: TrailView;
  variant: TrailVariant;
  asOf?: string;
  revealedResult?: RevealedResult | null;
  focusItemId?: string | null;
  /** Memory the host delivered with no step of its own. */
  memoryReads?: readonly MemoryRef[];
  /** Retained results no step names. */
  unlinked?: readonly ChatEvidenceRef[];
  /** Notes are read in the session's trail; Bot's sheet leaves them out. */
  notes?: boolean;
  children?: ReactNode;
};

const runLabel = (run: TrailRun, index: number, total: number) => [
  t("trail.attempt", { index: formatNumber(index + 1), total: formatNumber(total) }),
  t("ledger.steps", { count: run.stepCount, formattedCount: formatNumber(run.stepCount) }),
  run.durationMs !== undefined ? trailDuration(run.durationMs) : "",
].filter(Boolean).join(" · ");

/**
 * The expanded trail: the reply's steps by kind, apart by attempt, each group a
 * nested disclosure. Groups keep their key while the reply streams, so a group
 * that grows is the same button and focus stays on it.
 */
export function TrailGroups({ trail, variant, asOf, revealedResult, focusItemId, memoryReads = [], unlinked = [], notes = true, children }: Props) {
  useTranslation("chat");
  const conversation = useConversationScroll();
  const root = useRef<HTMLDivElement>(null);
  const lastRun = trail.runs.at(-1)?.key;
  const [open, setOpen] = useState<Set<string>>(() => new Set(lastRun ? [lastRun] : []));
  const [all, setAll] = useState<Set<string>>(new Set());
  const [expandedResults, setExpandedResults] = useState<Set<string>>(new Set());
  const flip = useCallback((key: string) => {
    conversation?.holdScrollPosition();
    setOpen((current) => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  }, [conversation]);
  const onToggleResult = useCallback((id: string) => {
    conversation?.holdScrollPosition();
    setExpandedResults((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  }, [conversation]);

  // A number's "Show step" or a focused step opens the attempt and the group that hold it.
  const wanted = revealedResult?.id ?? null;
  useEffect(() => {
    if (!wanted && !focusItemId) return;
    for (const run of trail.runs) for (const group of run.groups) {
      const step = group.steps.find((candidate) => candidate.item.id === focusItemId || (wanted && candidate.evidence.some((result) => result.id === wanted)));
      if (!step) continue;
      setOpen((current) => new Set([...current, run.key, `${run.key}/${group.key}`]));
      setAll((current) => new Set([...current, `${run.key}/${group.key}`]));
      const ids = step.evidence.map((result) => result.id);
      setExpandedResults((current) => ids.every((id) => current.has(id)) ? current : new Set([...current, ...ids]));
    }
    if (wanted && unlinked.some((result) => result.id === wanted)) setExpandedResults((current) => new Set([...current, wanted]));
    // The request number makes a repeated "Show step" open it again.
  }, [wanted, revealedResult?.request, focusItemId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Down, Up, Home and End move between the trail's disclosure buttons.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!(event.target instanceof HTMLElement) || !event.target.matches(".trail-fold")) return;
    const folds = [...(root.current?.querySelectorAll<HTMLElement>(".trail-fold") ?? [])].filter((fold) => !fold.closest("[hidden]"));
    const at = folds.indexOf(event.target);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: folds.length - 1 }[event.key];
    if (to === undefined || !folds[to]) return;
    event.preventDefault();
    folds[to].focus();
  };

  const rows = useMemo<RowContext>(() => ({ variant, asOf, revealedResult, focusItemId, expandedResults, onToggleResult }),
    [variant, asOf, revealedResult, focusItemId, expandedResults, onToggleResult]);
  const groups = (run: TrailRun) => run.groups.map((group) => {
    const key = `${run.key}/${group.key}`;
    return <Group key={group.key} group={group} open={open.has(key)} onToggle={() => flip(key)} all={all.has(key)} onShowAll={() => setAll((current) => new Set([...current, key]))} />;
  });
  const shownNotes = notes ? trail.notes : [];
  return <Rows.Provider value={rows}>
    <div ref={root} className="trail-groups" data-trail="" onKeyDown={onKeyDown}>
      {children}
      {trail.runs.length > 1
        ? trail.runs.map((run, index) => <Fold key={run.key} name="run" open={open.has(run.key)} onToggle={() => flip(run.key)} label={runLabel(run, index, trail.runs.length)}>{groups(run)}</Fold>)
        : trail.runs.map(groups)}
      {memoryReads.length ? <Fold name="group" kind="consulted" open={open.has("consulted")} onToggle={() => flip("consulted")} glyph={<TurnGlyph glyph="memory" />}
        label={t("chatProgressTimeline.consultedNotes", { count: memoryReads.length, formattedCount: formatNumber(memoryReads.length) })}>
        <ul className="trail-consulted" aria-label={t("chatProgressTimeline.usedInThisAnswer")}>{memoryReads.map((ref, index) => <li key={index}><strong>{ref.title}</strong>{ref.excerpt ? <p>{ref.excerpt}</p> : null}</li>)}</ul>
      </Fold> : null}
      {shownNotes.length ? <Fold name="group" kind="notes" open={open.has("notes")} onToggle={() => flip("notes")} glyph={<TextIcon />}
        label={t("trail.group.notes", { count: shownNotes.length, formattedCount: formatNumber(shownNotes.length) })}>
        {shownNotes.map((note: Extract<ChatProgressItem, { kind: "commentary" }>) => <NoteRow key={note.id} text={withoutIdentifiers(note.text)} />)}
      </Fold> : null}
      {unlinked.map((result) => <ChatToolResult key={result.id} evidence={result} expanded={expandedResults.has(result.id)} comparison={revealedResult?.id === result.id ? revealedResult.comparison : undefined}
        focusRequest={revealedResult?.id === result.id ? revealedResult.request : undefined} onToggle={() => onToggleResult(result.id)} />)}
    </div>
  </Rows.Provider>;
}
