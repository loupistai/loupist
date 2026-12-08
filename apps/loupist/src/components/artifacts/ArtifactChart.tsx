import { formatNumber } from "@/i18n/format";
import i18n, { useTranslation } from "@/i18n";
import { lazy, memo, Suspense, useId, useMemo } from "react";
import type { ChartDataset, ChartDocument } from "../../types";
import { Spinner } from "../ui/spinner";
import { datasetRows, numericValue } from "../charts/dataset";
import { formatChartPrice } from "../charts/financialAdapter";
import { CitedNote } from "../chat/CitedNote";

const t = i18n.getFixedT(null, "chat");

const FinancialChart = lazy(() => import("../charts/FinancialChart"));
const AnalyticChart = lazy(() => import("../charts/AnalyticChart"));

type Props = {
  chart: ChartDocument;
  dataset: ChartDataset;
  theme: "light" | "dark";
  onAskRange?: (range: { start: string; end: string }) => void;
  /** Inline answer cards carry their own title row, so the chart drops its header. */
  compact?: boolean;
};

const ArtifactChart = memo(function ArtifactChart({ chart, dataset, theme, onAskRange, compact = false }: Props) {
  const { i18n: { language } } = useTranslation("chat");
  const { view } = chart;
  const financial = view.kind === "candlestick";
  const descriptionId = useId();
  const supported = ["candlestick", "line", "area", "bar", "scatter"].includes(view.kind);
  const rows = useMemo(() => (financial ? datasetRows(dataset) : []), [financial, dataset]);
  const financialDescription = useMemo(() => {
    if (!financial) return undefined;
    const first = rows[0];
    const latest = rows.at(-1);
    const latestClose = latest ? numericValue(latest[view.close]) : undefined;
    return [
      t("artifactChart.priceDescription", { symbol: view.symbol, interval: view.interval, count: rows.length, formattedCount: formatNumber(rows.length) }),
      first && latest
        ? t("artifactChart.dateRange", { value1: String(first[view.time]), value2: String(latest[view.time]) })
        : null,
      latestClose === undefined ? null : t("artifactChart.latestClose", { value1: formatChartPrice(latestClose, view.price_precision ?? 2) }),
      chart.studies.length > 0
        ? t("artifactChart.indicators", { value1: chart.studies.map((study) => study.module_id).join(", ") })
        : null,
    ].filter(Boolean).join(" ");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- language triggers re-localization of formatted labels.
  }, [financial, view, rows, chart.studies, language]);
  const financialLead = useMemo(() => {
    if (!financial) return undefined;
    return (
      <span className="chart-toolbar-identity">
        <strong>{view.symbol}</strong>
        <small>{t("artifactChart.intervalBars", { interval: view.interval, count: dataset.rows.length, formattedCount: formatNumber(dataset.rows.length) })}</small>
        {chart.studies.map((study) => <span key={study.module_id} className="chart-study-pill">{study.module_id}</span>)}
      </span>
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps -- language triggers re-localization of formatted labels.
  }, [financial, view, dataset.rows.length, chart.studies, language]);
  if (!supported) {
    return <div className="artifact-panel-state" role="alert">{t("artifactChart.unsupportedFormat")}</div>;
  }
  return (
    <figure
      className="artifact-chart-shell"
      data-compact={compact || undefined}
      aria-label={financial ? t("artifactChart.financialChart") : t("artifactChart.analyticChart")}
      aria-describedby={financial ? descriptionId : undefined}
    >
      {financialDescription ? (
        <p id={descriptionId} className="sr-only">{financialDescription}</p>
      ) : null}
      {/* A candlestick chart puts its identity in its own toolbar row, so the plot keeps its height. */}
      {compact || view.kind === "candlestick" ? null : <header className="chart-engine-header">
        <div className="chart-engine-identity">
          <span>
            <strong>{view.title ?? t("artifactChart.dataAnalysis")}</strong>
            <small>{t("artifactChart.rows", { count: dataset.rows.length, formattedCount: formatNumber(dataset.rows.length) })}</small>
          </span>
        </div>
        {chart.studies.length > 0 ? (
          <div className="chart-study-pills" aria-label={t("artifactChart.activeIndicators")}>
            {chart.studies.map((study) => <span key={study.module_id}>{study.module_id}</span>)}
          </div>
        ) : null}
      </header>}
      <div className="chart-engine-surface">
        <Suspense fallback={<div className="artifact-panel-state" role="status"><Spinner /><span>{t("artifactChart.loadingChart")}</span></div>}>
          {view.kind === "candlestick" ? (
            <FinancialChart chart={chart} dataset={dataset} theme={theme} onAskRange={onAskRange} compact={compact} lead={financialLead} />
          ) : (
            <AnalyticChart chart={chart} dataset={dataset} theme={theme} />
          )}
        </Suspense>
      </div>
      {chart.note ? <figcaption className="artifact-chart-note"><CitedNote text={chart.note} /></figcaption> : null}
    </figure>
  );
});

export default ArtifactChart;
