import { SelectField, SelectItem } from "../ui/select";
import { formatDate, formatDateTime, formatNumber } from "@/i18n/format";
import i18n, { useTranslation } from "@/i18n";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { dispose, init, registerLocale, type KLineData, type Chart, type OverlayCreate, type Styles, type DeepPartial, type IndicatorCreate } from "klinecharts";
import { MoreHorizontalIcon } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { ChartDataset, ChartDocument } from "../../types";
import { spansCalendarYears } from "./chartFormat";
import { datasetRows, numericValue, timestampValue } from "./dataset";
import { drawingOverlays, fittedRange, formatChartPrice, indicatorConfig, periodFor, ticksClearOfLastPrice, ticksThatFit } from "./financialAdapter";
import { customSeriesConfig } from "./customSeries";
import { useChartTokens } from "./chartTokens";
import { registerReviewedOverlays } from "./financialOverlays";
import { useChartSnapshotSlot } from "./chartSnapshot";

const t = i18n.getFixedT(null, "chat");

registerReviewedOverlays();

const chartLocale = () => {
  const locale = `loupist-${i18n.language}`;
  registerLocale(locale, {
    time: t("financialChart.time"), open: t("financialChart.open"), high: t("financialChart.high"), low: t("financialChart.low"),
    close: t("financialChart.close"), volume: t("financialChart.volume"), change: t("financialChart.change"), turnover: t("financialChart.turnover"),
    second: t("financialChart.second"), minute: t("financialChart.minute"), hour: t("financialChart.hour"), day: t("financialChart.day"),
    week: t("financialChart.week"), month: t("financialChart.month"), year: t("financialChart.year"),
  });
  return locale;
};

const rangeDateLabel = (value: unknown) => {
  const timestamp = timestampValue(value);
  if (timestamp === undefined) return String(value);
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? formatDate(timestamp, { timeZone: "UTC" }) : formatDateTime(timestamp, { timeZone: "UTC" });
};

/** Indicator pane height inside an answer card, in canvas pixels. */
const COMPACT_PANE_HEIGHT = 48;
/** In the panel a study pane takes this share of the chart's height, from the answer-card height up to the library's 100 px. */
const STUDY_PANE_SHARE = 0.25;
const STUDY_PANE_MAX = 100;
/** The candle legend takes about two lines at the top of the price pane; bars stay below it. */
const LEGEND_CLEARANCE_PX = 56;
/** Below this width the candle legend wraps; it then shows on hover instead of over the bars. */
const NARROW_CHART_PX = 560;
/** A panel chart shorter than this (the default bottom dock) shows the legend on hover; its header names the symbol. */
const SHORT_CHART_PX = 260;
const VOLUME_AVERAGES = [5, 10, 20];

/** A month label is the widest date a daily chart prints; the measured string is only a width probe. */
const AXIS_LABEL_PROBE = "Sep 2026";

function axisLabelWidth(text: string): number {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return text.length * 7;
  const family = getComputedStyle(document.body).fontFamily || "sans-serif";
  context.font = `12px ${family}`;
  const measured = context.measureText(text).width;
  return measured > 0 ? measured : text.length * 7;
}

type ColorTokens = ReturnType<typeof useChartTokens>;

/**
 * The volume study with localized legend titles. The library's own VOL template
 * prints "VOLUME:" and "MA5:" in English; keys and calculation stay the library's.
 */
function localizedVolume(indicator: IndicatorCreate, params: readonly number[], currentColors: () => ColorTokens): IndicatorCreate {
  const averages = params.length ? params : VOLUME_AVERAGES;
  return {
    ...indicator,
    shortName: t("financialChart.volumeIndicator"),
    figures: [
      ...averages.map((days, index) => ({ key: `ma${index + 1}`, title: t("financialChart.movingAverage", { days }), type: "line" })),
      {
        key: "volume", title: t("financialChart.volume"), type: "bar", baseValue: 0,
        styles: ({ data }: { data: { current?: Partial<KLineData> | null } }) => {
          const bar = data.current;
          // Read the tokens at draw time so a price-color swap recolors volume bars too.
          const colors = currentColors();
          const color = !bar || bar.close === undefined || bar.open === undefined ? colors.secondary
            : bar.close > bar.open ? colors.up : bar.close < bar.open ? colors.down : colors.secondary;
          return { color };
        },
      },
    ] as IndicatorCreate["figures"],
  };
}

