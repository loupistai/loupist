import { reportMarkdown, exportFileName, utf8Bytes } from "../../chat/exportChat";
import { numbersToCheck } from "../../chat/numberChecks";
import { FigureWarnings } from "../chat/FigureWarnings";
import { useCopyFeedback } from "../../hooks/useCopyFeedback";
import { formatDateTime } from "@/i18n/format";
import { ChartBoundary } from "./ChartBoundary";
import i18n, { useTranslation } from "@/i18n";
import { lazy, memo, Suspense, useCallback, useEffect, useId, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CheckIcon, ClipboardIcon, MessageCircleIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { SafeMessageResponse } from "@/components/chat/SafeMessageResponse";
import { TurnProvider } from "@/components/chat/TurnProvider";
import type { ChatArtifactRef, ChatArtifactView, ChatEvidenceRef, ChatMessage } from "../../types";
import { CHART_SCHEMA, GRID_SCHEMA } from "../../contracts/chat";
import { ArtifactData } from "./ArtifactData";
import { ConflictCard, GridCard } from "@/components/chat/GridCard";
import { ChartSnapshotContext, type ChartSnapshotSlot } from "../charts/chartSnapshot";
import { SaveChartPng } from "../charts/SaveChartPng";
import { chatArtifactRef } from "../../chat/artifactRef";
export { chatArtifactRef } from "../../chat/artifactRef";

const t = i18n.getFixedT(null, "chat");

const ArtifactChart = lazy(() => import("./ArtifactChart"));

type Props = {
  view: ChatArtifactView;
  theme: "light" | "dark";
  workspacePath?: string;
  onAsk?: (artifact: ChatArtifactRef) => void;
  askDisabled?: boolean;
  onExport?: (request: { suggestedName: string; bytes: number[]; kind: "csv" | "md" | "png" }) => Promise<string | null>;
  /** The Loupist the shown work belongs to: a grid's rows open its asset pages outside a chat. */
  loupistId?: string;
  /** The chat message that published this revision, used to supplement citation evidence/memory context. */
  sourceMessage?: ChatMessage;
  /** The panel status row's slot: the view switch and actions join that row instead of adding one (chat design change 24). */
  toolbarTarget?: HTMLElement | null;
};

/**
 * The Work status row's line for an open item (side-panel.md §2.2, §3.4): its title and kind, the version
 * control, and when it last changed. It shares the row with "All work", so a short dock keeps its height for the item.
 * A table's card names itself, so its line keeps the kind only.
 */
export function ArtifactStatus({ view, version }: { view: ChatArtifactView; version: ReactNode }) {
  useTranslation("chat");
  const kind = view.artifact.kind === "chart" ? t("workspaceTabBar.chart") : view.artifact.kind === "grid" ? t("workspaceTabBar.table") : t("workspaceTabBar.document");
  return <>
    <span className="workspace-status-text">{view.artifact.kind === "grid" || view.artifact.kind === "markdown" ? kind : <><span>{view.artifact.title}</span>{" · "}{kind}</>}</span>
    {version}
    <span className="workspace-status-text workspace-status-updated">
      {/* The shown revision's own date, so an earlier version says when it was made. */}
      <time dateTime={new Date(view.revision.created_at_ms).toISOString()}>
        {t("artifactContent.updatedAt", { date: formatDateTime(view.revision.created_at_ms, { year: undefined, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) })}
      </time>
    </span>
  </>;
}

export const ArtifactContent = memo(function ArtifactContent({
  view,
  theme,
  workspacePath,
  onAsk,
  askDisabled,
  onExport,
  toolbarTarget,
  loupistId,
  sourceMessage,
}: Props) {
  useTranslation("chat");
  const [mode, setMode] = useState<"preview" | "source" | "data">("preview");
  const { state: copyState, copy } = useCopyFeedback(`${view.artifact.id}:${view.revision.revision}`, 1_500);
  const copied = copyState === "copied";
  const copyError = copyState === "failed" ? t("artifactContent.couldNotCopyThisDocumentTryAgain") : null;
  const [exportFailed, setExportFailed] = useState(false);
  const viewId = useId();
  // The drawn chart leaves its snapshot here for "Save as PNG…".
  const [snapshot] = useState<ChartSnapshotSlot>(() => ({ current: null }));
  // Provide TurnContext for Markdown documents so #evidence-<id> citations render as interactive chips.
  // Preserve sourceMessage's original 1-based evidence order (e.g. [A, B] keeps B at index 2 even
  // when view.evidence_refs retains only [B]), replacing matching entries with view.evidence_refs
  // and appending any extra artifact-only evidence refs afterward.
  const markdownTurnMessage = useMemo<ChatMessage | null>(() => {
    if (view.revision.payload.kind !== "markdown") return null;
    const viewRefs = view.evidence_refs ?? [];
    const viewById = new Map(viewRefs.map((ref) => [ref.id, ref]));
    const merged: ChatEvidenceRef[] = [];
    const seen = new Set<string>();
    for (const ref of sourceMessage?.evidence_refs ?? []) {
      if (!seen.has(ref.id)) {
        seen.add(ref.id);
        merged.push(viewById.get(ref.id) ?? ref);
      }
    }
    for (const ref of viewRefs) {
      if (!seen.has(ref.id)) {
        seen.add(ref.id);
        merged.push(ref);
      }
    }
    return {
      id: view.revision.source_message_id || `artifact:${view.artifact.id}:${view.revision.revision}`,
      role: "assistant",
      status: "complete",
      created_at: new Date(view.revision.created_at_ms).toISOString(),
      content: view.revision.payload.markdown,
      evidence_refs: merged,
      memory_refs: sourceMessage?.memory_refs,
      as_of: sourceMessage?.as_of,
      number_checks: view.revision.payload.number_checks,
    };
  }, [sourceMessage, view]);

  useEffect(() => {
    setMode("preview");
    setExportFailed(false);
  }, [view.artifact.id, view.revision.revision]);

  const copySource = async () => {
    if (view.revision.payload.kind !== "markdown") return;
    await copy(reportMarkdown(markdownTurnMessage!));
  };

  const handleAskRange = useCallback(
    (range: { start: string; end: string }) => {
      onAsk?.({ ...chatArtifactRef(view), selected_range: range });
    },
    [onAsk, view],
  );
  const onAskRange = onAsk && !askDisabled ? handleAskRange : undefined;

  if (view.revision.payload.kind === "chart" && view.revision.payload.schema !== CHART_SCHEMA) {
    return <div className="artifact-panel-state" role="alert">{t("artifactChart.unsupportedFormat")}</div>;
  }
  if (view.revision.payload.kind === "grid") {
    // A grid opens as the same card the answer shows, full width (finance-grid-answers.md §2.3).
    const { grid, schema } = view.revision.payload;
    if (schema !== GRID_SCHEMA) return <div className="artifact-panel-state" role="alert">{t("artifactChart.unsupportedFormat")}</div>;
    const evidenceRefs = view.evidence_refs ?? [];
    return <div className="workspace-artifact-view workspace-grid-view">
      {grid.layout === "conflict"
        ? <ConflictCard title={view.artifact.title} conflict={grid} evidenceRefs={evidenceRefs} />
        : <GridCard title={view.artifact.title} grid={grid} evidenceRefs={evidenceRefs} onExport={onExport} loupistId={loupistId}
          onAsk={onAsk ? () => onAsk(chatArtifactRef(view)) : undefined} askDisabled={askDisabled} />}
    </div>;
  }

  const differences = markdownTurnMessage && numbersToCheck(markdownTurnMessage);
  const warningLabel = t("grid.toCheck", { count: differences ?? 0, formattedCount: String(differences ?? 0) });
  const isMarkdown = view.artifact.kind === "markdown";
  const detailMode = isMarkdown ? "source" : "data";
  const changeViewWithKeyboard = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home" ? "preview" : event.key === "End" ? detailMode
      : mode === "preview" ? detailMode : "preview";
    setMode(next);
    document.getElementById(`${viewId}-${next}`)?.focus();
  };

  const withToolbar = (toolbar: ReactNode) => toolbarTarget ? createPortal(toolbar, toolbarTarget) : toolbar;
  return (
    <div className="workspace-artifact-view">
      {withToolbar(<div className="artifact-view-toolbar" data-in-status={toolbarTarget ? "" : undefined}>
        <div className="artifact-view-leading">
          <div className="artifact-view-tabs" role="tablist" aria-label={t("artifactContent.workView")}>
            <button
              type="button"
              role="tab"
              id={`${viewId}-preview`}
              aria-selected={mode === "preview"}
              aria-controls={`${viewId}-content`}
              tabIndex={mode === "preview" ? 0 : -1}
              onKeyDown={changeViewWithKeyboard}
              onClick={() => setMode("preview")}
            >
              {isMarkdown ? t("artifactContent.preview") : t("artifactContent.chart")}
            </button>
            <button
              type="button"
              role="tab"
              id={`${viewId}-${detailMode}`}
              aria-selected={mode === detailMode}
              aria-controls={`${viewId}-content`}
              tabIndex={mode === detailMode ? 0 : -1}
              onKeyDown={changeViewWithKeyboard}
              onClick={() => setMode(detailMode)}
            >
              {isMarkdown ? t("artifactContent.source") : t("artifactContent.data")}
            </button>
          </div>
        </div>
        <div className="artifact-toolbar-actions">
          {isMarkdown ? <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => void copySource()}
          >
            {copied ? <CheckIcon /> : <ClipboardIcon />}
            {copied ? t("artifactContent.copied") : t("artifactContent.copy")}
          </Button> : null}
          {isMarkdown && onExport && <Button type="button" size="sm" variant="ghost" onClick={() => void onExport({ kind: "md", suggestedName: exportFileName(view.artifact.title) + ".md", bytes: utf8Bytes(reportMarkdown(markdownTurnMessage!)) }).catch(() => setExportFailed(true))}>{t("artifactContent.exportMd")}</Button>}
          {isMarkdown && <Button type="button" size="sm" variant="ghost" onClick={() => void import("../print/printDocuments").then(m => m.printReport(view.artifact.title, reportMarkdown(markdownTurnMessage!))).catch(() => setExportFailed(true))}>{t("artifactContent.printReport")}</Button>}
          {!isMarkdown && mode === "preview" && view.chart_dataset && onExport ? <SaveChartPng slot={snapshot} title={view.artifact.title} onSave={onExport} /> : null}
          {onAsk ? <Button type="button" size="sm" variant="ghost" onClick={() => onAsk(chatArtifactRef(view))} disabled={askDisabled} title={askDisabled ? t("artifactContent.waitForThisResponseToFinish") : t("artifactContent.askAboutThisOrDescribeAChange")}><MessageCircleIcon />{t("artifactContent.askAboutThis")}</Button> : null}
        </div>
      </div>)}
      {exportFailed && <p role="alert">{t("artifactContent.exportFailed")}</p>}
      {copyError ? <p className="artifact-action-error" role="alert">{copyError}</p> : null}
      <div className="artifact-view-content" id={`${viewId}-content`} role="tabpanel" aria-labelledby={`${viewId}-${mode}`} tabIndex={0}>
        {mode === "data" && view.chart_dataset ? (
          <ArtifactData key={`${view.artifact.id}:${view.revision.revision}`} dataset={view.chart_dataset} title={view.artifact.title} onExport={onExport} />
        ) : mode === "source" && view.revision.payload.kind === "markdown" ? (
          <pre className="artifact-source">
            <code>{view.revision.payload.markdown}</code>
          </pre>
        ) : view.revision.payload.kind === "markdown" ? (
          <TurnProvider message={markdownTurnMessage!} loupistId={loupistId ?? ""} inlineSteps={false}>
            <article className="artifact-markdown">
              {view.revision.payload.draft && <strong>{t("artifactContent.localDraft")}</strong>}
              {Boolean(view.missing_evidence_ids?.length) && <p>{t("artifactContent.sourceUnavailable")}</p>}
              {view.revision.payload.checks_overflow && <p>{t("artifactContent.checkLimit")}</p>}
              {Boolean(differences) && <FigureWarnings message={markdownTurnMessage!} label={warningLabel}><button type="button">{warningLabel}</button></FigureWarnings>}
              <SafeMessageResponse
                numberChecks={view.revision.payload.number_checks}
                text={view.revision.payload.markdown}
                isAnimating={false}
                workspacePath={workspacePath}
              />
            </article>
          </TurnProvider>
        ) : view.chart_dataset ? (
          <ChartBoundary fallback={<div className="artifact-panel-state" role="alert">{t("artifactContent.chartDataIsUnavailable")}</div>}><Suspense
            fallback={
              <div className="artifact-panel-state" role="status">
                <Spinner />
                <span>{t("artifactContent.loadingChart")}</span>
              </div>
            }
          >
            <ChartSnapshotContext.Provider value={snapshot}>
              <ArtifactChart
                onAskRange={onAskRange}
                chart={view.revision.payload.chart}
                dataset={view.chart_dataset}
                theme={theme}
              />
            </ChartSnapshotContext.Provider>
          </Suspense></ChartBoundary>
        ) : (
          <div className="artifact-panel-state" role="alert">
            {t("artifactContent.chartDataIsUnavailable")}</div>
        )}
      </div>
    </div>
  );
});
