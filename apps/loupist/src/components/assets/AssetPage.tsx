import { AssetBotCard } from "./AssetBotCard";
import i18n, { useTranslation } from "@/i18n";
import { formatDate, formatNumber, formatPrice, storedPriceWasRounded } from "@/i18n/format";
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowLeftIcon, ArrowUpIcon, NetworkIcon } from "lucide-react";
import type { ChatThread, LoupistBridge, LoupistSummary, ScheduledTaskListItem } from "../../types";
import { assetTicker, type AssetEvidence, type AssetMapCounts, type AssetOpenRequest, type AssetPage as AssetPageData, type AssetPageTarget, type AssetPricePoint, type AssetStoredPrice } from "../../contracts/assets";
import { AssetTile } from "../market/AssetTile";
import { ChangePill } from "../market/ChangePill";
import { PriceText } from "../market/PriceText";
import { ConvertedAmount } from "../market/ConvertedAmount";
import { readNoun } from "../../chat/progressLabels";
import { priceAsOf, statedDate } from "../market/priceAsOf";
import { chartPoints, offeredRanges, PriceChart, rangePoints, type PriceRange } from "./PriceChart";
import { useOnline } from "../../app/useOnline";
import { Button } from "../ui/button";
import { ExternalLinkError, useExternalLink } from "../navigation/ExternalLinkError";
import { Spinner } from "../ui/spinner";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { connectionLabel } from "./connectionName";
import { AssetThesis } from "./AssetThesis";
import { ReportChanges } from "./ReportChanges";
import { AssetFigures } from "./AssetFigures";
import { SinceThisRead } from "./SinceThisRead";
import { citationNumbers, moveSentence, readSentence, shortDay, SourceChips } from "./assetText";
import { providerName } from "@/lib/marketProviderName";
import { useAssetNames } from "./assetName";
import { listingExchange } from "./listingExchange";
import "@/styles/asset-page.css";
import { commandErrorCode } from "@/lib/errors";
import { priceChange, trackDailyFor } from "../briefings/assetListing";
import { UnfollowDailyDialog } from "../briefings/FollowingPage";
import type { WorldProcessing } from "../../knowledge/mapProcessing";

const t = i18n.getFixedT(null, "assets");
const HISTORY_ROWS = 10;
/** Past this many characters the ask field's placeholder leaves the name out. */
const PLACEHOLDER_NAME = 28;
/** The host's error for a run that needs an AI account it does not have (delegated price setup). */
const NO_MODEL = new Set(["provider_unavailable", "not_configured", "signed_out", "pi_unavailable"]);

type Props = {
  bridge: LoupistBridge;
  loupist: LoupistSummary;
  target: AssetPageTarget;
  threads: readonly ChatThread[];
  onBack: () => void;
  /** Puts text into a Chat composer; never sends. */
  onAsk: (text: string) => void;
  onOpenChat: (threadId: string) => void;
  onOpenMap: (entityId?: string) => void;
  onOpenLink: (url: string) => void | Promise<void>;
  onOpenSource: (recordId: string) => void;
  onOpenConnections: () => void;
  onChanged?: () => void;
  /** The name the page shows, once it has read the asset, so the app header shows the same one. */
  onName?: (name: string) => void;
  /** Current World background processing activity, used to show reading/learning progress. */
  mapProcessing?: WorldProcessing["activity"];
};

/** "Map · 3 suppliers, 2 customers": a count of zero is left out, and with none the line just says Map. */
function mapLine(map: AssetMapCounts) {
  const parts = [
    map.suppliers ? t("assetPage.map.suppliers", { count: map.suppliers, formattedCount: formatNumber(map.suppliers) }) : "",
    map.customers ? t("assetPage.map.customers", { count: map.customers, formattedCount: formatNumber(map.customers) }) : "",
  ].filter(Boolean);
  return parts.length ? `${t("assetPage.map.label")} · ${parts.join(", ")}` : t("assetPage.map.label");
}

/** The first request for a target: its id, else a saved link's ticker (the host matches it exactly). */
export function openRequest(target: Pick<AssetPageTarget, "loupistId" | "assetId" | "ticker">): AssetOpenRequest {
  return target.assetId ? { loupistId: target.loupistId, assetId: target.assetId } : { loupistId: target.loupistId, ticker: target.ticker ?? null };
}

/** What happened after Check now, until the page shows its result. */
type CheckNote = "follow" | "noModel" | "failed" | null;

export function AssetPage(props: Props) {
  const { loupist, target } = props;
  const key = JSON.stringify([loupist.id, target.assetId ?? null, target.ticker ?? null]);
  return <AssetPageContent key={key} {...props} />;
}

/**
 * One asset over the current tab: its name and reference fields, the one price the
 * host's saved read replays (value, currency, stated date, provider and source, or why
 * there is none), its chart, research & AI learning cards, populated read/watchpoints,
 * the ask box, Bot tracking and the World line. No figure on the page is computed here;
 * nothing reads a provider but the host.
 */