type Props = {
  chart: ChartDocument;
  dataset: ChartDataset;
  theme: "light" | "dark";
  onAskRange?: (range: { start: string; end: string }) => void;
  /** Inline answer cards show the chart alone; drawing and range tools stay in the panel. */
  compact?: boolean;
  /** The chart's identity (symbol, interval, studies), drawn at the start of the toolbar row. */
  lead?: ReactNode;
};

const FinancialChart = memo(function FinancialChart({ chart, dataset, onAskRange, compact = false, lead }: Props) {
  const { i18n: { language } } = useTranslation("chat");
  const colors = useChartTokens();
  const colorsRef = useRef(colors);
  colorsRef.current = colors;
  const containerRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<Chart | null>(null);
  // "Save as PNG…" takes the library's own picture of every pane, with drawings, at the screen's pixel ratio.
  const snapshotSlot = useChartSnapshotSlot();
  useEffect(() => {
    if (!snapshotSlot) return undefined;
    const take = async () => {
      const instance = instanceRef.current;
      if (!instance) throw new Error("Chart is not drawn yet");
      const picture = new Image();
      picture.src = instance.getConvertPictureUrl(true, "png", colorsRef.current.background);
      await picture.decode();
      const canvas = document.createElement("canvas");
      canvas.width = picture.naturalWidth;
      canvas.height = picture.naturalHeight;
      canvas.getContext("2d")?.drawImage(picture, 0, 0);
      const width = containerRef.current?.clientWidth || picture.naturalWidth;
      return { canvas, scale: picture.naturalWidth / width };
    };
    snapshotSlot.current = take;
    return () => { if (snapshotSlot.current === take) snapshotSlot.current = null; };
  }, [snapshotSlot]);
  const history = useRef<OverlayCreate[][]>([]);
  const [historySize, setHistorySize] = useState(0);
  const [editable, setEditable] = useState(false);
  const [color, setColor] = useState(() => colors.accent);
  const [rangeStart, setRangeStart] = useState(0);
  const [rangeEnd, setRangeEnd] = useState(Math.max(0, dataset.rows.length - 1));
  const rangeRef = useRef({ start: rangeStart, end: rangeEnd });
  rangeRef.current = { start: rangeStart, end: rangeEnd };
  const seriesCountRef = useRef(0);
  const showRangeRef = useRef<() => void>(() => {});
  const chartStyles = (): DeepPartial<Styles> => ({
        grid: {
          horizontal: { color: colors.border, style: "dashed" },
          vertical: { color: colors.border, style: "dashed" },
        },
        candle: {
          priceMark: {
            high: { color: colors.secondary }, low: { color: colors.secondary },
            last: { upColor: colors.up, downColor: colors.down, noChangeColor: colors.secondary },
          },
          tooltip: { rect: { color: colors.raised, borderColor: colors.border }, legend: { defaultValue: "–" } },
          bar: {
            noChangeColor: colors.secondary,
            noChangeBorderColor: colors.secondary,
            noChangeWickColor: colors.secondary,
            upColor: colors.up,
            downColor: colors.down,
            upBorderColor: colors.up,
            downBorderColor: colors.down,
            upWickColor: colors.up,
            downWickColor: colors.down,
          },
        },
        indicator: {
          ohlc: { upColor: colors.up, downColor: colors.down, noChangeColor: colors.secondary },
          bars: [{ upColor: colors.up, downColor: colors.down, noChangeColor: colors.secondary }],
          lines: colors.series.map((color) => ({ color })),
          // Study values show while the pointer is on the chart; at rest the panes stay clear of
          // half-empty rows (moving averages have no value for the first bars).
          tooltip: { showRule: "follow_cross", legend: { defaultValue: "–" } },
        },
        xAxis: { axisLine: { color: colors.border }, tickLine: { color: colors.border }, tickText: { color: colors.secondary, family: colors.font } },
        yAxis: { axisLine: { color: colors.border }, tickLine: { color: colors.border }, tickText: { color: colors.secondary, family: colors.font } },
        separator: { color: colors.border },
        crosshair: {
          horizontal: { line: { color: colors.secondary }, text: { color: colors.text, backgroundColor: colors.raised, borderColor: colors.border } },
          vertical: { line: { color: colors.secondary }, text: { color: colors.text, backgroundColor: colors.raised, borderColor: colors.border } },
        },
      });
  const rows = useMemo(() => datasetRows(dataset), [dataset]);
  const timeColumn = chart.view.kind === "candlestick" ? chart.view.time : "";
  const pricePrecision = chart.view.kind === "candlestick" ? chart.view.price_precision ?? 2 : 2;
  const latestClose = chart.view.kind === "candlestick" ? numericValue(rows.at(-1)?.[chart.view.close]) : undefined;
  const chartDescription = latestClose === undefined ? undefined : t("artifactChart.latestClose", { value1: formatChartPrice(latestClose, pricePrecision) });
  // Precompute formatted range options per dataset/locale so re-renders never re-format every bar date.
  const rangeOptions = useMemo(
    () => (compact ? null : rows.map((row, index) => <SelectItem key={index} value={String(index)}>{rangeDateLabel(row[timeColumn])}</SelectItem>)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- language triggers re-localization of formatted dates.
    [compact, rows, timeColumn, language],
  );
  const handleRangeStartChange = useCallback((value: string) => setRangeStart(Number(value)), []);
  const handleRangeEndChange = useCallback((value: string) => setRangeEnd(Number(value)), []);
  const saveDrawings = () => {
    const current = instanceRef.current;
    if (!current) return;
    const overlays = current.getOverlays().filter((overlay) => overlay.currentStep === -1).map((overlay) => ({
      id: overlay.id, name: overlay.name, points: overlay.points.map((point) => ({ ...point })),
      lock: overlay.lock, styles: overlay.styles, extendData: overlay.extendData,
    }));
    history.current.push(overlays);
    setHistorySize(history.current.length);
  };
  const editCallbacks = { onDrawEnd: saveDrawings, onPressedMoveEnd: saveDrawings };
  const draw = (name: string) => instanceRef.current?.createOverlay({ name, lock: false, styles: { line: { color } }, ...editCallbacks });
  const undo = () => {
    const current = instanceRef.current;
    if (!current || history.current.length < 2) return;
    history.current.pop();
    current.removeOverlay();
    for (const overlay of history.current.at(-1) ?? []) current.createOverlay({ ...overlay, ...editCallbacks });
    setHistorySize(history.current.length);
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container || chart.view.kind !== "candlestick") return;
    const view = chart.view;
    const bars = rows.flatMap<KLineData>((row) => {
      const timestamp = timestampValue(row[view.time]);
      const open = numericValue(row[view.open]);
      const high = numericValue(row[view.high]);
      const low = numericValue(row[view.low]);
      const close = numericValue(row[view.close]);
      const volume = view.volume ? numericValue(row[view.volume]) : undefined;
      const turnover = view.turnover ? numericValue(row[view.turnover]) : undefined;
      return timestamp === undefined || open === undefined || high === undefined || low === undefined || close === undefined
        ? []
        : [{ timestamp, open, high, low, close, volume, turnover }];
    });
    // The library tags the latest close on the price axis; labels under that tag are dropped.
    const lastClose = bars.at(-1)?.close;
    // Day ticks are "MM-DD". When the bars cross a calendar year, name the year
    // ("Jan 2020" on the 1st, "Mar 15, 2020" otherwise) instead of repeating "Jan 1".
    const multiYear = spansCalendarYears(bars.map((bar) => bar.timestamp));
    const instance = init(container, {
      locale: chartLocale(),
      formatter: {
        formatBigNumber: (value) => Number.isFinite(Number(value)) ? formatNumber(Number(value), { notation: "compact", maximumFractionDigits: 2 }) : String(value),
        formatDate: ({ timestamp, template }) => {
          const daily = template.includes("MM") && template.includes("DD") && !template.includes("YYYY") && !template.includes("HH");
          const yearOnDay = multiYear && daily;
          const firstOfMonth = yearOnDay && new Date(timestamp).getUTCDate() === 1;
          return formatDateTime(timestamp, {
            timeZone: "UTC",
            year: template.includes("YYYY") || yearOnDay ? "numeric" : undefined,
            month: template.includes("MM") ? "short" : undefined,
            day: template.includes("DD") && !firstOfMonth ? "numeric" : undefined,
            hour: template.includes("HH") ? "numeric" : undefined,
            minute: template.includes("mm") ? "2-digit" : undefined,
            second: template.includes("ss") ? "2-digit" : undefined,
          });
        },
      },
      layout: {
        // A year of daily bars has to fit a docked panel; the library's 10px default shows only the last month.
        barSpaceLimit: { min: 0.05, max: 36 },
      },
      styles: chartStyles(),
    });
    if (!instance) return;
    instanceRef.current = instance;
    instance.setDataLoader({
      getBars: ({ type, callback }) => callback(type === "init" ? bars : [], false),
    });
    instance.setSymbol({
      ticker: view.symbol,
      pricePrecision: view.price_precision ?? 2,
      volumePrecision: 0,
    });
    instance.setPeriod(periodFor(view.interval));
    instance.setTimezone("UTC");
    // Each study below the price pane gets a named pane, sized to the chart's height (`fitPanes`).
    const studyPanes: string[] = [];
    for (const study of chart.studies) {
      const indicator = indicatorConfig(study);
      const value = study.module_id === "VOL" ? localizedVolume(indicator.value, study.calc_params.map(Number).filter(Number.isFinite), () => colorsRef.current) : indicator.value;
      const paneId = indicator.isStack ? undefined : `study-${study.module_id}`;
      instance.createIndicator(paneId ? { ...value, paneId } : value, indicator.isStack);
      if (paneId && !studyPanes.includes(paneId)) studyPanes.push(paneId);
    }
    for (const series of chart.custom_series ?? []) {
      instance.createIndicator(customSeriesConfig(series, dataset, view.time), true);
    }
    history.current = [];
    for (const drawing of chart.drawings) {
      for (const overlay of drawingOverlays(drawing)) {
        instance.createOverlay({ ...overlay, ...editCallbacks });
      }
    }
    saveDrawings();
    setEditable(false);
    // Short panes (a docked panel, a narrow window) would put the legend on top of the bars:
    // reserve the legend's height as a top gap that grows as the pane shrinks.
    const fitPanes = () => {
      const height = container.clientHeight;
      // An answer card keeps its study panes small so the price pane stays readable; a panel chart gives each
      // a quarter of its height, so a short dock keeps room for the bars.
      const studyHeight = compact ? COMPACT_PANE_HEIGHT : Math.round(Math.min(STUDY_PANE_MAX, Math.max(COMPACT_PANE_HEIGHT, height * STUDY_PANE_SHARE)));
      for (const id of studyPanes) instance.setPaneOptions({ id, height: studyHeight });
      // A narrow chart wraps the legend over most of a short price pane, and a short panel chart has no room
      // above its bars: there the legend appears on hover only.
      const hoverLegend = container.clientWidth < NARROW_CHART_PX || (!compact && height < SHORT_CHART_PX);
      instance.setStyles?.({ candle: { tooltip: { showRule: hoverLegend ? "follow_cross" : "always" } } });
      const paneHeight = Math.max(1, height * 0.65);
      const top = hoverLegend ? 0.2 : Math.min(0.45, Math.max(0.2, LEGEND_CLEARANCE_PX / paneHeight));
      // A short price pane (an answer card, a hover-legend chart) keeps room under the lowest bar for its low-price mark.
      const precision = view.price_precision ?? 2;
      instance.overrideYAxis?.({ paneId: "candle_pane", gap: { top, bottom: hoverLegend || compact ? 0.18 : 0.08 }, createTicks: ({ defaultTicks }) => ticksClearOfLastPrice(defaultTicks, lastClose).map((tick) => {
        const value = Number(tick.value);
        return Number.isFinite(value) ? { ...tick, text: formatChartPrice(value, precision) } : tick;
      }) });
    };
    seriesCountRef.current = bars.length;
    // The selected From/To range, and on mount the whole series, stays in view. The rightmost
    // date is shifted in so a center-aligned label is not cut off the plot.
    const showSelectedRange = () => {
      const width = instance.getSize?.("candle_pane", "main")?.width || container.clientWidth;
      const count = seriesCountRef.current;
      if (!width || !count) return;
      const { start, end } = rangeRef.current;
      const from = Math.max(0, Math.min(start, end, count - 1));
      const to = Math.max(from, Math.min(Math.max(start, end), count - 1));
      const endBar = bars[to];
      const label = Math.max(axisLabelWidth(endBar ? rangeDateLabel(endBar.timestamp) : AXIS_LABEL_PROBE), axisLabelWidth(AXIS_LABEL_PROBE));
      const fitted = fittedRange(width, to - from + 1, count, to, label);
      if (!fitted) return;
      instance.setLeftMinVisibleBarCount?.(0);
      instance.setRightMinVisibleBarCount?.(0);
      instance.setBarSpace?.(fitted.barSpace);
      // The public type omits the second flag; without it the library stores the inset and does not redraw.
      (instance.setOffsetRightDistance as (distance: number, update?: boolean) => void)?.(fitted.offsetRight, true);
      instance.overrideXAxis?.({ createTicks: ({ defaultTicks, bounding }) => ticksThatFit(defaultTicks, bounding.width, axisLabelWidth) });
    };
    showRangeRef.current = showSelectedRange;
    fitPanes();
    instance.resize();
    showSelectedRange();
    let lastWidth = container.clientWidth;
    let lastHeight = container.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextWidth = container.clientWidth;
      const nextHeight = container.clientHeight;
      if (nextWidth === lastWidth && nextHeight === lastHeight) return;
      lastWidth = nextWidth;
      lastHeight = nextHeight;
      fitPanes();
      instance.resize();
      showSelectedRange();
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
      instanceRef.current = null;
      dispose(instance);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the chart is rebuilt only for new data or compact layout; the style and edit callbacks are read at build time.
  }, [chart, dataset, compact]);

  useEffect(() => { showRangeRef.current(); }, [rangeStart, rangeEnd]);

  useEffect(() => {
    instanceRef.current?.setStyles(chartStyles());
  // eslint-disable-next-line react-hooks/exhaustive-deps -- restyles when the palette changes; `chartStyles` reads it.
  }, [colors]);

  useEffect(() => {
    instanceRef.current?.setLocale(chartLocale());
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the interface language is the recompute trigger; `i18n` itself is not reactive.
  }, [i18n.language]);

  return (
    <div className="chart-financial-stage gg-num">
      {/* One row of chrome so the plot keeps its height in a docked or short panel: the symbol, the
          range to ask about, then drawing, colour, zoom and Latest behind "…" (chat design change 24). */}
      {compact ? null : <div className="chart-local-toolbar" role="toolbar" aria-label={t("financialChart.chartControls")}>
        {lead}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="chart-more-trigger" aria-pressed={editable || undefined} aria-label={t("financialChart.moreControls")} title={t("financialChart.moreControls")}><MoreHorizontalIcon aria-hidden="true" /></button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>{t("financialChart.draw")}</DropdownMenuLabel>
            <DropdownMenuItem onSelect={() => draw("segment")}>{t("financialChart.trend")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => draw("horizontalStraightLine")}>{t("financialChart.level")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => draw("rect")}>{t("financialChart.rectangle")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => draw("measure")}>{t("financialChart.measure")}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => {
              const next = !editable; setEditable(next);
              instanceRef.current?.overrideOverlay({ lock: !next });
            }}>{editable ? t("financialChart.stopEditingDrawings") : t("financialChart.editDrawings")}</DropdownMenuItem>
            <DropdownMenuItem disabled={historySize < 2} onSelect={undo}>{t("financialChart.undoDrawing")}</DropdownMenuItem>
            <label className="chart-color-row">{t("financialChart.drawingColor")}<input type="color" value={color} onChange={(event) => setColor(event.target.value)} /></label>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => instanceRef.current?.zoomAtCoordinate(1.2)}>{t("financialChart.zoomIn")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => instanceRef.current?.zoomAtCoordinate(.8)}>{t("financialChart.zoomOut")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => instanceRef.current?.scrollToRealTime()}>{t("financialChart.latest")}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <label>{t("financialChart.from")}<SelectField compact aria-label={t("financialChart.rangeStart")} value={String(rangeStart)} onValueChange={handleRangeStartChange}>
          {rangeOptions}
        </SelectField></label>
        <label>{t("financialChart.to")}<SelectField compact aria-label={t("financialChart.rangeEnd")} value={String(rangeEnd)} onValueChange={handleRangeEndChange}>
          {rangeOptions}
        </SelectField></label>
        {onAskRange && <button type="button" disabled={rangeStart > rangeEnd || !rows.length} onClick={() => onAskRange({ start: String(rows[rangeStart]?.[timeColumn]), end: String(rows[rangeEnd]?.[timeColumn]) })}>{t("financialChart.askAboutRange")}</button>}
        <output>{rangeStart <= rangeEnd ? t("financialChart.selectedBars", { count: rangeEnd - rangeStart + 1, formattedCount: formatNumber(rangeEnd - rangeStart + 1) }) : t("financialChart.chooseAStartBeforeTheEnd")}</output>
      </div>}
      <div ref={containerRef} className="chart-financial-canvas" role="group" aria-label={t("financialChart.interactiveFinancialChart")} aria-description={chartDescription} />
    </div>
  );
});

export default FinancialChart;
