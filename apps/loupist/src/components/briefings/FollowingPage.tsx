import i18n, { useTranslation } from "@/i18n";
import { formatNumber } from "@/i18n/format";
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { EllipsisIcon, SearchIcon, XIcon } from "lucide-react";
import type { ChatThread, KnowledgeLocation, LoupistBridge, LoupistSummary, ScheduledTaskListItem } from "../../types";
import { assetTicker, isIndexSecurity, type AssetLookupCandidate, type AssetPage, type AssetPageTarget, type AssetPricePoint, type AssetRow, type AssetStoredPrice } from "../../contracts/assets";
import type { WorldProcessing } from "../../knowledge/mapProcessing";
import { useOnline } from "../../app/useOnline";
import { commandErrorCode } from "../../lib/errors";
import { providerName } from "../../lib/marketProviderName";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupButton } from "../ui/input-group";
import { Spinner } from "../ui/spinner";
import { EmptyState } from "../ui/empty-state";
import { AssetTile } from "../market/AssetTile";
import { ChangePill } from "../market/ChangePill";
import { PriceText } from "../market/PriceText";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { priceChange } from "../market/pricePoints";
import { localAssetName, preloadAssetNames, rememberAssetEntities, type AssetNameData, type AssetNameInput } from "../assets/assetName";
import { assetRowHighlight, followingBadges, listingLabel, questionSubject, trackDailyFor } from "./assetListing";
import { enqueueRowRead, hydrateAssetPages, INITIAL_HYDRATE_LIMIT, readFollowingCache, writeFollowingCache } from "./followingCache";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { FollowingAhead } from "./FollowingAhead";
import { VerdictChip } from "../assets/VerdictChip";
import { normalizePriceDate, statedDate } from "../market/priceAsOf";
import { AssetBriefDrawer } from "./AssetBriefDrawer";
import { UnfollowDailyDialog } from "./UnfollowDailyDialog";
import "@/styles/following.css";

export { UnfollowDailyDialog } from "./UnfollowDailyDialog";

/** The host refuses longer queries and names (`asset_lookup`, `asset_follow_name`). */
const QUERY_MAX = 128;
const NAME_MAX = 200;

/** A followed asset as the list shows it: its name, and its reference fields or that it has none. */
type Row = { asset: AssetRow; name: string; identity: string };

/**
 * One option under the field: open a followed asset, run the listing search, follow a
 * listing it found, or follow the text as typed.
 */
type Option = { key: string } & (
  | { kind: "followed"; row: Row }
  | { kind: "search" }
  | { kind: "candidate"; candidate: AssetLookupCandidate; followed: Row | null }
  | { kind: "typed"; followed: Row | null }
);

/**
 * One listing search for one submitted text: waiting on OpenFIGI, answered, or refused.
 * The key is optional: when a saved key could not be read the public route answered,
 * and `savedKeyUnread` says so under the results.
 */
type Lookup = { query: string; state: "waiting" }
  | { query: string; state: "done"; candidates: AssetLookupCandidate[]; savedKeyUnread: boolean }
  | { query: string; state: "failed"; reason: "offline" | "connection" | "busy" | "keyRejected" | "failed" };

/** Reasons fixed in Settings › Connections, where Try again alone would fail the same way. */
const FIXED_IN_CONNECTIONS = new Set(["connection", "keyRejected"]);
const DRAWER_DOCK_MIN_WIDTH = 900;

export type FollowingPageProps = {
  bridge: LoupistBridge;
  loupist: LoupistSummary;
  /** Opens Settings › Connections, where Asset lookup is switched on. */
  onOpenConnections?: (connectionId?: string) => void;
  /** Puts a request into Bot's composer without sending it. */
  onAskInChat?: (text: string) => void;
  /** Opens a scheduled task. The shell owns that navigation. */
  onOpenTask?: (taskId: string) => void;
  /** Bot's "Add assets to follow" opened the page: the field takes focus. */
  focusSearch?: boolean;
  /** Controlled selection for the right slide-over Agent Brief drawer. */
  selectedAsset?: AssetPageTarget | null;
  onSelectAsset?: (target: AssetPageTarget | null) => void;
  threads?: readonly ChatThread[];
  mapProcessing?: WorldProcessing["activity"];
  onOpenChat?: (threadId: string) => void;
  onOpenMap?: (entityId?: string) => void;
  onOpenLink?: (url: string) => void | Promise<void>;
  onOpenSource?: (recordId: string, passage?: KnowledgeLocation) => void;
  onChanged?: () => void;
};

/**
 * Following: one field, one scannable list, and a right slide-over Agent Brief drawer.
 * Typing filters the followed list locally and sends nothing. Enter, or "Search listings",
 * queries OpenFIGI once through the host (`asset_lookup`). Clicking any row opens its Agent
 * Brief drawer without leaving the list or losing scroll position.
 */
