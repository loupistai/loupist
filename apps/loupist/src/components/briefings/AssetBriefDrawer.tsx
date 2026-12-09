import i18n, { useTranslation } from "@/i18n";
import { formatDate, formatNumber, storedPriceWasRounded } from "@/i18n/format";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BellIcon, BookOpenIcon, EllipsisIcon, ListIcon, NetworkIcon, StarIcon, XIcon } from "lucide-react";
import type { ChatThread, KnowledgeLocation, LoupistBridge, LoupistSummary, ScheduledTaskListItem } from "../../types";
import type { GraphClaim, GraphNode, KnowledgeRecordSummary, WorldSourceTarget } from "../../contracts/knowledge";
import { assetTicker, isIndexSecurity, type AssetEvidence, type AssetMapCounts, type AssetOpenRequest, type AssetPage as AssetPageData, type AssetPageTarget, type AssetPricePoint } from "../../contracts/assets";
import type { AttentionGuard } from "../../contracts/attention";
import type { WorldProcessing } from "../../knowledge/mapProcessing";
import { dateValue } from "../../knowledge/presentation";
import { sourceTargetLocation } from "../../knowledge/location";
import { readNoun } from "../../chat/progressLabels";
import { chatTitle } from "../../app/chatTitle";
import { useOnline } from "../../app/useOnline";
import { attentionKey, isAttentionUnavailable, submitAttention, useAttentionState } from "../../app/useAttention";
import { commandErrorCode } from "@/lib/errors";
import { providerName } from "@/lib/marketProviderName";
import { PanelResizeHandle } from "../ui/PanelResizeHandle";
import { useResizablePanel } from "../ui/useResizablePanel";
import { Button } from "../ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Spinner } from "../ui/spinner";
import { ExternalLinkError, useExternalLink } from "../navigation/ExternalLinkError";
import { useGo } from "../navigation/Open";
import { useBotScheduleTasks } from "../chat/BotScheduleTasks";
import { useUsageSummary } from "../settings/UsageSettings";
import { AssetTile } from "../market/AssetTile";
import { ChangePill } from "../market/ChangePill";
import { ConvertedAmount } from "../market/ConvertedAmount";
import { PriceText } from "../market/PriceText";
import { priceAsOf, statedDate } from "../market/priceAsOf";
import { priceChange } from "../market/pricePoints";
import { isAllCapsBrokerName, preloadAssetNames, useAssetNames, rememberAssetEntities } from "../assets/assetName";
import { VerdictChip } from "../assets/VerdictChip";
import { citationNumbers, readSentence, shortDay, SourceChips } from "../assets/assetText";
import { connectionLabel } from "../assets/connectionName";
import { listingExchange } from "../assets/listingExchange";
import { rowsFromFeed, worldChangeStatus, type ChangeRow } from "../assets/worldChanges";
import { briefClaimStatusLabel, claimWords, orderEntityClaims } from "../map/claimFacts";
import { formatLargeAmountsInText, isRedundantBriefItem, parseWorldSummary } from "./briefFormat";
import { assetTasksFor, questionSubject, relatedResearchSessions, trackDailyFor } from "./assetListing";
import { taskAttentionFor } from "./taskAttention";
import { canApproveTrigger, localCadenceLabel, scheduledTaskTitle, taskRowOutcome } from "./scheduledPresentation";
import { UnfollowDailyDialog } from "./UnfollowDailyDialog";

const t = i18n.getFixedT(null, "assets");
const MAX_BRIEF_ITEMS = 4;
const INITIAL_BRIEF_BULLETS = 4;
const AUTO_EXPAND_BULLET_CAP = 5;

type WorldBriefState = {
  entityId: string;
  entity?: GraphNode;
  claims: Array<{ claim: GraphClaim; sourceTargets: Readonly<Record<string, WorldSourceTarget>> }>;
};

type BriefItem = {
  id: string;
  text: string;
  change?: ChangeRow;
  claim?: Pick<GraphClaim, "status" | "invalidAt">;
  date?: string;
  sourceLabel?: string;
  onOpenSource?: () => void;
  evidence?: readonly AssetEvidence[];
};

export type AssetBriefDrawerProps = {
  bridge: LoupistBridge;
  loupist: LoupistSummary;
  target: AssetPageTarget;
  dockedShellWidth?: number;
  threads?: readonly ChatThread[];
  tasks?: readonly ScheduledTaskListItem[];
  mapProcessing?: WorldProcessing["activity"];
  onClose: () => void;
  /** Puts a draft into Bot's composer without sending. */
  onAsk?: (text: string) => void;
  onOpenChat?: (threadId: string) => void;
  onOpenMap?: (entityId?: string) => void;
  onOpenLink?: (url: string) => void | Promise<void>;
  onOpenSource?: (recordId: string, passage?: KnowledgeLocation) => void;
  onOpenConnections?: (connectionId?: string) => void;
  onOpenTask?: (taskId: string) => void;
  onChanged?: () => void;
  onTasksChanged?: () => void;
};

/** The first request for a target: its id, else a saved link's ticker (the host matches it exactly). */
export function openRequest(target: Pick<AssetPageTarget, "loupistId" | "assetId" | "ticker">): AssetOpenRequest {
  return target.assetId ? { loupistId: target.loupistId, assetId: target.assetId } : { loupistId: target.loupistId, ticker: target.ticker ?? null };
}

function isSingleSubject(task: ScheduledTaskListItem) {
  const ids = new Set<string>();
  for (const subject of task.subjects ?? []) {
    if ("asset" in subject) ids.add(subject.asset);
  }
  const listed = task.trigger?.args.asset_ids;
  if (Array.isArray(listed)) {
    for (const id of listed) if (typeof id === "string" && id) ids.add(id);
  }
  if (ids.size > 1) return false;
  if ((task.subjects?.length ?? 0) > 1) return false;
  return true;
}

