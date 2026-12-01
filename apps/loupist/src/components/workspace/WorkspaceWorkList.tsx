import i18n, { useTranslation } from "@/i18n";
import { formatDate, formatNumber } from "@/i18n/format";
import { useEffect, useMemo, useRef, useState } from "react";
import { focusForKeyboard } from "../../lib/inputModality";
import { ChartNoAxesCombinedIcon, FileTextIcon, TableIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { isEmptyChatThreadId } from "../../app/emptyChat";
import { writtenWorkspaceFiles } from "../../chat/deliveredFiles";
import type { ChatMessage, ChatArtifact, LoupistBridge, WorkingNote } from "../../types";
import { FILTER_FROM, PanelFilter, PanelIndexHead, PanelSummary } from "./PanelSummary";

const t = i18n.getFixedT(null, "chat");
/** The list shows this many rows, then "Show older" for the next page. */
export const WORK_PAGE = 50;

/** A chart the visible chat is still building; it has no saved artifact yet. */
export type BuildingWork = { key: string; title: string };

type Load = { status: "loading" | "ready" | "failed"; items: ChatArtifact[] };

/**
 * The panel's Work tab without an item open (side-panel.md P6): every chart and
 * document, written file, and pinned Working Note from this chat, newest first,
 * with the charts the visible chat is building on top. Opening a row shows it in place.
 */
export function WorkspaceWorkList({ bridge, loupistId, threadId, messages, workingNote, onOpenWorkingNote, onOpenFile, refreshKey, building, returnTo, onReturned, onOpen }: {
  bridge: LoupistBridge;
  loupistId: string;
  threadId: string;
  messages?: readonly ChatMessage[];
  workingNote?: WorkingNote | null;
  onOpenWorkingNote?: (recordId: string) => void;
  onOpenFile?: (path: string) => void;
  /** Changes when the visible chat publishes something, so the list re-reads. */
  refreshKey: string | number;
  building: readonly BuildingWork[];
  /** The item just closed with "All work": its row takes keyboard focus once the list is back. */
  returnTo?: string | null;
  onReturned?: () => void;
  onOpen: (item: ChatArtifact) => Promise<void>;
}) {
  useTranslation("chat");
  const [limit, setLimit] = useState(WORK_PAGE);
  const [query, setQuery] = useState("");
  const [load, setLoad] = useState<Load>({ status: "loading", items: [] });
  const [attempt, setAttempt] = useState(0);
  const [opening, setOpening] = useState<string | null>(null);
  const [openError, setOpenError] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const open = async (item: ChatArtifact) => {
    setOpening(item.id);
    setOpenError(false);
    try { await onOpen(item); }
    catch { setOpenError(true); }
    finally { setOpening(null); }
  };
  useEffect(() => {
    let live = true;
    setLoad((current) => ({ status: "loading", items: current.items }));
    void (isEmptyChatThreadId(threadId) ? Promise.resolve([]) : bridge.chatArtifactList(loupistId, threadId))
      .then((items) => { if (live) setLoad({ status: "ready", items }); })
      .catch(() => { if (live) setLoad((current) => ({ status: "failed", items: current.items })); });
    return () => { live = false; };
  }, [bridge, loupistId, threadId, refreshKey, attempt]);
  useEffect(() => {
    if (!returnTo || load.status === "loading") return;
    focusForKeyboard([...listRef.current?.querySelectorAll<HTMLElement>("[data-work-id]") ?? []].find((row) => row.dataset.workId === returnTo));
    onReturned?.();
  }, [load.status, returnTo, onReturned]);

  const files = useMemo(() => {
    const byPath = writtenWorkspaceFiles(messages ?? []);
    return [...byPath.values()].map((item) => ({ kind: "file" as const, path: item.path, updated: item.updatedAtMs }));
  }, [messages]);
  const rows = [...files, ...load.items.map(artifact => ({ kind: "artifact" as const, artifact, updated: artifact.updated_at_ms }))]
    .sort((a, b) => b.updated - a.updated);
  const needle = query.trim().toLocaleLowerCase();
  const noteMatches = Boolean(workingNote && (!needle || `${workingNote.title}\n${t("chatWorkingContext.workingNote")}`.toLocaleLowerCase().includes(needle)));
  const shownRows = needle ? rows.filter((row) => (row.kind === "file" ? row.path : row.artifact.title).toLocaleLowerCase().includes(needle)) : rows;
  const hasAnything = Boolean(rows.length || building.length || workingNote);
  const loadError = load.status === "failed" ? <div className="artifact-panel-state" role="alert">
    <strong>{t("chatWorkspacePanel.couldNotLoadSavedWork")}</strong>
    <Button type="button" variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>{t("chatWorkspacePanel.tryAgain")}</Button>
  </div> : null;
  if (loadError && !hasAnything) return loadError;
  if (load.status === "loading" && !hasAnything) {
    return <div className="artifact-panel-state" role="status"><Spinner /><span>{t("workList.loading")}</span></div>;
  }
  if (!hasAnything) {
    return <div className="artifact-empty workspace-empty"><p>{t("workList.empty")}</p></div>;
  }
  const charts = load.items.filter((item) => item.kind === "chart").length;
  const tables = load.items.filter((item) => item.kind === "grid").length;
  const documents = load.items.length - charts - tables;
  return <div className="work-list">
    {loadError}
    {openError ? <p className="work-error" role="alert">{t("chatWorkspacePanel.couldNotOpenThisItem")}</p> : null}
    <PanelIndexHead><PanelSummary>{needle ? t("sidePanel.made.filtered", { shown: formatNumber(shownRows.length + (noteMatches ? 1 : 0)), total: formatNumber(rows.length + (workingNote ? 1 : 0)) }) : [
      workingNote ? t("chatWorkingContext.workingNote") : "",
      files.length ? t("workList.files", { count: files.length, formattedCount: formatNumber(files.length) }) : "",
      charts ? t("workList.charts", { count: charts, formattedCount: formatNumber(charts) }) : "",
      tables ? t("workList.tables", { count: tables, formattedCount: formatNumber(tables) }) : "",
      documents ? t("workList.documents", { count: documents, formattedCount: formatNumber(documents) }) : "",
    ].filter(Boolean).join(" · ")}</PanelSummary>
    {rows.length > FILTER_FROM ? <PanelFilter label={t("sidePanel.filter.made")} value={query} onChange={setQuery} /> : null}</PanelIndexHead>
    {needle && !shownRows.length && !noteMatches ? <p className="panel-no-match" role="status">{t("sidePanel.made.noMatch", { query: query.trim() })}</p> : null}
    <ul ref={listRef} aria-label={t("workList.label")}>
      {noteMatches && workingNote ? <li key="working-note">
        <button type="button" className="work-row" data-work-id="working-note" onClick={() => onOpenWorkingNote?.(workingNote.researchId)}>
          <FileTextIcon aria-hidden="true" />
          <span className="work-row-text">
            <strong title={workingNote.title || t("chatWorkingContext.workingNote")}>{workingNote.title || t("chatWorkingContext.workingNote")}</strong>
            <small>{t("chatWorkingContext.workingNote")} · {formatDate(workingNote.recordedAtMs, { year: undefined, month: "short", day: "numeric" })}</small>
          </span>
        </button>
      </li> : null}
      {(needle ? [] : building).map((item) => <li key={item.key}>
        <div className="work-row" data-state="building" role="status">
          <ChartNoAxesCombinedIcon aria-hidden="true" />
          <span className="work-row-text">
            <strong>{item.title || t("chatBlock.untitled")}</strong>
            <small><Spinner /> {t("chatBlock.building")}</small>
          </span>
        </div>
      </li>)}
      {shownRows.slice(0, limit).map((item) => {
        if (item.kind === "file") return <li key={`file:${item.path}`}>
          <button type="button" className="work-row" data-work-id={`file:${item.path}`} onClick={() => onOpenFile?.(item.path)}>
            <FileTextIcon aria-hidden="true" />
            <span className="work-row-text"><strong>{item.path.split("/").at(-1)}</strong><small>{item.path}</small></span>
          </button>
        </li>;
        const { artifact } = item;
        const facts = [
          artifact.kind === "chart" ? t("workspaceTabBar.chart") : artifact.kind === "grid" ? t("workspaceTabBar.table") : t("workspaceTabBar.document"),
          t("chatComposer.versionLabel", { version: artifact.current_revision }),
          formatDate(artifact.updated_at_ms, { year: undefined, month: "short", day: "numeric" }),
        ].join(" · ");
        return <li key={artifact.id}>
          <button type="button" className="work-row" data-work-id={artifact.id} aria-busy={opening === artifact.id || undefined} aria-disabled={opening !== null || undefined} onClick={() => { if (opening === null) void open(artifact); }}>
            {artifact.kind === "chart" ? <ChartNoAxesCombinedIcon aria-hidden="true" /> : artifact.kind === "grid" ? <TableIcon aria-hidden="true" /> : <FileTextIcon aria-hidden="true" />}
            <span className="work-row-text">
              <strong title={artifact.title}>{artifact.title}</strong>
              <small>{opening === artifact.id ? t("workspaceTabBar.opening") : facts}</small>
            </span>
          </button>
        </li>;
      })}
    </ul>
    {shownRows.length > limit ? <Button type="button" variant="ghost" size="sm" className="work-more" disabled={load.status === "loading"} onClick={() => setLimit((value) => value + WORK_PAGE)}>{t("workList.showOlder")}</Button> : null}
  </div>;
}
