import { AssetBotCard } from "./AssetBotCard";
import i18n, { useTranslation } from "@/i18n";
import { formatDate, formatNumber, storedPriceWasRounded } from "@/i18n/format";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftIcon, StarIcon, NetworkIcon } from "lucide-react";
import type { KnowledgeLocation, ChatThread, LoupistBridge, LoupistSummary, ScheduledTaskListItem } from "../../types";
import { assetTicker, type AssetEvidence, type AssetMapCounts, type AssetOpenRequest, type AssetPage as AssetPageData, type AssetPageTarget, type AssetPricePoint } from "../../contracts/assets";
import { AssetTile } from "../market/AssetTile";
import { ChangePill } from "../market/ChangePill";
import { PriceText } from "../market/PriceText";
import { ConvertedAmount } from "../market/ConvertedAmount";
import { readNoun } from "../../chat/progressLabels";
import { priceAsOf, statedDate } from "../market/priceAsOf";
import { priceChange } from "../market/pricePoints";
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
import { questionSubject, trackDailyFor } from "../briefings/assetListing";
import { UnfollowDailyDialog } from "../briefings/FollowingPage";
import type { WorldProcessing } from "../../knowledge/mapProcessing";

const t = i18n.getFixedT(null, "assets");
const HISTORY_ROWS = 10;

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
  onOpenSource: (recordId: string, passage?: KnowledgeLocation) => void;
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