function AssetPageContent({ bridge, loupist, target, threads, onBack, onAsk, onOpenChat, onOpenMap, onOpenLink, onOpenSource, onOpenConnections, onChanged, onName, mapProcessing }: Props) {
  const { open: openBrowser, failedUrl } = useExternalLink(onOpenLink);
  useTranslation(["assets", "chat"]);
  const loupistId = loupist.id;
  const online = useOnline();
  const [page, setPage] = useState<AssetPageData | null>(null);
  const [tasks, setTasks] = useState<ScheduledTaskListItem[] | null>(null);
  const [tasksFailed, setTasksFailed] = useState(false);
  const [tasksRetry, setTasksRetry] = useState(0);
  const [unfollowPartialPaused, setUnfollowPartialPaused] = useState(false);
  const [confirmUnfollow, setConfirmUnfollow] = useState<{ assetId: string; task: ScheduledTaskListItem } | null>(null);
  const [catalogSources, setCatalogSources] = useState<readonly import("../../contracts/knowledge").KnowledgeRecordSummary[] | null>(null);
  /** The page could not be opened: `unknown` and `ambiguous` are a saved link's ticker the host could not place. */
  const [failure, setFailure] = useState<"load" | "unknown" | "ambiguous" | null>(null);
  const [reload, setReload] = useState(0);
  const [worldRefresh, setWorldRefresh] = useState(0);
  const lastWorldActivity = useRef(mapProcessing?.kind);
  const [points, setPoints] = useState<AssetPricePoint[] | null>(null);
  const [priceSource, setPriceSource] = useState<AssetStoredPrice | null>(null);
  const [calculationSource, setCalculationSource] = useState<AssetEvidence | null>(null);
  const [seriesFailed, setSeriesFailed] = useState<"connection" | "failed" | null>(null);
  const [showChartWait, setShowChartWait] = useState(false);
  const [seriesRetry, setSeriesRetry] = useState(0);
  const historyRequest = useRef<{ loupistId: string; assetId: string; retry: number; recipe: string; online: boolean; pending: Promise<AssetPricePoint[]> } | null>(null);
  const [chartRange, setChartRange] = useState<PriceRange | null>(null);
  const [checking, setChecking] = useState(false);
  const mounted = useRef(false);
  const attemptedPrice = useRef(new Set<string>());
  const [checkNote, setCheckNote] = useState<CheckNote>(null);
  /** Undo, Follow or unlinking failed; cleared by the next action. */
  const [actionError, setActionError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [allHistory, setAllHistory] = useState(false);
  const [figuresState, setFiguresState] = useState<"loading" | "empty" | "populated" | "error">("loading");
  const [reportState, setReportState] = useState<"loading" | "empty" | "populated" | "error">("loading");
  const [question, setQuestion] = useState("");
  const askInputRef = useRef<HTMLInputElement>(null);
  const quoteRef = useRef<HTMLDivElement>(null);
  /** Check now ran from the price line: when the control used goes, focus stays in the line. */
  const focusInQuote = useRef(false);
  const chartRegion = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const historyRef = useRef<HTMLElement>(null);
  /** The asset the host confirmed for this target; rereads ask for it by id. */
  const confirmed = useRef<string | null>(null);
  const changedWhileOpening = useRef(false);
  const assetId = page?.asset.assetId;
  const names = useAssetNames(bridge, loupistId, Boolean(page));

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Opening the page may replay its saved read (the host reuses a result under 15 minutes old).
  useEffect(() => {
    let live = true;
    setFailure(null);
    const request = confirmed.current ? { loupistId, assetId: confirmed.current, storedOnly: true } : openRequest({ loupistId, assetId: target.assetId, ticker: target.ticker });
    if (!online) request.storedOnly = true;
    bridge.assetPageGet(request)
      .then(loaded => {
        if (!live) return;
        confirmed.current = loaded.asset.assetId;
        setPage(loaded);
        if (changedWhileOpening.current) {
          changedWhileOpening.current = false;
          setReload(value => value + 1);
        }
        void bridge.assetPageSeen({ loupistId, assetId: loaded.asset.assetId }).catch(() => undefined);
      })
      .catch(cause => {
        if (!live) return;
        const code = commandErrorCode(cause);
        setFailure(code === "unknown_asset" ? "unknown" : code === "ambiguous_asset" ? "ambiguous" : "load");
      });
    return () => { live = false; };
  }, [bridge, loupistId, target.assetId, target.ticker, reload, online]);

  useEffect(() => {
    if (!page) return;
    if (page.asset.followedAtMs === null) { setTasks([]); setTasksFailed(false); return; }
    let live = true;
    setTasks(null);
    setTasksFailed(false);
    void Promise.resolve().then(() => bridge.scheduledTasksList({ loupist_id: loupistId }))
      .then(rows => { if (live) { setTasks(rows); setTasksFailed(false); } }, () => { if (live) { setTasks(null); setTasksFailed(true); } });
    return () => { live = false; };
  }, [bridge, loupistId, page, tasksRetry]);

  // Reread the stored page when a follow, setup or price changes.
  useEffect(() => bridge.onAssetsChanged?.(() => {
    if (confirmed.current) setReload(value => value + 1);
    else changedWhileOpening.current = true;
  }), [bridge]);

  // This visit owns the transition. Reread by confirmed id without replaying its price.
  const worldActivity = mapProcessing?.kind;
  useLayoutEffect(() => {
    const finished = lastWorldActivity.current === "building" && worldActivity === "idle";
    lastWorldActivity.current = worldActivity;
    if (!finished) return;
    if (confirmed.current) setReload(value => value + 1);
    else changedWhileOpening.current = true;
    setFiguresState("loading");
    setReportState("loading");
    setWorldRefresh(value => value + 1);
  }, [worldActivity]);

  // Scheduled task changes publish via inbox events; invalidate task availability immediately.
  useEffect(() => bridge.onInboxChanged?.(event => {
    if (event.loupistId !== loupistId) return;
    setTasks(null);
    setTasksRetry(value => value + 1);
  }), [bridge, loupistId]);

  // Owner-scoped source catalog lookup for calculation dataset references when the calculation dialog opens.
  useEffect(() => {
    if (!calculationSource) { setCatalogSources(null); return; }
    const needsCatalog = Boolean(
      calculationSource.dataset
      || calculationSource.calculation?.upstream.some(source => Boolean(source.dataset)),
    );
    if (!needsCatalog) { setCatalogSources([]); return; }
    let live = true;
    setCatalogSources(null);
    void Promise.resolve().then(() => bridge.knowledgeCatalog({ loupistId }))
      .then(catalog => { if (live) setCatalogSources(catalog.sources.filter(source => !source.archived)); })
      .catch(() => { if (live) setCatalogSources([]); });
    return () => { live = false; };
  }, [bridge, loupistId, calculationSource]);

  // The chart: the history read (with reuse) or the points replays gathered, read again when the page changes.
  const revision = page?.revision;
  const priceDate = page?.currentPrice?.date;
  const priceValue = page?.currentPrice?.value;
  const recipe = page?.savedRead?.history ? JSON.stringify(page.savedRead.history) : undefined;
  const separateHistory = Boolean(recipe && recipe !== JSON.stringify(page?.savedRead?.current));
  const lookup = recipe ?? (page?.savedRead && page.currentPrice?.currency && page.asset.followedAtMs != null && page.asset.reference?.ticker ? "listing" : undefined);
  useEffect(() => {
    if (!assetId) return;
    let live = true;
    const previous = historyRequest.current;
    const request = { loupistId, assetId };
    setSeriesFailed(null);
    setShowChartWait(false);
    const timer = window.setTimeout(() => { if (live) setShowChartWait(true); }, 300);
    const stopWait = () => window.clearTimeout(timer);
    const display = (next: AssetPricePoint[]) => {
      stopWait();
      if (live) setPoints(chartPoints(next));
    };
    // A shared current/history recipe is refreshed by the page's current read.
    // A separate history refresh can finish later without holding back cached points.
    const cached = bridge.assetPriceSeries({ ...request, storedOnly: true });
    let refreshed = false;
    let refreshFailed = false;
    let storedPoints: AssetPricePoint[] | undefined;
    let refresh: Promise<AssetPricePoint[]> | undefined;
    if (online && lookup && (separateHistory || !recipe || seriesRetry > 0)) {
      if (previous?.loupistId === loupistId && previous.assetId === assetId && previous.retry === seriesRetry && previous.recipe === lookup && previous.online === online) {
        refresh = previous.pending;
      } else {
        refresh = bridge.assetPriceSeries(request);
        historyRequest.current = { ...request, retry: seriesRetry, recipe: lookup, online, pending: refresh };
      }
    }
    void cached.then(next => {
      storedPoints = next;
      if (!refreshed && (!refresh || refreshFailed || next.length >= 2)) display(next);
    }, () => {
      if (!refresh && live) { stopWait(); setPoints(null); setSeriesFailed("failed"); }
    });
    if (refresh) {
      void refresh.then(next => { refreshed = true; display(next); }, cause => {
        refreshFailed = true;
        stopWait();
        if (storedPoints) display(storedPoints);
        if (live) setSeriesFailed(commandErrorCode(cause) === "connection_unavailable" ? "connection" : "failed");
      });
    }
    return () => { live = false; stopWait(); };
  }, [bridge, loupistId, assetId, revision, priceDate, priceValue, seriesRetry, online, separateHistory, recipe, lookup]);

  useEffect(() => {
    if (target.section !== "history" || !page) return;
    historyRef.current?.scrollIntoView?.({ block: "start" });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- scrolls once per opened asset, not on every page refresh.
  }, [target.section, page?.asset.assetId]);

  const changed = useCallback(() => { setReload(value => value + 1); onChanged?.(); }, [onChanged]);

  // A note's action (Try again, Find a price) leaves when the note changes; focus moves to the
  // line's new note instead of falling to the page. Focus elsewhere ends this.
  useEffect(() => {
    if (!focusInQuote.current) return;
    const active = document.activeElement;
    if (active && active !== document.body) { if (!quoteRef.current?.contains(active)) focusInQuote.current = false; return; }
    const note = quoteRef.current?.querySelector<HTMLElement>("[data-price-note]");
    (note ?? quoteRef.current)?.focus();
  });

  const ticker = page ? assetTicker(page.asset) : null;
  const exchange = page?.asset.reference?.exchange?.trim() || null;
  const name = page ? names({ name: page.asset.name, assetId: page.asset.assetId, symbol: ticker ?? undefined, market: exchange, entityId: page.entityId }) : target.name ?? target.ticker ?? "";
  const busy = checking || Boolean(page?.priceSetupRunning);
  const loaded = Boolean(page);
  useEffect(() => { if (loaded && name) onName?.(name); }, [loaded, name, onName]);

  /** Replay a saved read or have the host find a price for the asset. */
  const checkNow = useCallback(async (manual = true) => {
    if (!page || busy || !online) return;
    const assetId = page.asset.assetId;
    const isCurrent = () => mounted.current && confirmed.current === assetId;
    if (page.asset.followedAtMs !== null) attemptedPrice.current.add(`${loupistId}:${assetId}`);
    focusInQuote.current = manual && Boolean(quoteRef.current?.contains(document.activeElement));
    setChecking(true);
    setActionError(null);
    setCheckNote(null);
    setAnnouncement(t("page.checking", { name }));
    try {
      const next = await bridge.assetPriceCheck({ loupistId, assetId });
      if (!isCurrent() || next.asset.assetId !== assetId) return;
      setPage(next);
      if (next.asset.followedAtMs === null) {
        setCheckNote("follow");
        setAnnouncement("");
        return;
      }
      // Reconcile with a setup that may have settled while the command reply was in flight.
      if (next.priceSetupRunning) setReload(value => value + 1);
      setAnnouncement(next.savedRead?.state === "ready" && next.currentPrice
        ? `${t("price.checked", { name })} ${priceAsOf(next.currentPrice.date, next.currentPrice.kind)}` : "");
    } catch (cause) {
      if (!isCurrent()) return;
      setAnnouncement("");
      setCheckNote(NO_MODEL.has(commandErrorCode(cause) ?? "") ? "noModel" : "failed");
    } finally {
      if (isCurrent()) setChecking(false);
    }
  }, [bridge, busy, loupistId, name, online, page]);

  useEffect(() => {
    if (!page || !online || busy || page.asset.followedAtMs === null || page.currentPrice) return;
    if ((page.savedRead?.state ?? "none") !== "none") return;
    if (attemptedPrice.current.has(`${loupistId}:${page.asset.assetId}`)) return;
    void checkNow(false);
  }, [busy, checkNow, loupistId, online, page]);

  // Undo names the move the user saw; a refresh in between does not stale it.
  const undo = async (moveId: string) => {
    if (!page) return;
    setActionError(null);
    try { setPage(await bridge.assetVerdictUndo({ loupistId, assetId: page.asset.assetId, moveId })); }
    catch (cause) {
      const stale = commandErrorCode(cause) === "conflict";
      setActionError(t(stale ? "error.undoStale" : "error.undo"));
      if (stale) changed();
    }
  };

  const dailyTask = page && tasks ? trackDailyFor(page.asset.assetId, tasks)[0] ?? null : null;

  const unfollow = async (targetAssetId: string, pauseTask: ScheduledTaskListItem | null) => {
    const alreadyPaused = unfollowPartialPaused;
    setConfirmUnfollow(null);
    setActionError(null);
    try {
      const outcome: import("../../contracts/assets").AssetUnfollowOutcome = bridge.assetUnfollowWithTrackDaily
        ? await bridge.assetUnfollowWithTrackDaily({
            loupistId,
            assetId: targetAssetId,
            pause: !alreadyPaused && pauseTask ? { taskId: pauseTask.id, expectedRevision: pauseTask.revision } : undefined,
          })
        : await (async (): Promise<import("../../contracts/assets").AssetUnfollowOutcome> => {
            if (!alreadyPaused && pauseTask) {
              await bridge.scheduledTaskSetStatus({ loupist_id: loupistId, task_id: pauseTask.id, expected_revision: pauseTask.revision, status: "paused" });
            }
            await bridge.assetUnfollow({ loupistId, assetId: targetAssetId });
            return { unfollowed: true, taskPaused: Boolean(!alreadyPaused && pauseTask) };
          })();
      if (outcome.unfollowed || outcome.issue === "not_followed") {
        setUnfollowPartialPaused(false);
        changed();
      } else if (outcome.issue === "task_changed" || outcome.issue === "not_track_daily") {
        setTasksRetry(value => value + 1);
        setActionError(i18n.t("briefings:following.stop.taskChanged", { name }));
      } else if (outcome.issue === "unfollow_failed" && (outcome.taskPaused || alreadyPaused)) {
        setUnfollowPartialPaused(true);
        if (outcome.taskPaused) setTasksRetry(value => value + 1);
        setActionError(i18n.t("briefings:following.stop.partialPaused", { name }));
      } else if (alreadyPaused) {
        setUnfollowPartialPaused(true);
        setActionError(i18n.t("briefings:following.stop.partialPaused", { name }));
      } else {
        setActionError(i18n.t("briefings:following.stop.failed", { name }));
      }
    } catch {
      setActionError(i18n.t(alreadyPaused ? "briefings:following.stop.partialPaused" : "briefings:following.stop.failed", { name }));
    }
  };

  const requestUnfollow = () => {
    if (!page) return;
    if (unfollowPartialPaused) {
      void unfollow(page.asset.assetId, null);
      return;
    }
    if (tasksFailed) {
      setActionError(i18n.t("briefings:following.stop.tasksFailed", { name }));
      return;
    }
    if (tasks === null) return;
    if (dailyTask) setConfirmUnfollow({ assetId: page.asset.assetId, task: dailyTask });
    else void unfollow(page.asset.assetId, null);
  };

  const follow = async () => {
    if (!page) return;
    setActionError(null);
    try { await bridge.assetFollow({ loupistId, assetId: page.asset.assetId }); changed(); }
    catch { setActionError(t("error.follow", { name })); }
  };

  const unlink = async () => {
    if (!page) return;
    setActionError(null);
    try { setPage(await bridge.assetEntitySet({ loupistId, assetId: page.asset.assetId, entityId: null })); onChanged?.(); }
    catch { setActionError(t("error.unlink")); }
  };

  const openEvidence = useCallback((evidence: AssetEvidence) => {
    if (evidence.calculation) { setCalculationSource(evidence); return; }
    if (evidence.url) { void openBrowser(evidence.url); return; }
    if (evidence.worldId) { onOpenMap(page?.entityId ?? undefined); return; }
    if (evidence.recordId) { onOpenSource(evidence.recordId); return; }
    setCalculationSource(evidence);
  }, [openBrowser, onOpenMap, onOpenSource, page?.entityId]);

  const savedSourceRecordIdFor = useCallback((
    dataset: { dataset_id: string; revision: number; digest: string } | null | undefined,
    extra?: { evidenceId?: string; contentSha256?: string },
  ): string | null => {
    if (!catalogSources || !dataset) return null;
    const match = catalogSources.find(record =>
      record.recordId === dataset.dataset_id
      || record.revisionDigest === dataset.digest
      || (extra?.contentSha256 && record.revisionDigest === extra.contentSha256)
      || record.objects.some(obj => obj.id === dataset.dataset_id || (extra?.evidenceId && obj.id === extra.evidenceId)),
    );
    return match?.recordId ?? null;
  }, [catalogSources]);

  // The source is the provider's page or the retained price receipt.
  const price = page?.currentPrice ?? null;
  const priceTool = page?.savedRead?.current.tool;
  const priceEvidence = useMemo((): AssetEvidence[] => price ? [{
    tool: priceTool ?? "price", provider: price.provider, title: providerName(price.provider) ?? price.provider, url: price.sourceUrl ?? undefined, dataset: price.dataset, date: price.date,
  }] : [], [price, priceTool]);

  // A question names the listing it is about; an asset without a ticker is its name alone.
  const questionSubject = ticker ? `${name} (${exchange ? `${ticker}, ${exchange}` : ticker})` : name;
  const ask = (text: string) => onAsk(`${questionSubject} ${text}`.trimEnd() + (text ? "" : " "));
  const submitQuestion = (event: FormEvent) => { event.preventDefault(); ask(question.trim()); };
  const focusAsk = () => { askInputRef.current?.scrollIntoView?.({ block: "center" }); askInputRef.current?.focus(); };

  const { exchange: exchangeLabel, country } = listingExchange(page?.asset.reference, i18n.language);
  const meta = page ? [ticker ? <span key="ticker" className="gg-num">{ticker}</span> : null, exchangeLabel ? <span key="exchange">{exchangeLabel}</span> : null].filter(Boolean) : [];
  const header = <header className="asset-page-header">
    <Button type="button" variant="ghost" size="sm" className="asset-back" onClick={onBack}><ArrowLeftIcon aria-hidden="true" />{i18n.t("knowledge:memoryPage.back")}</Button>
    <div className="asset-hero">
      <AssetTile name={name} symbol={ticker ?? target.ticker} size="lg" />
      <div className="asset-page-title">
        {/* Two lines at most; the pointer shows a longer name whole. */}
        <h1 id={titleId} title={name}>{name}</h1>
        {page ? <div className="asset-page-meta-row">
          <p className="asset-page-meta">
            {/* The reference fields as the host stored them; an asset known by name alone starts at its follow state. */}
            {meta.map((item, index) => <Fragment key={index}>{index ? <span aria-hidden="true">·</span> : null}{item}</Fragment>)}
            {meta.length ? <span aria-hidden="true">·</span> : null}
            {page.asset.followedAtMs === null
              ? <Button type="button" variant="ghost" size="sm" className="asset-meta-action" onClick={() => void follow()}>{t("page.follow")}</Button>
              : <span>{t("page.watching")}</span>}
          </p>
          {page.asset.followedAtMs !== null ? <>
            <span aria-hidden="true">·</span>
            <Button type="button" variant="ghost" size="sm" className="asset-meta-action" aria-label={i18n.t("briefings:following.stop.label", { name })} disabled={tasks === null && !tasksFailed && !unfollowPartialPaused}
              onClick={requestUnfollow}>{i18n.t("briefings:following.stop.action")}</Button>
          </> : null}
        </div> : null}
      </div>
      <div className="asset-page-actions">
        <Button type="button" className="asset-ask" onClick={focusAsk} disabled={!page}>{t("assetPage.ask.button", { loupist: loupist.name })}</Button>
      </div>
    </div>
  </header>;

  if (failure === "unknown" || failure === "ambiguous") return <section className="asset-page" aria-labelledby={titleId}>
    {header}
    <section className="asset-card asset-unresolved" role="status">
      <p>{t(failure === "unknown" ? "saved.unknown" : "saved.ambiguous", { ticker: target.ticker ?? "" })}</p>
      <div><Button type="button" variant="ghost" size="sm" onClick={onBack}>{t("saved.back")}</Button></div>
    </section>
  </section>;

  if (failure === "load") return <section className="asset-page" aria-labelledby={titleId}>
    {header}
    <div className="asset-page-error" role="alert"><p>{t("error.load")}</p><Button type="button" variant="outline" size="sm" onClick={() => setReload(value => value + 1)}>{t("error.retry")}</Button></div>
  </section>;

  if (!page) return <section className="asset-page" aria-labelledby={titleId} aria-busy="true">
    {header}
    <div className="asset-page-body">
      <div className="asset-page-main">
        <div className="asset-card asset-skeleton-card"><span /><span /><span /></div>
      </div>
    </div>
  </section>;

  const history = allHistory ? page.history : page.history.slice(0, HISTORY_ROWS);
  const firstReason = [...page.reasons].sort((a, b) => a.createdAtMs - b.createdAtMs)[0];
  const wroteRow = firstReason && (allHistory || page.history.length < HISTORY_ROWS);
  const hasHistory = Boolean(history.length || wroteRow);
  const read = page.read;
  const latest = read ? readSentence(read).move : undefined;
  // One number per source, in reading order: the price, then the thesis and its history.
  const numbers = citationNumbers([
    priceEvidence,
    latest?.evidence ?? [],
    ...page.reasons.map(reason => reason.lastMove?.evidence ?? []),
    ...page.lines.map(line => line.last?.evidence ?? []),
    ...history.map(move => move.evidence),
  ]);

  const state = page.savedRead?.state ?? "none";
  const connection = page.savedRead ? connectionLabel(page.savedRead.current.server ?? page.savedRead.current.tool) : "";
  const currency = price?.currency?.trim() || undefined;
  // Check now under its own name in the line: "Try again" after a failure, "Find a price" without one.
  const retry = <Button type="button" variant="link" size="sm" disabled={!online} aria-disabled={busy || undefined} aria-busy={busy || undefined} onClick={() => void checkNow()}>{t(state === "failed" || checkNote === "failed" ? "error.retry" : "price.find")}</Button>;
  const reconnect = <Button type="button" variant="link" size="sm" onClick={onOpenConnections}>{t("price.openConnections")}</Button>;
  // Why the shown price is not current, or why there is none: one line, with what to do about it.
  const priceNote = page.asset.followedAtMs === null && (!price || checkNote === "follow") ? <p className="asset-quote-note" tabIndex={-1} data-price-note="follow" role="status">{t("price.followRequired")}</p>
    // Setup already owns the active lookup.
    : page.priceSetupRunning ? <p className="asset-quote-note" tabIndex={-1} data-price-note="setup" role="status">{t("price.setupStarted", { loupist: loupist.name, name })}</p>
      : checking && !price ? <p className="asset-quote-note" tabIndex={-1} data-price-note="checking">{t("page.checking", { name })}</p>
      : checkNote === "noModel" ? <p className="asset-quote-note" tabIndex={-1} data-price-note="no-model" role="alert">{t("price.noModel", { loupist: loupist.name })}</p>
        : checkNote === "failed" ? <p className="asset-quote-note" tabIndex={-1} data-price-note="check-failed" role="alert">{t("error.checkNow", { name })} {retry}</p>
          : state === "needs_connection" ? <p className="asset-quote-note" tabIndex={-1} data-price-note="needs-connection">{t(price ? "price.needsConnectionKept" : "price.needsConnection", { connection })} {reconnect}</p>
            : state === "failed" ? <p className="asset-quote-note" tabIndex={-1} data-price-note="failed">{t(price ? "price.failedKept" : "price.failed", { connection, loupist: loupist.name })} {retry}</p>
              : !price ? <p className="asset-quote-note" tabIndex={-1} data-price-note="none">{t("price.none", { loupist: loupist.name })} {retry}</p> : null;
  const quoteChange = price && points ? priceChange(price, points, exchange) : null;
  const priceLine = <div ref={quoteRef} className="asset-quote" data-price-read={state} tabIndex={-1}>
    {price ? <>
      <PriceText value={price.value} currency={currency} digits="auto" size="figure" />
      {quoteChange ? <ChangePill percent={quoteChange.percent} change={quoteChange.delta} currency={currency} size="md"
        title={i18n.t("briefings:following.changeVersus", { date: statedDate(quoteChange.date) })} /> : points ? <small className="asset-quote-meta">{t("price.changeUnavailable")}</small> : null}
      <small className="asset-quote-meta" data-price-date={price.date}>
        {/* Neither the result nor the listing states a currency: say so rather than leave a bare number. */}
        {currency ? null : <><span data-price-currency="unknown">{t("price.currencyUnknown")}</span>{" · "}</>}
        {priceAsOf(price.date, price.kind)}{providerName(price.provider) ? ` · ${providerName(price.provider)}` : ""}
        {" "}<SourceChips evidence={priceEvidence} numbers={numbers} onOpen={evidence => {
          if (evidence.url) void openBrowser(evidence.url);
          else setPriceSource(price);
        }} /></small>
      {/* The display currency, from the stored price's own currency; none when the result stated none. */}
      <ConvertedAmount value={price.value} currency={currency} />
    </> : null}
    {priceNote}
  </div>;

  const ranges = points ? offeredRanges(points) : [];
  const range = chartRange && ranges.includes(chartRange) ? chartRange : ranges.at(-1);
  const historyPending = points === null && !seriesFailed;
  const visibleChartPoints = points && range ? rangePoints(points, range) : [];
  const hideChartPrice = Boolean(
    price
    && visibleChartPoints.length > 0
    && formatPrice(price.value, currency, { digits: "auto" }) === formatPrice(visibleChartPoints.at(-1)!.value, currency, { digits: "auto" }),
  );
  const singlePoint = points && points.length === 1 ? points[0] : null;
  const historyError = seriesFailed ? <div className="asset-page-error" role="alert"><p>{t(seriesFailed === "connection" ? "assetPage.chart.connection" : "assetPage.chart.failed")}</p>
    {seriesFailed === "connection" ? reconnect : <Button type="button" variant="outline" size="sm" disabled={!online} onClick={() => { chartRegion.current?.focus(); setSeriesRetry(value => value + 1); }}>{t("assetPage.chart.retry")}</Button>}</div> : null;
  const chart = points && range && ranges.length
    ? <div className="asset-card asset-chart-card"><PriceChart points={visibleChartPoints} currency={currency} range={range} ranges={ranges} onRange={setChartRange} name={name} hidePrice={hideChartPrice} />{historyError}</div>
    : historyError ? historyError
      : historyPending && (showChartWait || (busy && !price)) ? <div className="asset-card asset-chart-skeleton" role="status"><p>{t("assetPage.chart.loading")}</p></div>
      : points && points.length < 2 ? <section className={`asset-card asset-chart-card ${singlePoint ? "asset-chart-placeholder" : "asset-chart-empty"}`} aria-label={t("assetPage.chart.label")} data-chart-state={singlePoint ? "single" : "empty"}>
          <h2 className="asset-card-title">{t("assetPage.chart.label")}</h2>
          <p className="asset-chart-placeholder-body">{t(singlePoint ? "assetPage.chart.single" : "assetPage.chart.empty")}</p>
        </section>
      : null;

  const hasWorldChanges = Boolean(page.entityId && (page.sinceRead?.changes.length || page.sinceRead?.lens.length));
  const hasFigures = figuresState === "populated" || figuresState === "error";
  const hasReportChanges = reportState === "populated" || reportState === "error";
  const hasResearch = hasWorldChanges || hasFigures || hasReportChanges;
  const researchSettled = figuresState !== "loading" && reportState !== "loading";
  const worldBuilding = mapProcessing?.kind === "building" || (page.sinceRead?.pending ?? 0) > 0;
  const showLearningStatus = worldBuilding && !hasResearch;
  const showLearningEmpty = !worldBuilding && !hasResearch && researchSettled;
  const showMainPlaceholder = !chart && !hasHistory && !page.entityId && !hasResearch && !researchSettled && !showLearningStatus;
  const learningCard = showLearningStatus ? <section className="asset-card asset-learning-status" role="status" aria-labelledby={`${titleId}-learning`}>
      <div className="asset-learning-head">
        <Spinner />
        <h2 id={`${titleId}-learning`} className="asset-card-title">{t("assetPage.learning.buildingTitle", { loupist: loupist.name })}</h2>
      </div>
      <p className="asset-learning-body">{t("assetPage.learning.buildingBody", { name })}</p>
      <div className="asset-learning-actions">
        <Button type="button" variant="ghost" size="sm" onClick={() => onOpenMap(page.entityId ?? undefined)}>{t("assetPage.learning.openWorld")}</Button>
      </div>
    </section>
    : showLearningEmpty ? <section className="asset-card asset-learning-empty" aria-labelledby={`${titleId}-learning`}>
      <h2 id={`${titleId}-learning`} className="asset-card-title">{t("assetPage.learning.emptyTitle", { name })}</h2>
      <p className="asset-learning-body">{t("assetPage.learning.emptyBody", { loupist: loupist.name, name })}</p>
      <div className="asset-learning-actions">
        <Button type="button" size="sm" onClick={() => onAsk(t("assetPage.learning.researchPrompt", { subject: questionSubject }))}>
          {t("assetPage.learning.askResearch", { loupist: loupist.name })}
        </Button>
        {page.asset.followedAtMs !== null ? <Button type="button" variant="outline" size="sm" onClick={() => onAsk(i18n.t("briefings:schedule.assetBot.starterLearnPrompt", { subject: questionSubject }))}>
          {t("assetPage.learning.startLearning")}
        </Button> : null}
      </div>
    </section>
    : null;

  // The ask box: a question about this asset goes into Bot's message box; nothing is sent from here.
  const suggestions = [t("assetPage.ask.recent"), page.read ? t("assetPage.ask.checkRead") : undefined].filter((item): item is string => Boolean(item));
  const askBox = <section className="asset-card asset-ask-box" aria-labelledby={`${titleId}-ask`}>
    <h2 id={`${titleId}-ask`} className="asset-card-title">{t("assetPage.ask.title", { loupist: loupist.name })}</h2>
    <form className="asset-ask-field" onSubmit={submitQuestion}>
      {/* A long name would push the words that say what the field is for out of view (in Korean they come last). */}
      <input ref={askInputRef} value={question} onChange={event => setQuestion(event.target.value)} placeholder={name.length > PLACEHOLDER_NAME ? t("assetPage.ask.placeholderAny") : t("assetPage.ask.placeholder", { name })} aria-label={t("assetPage.ask.placeholder", { name })} maxLength={2000} />
      <button type="submit" aria-label={t("assetPage.ask.send")} title={t("assetPage.ask.send")}><ArrowUpIcon aria-hidden="true" /></button>
    </form>
    <ul className="asset-ask-chips" aria-label={t("assetPage.ask.suggestions")}>
      {suggestions.map(text => <li key={text}><button type="button" onClick={() => ask(text)}>{text}</button></li>)}
      {!page.read ? <li><button type="button" onClick={() => onAsk(t("assetPage.ask.learnDriversPrompt", { subject: questionSubject }))}>{t("assetPage.ask.learnDrivers")}</button></li> : null}
    </ul>
    <p className="asset-ask-note">{t("assetPage.ask.note")}</p>
  </section>;

  const mapRow = page.map && page.entityId ? <section className="asset-card asset-lines-card">
    <div className="asset-line-row">
      <NetworkIcon aria-hidden="true" />
      <span>{mapLine(page.map)}</span>
      <div className="asset-line-actions">
        <Button type="button" variant="ghost" size="sm" onClick={() => onOpenMap(page.entityId ?? undefined)}>{t("assetPage.open")}</Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => void unlink()}>{t("assetPage.map.unlink")}</Button>
      </div>
    </div>
  </section> : null;

  return <section className="asset-page" aria-label={t("page.label", { name })}>
    {header}
    <UnfollowDailyDialog name={name} open={confirmUnfollow !== null} onCancel={() => setConfirmUnfollow(null)} onConfirm={pause => {
      const snapshot = confirmUnfollow;
      if (snapshot) void unfollow(snapshot.assetId, pause ? snapshot.task : null);
    }} />
    <Dialog open={calculationSource !== null} onOpenChange={open => { if (!open) setCalculationSource(null); }}>
      {calculationSource ? <DialogContent data-testid="asset-calculation-dialog">
        <DialogHeader>
          <DialogTitle>{calculationSource.title}</DialogTitle>
          <DialogDescription>
            {[
              calculationSource.calculation?.operation ?? (calculationSource.provider ? providerName(calculationSource.provider) ?? calculationSource.provider : null),
              calculationSource.date ? shortDay(calculationSource.date) : null,
            ].filter(Boolean).join(" · ")}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {calculationSource.calculation ? <dl className="evidence-receipt">
            {calculationSource.calculation.formulas.length ? <>
              <dt>{t("calculation.formula")}</dt>
              <dd>
                <ul className="asset-calc-list">
                  {calculationSource.calculation.formulas.map((formula, index) => <li key={index}><code>{formula}</code></li>)}
                </ul>
              </dd>
            </> : null}
            <dt>{t("calculation.inputs")}</dt>
            <dd>
              <pre className="asset-calc-inputs gg-num">{JSON.stringify(calculationSource.calculation.inputs, null, 2)}</pre>
            </dd>
            {calculationSource.calculation.upstream.length ? <>
              <dt>{t("calculation.upstream")}</dt>
              <dd>
                <ul className="asset-calc-list">
                  {calculationSource.calculation.upstream.map(source => {
                    const savedRecordId = savedSourceRecordIdFor(source.dataset, { evidenceId: source.evidenceId, contentSha256: source.contentSha256 });
                    return <li key={`${source.evidenceId}:${source.contentSha256}`}>
                      <span>{source.title}</span>
                      {source.provider ? <span className="asset-meta"> · {providerName(source.provider) ?? source.provider}</span> : null}
                      {source.dataset ? <div className="asset-meta gg-num">
                        <code>{source.dataset.dataset_id}</code> · {i18n.t("chat:workspaceEvidence.datasetVersion", { version: source.dataset.revision })}
                      </div> : null}
                      {savedRecordId ? <div><Button type="button" variant="link" size="sm" onClick={() => { setCalculationSource(null); onOpenSource(savedRecordId); }}>{t("calculation.openSavedSource")}</Button></div> : null}
                      {source.url ? <div><Button type="button" variant="link" size="sm" onClick={() => void openBrowser(source.url!)}>{t("calculation.openSource")}</Button></div> : null}
                      {!savedRecordId && !source.url && source.dataset && catalogSources !== null ? <div className="asset-meta" data-calculation-unavailable>{t("calculation.datasetUnavailable")}</div> : null}
                    </li>;
                  })}
                </ul>
              </dd>
            </> : null}
          </dl> : (() => {
            const savedRecordId = savedSourceRecordIdFor(calculationSource.dataset);
            return <>
              {calculationSource.dataset ? <p className="asset-meta gg-num">
                <code>{calculationSource.dataset.dataset_id}</code> · {i18n.t("chat:workspaceEvidence.datasetVersion", { version: calculationSource.dataset.revision })}
              </p> : null}
              {savedRecordId
                ? <Button type="button" variant="link" size="sm" onClick={() => { setCalculationSource(null); onOpenSource(savedRecordId); }}>{t("calculation.openSavedSource")}</Button>
                : <p className="asset-meta" data-calculation-unavailable>{t("calculation.unavailable")}</p>}
            </>;
          })()}
        </DialogBody>
      </DialogContent> : null}
    </Dialog>
    <Dialog open={priceSource !== null} onOpenChange={open => { if (!open) setPriceSource(null); }}>
      {priceSource ? <DialogContent>
        <DialogHeader>
          <DialogTitle>{providerName(priceSource.provider) ?? priceSource.provider}</DialogTitle>
          <DialogDescription>{priceAsOf(priceSource.date, priceSource.kind)}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <p><PriceText value={priceSource.value} currency={priceSource.currency ?? undefined} digits="auto" />
            {priceSource.currency ? null : <> <span className="asset-quote-meta" data-price-currency="unknown">{t("price.currencyUnknown")}</span></>}</p>
          <dl className="evidence-receipt">
            {priceSource.currencySource === "listing" && priceSource.currency ? <>
              <dt>{t("price.currency")}</dt>
              <dd data-price-currency="listing">{t("price.currencyFromListing", { currency: priceSource.currency, exchange: exchangeLabel ?? page.asset.reference?.exchange ?? "" })}</dd>
            </> : null}
            {storedPriceWasRounded(priceSource.value, priceSource.currency) ? <>
              <dt>{t("price.storedValue")}</dt><dd className="gg-num">{String(priceSource.value)}</dd>
            </> : null}
            <dt>{i18n.t("chat:workspaceEvidence.dataset")}</dt>
            <dd>{[ticker ? `${name} (${ticker})` : name, country, providerName(priceSource.provider), page.savedRead && readNoun(page.savedRead.current.tool), shortDay(priceSource.date.slice(0, 10))].filter(Boolean).join(" · ")}</dd>
          </dl>
          <details className="asset-meta">
            <summary>{i18n.t("chat:chatActivityDetailView.details")}</summary>
            <code>{priceSource.dataset.dataset_id}</code> · {i18n.t("chat:workspaceEvidence.datasetVersion", { version: priceSource.dataset.revision })}
          </details>
        </DialogBody>
      </DialogContent> : null}
    </Dialog>
    {priceLine}
    {failedUrl ? <div className="external-link-toast"><ExternalLinkError url={failedUrl} /></div> : null}
    {!online ? <p className="asset-page-offline">{t("offline")}</p> : null}
    {actionError ? <p className="inline-error asset-action-error" role="alert">
      {actionError}
      {tasksFailed ? <>{" "}<Button type="button" variant="link" size="sm" onClick={() => { setActionError(null); setTasksRetry(value => value + 1); }}>{t("error.retry")}</Button></>
        : unfollowPartialPaused ? <>{" "}<Button type="button" variant="link" size="sm" onClick={() => void unfollow(page.asset.assetId, null)}>{t("error.retry")}</Button></> : null}
    </p> : null}
    <p className="sr-only" aria-live="polite">{announcement}</p>
    <div className="asset-page-body">
      <div className="asset-page-main">
        <div ref={chartRegion} data-price-chart-region="" tabIndex={-1} role="group" aria-label={t("assetPage.chart.label")} hidden={!chart && !historyPending}>{chart}</div>
        {learningCard}
        {showMainPlaceholder ? <div className="asset-card asset-skeleton-card" aria-busy="true"><span /><span /><span /></div> : null}
        {/* No moves and no watchpoints yet: nothing to show, so no section. */}
        {hasHistory ? <section className="asset-card asset-history" ref={historyRef} aria-labelledby={`${titleId}-history`}>
          <h2 id={`${titleId}-history`} className="asset-card-title">{t("history.title")}</h2>
          <ol>
            {history.map(move => <li key={move.moveId}>
              <span className="asset-change-day gg-num">{shortDay(move.factDate)}</span>
              <p>{moveSentence(move)} <SourceChips evidence={move.evidence} numbers={numbers} onOpen={openEvidence} /></p>
            </li>)}
            {wroteRow ? <li>
              <span className="asset-change-day gg-num">{formatDate(firstReason.createdAtMs, { year: undefined, month: "short", day: "numeric" })}</span>
              <p>{t("history.wrote")}</p>
            </li> : null}
          </ol>
          {page.history.length > HISTORY_ROWS && !allHistory ? <Button type="button" variant="ghost" size="sm" onClick={() => setAllHistory(true)}>{t("page.showAll")}</Button> : null}
        </section> : null}
        <AssetFigures bridge={bridge} loupistId={loupistId} assetId={page.asset.assetId} entityId={page.entityId ?? undefined} onOpenSource={onOpenSource} onOpenMap={onOpenMap} onStateChange={setFiguresState} refreshKey={worldRefresh} />
        <SinceThisRead bridge={bridge} loupistId={loupistId} page={page} name={name} onOpenSource={onOpenSource} refreshKey={worldRefresh} />
        <ReportChanges bridge={bridge} loupistId={loupistId} assetId={page.asset.assetId} onOpenSource={onOpenSource} onStateChange={setReportState} refreshKey={worldRefresh} />
      </div>

      <aside className="asset-page-side">
        {askBox}
        <AssetThesis bridge={bridge} loupistId={loupistId} loupistName={loupist.name} page={page} threads={threads} numbers={numbers}
          onChanged={changed} onUndo={moveId => void undo(moveId)} onOpenEvidence={openEvidence} onOpenChat={onOpenChat} />
        <AssetBotCard key={page.asset.assetId} bridge={bridge} loupistId={loupistId} assetId={page.asset.assetId} hasLines={page.lines.length > 0} name={name} followed={page.asset.followedAtMs !== null} />
        {mapRow}
      </aside>
    </div>
    <p className="asset-page-notice">{i18n.t("knowledge:map.disclosure")}</p>
  </section>;
}