export function FollowingPage({
  bridge,
  loupist,
  onOpenConnections,
  onAskInChat,
  onOpenTask,
  focusSearch,
  selectedAsset,
  onSelectAsset,
  threads,
  mapProcessing,
  onOpenChat,
  onOpenMap,
  onOpenLink,
  onOpenSource,
  onChanged,
}: FollowingPageProps) {
  const { t, i18n: { language } } = useTranslation(["briefings", "assets", "connections"]);
  const loupistId = loupist.id;
  const collator = useMemo(() => new Intl.Collator(language), [language]);
  const online = useOnline();
  const initialCache = readFollowingCache(bridge, loupistId);

  const [assetNames, setAssetNames] = useState<AssetNameData>(() => initialCache?.assetNames ?? {});

  const shellRef = useRef<HTMLDivElement>(null);
  const [shellWidth, setShellWidth] = useState(0);
  const overlay = shellWidth < DRAWER_DOCK_MIN_WIDTH;
  const [internalSelectedAsset, setInternalSelectedAsset] = useState<AssetPageTarget | null>(null);
  const activeTarget = selectedAsset !== undefined ? selectedAsset : internalSelectedAsset;
  const drawerTarget = activeTarget && (!activeTarget.loupistId || activeTarget.loupistId === loupistId) ? activeTarget : null;

  const drawerOpen = drawerTarget !== null;

  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!drawerOpen || !shell) return;
    const fitDrawer = () => setShellWidth(shell.getBoundingClientRect().width);
    fitDrawer();
    const observer = new ResizeObserver(fitDrawer);
    observer.observe(shell);
    return () => observer.disconnect();
  }, [drawerOpen]);

  const [assets, setAssets] = useState<AssetRow[] | null>(() => initialCache?.assets ?? null);
  const [prices, setPrices] = useState<Map<string, AssetStoredPrice>>(() => initialCache ? new Map(initialCache.prices) : new Map());
  const draftingFromMenu = useRef(false);
  const [quoteState, setQuoteState] = useState<"loading" | "loaded" | "failed">(() => initialCache?.quoteState ?? "loading");
  const [quoteRevision, setQuoteRevision] = useState(0);
  const [tasks, setTasks] = useState<ScheduledTaskListItem[]>(() => initialCache?.tasks ?? []);
  const [tasksState, setTasksState] = useState<"loading" | "loaded" | "failed">(() => initialCache?.tasksState ?? "loading");
  const [tasksRevision, setTasksRevision] = useState(0);
  const [pages, setPages] = useState<Record<string, AssetPage | "failed">>(() => initialCache ? { ...initialCache.pages } : {});
  const [seriesMap, setSeriesMap] = useState<Record<string, AssetPricePoint[] | null>>(() => initialCache ? { ...initialCache.series } : {});
  const [parentSliceIds, setParentSliceIds] = useState<ReadonlySet<string>>(() => new Set(initialCache?.hydratedIds ?? []));
  const [listFailed, setListFailed] = useState(false);
  const [listRevision, setListRevision] = useState(0);
  const [hydratedRevision, setHydratedRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const [picks, setPicks] = useState<Readonly<Record<string, "adding" | "failed">>>({});
  const [removals, setRemovals] = useState<Readonly<Record<string, "pending" | "failed" | "tasksFailed" | "taskChanged" | "partialPaused">>>({});
  const [partialPausedIds, setPartialPausedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [stopAsk, setStopAsk] = useState<{ row: Row; dailyTask: ScheduledTaskListItem } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [view, setView] = useState<"list" | "ahead">("list");
  const fieldRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const rowIdsPrefix = useId();
  /** A newer submit or a cleared field drops an older answer. */
  const generation = useRef(0);
  /** After an add or a removal: the row to bring into view or focus, or the field. */
  const after = useRef<{ key: string; focus: boolean } | "field" | null>(null);
  const lastOpenedRowKeyRef = useRef<string | null>(null);
  const restoreFocusRef = useRef(false);
  const listboxId = useId();
  const hintId = useId();

  // A follow, an unfollow or a stored price change elsewhere reads the list again.
  useEffect(() => bridge.onAssetsChanged?.(() => setListRevision(value => value + 1)), [bridge]);
  const worldActivity = mapProcessing?.kind;
  const lastWorldActivity = useRef(worldActivity);
  useEffect(() => {
    if (lastWorldActivity.current === "building" && worldActivity === "idle") {
      setListRevision(value => value + 1);
    }
    lastWorldActivity.current = worldActivity;
  }, [worldActivity]);
  // Scheduled task mutations publish via inbox changes; invalidate task availability immediately.
  useEffect(() => bridge.onInboxChanged?.(event => {
    if (event.loupistId !== loupistId) return;
    setTasksState("loading");
    setTasksRevision(value => value + 1);
  }), [bridge, loupistId]);
  useEffect(() => { setPartialPausedIds(new Set()); }, [loupistId]);
  useEffect(() => {
    let live = true;
    void Promise.all([
      Promise.resolve().then(() => bridge.assetsList({ loupistId })),
      preloadAssetNames(bridge, loupistId, language, listRevision > 0),
    ])
      .then(async ([nextAssets, nameData]) => {
        if (!live) return;
        // Resolving a ticker to its World name can move other assets into the visible slice.
        const entityIds = { ...nameData?.entityIds };
        const resolvedLinks: Record<string, string | null> = {};
        const resolvedNames = { ...nameData, entityIds };
        const firstIds = () => sortNamedAssets(nextAssets, collator, asset => localAssetName(asset, resolvedNames, language))
          .slice(0, INITIAL_HYDRATE_LIMIT).map(({ asset }) => asset.assetId);
        const tickerRows = nextAssets.filter(asset => assetTicker(asset)?.toLowerCase() === asset.name.trim().toLowerCase());
        let pending = [...new Set([...firstIds(), ...tickerRows.map(asset => asset.assetId)])];
        const hydratedPages: Record<string, AssetPage | "failed"> = {};
        while (pending.length) {
          const batch = await hydrateAssetPages(bridge, loupistId, pending, () => live);
          if (!live) return;
          Object.assign(hydratedPages, batch);
          for (const [id, page] of Object.entries(batch)) {
            if (page !== "failed") resolvedLinks[id] = page.entityId ?? null;
          }
          Object.assign(entityIds, resolvedLinks);
          pending = firstIds().filter(id => !(id in hydratedPages));
        }
        rememberAssetEntities(bridge, loupistId, resolvedLinks);
        setAssetNames(resolvedNames);
        setParentSliceIds(new Set(Object.keys(hydratedPages)));
        setPages(current => ({ ...current, ...hydratedPages }));
        setAssets(nextAssets);
        setListFailed(false);
        setHydratedRevision(listRevision);
      })
      .catch(() => {
        if (!live) return;
        setListFailed(true);
        setHydratedRevision(listRevision);
      });
    return () => { live = false; };
  }, [bridge, loupistId, listRevision, language, collator]);

  useEffect(() => {
    if (assets === null) return;
    writeFollowingCache(bridge, loupistId, {
      assets,
      assetNames,
      prices,
      quoteState,
      tasks,
      tasksState,
      pages,
      series: seriesMap,
      hydratedIds: [...parentSliceIds],
    });
  }, [assets, assetNames, bridge, loupistId, pages, parentSliceIds, prices, quoteState, seriesMap, tasks, tasksState]);

  useEffect(() => {
    let live = true;
    setQuoteState(current => current === "loaded" ? "loaded" : "loading");
    void Promise.resolve().then(() => bridge.watchlistQuotes({ loupistId }))
      .then(quotes => {
        if (!live) return;
        setPrices(new Map(quotes.map(({ assetId, price }) => [assetId, price])));
        setQuoteState("loaded");
      })
      .catch(() => { if (live) setQuoteState("failed"); });
    return () => { live = false; };
  }, [bridge, loupistId, listRevision, quoteRevision]);

  useEffect(() => {
    let live = true;
    setTasksState("loading");
    void Promise.resolve().then(() => bridge.scheduledTasksList({ loupist_id: loupistId }))
      .then(next => {
        if (!live) return;
        setTasks(next);
        setTasksState("loaded");
        setRemovals(current => {
          const entries = Object.entries(current).filter(([, state]) => state !== "tasksFailed");
          return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
        });
      })
      .catch(() => { if (live) setTasksState("failed"); });
    return () => { live = false; };
  }, [bridge, loupistId, listRevision, tasksRevision]);

  const retryQuotes = useCallback(() => {
    setQuoteState("loading");
    setQuoteRevision(value => value + 1);
  }, []);

  const retryTasks = useCallback(() => {
    setTasksState("loading");
    setTasksRevision(value => value + 1);
  }, []);

  const selectAsset = useCallback((next: AssetPageTarget | null) => {
    if (next?.assetId) lastOpenedRowKeyRef.current = next.assetId;
    if (selectedAsset === undefined) setInternalSelectedAsset(next);
    onSelectAsset?.(next);
  }, [onSelectAsset, selectedAsset]);

  const closeDrawer = useCallback(() => {
    restoreFocusRef.current = true;
    if (drawerTarget?.assetId) lastOpenedRowKeyRef.current = drawerTarget.assetId;
    if (selectedAsset === undefined) setInternalSelectedAsset(null);
    onSelectAsset?.(null);
  }, [drawerTarget?.assetId, onSelectAsset, selectedAsset]);

  useEffect(() => {
    if (drawerTarget || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const targetId = lastOpenedRowKeyRef.current;
    requestAnimationFrame(() => {
      if (targetId && listRef.current) {
        const rowElement = [...listRef.current.querySelectorAll<HTMLElement>("[data-row-key]")]
          .find(item => item.dataset.rowKey === targetId);
        const openButton = rowElement?.querySelector<HTMLElement>(".following-open");
        if (openButton?.isConnected) {
          openButton.focus({ preventScroll: true });
          return;
        }
      }
      fieldRef.current?.focus({ preventScroll: true });
    });
  }, [drawerTarget]);

  const handlePageLoaded = useCallback((assetId: string, loaded: AssetPage | "failed") => {
    if (loaded !== "failed") {
      const entityId = loaded.entityId ?? null;
      rememberAssetEntities(bridge, loupistId, { [assetId]: entityId });
      setAssetNames(current => current.entityIds?.[assetId] === entityId ? current
        : { ...current, entityIds: { ...current.entityIds, [assetId]: entityId } });
    }
    setPages(current => current[assetId] === loaded ? current : { ...current, [assetId]: loaded });
  }, [bridge, loupistId]);

  const handleSeriesLoaded = useCallback((assetId: string, points: AssetPricePoint[] | null) => {
    setSeriesMap(current => current[assetId] === points ? current : { ...current, [assetId]: points });
  }, []);

  const listing = useMemo(() => listingLabel(language), [language]);
  const rows = useMemo((): Row[] => sortNamedAssets(assets ?? [], collator, asset => localAssetName(asset, assetNames, language))
    .map(({ asset, name }) => ({
      asset, name,
      identity: (asset.reference ? listing(asset.reference, true) : null) ?? t("following.nameOnly"),
    })), [assets, assetNames, collator, language, listing, t]);

  const trimmed = query.trim();
  const submitted = lookup?.query === trimmed ? lookup : null;
  const candidates = useMemo(() => submitted?.state === "done" ? submitted.candidates : [], [submitted]);
  const typedFollowed = useMemo(() => {
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    const exact = (name: string) => name.trim().toLowerCase() === lower;
    // Match the saved name first, using the same ID tie break as the host.
    const saved = rows.reduce<Row | null>((match, row) =>
      exact(row.asset.name) && (!match || row.asset.assetId < match.asset.assetId) ? row : match, null);
    const named = saved ?? rows.find(row => exact(row.name));
    if (named) return named;
    const listings = rows.filter(({ asset }) => asset.reference && [asset.reference.ticker ?? "", ...(asset.reference.aliases ?? [])].some(exact));
    return listings.length === 1 ? listings[0]! : null;
  }, [rows, trimmed]);

  const options = useMemo((): Option[] => {
    if (!trimmed) return [];
    const needle = trimmed.toLocaleLowerCase();
    // Typing filters what is followed already; nothing leaves the Mac until Enter.
    const local: Option[] = rows.filter(row => [row.name, row.asset.name, row.asset.reference?.ticker ?? "", ...(row.asset.reference?.aliases ?? [])].some(text => text.toLocaleLowerCase().includes(needle)))
      .map(row => ({ key: `f:${row.asset.assetId}`, kind: "followed", row }));
    const shown = new Set(local.map(option => option.kind === "followed" ? option.row.asset.assetId : ""));
    // A listing already followed is that row; it shows once, among the followed matches when typing found it.
    const found: Option[] = candidates.flatMap((candidate): Option[] => {
      const followed = rows.find(row => row.asset.reference?.figi === candidate.figi) ?? null;
      return followed && shown.has(followed.asset.assetId) ? [] : [{ key: `c:${candidate.figi}`, kind: "candidate", candidate, followed }];
    });
    return [
      ...local,
      ...(submitted ? [] : [{ key: "search", kind: "search" } as const]),
      ...found,
      { key: "typed", kind: "typed", followed: typedFollowed },
    ];
  }, [trimmed, rows, candidates, submitted, typedFollowed]);

  // Following waits until the list is known, so "Following" on a result is never wrong; opening and searching need nothing.
  const pickable = (option: Option) => option.kind === "followed" || option.kind === "search" || option.followed !== null
    || (assets !== null && picks[option.key] !== "adding");
  const navigable = options.filter(pickable);
  const activeOption = navigable.find(option => option.key === active) ?? null;
  const optionId = (option: Option) => `${listboxId}-${options.indexOf(option)}`;

  // The field takes focus only when there is nothing to manage yet, or when Bot's card sent the user here.
  const focusedOnOpen = useRef(false);
  useEffect(() => {
    if (focusedOnOpen.current || (!focusSearch && assets === null)) return;
    focusedOnOpen.current = true;
    if (focusSearch || assets?.length === 0) fieldRef.current?.focus();
  }, [focusSearch, assets]);

  // After an add, the new row comes into view; after a removal, focus moves to a neighbouring row or the field.
  useEffect(() => {
    const target = after.current;
    if (!target || trimmed) return;
    after.current = null;
    if (target === "field") { fieldRef.current?.focus(); return; }
    const row = [...listRef.current?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []].find(item => item.dataset.rowKey === target.key);
    row?.scrollIntoView?.({ block: "nearest" });
    if (!target.focus) return;
    const open = row?.querySelector<HTMLElement>(".following-open");
    if (open) open.focus(); else fieldRef.current?.focus();
  }, [rows, trimmed]);

  const clearQuery = () => { generation.current += 1; setQuery(""); setActive(null); setLookup(null); fieldRef.current?.focus(); };

  const lookupFailureMessage = (reason: Extract<Lookup, { state: "failed" }>["reason"]) =>
    t(reason === "offline" && typedFollowed ? "following.lookup.offlineFollowed" : `following.lookup.${reason}`);

  /** Sends the submitted text once; a second Enter on the same answered text sends nothing. */
  const search = async () => {
    const text = trimmed;
    if (!text || (submitted && submitted.state !== "failed")) return;
    const current = ++generation.current;
    if (!online) {
      setLookup({ query: text, state: "failed", reason: "offline" });
      setAnnouncement(t(typedFollowed ? "following.lookup.offlineFollowed" : "following.lookup.offline"));
      return;
    }
    setLookup({ query: text, state: "waiting" });
    setActive(null);
    try {
      const { candidates: found, savedKeyUnread } = await bridge.assetLookup({ loupistId, query: text });
      if (current !== generation.current) return;
      setLookup({ query: text, state: "done", candidates: found, savedKeyUnread });
      const count = t("following.announce.count", { count: found.length, formattedCount: formatNumber(found.length) });
      setAnnouncement(savedKeyUnread ? `${count} ${t("following.lookup.keyUnreadable")}` : count);
    } catch (cause) {
      if (current !== generation.current) return;
      const code = commandErrorCode(cause);
      const reason = code === "credential_rejected" ? "keyRejected"
        : code === "offline" ? "offline"
        : code === "connection_unavailable" || code === "not_configured" ? "connection"
        : code === "rate_limited" ? "busy"
        : "failed";
      setLookup({ query: text, state: "failed", reason });
      setAnnouncement(lookupFailureMessage(reason));
    }
  };

  const followed = (row: AssetRow, name: string) => {
    // A listing another session saved meanwhile is the same row, not a second one.
    setAssets(current => [...(current ?? []).filter(item => item.assetId !== row.assetId), row]);
    generation.current += 1;
    setQuery(""); setActive(null); setLookup(null);
    after.current = { key: row.assetId, focus: false };
    fieldRef.current?.focus();
    setAnnouncement(t("following.announce.added", { name, loupist: loupist.name }));
  };

  const follow = async (option: Option & { kind: "candidate" | "typed" }) => {
    const name = option.kind === "candidate" ? option.candidate.name : trimmed.slice(0, NAME_MAX);
    setPicks(current => ({ ...current, [option.key]: "adding" }));
    try {
      const row = await bridge.assetFollowName(option.kind === "candidate"
        ? { loupistId, name, reference: { figi: option.candidate.figi, ticker: option.candidate.ticker, exchange: option.candidate.exchange, exchangeName: option.candidate.exchangeName, securityType: option.candidate.securityType } }
        : { loupistId, name });
      setPicks(current => { const { [option.key]: _, ...rest } = current; return rest; });
      followed(row, row.name || name);
    } catch {
      setPicks(current => ({ ...current, [option.key]: "failed" }));
      setAnnouncement(t("following.announce.addFailed", { name }));
    }
  };

  const activate = (option: Option) => {
    if (!pickable(option)) return;
    if (option.kind === "search") { void search(); return; }
    const row = option.kind === "followed" ? option.row : option.followed;
    if (row) {
      generation.current += 1;
      setQuery("");
      setActive(null);
      setLookup(null);
      selectAsset({ loupistId, assetId: row.asset.assetId, name: row.name, origin: "following" });
    } else if (option.kind !== "followed") {
      void follow(option);
    }
  };

  const move = (step: 1 | -1) => {
    if (!navigable.length) return;
    const index = navigable.findIndex(option => option.key === active);
    const next = navigable[index < 0 ? (step === 1 ? 0 : navigable.length - 1) : (index + step + navigable.length) % navigable.length]!;
    setActive(next.key);
    document.getElementById(optionId(next))?.scrollIntoView?.({ block: "nearest" });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Keys during composition belong to the input method: its Enter never searches.
    if (event.nativeEvent.isComposing || composing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!trimmed) return;
      event.preventDefault();
      move(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter") {
      if (!trimmed) return;
      event.preventDefault();
      // Enter picks the active option; otherwise it searches listings for the text.
      if (activeOption) activate(activeOption);
      else void search();
    } else if (event.key === "Escape") {
      if (activeOption) { event.preventDefault(); setActive(null); }
      else if (query) { event.preventDefault(); clearQuery(); }
    }
  };

  const stopFollowing = async (row: Row, pauseTask: ScheduledTaskListItem | null) => {
    const id = row.asset.assetId;
    const alreadyPaused = partialPausedIds.has(id) || removals[id] === "partialPaused";
    setStopAsk(null);
    setRemovals(current => ({ ...current, [id]: "pending" }));
    try {
      const outcome: import("../../contracts/assets").AssetUnfollowOutcome = bridge.assetUnfollowWithTrackDaily
        ? await bridge.assetUnfollowWithTrackDaily({
            loupistId,
            assetId: id,
            pause: !alreadyPaused && pauseTask ? { taskId: pauseTask.id, expectedRevision: pauseTask.revision } : undefined,
          })
        : await (async (): Promise<import("../../contracts/assets").AssetUnfollowOutcome> => {
            if (!alreadyPaused && pauseTask) {
              await bridge.scheduledTaskSetStatus({ loupist_id: loupistId, task_id: pauseTask.id, expected_revision: pauseTask.revision, status: "paused" });
            }
            await bridge.assetUnfollow({ loupistId, assetId: id });
            return { unfollowed: true, taskPaused: Boolean(!alreadyPaused && pauseTask) };
          })();
      if (outcome.unfollowed || outcome.issue === "not_followed") {
        const index = rows.findIndex(item => item.asset.assetId === id);
        const neighbour = rows[index + 1] ?? rows[index - 1];
        after.current = neighbour ? { key: neighbour.asset.assetId, focus: true } : "field";
        setAssets(current => (current ?? []).filter(item => item.assetId !== id));
        if (drawerTarget?.assetId === id) selectAsset(null);
        setPartialPausedIds(current => {
          if (!current.has(id)) return current;
          const next = new Set(current);
          next.delete(id);
          return next;
        });
        setRemovals(current => { const { [id]: _, ...rest } = current; return rest; });
        if (outcome.taskPaused) setTasksRevision(value => value + 1);
        setAnnouncement(i18n.t("assets:page.unfollowed", { name: row.name }));
      } else if (outcome.issue === "task_changed" || outcome.issue === "not_track_daily") {
        setTasksRevision(value => value + 1);
        setRemovals(current => ({ ...current, [id]: "taskChanged" }));
        setAnnouncement(t("following.stop.taskChanged", { name: row.name }));
      } else if (outcome.issue === "unfollow_failed" && (outcome.taskPaused || alreadyPaused)) {
        if (outcome.taskPaused) setTasksRevision(value => value + 1);
        setPartialPausedIds(current => new Set([...current, id]));
        setRemovals(current => ({ ...current, [id]: "partialPaused" }));
        setAnnouncement(t("following.stop.partialPaused", { name: row.name }));
      } else if (alreadyPaused) {
        setPartialPausedIds(current => new Set([...current, id]));
        setRemovals(current => ({ ...current, [id]: "partialPaused" }));
        setAnnouncement(t("following.stop.partialPaused", { name: row.name }));
      } else {
        setRemovals(current => ({ ...current, [id]: "failed" }));
        setAnnouncement(t("following.stop.failed", { name: row.name }));
      }
    } catch {
      if (alreadyPaused) {
        setPartialPausedIds(current => new Set([...current, id]));
        setRemovals(current => ({ ...current, [id]: "partialPaused" }));
        setAnnouncement(t("following.stop.partialPaused", { name: row.name }));
      } else {
        setRemovals(current => ({ ...current, [id]: "failed" }));
        setAnnouncement(t("following.stop.failed", { name: row.name }));
      }
    }
  };

  const requestStop = (row: Row) => {
    const id = row.asset.assetId;
    const state = removals[id];
    if (state === "pending") return;
    if (partialPausedIds.has(id) || state === "partialPaused") {
      void stopFollowing(row, null);
      return;
    }
    if (tasksState === "loading") return;
    if (tasksState === "failed") {
      setRemovals(current => ({ ...current, [id]: "tasksFailed" }));
      setAnnouncement(t("following.stop.tasksFailed", { name: row.name }));
      return;
    }
    const dailyTask = trackDailyFor(id, tasks)[0] ?? null;
    if (dailyTask) {
      draftingFromMenu.current = true;
      setStopAsk({ row, dailyTask });
    } else {
      void stopFollowing(row, null);
    }
  };

  const listFailure = <div role="alert" className="inline-error following-line" data-following-list-failed>
    <span>{t("following.loadFailed")}</span>{" "}<Button variant="outline" size="sm" onClick={() => setListRevision(value => value + 1)}>{t("retry")}</Button>
  </div>;

  const actionName = (option: Option) => {
    switch (option.kind) {
      case "followed": return t("following.action.open", { name: option.row.name });
      case "search": return t("following.action.search", { query: trimmed });
      case "typed": return option.followed ? t("following.action.open", { name: option.followed.name })
        : t("following.action.typed", { query: trimmed });
      case "candidate": return option.followed ? t("following.action.open", { name: option.followed.name })
        : t("following.action.follow", { name: option.candidate.name, listing: listing(option.candidate) ?? option.candidate.figi });
    }
  };

  const optionRow = (option: Option) => {
    const state = (option.kind === "typed" || option.kind === "candidate") && !option.followed ? picks[option.key] : undefined;
    const id = optionId(option);
    const [label, identity, status] = option.kind === "followed" ? [option.row.name, option.row.identity, t("following.result.followed")]
      : option.kind === "search" ? [t("following.search.listings", { query: trimmed }), null, null]
        : option.kind === "typed" ? (option.followed
          ? [t("following.typedOpen", { name: option.followed.name }), option.followed.identity, t("following.typedFollowed")]
          : [t("following.typed", { query: trimmed }), t("following.typedHint", { loupist: loupist.name }), null])
          : [option.candidate.name, listing(option.candidate), option.followed ? t("following.result.followed") : null];
    const statusText = state === "adding" ? t("following.result.adding") : state === "failed" ? t("following.result.addFailed")
      : status ?? (option.kind === "candidate" ? t("following.result.follow") : null);
    return <div key={option.key} id={id} role="option" className="following-option"
      aria-selected={option.key === activeOption?.key} aria-disabled={!pickable(option) || undefined} aria-label={actionName(option)}
      data-kind={option.kind} data-pick={state} data-figi={option.kind === "candidate" ? option.candidate.figi : undefined}
      onMouseDown={event => event.preventDefault()} onClick={() => activate(option)}>
      {option.kind === "search" ? <SearchIcon aria-hidden="true" className="following-create-icon size-4" /> : null}
      <span className="following-names">
        <span className="following-name" title={label}>{label}</span>
        {identity ? <span className="following-identity gg-num">{identity}</span> : null}
      </span>
      {statusText ? <span className="following-status" data-tone={state === "failed" ? "negative" : undefined} data-action={(option.kind === "candidate" && !option.followed && !state) || undefined}>
        {state === "adding" ? <Spinner aria-hidden="true" role="presentation" /> : null}
        {statusText}{state === "failed" ? <> · <span className="following-retry">{t("retry")}</span></> : null}
      </span> : null}
    </div>;
  };

  const askBot = onAskInChat && !typedFollowed ? <Button variant="outline" size="sm" onClick={() => onAskInChat(t("following.askBot.draft", { query: trimmed }))}>{t("following.askBot.action")}</Button> : null;
  const lookupLine = () => {
    if (!submitted) return <p className="following-line following-note" data-lookup="idle">{t("following.search.enter")}</p>;
    if (submitted.state === "waiting") return <p className="following-line" role="status" data-lookup="waiting"><Spinner aria-hidden="true" role="presentation" />{t("following.lookup.searching")}</p>;
    if (submitted.state === "done") {
      const answered = submitted.candidates.length ? <p className="following-line following-note" data-lookup="done">{t("following.lookup.from")}</p>
        : <div className="following-line" data-lookup="none"><span>{t(typedFollowed ? "following.lookup.noneFollowed" : "following.lookup.none")}</span><span className="following-line-actions">{askBot}</span></div>;
      // The public route answered; the saved key that could not be read is fixed in Connections.
      return submitted.savedKeyUnread ? <>
        {answered}
        <div className="following-line" data-lookup-key="unread">
          <span>{t("following.lookup.keyUnreadable")}</span>
          {onOpenConnections ? <span className="following-line-actions"><Button variant="outline" size="sm" onClick={() => onOpenConnections("openfigi.lookup")}>{t("following.openConnections")}</Button></span> : null}
        </div>
      </> : answered;
    }
    const inConnections = FIXED_IN_CONNECTIONS.has(submitted.reason);
    return <div className="following-line" data-lookup={submitted.reason}>
      <span>{lookupFailureMessage(submitted.reason)}</span>
      <span className="following-line-actions">
        {inConnections ? null : <Button variant="outline" size="sm" onClick={() => void search()}>{t("retry")}</Button>}
        {inConnections && onOpenConnections ? <Button variant="outline" size="sm" onClick={() => onOpenConnections("openfigi.lookup")}>{t("following.openConnections")}</Button> : null}
      </span>
    </div>;
  };

  const resting = assets === null
    ? listFailed ? listFailure : <p className="following-line" role="status" data-following-loading><Spinner aria-hidden="true" role="presentation" />{t("following.loading")}</p>
    : <>
      {listFailed ? listFailure : null}
      {quoteState === "failed" && rows.length > 0 ? <div role="alert" className="inline-error following-line" data-following-quotes-failed>
        <span>{t("following.quoteLoadFailed")}</span>{" "}<Button variant="outline" size="sm" onClick={retryQuotes}>{t("retry")}</Button>
      </div> : null}
      {rows.length === 0 ? <EmptyState className="following-empty" title={t("following.emptyTitle")} description={t("following.emptyBody", { loupist: loupist.name })} />
        : <ul className="following-list" aria-label={t("following.listLabel")}>
          {rows.map(row => {
            const id = row.asset.assetId;
            const removal = removals[id];
            const price = prices.get(id);
            const ticker = assetTicker(row.asset);
            const subject = questionSubject(row.name, ticker);
            const nameId = `${rowIdsPrefix}-${id}-name`;
            const isSelected = Boolean(drawerTarget && (
              (drawerTarget.assetId && drawerTarget.assetId === id)
              || (!drawerTarget.assetId && drawerTarget.ticker && ticker && drawerTarget.ticker.toLowerCase() === ticker.toLowerCase())
            ));
            const errorMessage = removal === "tasksFailed" ? t("following.stop.tasksFailed", { name: row.name })
              : removal === "taskChanged" ? t("following.stop.taskChanged", { name: row.name })
              : removal === "partialPaused" ? t("following.stop.partialPaused", { name: row.name })
              : removal === "failed" ? t("following.stop.failed", { name: row.name })
              : null;
            return <li key={id} className="following-row" data-row-key={id} data-ticker={ticker ?? undefined}
              data-selected={isSelected || undefined} data-removing={removal === "pending" || undefined}>
              <FollowingFacts key={loupistId} bridge={bridge} loupistId={loupistId} row={row} loupistName={loupist.name} listRevision={hydratedRevision}
                hydrating={hydratedRevision !== listRevision}
                price={price} quoteState={quoteState} onRetryQuotes={retryQuotes} tasks={tasks} nameId={nameId} isSelected={isSelected}
                parentPage={pages[id]} initialSeries={seriesMap[id]} hydratedByParent={parentSliceIds.has(id)}
                onPageLoaded={handlePageLoaded} onSeriesLoaded={handleSeriesLoaded}
                onSelect={() => selectAsset({ loupistId, assetId: id, name: row.name, origin: "following" })} />
              <div className="following-row-actions">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={t("following.row.more", { name: row.name })}
                    onClick={() => { draftingFromMenu.current = false; }}>
                    <EllipsisIcon aria-hidden="true" />
                  </Button></DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-max" onCloseAutoFocus={event => {
                    if (draftingFromMenu.current) { event.preventDefault(); draftingFromMenu.current = false; }
                  }}>
                    {onAskInChat ? <>
                      <DropdownMenuItem onSelect={() => {
                        draftingFromMenu.current = true;
                        try { onAskInChat(i18n.t("assets:drawer.drafts.ask", { subject })); } catch (error) { draftingFromMenu.current = false; throw error; }
                      }}>{t("following.row.askBot", { loupist: loupist.name })}</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => {
                        draftingFromMenu.current = true;
                        try { onAskInChat(t("schedule.assetBot.starterMovesPrompt", { subject })); } catch (error) { draftingFromMenu.current = false; throw error; }
                      }}>{t("following.row.delegate")}</DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </> : null}
                    <DropdownMenuItem variant="destructive" disabled={removal === "pending" || (tasksState === "loading" && !partialPausedIds.has(id) && removal !== "partialPaused")}
                      onSelect={() => requestStop(row)}>{t("following.stop.action")}</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              {errorMessage ? <p role="alert" className="following-row-error">
                {errorMessage}{" "}<Button variant="link" size="sm" onClick={() => { if (removal === "tasksFailed") retryTasks(); else requestStop(row); }}>{t("retry")}</Button>
              </p> : null}
            </li>;
          })}
        </ul>}
    </>;

  return <div ref={shellRef} className="following-shell" data-testid="following-page"
    data-drawer-open={drawerOpen || undefined} data-drawer-placement={drawerOpen && overlay ? "overlay" : undefined}>
    <section className="following-pane" aria-labelledby="current-location" inert={drawerOpen && overlay}>
      <SegmentedControl className="following-view" value={view} onValueChange={value => setView(value as "list" | "ahead")} aria-label={t("following.view.label")}>
        <SegmentedControlItem value="list">{t("following.view.list")}</SegmentedControlItem>
        <SegmentedControlItem value="ahead">{t("following.view.ahead")}</SegmentedControlItem>
      </SegmentedControl>
      <div className="following-search">
        <InputGroup className="following-field">
          <InputGroupAddon align="inline-start">
            <SearchIcon aria-hidden="true" />
          </InputGroupAddon>
          <Input ref={fieldRef} type="text" data-slot="input-group-control" className="following-input" value={query} maxLength={QUERY_MAX}
            role="combobox" aria-autocomplete="list" aria-expanded={Boolean(trimmed) && options.length > 0} aria-controls={trimmed ? listboxId : undefined}
            aria-activedescendant={activeOption ? optionId(activeOption) : undefined}
            aria-label={t("following.search.label")} aria-describedby={hintId} placeholder={t("following.search.label")} autoComplete="off" spellCheck={false}
            onChange={event => { setQuery(event.target.value); setActive(null); }}
            onCompositionStart={() => setComposing(true)} onCompositionEnd={event => { setComposing(false); setQuery(event.currentTarget.value); }}
            onKeyDown={onKeyDown} />
          {query ? <InputGroupAddon align="inline-end">
            <InputGroupButton size="icon-xs" aria-label={t("following.search.clear")} onClick={clearQuery}><XIcon aria-hidden="true" /></InputGroupButton>
          </InputGroupAddon> : null}
        </InputGroup>
      </div>
      <div ref={listRef} className="following-body" aria-busy={assets === null && !listFailed}>
        {view === "ahead" && !trimmed ? <FollowingAhead bridge={bridge} loupistId={loupistId} assets={assets} onOpenTask={onOpenTask}
          onSelectAsset={target => selectAsset({ ...target, origin: "following" })} /> : trimmed ? <>
          {listFailed && assets === null ? listFailure : null}
          <div id={listboxId} role="listbox" aria-label={t("following.search.results")} className="following-results">
            {options.map(optionRow)}
          </div>
          {lookupLine()}
        </> : resting}
      </div>
      {/* What typing and Enter do, for a screen reader; sighted users read it under the results. */}
      <p id={hintId} className="sr-only">{t("following.search.hint")}</p>
      <p className="sr-only" aria-live="polite">{announcement}</p>
      <UnfollowDailyDialog name={stopAsk?.row.name ?? ""} open={stopAsk !== null} onCancel={() => setStopAsk(null)} onConfirm={pause => { if (stopAsk) void stopFollowing(stopAsk.row, pause ? stopAsk.dailyTask : null); }} />
    </section>
    {drawerTarget ? <AssetBriefDrawer
      bridge={bridge}
      loupist={loupist}
      target={drawerTarget}
      dockedShellWidth={overlay ? undefined : shellWidth}
      threads={threads}
      tasks={tasks}
      mapProcessing={mapProcessing}
      onClose={closeDrawer}
      onAsk={onAskInChat}
      onOpenChat={onOpenChat}
      onOpenMap={onOpenMap}
      onOpenLink={onOpenLink}
      onOpenSource={onOpenSource}
      onOpenConnections={onOpenConnections}
      onOpenTask={onOpenTask}
      onChanged={() => { setListRevision(value => value + 1); onChanged?.(); }}
      onTasksChanged={() => setTasksRevision(value => value + 1)}
    /> : null}
  </div>;
}