export function AssetPage(props: Props) {
  const { loupist, target } = props;
  const key = JSON.stringify([loupist.id, target.assetId ?? null, target.ticker ?? null]);
  return <AssetPageContent key={key} {...props} />;
}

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
  const priceOpener = useRef<HTMLElement | null>(null);
  const [priceReceiptOpen, setPriceReceiptOpen] = useState(false);
  const [calculationSource, setCalculationSource] = useState<AssetEvidence | null>(null);
  const [checking, setChecking] = useState(false);
  const mounted = useRef(false);
  const attemptedPrice = useRef(new Set<string>());
  const [retryFailed, setRetryFailed] = useState(false);
  /** Undo, Follow or unlinking failed; cleared by the next action. */
  const [actionError, setActionError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [allHistory, setAllHistory] = useState(false);
  const [figuresState, setFiguresState] = useState<"loading" | "empty" | "populated" | "error">("loading");
  const [reportState, setReportState] = useState<"loading" | "empty" | "populated" | "error">("loading");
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

  const revision = page?.revision;
  const priceDate = page?.currentPrice?.date;
  const priceValue = page?.currentPrice?.value;
  useEffect(() => {
    if (!assetId) return;
    let live = true;
    void bridge.assetPriceSeries({ loupistId, assetId, storedOnly: true }).then(
      stored => { if (live) setPoints(stored); },
      () => { if (live) setPoints(null); },
    );
    return () => { live = false; };
  }, [bridge, loupistId, assetId, revision, priceDate, priceValue]);

  useEffect(() => {
    if (target.section !== "history" || !page) return;
    historyRef.current?.scrollIntoView?.({ block: "start" });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- scrolls once per opened asset, not on every page refresh.
  }, [target.section, page?.asset.assetId]);

  const changed = useCallback(() => { setReload(value => value + 1); onChanged?.(); }, [onChanged]);

  const ticker = page ? assetTicker(page.asset) : null;
  const exchange = page?.asset.reference?.exchange?.trim() || null;
  const name = page ? names({ name: page.asset.name, assetId: page.asset.assetId, symbol: ticker ?? undefined, market: exchange, entityId: page.entityId }) : target.name ?? target.ticker ?? "";
  const busy = checking || Boolean(page?.priceSetupRunning);
  const loaded = Boolean(page);
  useEffect(() => { if (loaded && name) onName?.(name); }, [loaded, name, onName]);

  /** Replay a saved read or have the host find a price for the asset. */
  const checkNow = useCallback(async () => {
    if (!page || busy || !online) return;
    const assetId = page.asset.assetId;
    const isCurrent = () => mounted.current && confirmed.current === assetId;
    if (page.asset.followedAtMs !== null) attemptedPrice.current.add(`${loupistId}:${assetId}`);
    setChecking(true);
    setActionError(null);
    setRetryFailed(false);
    setAnnouncement(t("page.checking", { name }));
    try {
      const next = await bridge.assetPriceCheck({ loupistId, assetId });
      if (!isCurrent() || next.asset.assetId !== assetId) return;
      setPage(next);
      if (next.asset.followedAtMs === null) {
        setAnnouncement("");
        return;
      }
      // Reconcile with a setup that may have settled while the command reply was in flight.
      if (next.priceSetupRunning) setReload(value => value + 1);
      setAnnouncement(next.savedRead?.state === "ready" && next.currentPrice
        ? `${t("price.checked", { name })} ${priceAsOf(next.currentPrice.date, next.currentPrice.kind)}` : "");
    } catch {
      if (!isCurrent()) return;
      setAnnouncement("");
      setRetryFailed(true);
    } finally {
      if (isCurrent()) setChecking(false);
    }
  }, [bridge, busy, loupistId, name, online, page]);

  useEffect(() => {
    if (!page || !online || busy || page.asset.followedAtMs === null || page.currentPrice) return;
    if ((page.savedRead?.state ?? "none") !== "none") return;
    if (attemptedPrice.current.has(`${loupistId}:${page.asset.assetId}`)) return;
    void checkNow();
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
  const [followPending, setFollowPending] = useState(false);

  const unfollow = async (targetAssetId: string, pauseTask: ScheduledTaskListItem | null) => {
    if (followPending) return;
    const alreadyPaused = unfollowPartialPaused;
    setFollowPending(true);
    setAnnouncement("");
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
        setAnnouncement(t("page.unfollowed", { name }));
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
    } finally {
      setFollowPending(false);
    }
  };

  const requestUnfollow = () => {
    if (!page || followPending) return;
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
    if (!page || followPending) return;
    setFollowPending(true);
    setActionError(null);
    try { await bridge.assetFollow({ loupistId, assetId: page.asset.assetId }); changed(); }
    catch { setActionError(t("error.follow", { name })); }
    finally { setFollowPending(false); }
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
  const priceSource = priceReceiptOpen ? price : null;
  const priceTool = page?.savedRead?.current.tool;
  const priceEvidence = useMemo((): AssetEvidence[] => price ? [{
    tool: priceTool ?? "price", provider: price.provider, title: providerName(price.provider) ?? price.provider, url: price.sourceUrl ?? undefined, dataset: price.dataset, date: price.date,
  }] : [], [price, priceTool]);

  const subject = questionSubject(name, ticker, exchange);
  const { exchange: exchangeLabel, country } = listingExchange(page?.asset.reference, i18n.language);
  const meta = [...new Set([ticker, exchangeLabel, country].filter(Boolean))].join(" · ");
  const followed = page?.asset.followedAtMs != null;
  const header = <header className="asset-page-header">
    <Button type="button" variant="ghost" size="sm" className="asset-back" aria-label={target.origin === "following" ? t("page.backLabel") : undefined} onClick={onBack}><ArrowLeftIcon aria-hidden="true" />{target.origin === "following" ? t("page.backToFollowing") : i18n.t("knowledge:memoryPage.back")}</Button>
    <div className="asset-hero">
      <AssetTile name={name} symbol={ticker ?? target.ticker} size="lg" />
      <div className="asset-page-title">
        {/* Two lines at most; the pointer shows a longer name whole. */}
        <h1 id={titleId} title={name}>{name}</h1>
        {meta ? <p className="asset-page-meta">{meta}</p> : null}
      </div>
      <div className="asset-page-actions">
        {page ? <Button type="button" variant="outline" aria-pressed={followed} disabled={followPending}
          aria-disabled={followed && tasks === null && !tasksFailed && !unfollowPartialPaused || undefined}
          onClick={followed ? requestUnfollow : () => void follow()}>
          <StarIcon aria-hidden="true" fill={followed ? "currentColor" : "none"} />{t(followed ? "page.followToggle.on" : "page.followToggle.off")}
        </Button> : null}
        <Button type="button" onClick={() => onAsk(subject + " ")} disabled={!page}>{t("assetPage.ask.button", { loupist: loupist.name })}</Button>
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
  const currency = price?.currencySource === "none" ? undefined : price?.currency?.trim() || undefined;
  const stale = state === "failed" || state === "needs_connection";
  const quoteChange = price && points ? priceChange(price, points, exchange) : null;
  const priceLine = price ? <div className="asset-quote" data-price-read={state}>
    <PriceText value={price.value} currency={currency} digits="auto" size="title" />
    {currency ? null : <small className="asset-quote-meta" data-price-currency="unknown">{t("price.currencyUnknown")}</small>}
    {quoteChange ? <>
      <ChangePill percent={quoteChange.percent} change={quoteChange.delta} currency={currency} />
      <small className="asset-quote-meta">{t("price.versusPrevious")}</small>
    </> : null}
    <small className="asset-quote-meta" data-price-date={price.date}>
      {priceAsOf(price.date, price.kind)}{providerName(price.provider) && " · "}{providerName(price.provider)}
      {stale && <> · {t("price.stale")}</>}{" "}
      <SourceChips evidence={priceEvidence} numbers={numbers} onOpen={() => {
        priceOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setPriceReceiptOpen(true);
      }} />
    </small>
    <ConvertedAmount value={price.value} currency={currency} />
  </div> : busy ? <p className="asset-quote-meta" role="status">{t("price.setupQuiet", { loupist: loupist.name })}</p> : null;

  const hasWorldChanges = Boolean(page.entityId && (page.sinceRead?.changes.length || page.sinceRead?.lens.length));
  const hasFigures = figuresState === "populated" || figuresState === "error";
  const hasReportChanges = reportState === "populated" || reportState === "error";
  const hasResearch = hasWorldChanges || hasFigures || hasReportChanges;
  const researchSettled = figuresState !== "loading" && reportState !== "loading";
  const worldBuilding = mapProcessing?.kind === "building" || (page.sinceRead?.pending ?? 0) > 0;
  const showLearningStatus = worldBuilding && !hasResearch;
  const showLearningEmpty = !worldBuilding && !hasResearch && researchSettled;
  const showMainPlaceholder = !hasHistory && !page.entityId && !hasResearch && !researchSettled && !showLearningStatus;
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
        <Button type="button" size="sm" onClick={() => onAsk(t("assetPage.learning.researchPrompt", { subject }))}>
          {t("assetPage.learning.askResearch", { loupist: loupist.name })}
        </Button>
      </div>
    </section>
    : null;

  const mapRow = page.map && page.entityId ? <section className="asset-card asset-lines-card">
    <div className="asset-line-row">
      <Button type="button" variant="ghost" size="sm" onClick={() => onOpenMap(page.entityId ?? undefined)}>
        <NetworkIcon aria-hidden="true" /><span title={mapLine(page.map)}>{mapLine(page.map)}</span>
      </Button>
      <Button type="button" variant="ghost" size="sm" onClick={() => void unlink()}>{t("assetPage.map.unlink")}</Button>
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
    <Dialog open={priceSource !== null} onOpenChange={open => { if (!open) setPriceReceiptOpen(false); }}>
      {priceSource ? <DialogContent onCloseAutoFocus={event => {
        if (priceOpener.current?.isConnected) { event.preventDefault(); priceOpener.current.focus(); }
      }}>
        <DialogHeader>
          <DialogTitle>{providerName(priceSource.provider) ?? priceSource.provider}</DialogTitle>
          <DialogDescription>{priceAsOf(priceSource.date, priceSource.kind)}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <p><PriceText value={priceSource.value} currency={priceSource.currency ?? undefined} digits="auto" />
            {priceSource.currency ? null : <> <span className="asset-quote-meta" data-price-currency="unknown">{t("price.currencyUnknown")}</span></>}</p>
          <dl className="evidence-receipt">
            {points && !quoteChange ? <><dt>{t("price.versusPrevious")}</dt><dd>{t("price.noPreviousReceipt")}</dd></> : null}
            {stale ? <><dt>{t("price.stale")}</dt><dd>
              {t(state === "needs_connection" ? "price.needsConnectionKept" : "price.failedKept", { connection, loupist: loupist.name })}{" "}
              {state === "needs_connection" ? <Button variant="link" size="sm" onClick={onOpenConnections}>{t("price.openConnections")}</Button>
                : <Button variant="link" size="sm" disabled={busy || !online} onClick={() => void checkNow()}>{t("error.retry")}</Button>}
              {retryFailed ? <span role="alert">{t("error.checkNow", { name })}</span> : null}
            </dd></> : null}
            {priceSource.sourceUrl ? <><dt>{t("calculation.upstream")}</dt><dd>
              <Button variant="link" size="sm" onClick={() => void openBrowser(priceSource.sourceUrl!)}>{t("calculation.openSource")}</Button>
            </dd></> : null}
            {priceSource.currencySource === "listing" && priceSource.currency ? <>
              <dt>{t("price.currency")}</dt>
              <dd data-price-currency="listing">{t("price.currencyFromListing", { currency: priceSource.currency, exchange: exchangeLabel ?? page.asset.reference?.exchange ?? "" })}</dd>
            </> : null}
            {storedPriceWasRounded(priceSource.value, priceSource.currency) ? <>
              <dt>{t("price.storedValue")}</dt><dd className="gg-num">{String(priceSource.value)}</dd>
            </> : null}
            <dt>{i18n.t("chat:workspaceEvidence.dataset")}</dt>
            <dd>{[ticker ? `${name} (${ticker})` : name, country, providerName(priceSource.provider), page.savedRead && readNoun(page.savedRead.current.tool), statedDate(priceSource.date)].filter(Boolean).join(" · ")}</dd>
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
        <AssetBotCard bridge={bridge} loupistId={loupistId} assetId={page.asset.assetId} hasLines={page.lines.length > 0}
          name={name} matchNames={[page.asset.name, name]} subject={subject} loupistName={loupist.name} followed={followed} hasRead={Boolean(page.read)}
          showResearch={!showLearningEmpty} onAsk={onAsk} />
        <AssetThesis bridge={bridge} loupistId={loupistId} loupistName={loupist.name} page={page} threads={threads} numbers={numbers}
          onChanged={changed} onUndo={moveId => void undo(moveId)} onOpenEvidence={openEvidence} onOpenChat={onOpenChat} />
        {mapRow}
      </aside>
    </div>
    <p className="asset-page-notice">{i18n.t("knowledge:map.disclosure")}</p>
  </section>;
}
