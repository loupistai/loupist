import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import i18n, { useTranslation } from "../../i18n";
import type { EntityFigures, EntityFiguresRequest, FigureCell, FigureRow, KnowledgeLocation, LoupistBridge } from "../../types";
import { currencyName, formatDate } from "../../i18n/format";
import { formatAsOf } from "../../chat/asOf";
import { Button } from "../ui/button";
import { figureGrid, figureValueText, type FigureColumn } from "./figureGrid";
import { WorldAsOfContext } from "./useMapData";
import "./figures.css";

/** Under this long, a read shows nothing rather than flash a loading line. */
const LOADING_DELAY_MS = 300;

type Subject = { nodeId: string } | { assetId: string };

/**
 * An entity's structured figures: metrics as rows, periods as columns in
 * `periodEnd` order. A cell opens its passage; an ended cell shows what replaced
 * it and its claim's history. Rows are the host's: the table never merges two
 * spellings of a metric. Under the World's as-of date the host reads the
 * figures through that cutoff, and the section states the date.
 */
export function FiguresSection({ bridge, loupistId, subject, onOpen, onOpenHistory, onStateChange, refreshKey, className, level = 3, hideWhenEmpty = false, children }: {
  bridge: LoupistBridge;
  loupistId: string;
  subject: Subject;
  onOpen: (location: KnowledgeLocation) => void;
  /** The claim's history; without it the claim opens in the World, where its history is. */
  onOpenHistory?: (claimId: string) => void;
  /** Reports whether this section is loading, empty, populated, or errored. */
  onStateChange?: (state: "loading" | "empty" | "populated" | "error") => void;
  refreshKey?: number;
  className?: string;
  /** The heading level where the section sits: 3 in the inspector, 2 for a page card. */
  level?: 2 | 3;
  /** Omit the empty card when there are no figures and no as-of cutoff date. */
  hideWhenEmpty?: boolean;
  /** Shown under the table, inside the section. */
  children?: ReactNode;
}) {
  const { t } = useTranslation("knowledge");
  const asOf = useContext(WorldAsOfContext);
  const [view, setView] = useState<EntityFigures | "loading" | "error">("loading");
  const [waited, setWaited] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const subjectId = "nodeId" in subject ? subject.nodeId : subject.assetId;
  const byNode = "nodeId" in subject;
  useEffect(() => {
    let live = true;
    setView("loading");
    onStateChange?.("loading");
    setWaited(false);
    const timer = window.setTimeout(() => { if (live) setWaited(true); }, LOADING_DELAY_MS);
    const request: EntityFiguresRequest = byNode
      ? { loupistId, nodeId: subjectId, ...(asOf ? { asOf } : {}) }
      : { loupistId, assetId: subjectId, ...(asOf ? { asOf } : {}) };
    // A bridge without this read (an older host, a partial test double) shows the error, not a crash.
    void Promise.resolve().then(() => bridge.knowledgeEntityFigures(request))
      .then(next => {
        if (!live) return;
        setView(next);
        onStateChange?.(next.rows.length || next.asOf ? "populated" : "empty");
      })
      .catch(() => { if (live) { setView("error"); onStateChange?.("error"); } });
    return () => { live = false; window.clearTimeout(timer); };
  }, [bridge, loupistId, subjectId, byNode, asOf, attempt, refreshKey, onStateChange]);

  const Heading = level === 2 ? "h2" : "h3";
  const heading = <Heading>{t("figures.title")}</Heading>;
  const sectionClass = className ? `figures ${className}` : "figures";
  if (view === "loading") return waited ? <section className={sectionClass} aria-label={t("figures.title")} aria-busy="true">{heading}<p role="status">{t("figures.loading")}</p></section> : null;
  if (view === "error") return <section className={sectionClass} aria-label={t("figures.title")}>{heading}
    <p role="alert">{t("figures.error")} <Button type="button" variant="outline" size="sm" onClick={() => setAttempt(value => value + 1)}>{t("figures.retry")}</Button></p>
  </section>;
  if (hideWhenEmpty && !view.rows.length && !view.asOf) return null;
  const openClaim = (claimId: string) => onOpenHistory
    ? onOpenHistory(claimId)
    : onOpen({ loupistId, surface: "world", selection: { kind: "claim", id: claimId } });
  return <section className={sectionClass} aria-label={t("figures.title")}>
    {heading}
    {view.asOf ? <p className="figures-as-of" data-figures-as-of>{t("figures.asOf", { date: formatAsOf(view.asOf, "long") })}</p> : null}
    {view.rows.length ? <FiguresTable rows={view.rows} loupistId={loupistId} onOpen={onOpen} onOpenClaim={openClaim} />
      : <p className="map-muted">{view.asOf ? t("figures.emptyBy", { date: formatAsOf(view.asOf, "long") }) : t("figures.empty")}</p>}
    {children}
  </section>;
}