function sortNamedAssets(assets: readonly AssetRow[], collator: Intl.Collator, nameOf: (asset: AssetNameInput) => string) {
  return assets.map(asset => ({
    asset,
    name: nameOf({
      name: asset.name,
      assetId: asset.assetId,
      symbol: assetTicker(asset) ?? undefined,
      market: asset.reference?.exchange,
      aliases: asset.reference?.aliases,
    }),
  })).sort((a, b) => collator.compare(a.name, b.name) || collator.compare(a.asset.assetId, b.asset.assetId));
}

function selectVerifiedQuote(
  batchPrice: AssetStoredPrice | undefined,
  pagePrice: AssetStoredPrice | null | undefined,
  batchFailed: boolean,
): AssetStoredPrice | undefined {
  if (!batchPrice) return pagePrice ?? undefined;
  if (!pagePrice) return batchPrice;
  if (!batchFailed) return batchPrice;
  const compatibleCurrency = !batchPrice.currency || !pagePrice.currency || batchPrice.currency === pagePrice.currency;
  if (!compatibleCurrency) return batchPrice;
  const pageDate = normalizePriceDate(pagePrice.date);
  const batchDate = normalizePriceDate(batchPrice.date);
  if (pageDate > batchDate) return pagePrice;
  if (pageDate === batchDate && batchPrice.currencySource === "none" && pagePrice.currencySource !== "none") return pagePrice;
  return batchPrice;
}