function worldCountSuffix(map: AssetMapCounts | null) {
  if (!map) return "";
  const parts = [
    map.suppliers ? t("assetPage.map.suppliers", { count: map.suppliers, formattedCount: formatNumber(map.suppliers) }) : "",
    map.customers ? t("assetPage.map.customers", { count: map.customers, formattedCount: formatNumber(map.customers) }) : "",
  ].filter(Boolean);
  return parts.length ? ` · ${parts.join(", ")}` : "";
}

export function AssetBriefDrawer(props: AssetBriefDrawerProps) {
  const { loupist, target } = props;
  const key = JSON.stringify([loupist.id, target.assetId ?? null, target.ticker ?? null]);
  return <AssetBriefDrawerContent key={key} {...props} />;
}

function AssetBriefDrawerContent({
  bridge,
  loupist,
  target,
  dockedShellWidth,
  threads = [],
  tasks: tasksProp,
  mapProcessing,
  onClose,
  onAsk,
  onOpenChat,
  onOpenMap,
  onOpenLink,
  onOpenSource,
  onOpenConnections,
  onOpenTask,
  onChanged,
  onTasksChanged,
}: AssetBriefDrawerProps) {
  const { t: tBriefings } = useTranslation("briefings");
  const { i18n: { language } } = useTranslation(["assets", "common", "chat", "knowledge"]);
  const go = useGo();
  const { open: openBrowser, failedUrl } = useExternalLink(onOpenLink ?? (url => bridge.openExternalUrl(url)));
  const loupistId = loupist.id;
  const online = useOnline();
  const drawerRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const panelId = useId();
  const { width, handleProps } = useResizablePanel({
    panelKey: "followingAssetBrief",
    defaultWidth: 420,
    minWidth: 380,
    maxWidth: Math.min(960, (dockedShellWidth ?? 0) - 520),
    enabled: dockedShellWidth !== undefined,
  });

  const [page, setPage] = useState<AssetPageData | null>(null);
  const [failure, setFailure] = useState<"load" | "unknown" | "ambiguous" | null>(null);
  const [reload, setReload] = useState(0);
  const [points, setPoints] = useState<AssetPricePoint[] | null>(null);
  const [worldBrief, setWorldBrief] = useState<WorldBriefState | null>(null);
  const [worldSettled, setWorldSettled] = useState(false);
  const [briefExpanded, setBriefExpanded] = useState(false);

  const [tasksList, setTasksList] = useState<ScheduledTaskListItem[] | null>(null);
  const [tasksFailed, setTasksFailed] = useState(false);
  const [tasksRetry, setTasksRetry] = useState(0);
  const [unfollowPartialPaused, setUnfollowPartialPaused] = useState(false);
  const [confirmUnfollow, setConfirmUnfollow] = useState<{ assetId: string; task: ScheduledTaskListItem } | null>(null);
  const [followPending, setFollowPending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [checking, setChecking] = useState(false);
  const [retryFailed, setRetryFailed] = useState(false);
  const [priceReceiptOpen, setPriceReceiptOpen] = useState(false);
  const [calculationSource, setCalculationSource] = useState<AssetEvidence | null>(null);
  const [catalogSources, setCatalogSources] = useState<readonly KnowledgeRecordSummary[] | null>(null);
  const [taskBusy, setTaskBusy] = useState<string | null>(null);
  const [taskError, setTaskError] = useState(false);

  const priceOpener = useRef<HTMLElement | null>(null);
  const mounted = useRef(false);
  const attemptedPrice = useRef(new Set<string>());
  const confirmed = useRef<string | null>(null);
  const changedWhileOpening = useRef(false);
  const lastWorldActivity = useRef(mapProcessing?.kind);

  const assetId = page?.asset.assetId;
  const names = useAssetNames(bridge, loupistId);
  const attention = useAttentionState(bridge);
  const { tasks: attentionTasks, refresh: refreshAttentionTasks, unavailable: attentionUnavailable } = useBotScheduleTasks(bridge, loupistId);
  const learningRunning = useUsageSummary(bridge, 1, true)?.allowance.learningRunning === true;

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, [target.assetId, target.ticker]);

  // Escape and outside-click dismissal (ignoring menus, dialogs, and list rows that switch selection).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      event.preventDefault();
      onClose();
    };
    const onPointerDown = (event: PointerEvent) => {
      const node = event.target;
      if (!(node instanceof Element)) return;
      if (drawerRef.current?.contains(node)) return;
      if (node.closest('.asset-brief-backdrop, .following-row, .following-ahead-asset, .following-option, [data-radix-popper-content-wrapper], [role="dialog"], [role="menu"], [role="listbox"]')) {
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [onClose]);

  useEffect(() => {
    let live = true;
    setFailure(null);
    const request = confirmed.current
      ? { loupistId, assetId: confirmed.current, storedOnly: true }
      : openRequest({ loupistId, assetId: target.assetId, ticker: target.ticker });
    if (!online) request.storedOnly = true;
    const nameData = confirmed.current ? null : preloadAssetNames(bridge, loupistId, language);
    void Promise.resolve()
      .then(() => bridge.assetPageGet(request))
      .then(async loaded => {
        if (nameData && isAllCapsBrokerName(loaded.asset.name)) await nameData;
        if (!live) return;
        confirmed.current = loaded.asset.assetId;
        rememberAssetEntities(bridge, loupistId, { [loaded.asset.assetId]: loaded.entityId ?? null });
        setPage(loaded);
        if (changedWhileOpening.current) {
          changedWhileOpening.current = false;
          setReload(value => value + 1);
        }
        void Promise.resolve().then(() => bridge.assetPageSeen({ loupistId, assetId: loaded.asset.assetId })).catch(() => undefined);
      })
      .catch(cause => {
        if (!live) return;
        const code = commandErrorCode(cause);
        setFailure(code === "unknown_asset" ? "unknown" : code === "ambiguous_asset" ? "ambiguous" : "load");
      });
    return () => { live = false; };
  }, [bridge, loupistId, target.assetId, target.ticker, reload, online, language]);

  useEffect(() => {
    if (!page) return;
    if (page.asset.followedAtMs === null) { setTasksList([]); setTasksFailed(false); return; }
    let live = true;
    setTasksList(null);
    setTasksFailed(false);
    void Promise.resolve().then(() => bridge.scheduledTasksList({ loupist_id: loupistId }))
      .then(rows => { if (live) { setTasksList(rows); setTasksFailed(false); } }, () => { if (live) { setTasksList(null); setTasksFailed(true); } });
    return () => { live = false; };
  }, [bridge, loupistId, page, tasksRetry]);

  useEffect(() => bridge.onAssetsChanged?.(() => {
    if (confirmed.current) setReload(value => value + 1);
    else changedWhileOpening.current = true;
  }), [bridge]);

  const worldActivity = mapProcessing?.kind;
  useLayoutEffect(() => {
    const finished = lastWorldActivity.current === "building" && worldActivity === "idle";
    lastWorldActivity.current = worldActivity;
    if (!finished) return;
    if (confirmed.current) setReload(value => value + 1);
    else changedWhileOpening.current = true;
  }, [worldActivity]);

  useEffect(() => bridge.onInboxChanged?.(event => {
    if (event.loupistId !== loupistId) return;
    setTasksList(null);
    setTasksRetry(value => value + 1);
  }), [bridge, loupistId]);

  const revision = page?.revision;
  const priceDate = page?.currentPrice?.date;
  const priceValue = page?.currentPrice?.value;
  useEffect(() => {
    if (!assetId) return;
    let live = true;
    void Promise.resolve().then(() => bridge.assetPriceSeries({ loupistId, assetId, storedOnly: true })).then(
      stored => { if (live) setPoints(stored); },
      () => { if (live) setPoints(null); },
    );
    return () => { live = false; };
  }, [bridge, loupistId, assetId, revision, priceDate, priceValue]);

  // Read World entity description and top facts without requesting any Figures matrix.
  const hasPage = Boolean(page);
  const pageRevision = page?.revision ?? 0;
  const entityId = page?.entityId ?? null;
  useEffect(() => {
    if (!hasPage) return;
    if (!entityId) {
      setWorldBrief(null);
      setWorldSettled(true);
      return;
    }
    let live = true;
    setWorldSettled(false);
    void Promise.resolve()
      .then(() => bridge.knowledgeCatalog?.({ loupistId }))
      .then(catalog => {
        const world = catalog?.worlds?.[0];
        if (!world || typeof bridge.knowledgeWorldQuery !== "function") return null;
        return bridge.knowledgeWorldQuery({
          loupistId,
          recordId: world.recordId,
          revisionId: world.revisionId,
          centerNodeId: entityId,
          search: "",
          kinds: [],
          relations: [],
          bindingRoles: [],
          statuses: [],
          byteLimit: 131072,
          nodeLimit: 40,
          edgeLimit: 40,
        });
      })
      .then(graph => {
        if (!live) return;
        if (!graph) {
          setWorldBrief(null);
          setWorldSettled(true);
          return;
        }
        const entity = graph.nodes.find(node => node.id === entityId);
        const ordered = orderEntityClaims(graph.edges ?? [], entityId, Date.now());
        const sourceTargets = graph.sourceTargets ?? {};
        setWorldBrief({
          entityId,
          entity,
          claims: ordered.map(edge => ({ claim: edge.claim, sourceTargets })),
        });
        setWorldSettled(true);
      })
      .catch(() => {
        if (live) {
          setWorldBrief(null);
          setWorldSettled(true);
        }
      });
    return () => { live = false; };
  }, [bridge, entityId, hasPage, loupistId, pageRevision, reload]);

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

  const changed = useCallback(() => {
    setReload(value => value + 1);
    onChanged?.();
  }, [onChanged]);

  const ticker = page ? assetTicker(page.asset) : null;
  const exchange = page?.asset.reference?.exchange?.trim() || null;
  const name = page
    ? names({
        name: page.asset.name,
        assetId: page.asset.assetId,
        symbol: ticker ?? undefined,
        market: exchange,
        entityId: page.entityId,
        aliases: page.asset.reference?.aliases,
      })
    : target.name ?? target.ticker ?? "";
  const busy = checking || Boolean(page?.priceSetupRunning);

  const checkNow = useCallback(async () => {
    if (!page || busy || !online) return;
    const targetId = page.asset.assetId;
    const isCurrent = () => mounted.current && confirmed.current === targetId;
    if (page.asset.followedAtMs !== null) attemptedPrice.current.add(`${loupistId}:${targetId}`);
    setChecking(true);
    setActionError(null);
    setRetryFailed(false);
    setAnnouncement(t("page.checking", { name }));
    try {
      const next = await bridge.assetPriceCheck({ loupistId, assetId: targetId });
      if (!isCurrent() || next.asset.assetId !== targetId) return;
      setPage(next);
      if (next.asset.followedAtMs === null) {
        setAnnouncement("");
        return;
      }
      if (next.priceSetupRunning) setReload(value => value + 1);
      setAnnouncement(next.savedRead?.state === "ready" && next.currentPrice
        ? `${t("price.checked", { name })} ${priceAsOf(next.currentPrice.date, next.currentPrice.kind)}`
        : "");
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

  const undo = async (moveId: string) => {
    if (!page) return;
    setActionError(null);
    try {
      setPage(await bridge.assetVerdictUndo({ loupistId, assetId: page.asset.assetId, moveId }));
    } catch (cause) {
      const stale = commandErrorCode(cause) === "conflict";
      setActionError(t(stale ? "error.undoStale" : "error.undo"));
      if (stale) changed();
    }
  };

  const dailyTask = page && tasksList ? trackDailyFor(page.asset.assetId, tasksList)[0] ?? null : null;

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
        if (outcome.taskPaused) {
          setTasksRetry(value => value + 1);
          onTasksChanged?.();
        }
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
    if (tasksList === null) return;
    if (dailyTask) setConfirmUnfollow({ assetId: page.asset.assetId, task: dailyTask });
    else void unfollow(page.asset.assetId, null);
  };

  const follow = async () => {
    if (!page || followPending) return;
    setFollowPending(true);
    setActionError(null);
    try {
      await bridge.assetFollow({ loupistId, assetId: page.asset.assetId });
      changed();
    } catch {
      setActionError(t("error.follow", { name }));
    } finally {
      setFollowPending(false);
    }
  };

  const unlink = async () => {
    if (!page) return;
    setActionError(null);
    try {
      const next = await bridge.assetEntitySet({ loupistId, assetId: page.asset.assetId, entityId: null });
      rememberAssetEntities(bridge, loupistId, { [next.asset.assetId]: next.entityId ?? null });
      setPage(next);
      onChanged?.();
    } catch {
      setActionError(t("error.unlink"));
    }
  };

  const openEvidence = useCallback((evidence: AssetEvidence) => {
    if (evidence.calculation) { setCalculationSource(evidence); return; }
    if (evidence.url) { void openBrowser(evidence.url); return; }
    if (evidence.worldId) { onOpenMap?.(page?.entityId ?? undefined); return; }
    if (evidence.recordId) { onOpenSource?.(evidence.recordId); return; }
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

  const liveTasks = useMemo(() => {
    const fromAttention = attentionTasks ? [...attentionTasks.values()] : [];
    const source = fromAttention.length > 0 ? fromAttention : (tasksProp ? [...tasksProp] : tasksList ?? []);
    if (!page) return null;
    return assetTasksFor(page.asset.assetId, source, [page.asset.name, name]);
  }, [attentionTasks, name, page, tasksList, tasksProp]);

  const relatedSessions = useMemo(() => {
    if (!page) return [];
    const activeWorld = worldBrief?.entityId === page.entityId ? worldBrief : null;
    return relatedResearchSessions(threads, {
      assetId: page.asset.assetId,
      name,
      rawName: page.asset.name,
      ticker,
      aliases: [...(page.asset.reference?.aliases ?? []), ...(activeWorld?.entity?.aliases ?? [])],
      entityId: page.entityId,
      originChatIds: [
        page.read?.latestMove?.originChatId,
        ...page.reasons.map(reason => reason.originChatId),
      ],
      taskThreadIds: liveTasks?.flatMap(task => [task.session_thread_id, task.latest_run?.thread_id]),
    });
  }, [liveTasks, name, page, threads, ticker, worldBrief]);

  const price = page?.currentPrice ?? null;
  const indexLevel = isIndexSecurity(page?.asset.reference?.securityType);
  const priceSource = priceReceiptOpen ? price : null;
  const priceTool = page?.savedRead?.current.tool;
  const priceEvidence = useMemo((): AssetEvidence[] => price ? [{
    tool: priceTool ?? "price",
    provider: price.provider,
    title: providerName(price.provider) ?? price.provider,
    url: price.sourceUrl ?? undefined,
    dataset: price.dataset,
    date: price.date,
  }] : [], [price, priceTool]);

  const read = page?.read ?? null;
  const latest = read ? readSentence(read).move : undefined;
  const numbers = citationNumbers([
    priceEvidence,
    latest?.evidence ?? [],
    ...(page?.reasons ?? []).map(reason => reason.lastMove?.evidence ?? []),
  ]);

  const subject = questionSubject(name, ticker);
  const { exchange: exchangeLabel, country } = listingExchange(page?.asset.reference, i18n.language);
  const meta = [...new Set([ticker, exchangeLabel, country].filter(Boolean))].join(" · ");
  const followed = page?.asset.followedAtMs != null;

  const openScheduleTask = (taskId: string) => {
    if (onOpenTask) { onOpenTask(taskId); return; }
    void go?.({ kind: "schedule", taskId });
  };

  const runTaskMutation = (taskId: string, work: () => Promise<unknown>) => {
    setTaskBusy(taskId);
    setTaskError(false);
    void work().then(() => {
      refreshAttentionTasks();
      setTasksRetry(value => value + 1);
      onTasksChanged?.();
    }, () => setTaskError(true)).finally(() => setTaskBusy(null));
  };

  const renderTaskRowAction = (task: ScheduledTaskListItem, singleSubject: boolean) => {
    if (!followed) {
      return (onOpenTask || go) ? <Button type="button" variant="ghost" size="sm" onClick={() => openScheduleTask(task.id)}>{tBriefings("schedule.open")}</Button> : null;
    }
    const item = taskAttentionFor(attention.items, task);
    const blocked = taskBusy !== null || attentionUnavailable
      || Boolean(item && (isAttentionUnavailable(attention.snapshot, item) || attention.submitting.has(attentionKey(item))));
    const request = { loupist_id: loupistId, task_id: task.id, expected_revision: task.revision };
    if (task.awaiting_confirmation) {
      if (item?.kind !== "proposal") return null;
      const pin = task.trigger && !task.replaces ? canApproveTrigger(task.trigger) : null;
      if (!task.trigger || task.replaces || pin) {
        return <Button type="button" size="sm" disabled={blocked} onClick={() => runTaskMutation(task.id, () => submitAttention(bridge, item, guard =>
          pin ? bridge.scheduledTriggerApprove({ ...request, version: pin.version, sha256: pin.sha256, ...guard })
            : bridge.scheduledTaskConfirm({ ...request, ...guard })))}>{tBriefings("schedule.turnOn")}</Button>;
      }
      return (onOpenTask || go) ? <Button type="button" variant="outline" size="sm" disabled={blocked} onClick={() => openScheduleTask(task.id)}>{tBriefings("schedule.review")}</Button> : null;
    }
    if (!singleSubject) {
      return (onOpenTask || go) ? <Button type="button" variant="ghost" size="sm" disabled={blocked} onClick={() => openScheduleTask(task.id)}>{tBriefings("schedule.open")}</Button> : null;
    }
    if (task.status === "active" || task.status === "paused") {
      const pause = task.status === "active";
      const write = (guard?: AttentionGuard) => bridge.scheduledTaskSetStatus({ ...request, status: pause ? "paused" : "active", ...guard });
      return <Button type="button" variant={pause ? "ghost" : "outline"} size="sm" disabled={blocked}
        onClick={() => runTaskMutation(task.id, () => item ? submitAttention(bridge, item, write) : write())}>{tBriefings(pause ? "schedule.pause" : "schedule.resume")}</Button>;
    }
    return null;
  };

  const activeWorld = page?.entityId && worldBrief?.entityId === page.entityId ? worldBrief : null;
  const worldDescription = activeWorld?.entity?.description?.trim() || null;
  const worldName = activeWorld?.entity?.name ?? "";
  const parsedSummary = useMemo(
    () => parseWorldSummary(worldDescription, language, [worldName, name, page?.asset.name ?? ""]),
    [worldDescription, language, worldName, name, page?.asset.name],
  );

  const briefItems = useMemo((): BriefItem[] => {
    if (!page) return [];
    const seen = new Set<string>();
    const items: BriefItem[] = [];
    const seenChanges = new Set<string>();
    const pushItem = (item: BriefItem) => {
      const normalized = item.text.trim().toLowerCase();
      if (!normalized || items.length >= MAX_BRIEF_ITEMS) return;
      if (item.change) {
        const key = JSON.stringify([normalized, item.change.group, item.change.invalidAt]);
        if (seenChanges.has(key)) return;
        seenChanges.add(key);
      } else if (seen.has(normalized)) return;
      seen.add(normalized);
      items.push(item);
    };

    const feedRows = rowsFromFeed(page.sinceRead?.changes ?? [], page.sinceRead?.lens ?? []);
    for (const row of feedRows) {
      const text = row.group === "lens" && row.sourceTitle && row.sourceTitle !== row.proposition
        ? `${row.sourceTitle} · ${row.proposition}`
        : row.proposition;
      if (row.group === "added" && isRedundantBriefItem(text, worldDescription)) continue;
      pushItem({
        id: `feed:${row.id}`,
        text,
        change: row,
        date: row.published ? dateValue(row.published) : undefined,
        sourceLabel: row.sourceTitle,
        onOpenSource: row.lensRecordId && go
          ? () => go({ kind: "page", location: { loupistId, surface: "lens", recordId: row.lensRecordId! } })
          : row.passage && onOpenSource
            ? () => onOpenSource(row.passage!.recordId, row.passage!.spanId ? {
                loupistId,
                surface: "source",
                recordId: row.passage!.recordId,
                revisionId: row.passage!.revisionId,
                selection: { kind: "source", spanId: row.passage!.spanId, sourceId: row.passage!.recordId },
              } : undefined)
            : undefined,
      });
    }

    for (const { claim, sourceTargets } of activeWorld?.claims ?? []) {
      const isPlainActive = claim.status === "active" && !claim.invalidAt;
      if (isPlainActive && isRedundantBriefItem(claim.proposition, worldDescription)) continue;
      const evidence = claim.evidence.find(binding => binding.spanId && sourceTargets[binding.spanId]);
      const sourceTarget = evidence?.spanId ? sourceTargets[evidence.spanId] : undefined;
      pushItem({
        id: `claim:${claim.id}`,
        text: claim.proposition,
        claim,
        date: claim.publicationTime?.value
          ? dateValue(claim.publicationTime.value)
          : claim.recordedAtMs
            ? dateValue(new Date(claim.recordedAtMs).toISOString())
            : undefined,
        sourceLabel: evidence?.attribution ?? claim.attribution,
        onOpenSource: sourceTarget && onOpenSource
          ? () => onOpenSource(sourceTarget.recordId, sourceTargetLocation(loupistId, sourceTarget, evidence?.passage))
          : undefined,
      });
    }

    if (!items.length) {
      for (const reason of page.reasons) {
        pushItem({
          id: `reason:${reason.journalId}`,
          text: reason.text,
          date: formatDate(reason.createdAtMs, { year: undefined, month: "short", day: "numeric" }),
          evidence: reason.lastMove?.evidence,
        });
      }
    }

    return items;
  }, [activeWorld, go, loupistId, onOpenSource, page, worldDescription]);

  const closeButton = <Button type="button" variant="ghost" size="icon-sm" className="asset-drawer-close" aria-label={i18n.t("common:sheet.close")} onClick={onClose}>
    <XIcon aria-hidden="true" />
  </Button>;

  const renderHeader = () => <header className="asset-drawer-header">
    <div className="asset-drawer-top">
      <AssetTile name={name} symbol={ticker ?? target.ticker} size="md" />
      <div className="asset-drawer-title">
        <h2 id={titleId} ref={headingRef} tabIndex={-1} title={name}>{name}</h2>
        {meta ? <p className="asset-drawer-meta">{meta}</p> : null}
      </div>
      {closeButton}
    </div>
    {page ? (() => {
      const state = page.savedRead?.state ?? "none";
      const currency = price?.currencySource === "none" ? undefined : price?.currency?.trim() || undefined;
      const stale = state === "failed" || state === "needs_connection";
      const quoteChange = price && points ? priceChange(price, points, exchange) : null;
      return <>
        {price ? <div className="asset-drawer-quote" data-price-read={state}>
          <div className="asset-drawer-quote-main">
            <PriceText value={price.value} currency={currency} digits="auto" size="title" />
            {!currency && !indexLevel ? <small className="asset-drawer-quote-meta" data-price-currency="unknown">{t("price.currencyUnknown")}</small> : null}
            {quoteChange ? <ChangePill percent={quoteChange.percent} change={quoteChange.delta} currency={currency} size="sm" /> : null}
          </div>
          <small className="asset-drawer-quote-meta" data-price-date={price.date}>
            {priceAsOf(price.date, price.kind)}{providerName(price.provider) ? ` · ${providerName(price.provider)}` : ""}
            {stale ? <> · {t("price.stale")}</> : null}{" "}
            <SourceChips evidence={priceEvidence} numbers={numbers} onOpen={() => {
              priceOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
              setPriceReceiptOpen(true);
            }} />
          </small>
          <ConvertedAmount value={price.value} currency={currency} />
        </div> : busy ? <p className="asset-drawer-quote-meta" role="status" data-price-setup="running">{t("price.setupQuiet", { loupist: loupist.name })}</p> : null}
        <div className="asset-drawer-actions">
          {onAsk ? <Button type="button" size="sm" onClick={() => onAsk(t("drawer.drafts.ask", { subject }))}>
            {t("drawer.askButton", { loupist: loupist.name })}
          </Button> : null}
          <Button type="button" variant="outline" size="sm" className="asset-drawer-follow-btn" data-followed={followed || undefined} aria-pressed={followed} disabled={followPending}
            aria-disabled={(followed && tasksList === null && !tasksFailed && !unfollowPartialPaused) || undefined}
            onClick={followed ? requestUnfollow : () => void follow()}>
            <StarIcon aria-hidden="true" fill={followed ? "currentColor" : "none"} />
            {t(followed ? "page.followToggle.on" : "page.followToggle.off")}
          </Button>
          {page.entityId ? <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="ghost" size="icon-sm" aria-label={t("drawer.moreActions", { name })}>
                <EllipsisIcon aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => void unlink()}>
                {t("assetPage.map.unlink")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu> : null}
        </div>
      </>;
    })() : null}
  </header>;

  const renderDrawerShell = (body: React.ReactNode, busyAttr?: boolean) => <>
    <div className="asset-brief-backdrop" aria-hidden="true" onClick={onClose} />
    <aside ref={drawerRef} id={panelId} className="asset-brief-drawer" data-testid="asset-brief-drawer"
      style={dockedShellWidth === undefined ? undefined : { width }}
      aria-label={t("drawer.label", { name })} aria-busy={busyAttr || undefined}>
      <PanelResizeHandle label={t("drawer.resize")} controls={panelId} {...handleProps} />
      <div className="asset-brief-scroll">
        {renderHeader()}
        {body}
      </div>
    </aside>
  </>;

  if (failure === "unknown" || failure === "ambiguous") {
    return renderDrawerShell(
      <div className="asset-drawer-body">
        <div className="asset-drawer-section asset-unresolved" role="status">
          <p>{t(failure === "unknown" ? "saved.unknown" : "saved.ambiguous", { ticker: target.ticker ?? "" })}</p>
          <div><Button type="button" variant="outline" size="sm" onClick={onClose}>{i18n.t("common:sheet.close")}</Button></div>
        </div>
      </div>,
    );
  }

  if (failure === "load") {
    return renderDrawerShell(
      <div className="asset-drawer-body">
        <div className="asset-drawer-error" role="alert">
          <p>{t("error.load")}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => setReload(value => value + 1)}>{t("error.retry")}</Button>
        </div>
      </div>,
    );
  }

  if (!page) {
    return renderDrawerShell(
      <div className="asset-drawer-body">
        <div className="asset-drawer-skeleton" aria-hidden="true"><span /><span /><span /></div>
      </div>,
      true,
    );
  }

  const state = page.savedRead?.state ?? "none";
  const connection = page.savedRead ? connectionLabel(page.savedRead.current.server ?? page.savedRead.current.tool) : "";
  const stale = state === "failed" || state === "needs_connection";
  const quoteChange = price && points ? priceChange(price, points, exchange) : null;
  const pendingCount = page.sinceRead?.pending ?? 0;
  const worldBuilding = mapProcessing?.kind === "building" || pendingCount > 0;
  const hasBriefContent = Boolean(parsedSummary.prose || parsedSummary.bullets.length > 0 || read?.latestMove || briefItems.length > 0);
  const readSummary = read ? readSentence(read) : null;
  const clampedBullets = parsedSummary.bullets.length > AUTO_EXPAND_BULLET_CAP && !briefExpanded;
  const visibleBullets = clampedBullets ? parsedSummary.bullets.slice(0, INITIAL_BRIEF_BULLETS) : parsedSummary.bullets;
  const hiddenBulletCount = parsedSummary.bullets.length - visibleBullets.length;
  const hasChangeFeedItems = briefItems.some(item => Boolean(item.change));

  return renderDrawerShell(
    <>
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
                        {source.provider ? <span className="asset-drawer-meta"> · {providerName(source.provider) ?? source.provider}</span> : null}
                        {source.dataset ? <div className="asset-drawer-meta gg-num">
                          <code>{source.dataset.dataset_id}</code> · {i18n.t("chat:workspaceEvidence.datasetVersion", { version: source.dataset.revision })}
                        </div> : null}
                        {savedRecordId && onOpenSource ? <div><Button type="button" variant="link" size="sm" onClick={() => { setCalculationSource(null); onOpenSource(savedRecordId); }}>{t("calculation.openSavedSource")}</Button></div> : null}
                        {source.url ? <div><Button type="button" variant="link" size="sm" onClick={() => void openBrowser(source.url!)}>{t("calculation.openSource")}</Button></div> : null}
                        {!savedRecordId && !source.url && source.dataset && catalogSources !== null ? <div className="asset-drawer-meta" data-calculation-unavailable>{t("calculation.datasetUnavailable")}</div> : null}
                      </li>;
                    })}
                  </ul>
                </dd>
              </> : null}
            </dl> : (() => {
              const savedRecordId = savedSourceRecordIdFor(calculationSource.dataset);
              return <>
                {calculationSource.dataset ? <p className="asset-drawer-meta gg-num">
                  <code>{calculationSource.dataset.dataset_id}</code> · {i18n.t("chat:workspaceEvidence.datasetVersion", { version: calculationSource.dataset.revision })}
                </p> : null}
                {savedRecordId && onOpenSource
                  ? <Button type="button" variant="link" size="sm" onClick={() => { setCalculationSource(null); onOpenSource(savedRecordId); }}>{t("calculation.openSavedSource")}</Button>
                  : <p className="asset-drawer-meta" data-calculation-unavailable>{t("calculation.unavailable")}</p>}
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
              {priceSource.currency || indexLevel ? null : <> <span className="asset-drawer-quote-meta" data-price-currency="unknown">{t("price.currencyUnknown")}</span></>}</p>
            <dl className="evidence-receipt">
              {points && !quoteChange ? <><dt>{t("price.versusPrevious")}</dt><dd>{t("price.noPreviousReceipt")}</dd></> : null}
              {stale ? <><dt>{t("price.stale")}</dt><dd>
                {t(state === "needs_connection" ? "price.needsConnectionKept" : "price.failedKept", { connection, loupist: loupist.name })}{" "}
                {state === "needs_connection" && onOpenConnections ? <Button variant="link" size="sm" onClick={() => onOpenConnections()}>{t("price.openConnections")}</Button>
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
            <details className="asset-drawer-meta">
              <summary>{i18n.t("chat:chatActivityDetailView.details")}</summary>
              <code>{priceSource.dataset.dataset_id}</code> · {i18n.t("chat:workspaceEvidence.datasetVersion", { version: priceSource.dataset.revision })}
            </details>
          </DialogBody>
        </DialogContent> : null}
      </Dialog>

      {failedUrl ? <div className="external-link-toast"><ExternalLinkError url={failedUrl} /></div> : null}
      {!online ? <p className="asset-drawer-offline">{t("offline")}</p> : null}
      {actionError ? <p className="inline-error asset-drawer-alert" role="alert">
        {actionError}
        {tasksFailed ? <>{" "}<Button type="button" variant="link" size="sm" onClick={() => { setActionError(null); setTasksRetry(value => value + 1); }}>{t("error.retry")}</Button></>
          : unfollowPartialPaused ? <>{" "}<Button type="button" variant="link" size="sm" onClick={() => void unfollow(page.asset.assetId, null)}>{t("error.retry")}</Button></> : null}
      </p> : null}
      <p className="sr-only" aria-live="polite">{announcement}</p>

      <div className="asset-drawer-body">
        <section className="asset-drawer-section asset-drawer-brief" aria-labelledby={`${titleId}-brief`}>
          <div className="asset-drawer-section-head">
            <h3 id={`${titleId}-brief`}>{t("drawer.briefTitle")}</h3>
            {read?.latestMove ? <VerdictChip verdict={read.verdict} loupist={loupist.name} /> : null}
          </div>

          {hasBriefContent ? <>
            {parsedSummary.prose ? <p className="asset-drawer-summary">{parsedSummary.prose}</p> : null}
            {visibleBullets.length > 0 ? <div className="asset-drawer-summary-block">
              <ul className="asset-drawer-bullets">
                {visibleBullets.map((bullet, index) => <li key={index} className="asset-drawer-bullet">
                  {bullet.lead ? <strong className="asset-drawer-bullet-lead">{bullet.lead}: </strong> : null}
                  <span>{bullet.text}</span>
                </li>)}
              </ul>
              {parsedSummary.bullets.length > AUTO_EXPAND_BULLET_CAP ? <Button
                type="button"
                variant="link"
                size="sm"
                className="asset-drawer-expand-btn"
                aria-expanded={briefExpanded}
                onClick={() => setBriefExpanded(open => !open)}
              >
                {briefExpanded ? t("drawer.showLessBrief") : t("drawer.showFullBrief", { count: hiddenBulletCount })}
              </Button> : null}
            </div> : null}
            {read?.latestMove && readSummary ? <div className="asset-drawer-read">
              <p className="asset-drawer-summary">
                {readSummary.text}
                {readSummary.move?.evidence.length ? <> <SourceChips evidence={readSummary.move.evidence} numbers={numbers} onOpen={openEvidence} /></> : null}
              </p>
              {read.undoMoveId ? <Button type="button" variant="link" size="sm" className="asset-drawer-undo" onClick={() => void undo(read.undoMoveId!)}>{t("verdict.undo")}</Button> : null}
            </div> : null}
            {briefItems.length > 0 ? <div className="asset-drawer-facts-block">
              <h4 className="asset-drawer-facts-heading">{t(hasChangeFeedItems ? "drawer.recentChangesTitle" : "drawer.keyFactsTitle")}</h4>
              <ul className="asset-drawer-facts">
                {briefItems.map(item => {
                  const status = item.change ? worldChangeStatus(item.change)
                    : item.claim && briefClaimStatusLabel(claimWords(item.claim, Date.now()), item.claim.invalidAt);
                  const statusTone = item.change
                    ? item.change.group
                    : item.claim
                      ? claimWords(item.claim, Date.now())
                      : undefined;
                  return <li key={item.id} className="asset-drawer-fact">
                    <p className="asset-drawer-fact-text">
                      {status ? <><span className="asset-drawer-status-pill" data-tone={statusTone}>{status}</span><span className="sr-only"> · </span></> : null}
                      {formatLargeAmountsInText(item.text, language)}
                    </p>
                    {(item.date || item.onOpenSource || item.evidence?.length) ? <div className="asset-drawer-fact-meta">
                      {item.date ? <span>{item.date}</span> : null}
                      {item.onOpenSource ? <button type="button" className="asset-drawer-source-chip" onClick={item.onOpenSource}>
                        {item.sourceLabel || t("drawer.openSource")}
                      </button> : null}
                      {item.evidence?.length ? <SourceChips evidence={item.evidence} numbers={numbers} onOpen={openEvidence} /> : null}
                    </div> : null}
                  </li>;
                })}
              </ul>
            </div> : null}
            {pendingCount > 0 ? <p className="asset-drawer-muted" role="status">{t("drawer.briefPending", { name, count: pendingCount, formattedCount: formatNumber(pendingCount) })}</p> : null}
          </> : worldBuilding ? <div className="asset-drawer-learning-status" role="status">
            <div className="asset-drawer-learning-head">
              <Spinner aria-hidden="true" />
              <strong>{t("assetPage.learning.buildingTitle", { loupist: loupist.name })}</strong>
            </div>
            <p className="asset-drawer-muted">{t("assetPage.learning.buildingBody", { name })}</p>
          </div> : worldSettled ? <div className="asset-drawer-learning-empty">
            <strong>{t("assetPage.learning.emptyTitle", { name })}</strong>
            <p className="asset-drawer-muted">{t("assetPage.learning.emptyBody", { loupist: loupist.name, name })}</p>
            {onAsk ? <div>
              <Button type="button" size="sm" onClick={() => onAsk(t("drawer.drafts.initialResearch", { subject }))}>
                {t("assetPage.learning.askResearch", { loupist: loupist.name })}
              </Button>
            </div> : null}
          </div> : <div className="asset-drawer-skeleton" aria-hidden="true"><span /><span /></div>}

          {(page.entityId || worldBuilding) && onOpenMap ? <div className="asset-drawer-world-link">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenMap(page.entityId ?? undefined)}>
              <NetworkIcon aria-hidden="true" />
              <span>{t("drawer.viewInWorld")}{worldCountSuffix(page.map)}</span>
            </Button>
          </div> : null}
        </section>

        <section className="asset-drawer-section asset-drawer-tracking" aria-labelledby={`${titleId}-tracking`}>
          <h3 id={`${titleId}-tracking`}>{t("drawer.trackingTitle")}</h3>
          {onAsk ? <div className="asset-drawer-quick-actions">
            <Button type="button" variant="ghost" size="sm" onClick={() => onAsk(t("drawer.drafts.recentChanges", { subject }))}>
              <ListIcon aria-hidden="true" />{t("drawer.quickActions.recentChanges")}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => onAsk(t("drawer.drafts.driversRisks", { subject }))}>
              <BookOpenIcon aria-hidden="true" />{t("drawer.quickActions.driversRisks")}
            </Button>
            {followed ? <Button type="button" variant="ghost" size="sm" data-testid="asset-schedule-draft"
              onClick={() => onAsk(tBriefings(page.lines.length > 0 ? "schedule.assetBot.starterLinesPrompt" : "schedule.assetBot.starterMovesPrompt", { subject }))}>
              <BellIcon aria-hidden="true" />{t(page.lines.length > 0 ? "drawer.quickActions.conditionAlert" : "drawer.quickActions.changeAlert")}
            </Button> : <p className="asset-drawer-muted">{t("drawer.followToSchedule")}</p>}
          </div> : null}

          <div className="asset-drawer-subblock">
            <h4 className="asset-drawer-subtitle">{t("drawer.scheduledJobs")}</h4>
            {liveTasks && (liveTasks.length > 0 ? <ul className="asset-drawer-job-list">
              {liveTasks.map(task => {
                const waiting = taskAttentionFor(attention.items, task)?.kind === "proposal";
                const rowStatus = waiting ? "awaiting" : task.status;
                const singleSubject = isSingleSubject(task);
                const title = scheduledTaskTitle(task);
                const outcome = taskRowOutcome(task, learningRunning);
                const summary = <>
                  <span className="asset-drawer-job-heading">
                    <strong title={title}>{title}</strong>
                    {waiting
                      ? <span className="asset-drawer-job-awaiting">{tBriefings(task.replaces ? "schedule.status.updateAwaiting" : "schedule.status.awaiting")}</span>
                      : task.trigger?.state === "failing"
                        ? <span className="asset-drawer-job-tag" data-tone="negative">{tBriefings("schedule.check.stoppedShort")}</span>
                        : task.status === "paused"
                          ? <span className="asset-drawer-job-tag">{tBriefings("schedule.status.paused")}</span>
                          : null}
                    {!singleSubject ? <span className="asset-drawer-job-tag">{tBriefings("schedule.assetBot.shared")}</span> : null}
                  </span>
                  <span className="asset-drawer-meta">{localCadenceLabel(task.schedule)}</span>
                  {outcome ? <span className="asset-drawer-meta asset-drawer-job-outcome" data-task-outcome data-failed={outcome.failed || undefined}>{outcome.text}</span> : null}
                </>;
                return <li key={task.id} className="asset-drawer-job-row" data-asset-task={task.id} data-kind={task.kind} data-status={rowStatus}>
                  {(onOpenTask || go)
                    ? <button type="button" className="asset-drawer-job-summary" onClick={() => openScheduleTask(task.id)}>{summary}</button>
                    : <div className="asset-drawer-job-summary">{summary}</div>}
                  <div className="asset-drawer-job-action">{renderTaskRowAction(task, singleSubject)}</div>
                </li>;
              })}
            </ul> : <p className="asset-drawer-muted">{t("drawer.noScheduledJobs")}</p>)}
            {followed && !online ? <p className="asset-drawer-muted">{tBriefings("schedule.assetBot.offline")}</p> : null}
            {taskError ? <p role="alert" className="inline-error">{tBriefings("schedule.statusFailed")}</p> : null}
          </div>

          {relatedSessions.length > 0 ? <div className="asset-drawer-subblock">
            <h4 className="asset-drawer-subtitle">{t("drawer.relatedSessions")}</h4>
            <ul className="asset-drawer-session-list">
              {relatedSessions.map(thread => {
                const updated = Date.parse(thread.updated_at);
                const dateLabel = Number.isFinite(updated) ? formatDate(updated, { year: undefined, month: "short", day: "numeric" }) : null;
                const opening = thread.messages[0]?.scheduled;
                const task = liveTasks?.find(item => item.id === opening?.task_id || item.latest_run?.thread_id === thread.id || item.session_thread_id === thread.id);
                const title = task && thread.title === (opening?.task_title ?? task.title)
                  ? scheduledTaskTitle({ ...task, title: thread.title })
                  : chatTitle(thread);
                return <li key={thread.id}>
                  <button type="button" className="asset-drawer-session-btn" onClick={() => onOpenChat?.(thread.id)}>
                    <span className="asset-drawer-session-title">{title}</span>
                    {dateLabel ? <small className="asset-drawer-meta">{dateLabel}</small> : null}
                  </button>
                </li>;
              })}
            </ul>
          </div> : null}
        </section>
      </div>
    </>,
  );
}