function FiguresTable({ rows, loupistId, onOpen, onOpenClaim }: {
  rows: readonly FigureRow[]; loupistId: string;
  onOpen: (location: KnowledgeLocation) => void; onOpenClaim: (claimId: string) => void;
}) {
  const { t } = useTranslation("knowledge");
  const grid = figureGrid(rows);
  const [expanded, setExpanded] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const [scrollCue, setScrollCue] = useState({ scrolled: false, overflowRight: false });
  const syncScrollCue = useCallback(() => {
    const node = scroller.current;
    if (!node) return;
    const scrolled = node.scrollLeft > 1;
    const overflowRight = node.scrollWidth - node.clientWidth - node.scrollLeft > 1;
    setScrollCue((prev) => prev.scrolled === scrolled && prev.overflowRight === overflowRight ? prev : { scrolled, overflowRight });
  }, []);
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollLeft = scroller.current.scrollWidth;
    syncScrollCue();
    const node = scroller.current;
    const table = tableRef.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(syncScrollCue);
    observer.observe(node);
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, [rows, syncScrollCue]);
  useLayoutEffect(() => {
    syncScrollCue();
  }, [expanded, syncScrollCue]);
  return <><p className="figures-as-of">{t("figures.hint")}</p><div ref={scroller} className="figures-scroll" role="region" aria-label={t("figures.table")} tabIndex={0}
    data-scrolled={scrollCue.scrolled || undefined} data-overflow-right={scrollCue.overflowRight || undefined} onScroll={syncScrollCue}>
    <table ref={tableRef}>
      <thead><tr>
        <th scope="col">{t("figures.metric")}</th>
        {grid.columns.map(column => <PeriodHeading key={column.key} column={column} />)}
      </tr></thead>
      <tbody>{(expanded ? rows : rows.slice(0, 8)).map((row, rowIndex) => <tr key={row.key}>
        <th scope="row"><span className="figures-metric" title={row.metric}>{row.metric}</span>{rowNote(row) ? <small>{rowNote(row)}</small> : null}</th>
        {grid.slots[rowIndex]!.map((slot, columnIndex) => <td key={grid.columns[columnIndex]!.key}>
          {!slot.length && <><span aria-hidden="true">–</span><span className="sr-only">{t("figures.noValue")}</span></>}
          {slot.map(cell => <FigureCellView key={cell.claimId} row={row} cell={cell} loupistId={loupistId} onOpen={onOpen} onOpenClaim={onOpenClaim} />)}
        </td>)}
      </tr>)}</tbody>
    </table>
  </div>
    {rows.length > 8 && <Button type="button" variant="ghost" size="sm" className="figures-more"
      aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? t("figures.showLess") : t("figures.showAll", { count: rows.length })}
    </Button>}
  </>;
}

function PeriodHeading({ column }: { column: FigureColumn }) {
  const { t } = useTranslation("knowledge");
  const { periodEnd, kind, labels } = column;
  const raw = labels.join(" · ");
  if (!periodEnd || kind === "unknown") {
    const label = labels[0] ?? "";
    return <th scope="col" aria-label={raw} title={raw}>{label.length > 24 ? label.slice(0, 23) + "…" : label}</th>;
  }
  const [year, month, day] = periodEnd.split("-").map(Number);
  const longDate = formatDate(new Date(year!, (month ?? 1) - 1, day ?? 1), {
    year: "numeric", month: month ? "long" : undefined, day: day ? "numeric" : undefined,
  });
  const period = t(`figures.kind.${kind}`);
  return <th scope="col" aria-label={[longDate + " " + period, raw].join(" · ")}>
    <span className="gg-num">{periodEnd.slice(0, kind === "point" ? 10 : 7).replaceAll("-", ".")}</span>
    <small>{period}</small>
  </th>;
}

/** What tells two rows of one metric apart: currency, scope and basis, when the Source states them. */
function rowNote(row: FigureRow) {
  return [
    row.currency ? currencyName(row.currency) : "",
    row.scope === "unknown" ? "" : i18n.t(`knowledge:figures.scope.${row.scope}`),
    row.basis === "actual" || row.basis === "unknown" ? "" : i18n.t(`knowledge:figures.basis.${row.basis}`),
  ].filter(Boolean).join(" · ");
}

function FigureCellView({ row, cell, loupistId, onOpen, onOpenClaim }: {
  row: FigureRow; cell: FigureCell; loupistId: string;
  onOpen: (location: KnowledgeLocation) => void; onOpenClaim: (claimId: string) => void;
}) {
  const { t } = useTranslation("knowledge");
  const value = figureValueText(row, cell);
  const replacement = cell.ended?.replacedBy;
  const replacementValue = replacement?.value != null && replacement.scale != null && replacement.unitKind
    && (replacement.unitKind !== "amount" || replacement.currency)
    ? figureValueText({ unitKind: replacement.unitKind, currency: replacement.currency ?? null }, { value: replacement.value, scale: replacement.scale })
    : undefined;
  const passage = cell.passage;
  const notFound = cell.figureCheck === "not_found" ? i18n.t("chat:figureWarning.replay.retainedPassage") : undefined;
  const text = <span className="figures-value gg-num" data-ended={cell.ended ? "" : undefined}>{value}</span>;
  return <div className="figures-cell">
    {passage ? <button type="button" className="figures-open"
      aria-label={t("figures.openPassage", { metric: row.metric, period: cell.period, value })}
      onClick={() => onOpen({ loupistId, surface: "source", recordId: passage.recordId, revisionId: passage.revisionId, objectId: passage.sourceId,
        selection: { kind: "source", sourceId: passage.sourceId, spanId: passage.spanId, worldRecordId: passage.worldRecordId, worldRevisionId: passage.worldRevisionId } })}>
      {text}
    </button> : text}
    {notFound ? <small className="figures-note" data-figure-check="not_found">{notFound}</small> : null}
    {cell.ended ? <small className="figures-ended">
      {replacementValue !== undefined ? t("figures.replacedBy", { value: replacementValue }) : t("figures.ended")}
      {" "}<Button type="button" variant="link" size="sm" aria-label={t("figures.historyOf", { metric: row.metric, period: cell.period })} onClick={() => onOpenClaim(cell.claimId)}>{t("figures.history")}</Button>
    </small> : null}
  </div>;
}