function FollowingFacts({ bridge, loupistId, listRevision, hydrating, price, quoteState, onRetryQuotes, tasks, row, loupistName, nameId, isSelected, parentPage, initialSeries, hydratedByParent, onPageLoaded, onSeriesLoaded, onSelect }: {
  bridge: LoupistBridge;
  loupistId: string;
  row: Row;
  loupistName: string;
  listRevision: number;
  hydrating: boolean;
  price?: AssetStoredPrice;
  quoteState: "loading" | "loaded" | "failed";
  onRetryQuotes: () => void;
  tasks: readonly ScheduledTaskListItem[];
  nameId: string;
  isSelected: boolean;
  parentPage?: AssetPage | "failed";
  initialSeries?: AssetPricePoint[] | null;
  hydratedByParent: boolean;
  onPageLoaded: (assetId: string, loaded: AssetPage | "failed") => void;
  onSeriesLoaded: (assetId: string, points: AssetPricePoint[] | null) => void;
  onSelect: () => void;
}) {
  const { t, i18n: { language } } = useTranslation(["briefings", "assets"]);
  const assetId = row.asset.assetId;
  const ticker = assetTicker(row.asset);
  const exchange = row.asset.reference?.exchange;
  const [series, setSeries] = useState<AssetPricePoint[] | null | undefined>(() => initialSeries);
  const [attempt, setAttempt] = useState(0);
  const lastRead = useRef({ attempt: 0, revision: -1 });
  const page = parentPage;
  const pagePrice = page !== "failed" ? page?.currentPrice : undefined;
  const resolvedPrice = selectVerifiedQuote(price, pagePrice, quoteState === "failed");
  const hasPrice = Boolean(resolvedPrice);
  // Only fetch here for retry attempts or rows beyond the initial pre-hydrated slice, avoiding duplicate reads.
  useEffect(() => {
    const needsRetry = attempt > lastRead.current.attempt;
    const needsLazyRead = !hydratedByParent && lastRead.current.revision !== listRevision;
    if (hydrating || (!needsRetry && !needsLazyRead)) return;
    let live = true;
    const publish = (loaded: AssetPage | "failed" | undefined) => {
      if (!live || !loaded) return;
      lastRead.current = { attempt, revision: listRevision };
      onPageLoaded(assetId, loaded);
    };
    void enqueueRowRead(() => live ? bridge.assetPageGet({ loupistId, assetId, storedOnly: true }) : Promise.resolve(undefined))
      .then(publish, () => publish("failed"));
    return () => { live = false; };
  }, [bridge, loupistId, assetId, listRevision, attempt, hydratedByParent, hydrating, onPageLoaded]);
  const resolvedPriceDate = resolvedPrice?.date;
  const resolvedPriceValue = resolvedPrice?.value;
  // Series acquisition runs independently once a price is known, so discovering a price never repeats assetPageGet.
  useEffect(() => {
    if (!hasPrice) return;
    let live = true;
    void enqueueRowRead(() => live ? bridge.assetPriceSeries({ loupistId, assetId, storedOnly: true }) : Promise.resolve(undefined))
      .then(points => {
        if (!live || points === undefined) return;
        setSeries(points);
        onSeriesLoaded(assetId, points);
      }, () => {
        if (!live) return;
        setSeries(null);
        onSeriesLoaded(assetId, null);
      });
    return () => { live = false; };
  }, [bridge, loupistId, assetId, hasPrice, resolvedPriceDate, resolvedPriceValue, listRevision, attempt, onSeriesLoaded]);
  const read = page !== "failed" && page ? page.read : null;
  const setup = page !== "failed" && page ? page.priceSetupRunning : false;
  const badges = page === "failed" ? [] : followingBadges(assetId, tasks);
  const highlight = page !== "failed" ? assetRowHighlight(page, { assetNames: [row.name, row.asset.name], language }) : null;
  const change = resolvedPrice && series ? priceChange(resolvedPrice, series, exchange) : null;
  const quoteCurrency = resolvedPrice?.currencySource === "none" ? undefined : resolvedPrice?.currency ?? undefined;
  const unstatedCurrency = !quoteCurrency && !isIndexSecurity(row.asset.reference?.securityType);
  const unseen = Boolean(read?.latestMove && read.latestMove.seenAtMs == null);
  const stale = page !== "failed" && (page?.savedRead?.state === "failed" || page?.savedRead?.state === "needs_connection");
  const statuses: ReactNode[] = [];
  if (unseen) statuses.push(<span key="new" className="following-thesis"><i className="following-move-dot" aria-hidden="true" />{t("following.newChange")}</span>);
  if (read?.latestMove) statuses.push(<VerdictChip key="verdict" verdict={read.verdict} />);
  for (const badge of badges) statuses.push(<span key={badge.kind} className="following-badge" data-failing={badge.failing || undefined}>
    {badge.failing ? t("following.checkFailing") : t(`following.badge.${badge.kind}`, { count: badge.count })}
  </span>);
  const providerLabel = resolvedPrice ? providerName(resolvedPrice.provider) : null;
  const content = <>
    <AssetTile name={row.name} symbol={ticker ?? undefined} size="sm" />
    <span className="following-names">
      <span className="following-title-line">
        <span id={nameId} className="following-name" title={row.name}>{row.name}</span>
      </span>
      <span className="following-identity gg-num">{row.identity}{!row.asset.reference && !resolvedPrice && setup ? " · " + t("following.nameLookup", { loupist: loupistName }) : ""}</span>
      {highlight ? <span className="following-highlight" title={highlight}>{highlight}</span> : null}
    </span>
    <span className="following-badges">{statuses.slice(0, 2)}{statuses.length > 2 ? <span className="following-badge">+{statuses.length - 2}<span className="sr-only"> {statuses.slice(2).map((statusNode, index) => <Fragment key={index}>{index > 0 ? " " : null}{statusNode}</Fragment>)}</span></span> : null}</span>
    <span className="following-quote">
      {resolvedPrice ? <>
        <span className="following-quote-value" title={unstatedCurrency ? t("following.currencyUnstated") : undefined}>
          <PriceText value={resolvedPrice.value} currency={quoteCurrency} digits="auto" />
          {unstatedCurrency ? <> ({t("following.currencyUnknown")})</> : null}
        </span>
        <small className="following-quote-meta">
          {change && !stale ? <ChangePill percent={change.percent} change={change.percent === null ? change.delta : undefined} currency={quoteCurrency} size="sm" /> : null}
          <span>{statedDate(resolvedPrice.date)}{providerLabel ? ` · ${providerLabel}` : ""}{stale ? ` · ${t("price.stale", { ns: "assets" })}` : ""}</span>
        </small>
      </> : setup && row.asset.reference ? <small className="following-quote-meta">{t("following.priceFinding")}</small> : null}
    </span>
  </>;
  const canRetry = page === "failed" || series === null || (!resolvedPrice && quoteState === "failed");
  return <>
    <button type="button" className="following-open" aria-current={isSelected ? "true" : undefined} onClick={onSelect}>{content}</button>
    {canRetry ? <p className="following-row-error" role="alert">{t("following.quoteRowFailed")}{" "}
      <Button variant="link" size="sm" onClick={() => { if (quoteState === "failed") onRetryQuotes(); setAttempt(value => value + 1); }}>{t("retry")}</Button>
    </p> : null}
  </>;
}
