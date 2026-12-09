import { attentionKey } from "./useAttention";
import { useCallback, useEffect, useRef, useState } from "react";
import type { LoupistSettingsSection } from "../components/agents/LoupistSettings";
import { SHARED_SECTION_ITEM } from "../components/sharing/SharedPacks";
import type { SettingResult } from "../components/settings/settingSearch";
import type { ConnectSheetTarget } from "../components/settings/ConnectSheet";
import type { AttentionItem } from "../contracts/attention";
import type { AssetPageTarget } from "../contracts/assets";
import type { PackAddResult, PackOpenResult } from "../contracts/sharing";
import { sameKnowledgeTarget } from "../knowledge/location";
import { sharingReleaseVisible } from "../sharing/releaseVisibility";
import type { GraphCamera, KnowledgeLocation, KnowledgeMapNode, LoupistBridge, ScheduledRun } from "../types";
import type { ChatSessions } from "./useChatSessions";
import type { LoupistDirectory } from "./useLoupistDirectory";
import type { PendingChatTarget } from "./useChatHandoffs";
import { useKnowledgeNavigation } from "./useKnowledgeNavigation";
import { availableSettingsSection, type AppDestinationId, type AppTab, type SettingsSection } from "./navigation";
import { RELEASE_CHAT_COVER } from "./releaseChatCover";
import { useAppSurface } from "./useAppSurface";

const CHAT_RETURN_TABS = new Set<AppTab>(["map", "lens", "following"]);

type LeaveGuard = (leave: () => void, cancel?: () => void, restoreFocus?: HTMLElement | null) => void;

export type ShellNavigationInput = {
  bridge: LoupistBridge;
  guardProfileLeave: LeaveGuard;
  userSkills: boolean;
  loupist: LoupistDirectory;
  chat: ChatSessions;
  refreshKnowledge: () => void;
  closePackLink: () => void;
  /** Assigned after deep links exist; pack review reads it when the user opens a pack. */
  clearDeepLink: () => void;
  /** Emits the target card selector when an attention row navigates into Chat. */
  onAttentionChatTarget?: (target: PendingChatTarget) => void;
};

/**
 * Shell pages, layers, and cross-Loupist routing. `useAppSurface` stays the surface
 * reducer; this hook owns the broadcast, settings, and knowledge routes around it.
 */
export function useShellNavigation({
  bridge,
  guardProfileLeave,
  userSkills,
  loupist,
  chat,
  refreshKnowledge,
  clearDeepLink,
  closePackLink,
  onAttentionChatTarget,
}: ShellNavigationInput) {
  const { loupists, selectedLoupist, loading, selectLoupist, keepCurrentLoupist, adoptLoupist } = loupist;
  const { setActiveThreadForLoupist } = chat;
  const selectedLoupistId = selectedLoupist?.id ?? null;
  const { surface, dispatch: dispatchSurface, navigationEpoch, setTab: setSurfaceTab, goTo } = useAppSurface();
  const setTab = useCallback((next: AppTab) => guardProfileLeave(() => setSurfaceTab(next)), [guardProfileLeave, setSurfaceTab]);
  const { tab } = surface;
  const surfaceKey = `${tab}:${Boolean(surface.loupistSettings)}:${surface.assetPage?.key ?? ""}:${surface.gallery}:${Boolean(surface.packReview)}`;
  const mountedSurface = useRef<string | null>(null);
  useEffect(() => {
    // The first commit only records the restored page. A mount event would dismiss
    // menus and occlude the native browser before the user has changed anything.
    if (mountedSurface.current === null) { mountedSurface.current = surfaceKey; return; }
    if (mountedSurface.current === surfaceKey) return;
    mountedSurface.current = surfaceKey;
    window.dispatchEvent(new CustomEvent("loupist:surface-change"));
  }, [surfaceKey]);
  /** Bot's "Add assets to follow" opens Following with its search field focused; any other way in leaves focus where it is. */
  const [followingSearchFocus, setFollowingSearchFocus] = useState(false);
  useEffect(() => { if (tab !== "following") setFollowingSearchFocus(false); }, [tab]);
  const [noteTrail, setNoteTrail] = useState<KnowledgeLocation[]>([]);
  const [noteReaderOpen, setNoteReaderOpen] = useState(false);
  const [selectedSettingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [settingsQuery, setSettingsQuery] = useState("");
  const [settingTarget, setSettingTarget] = useState<SettingResult>();
  const [indexedSettings, setIndexedSettings] = useState<Partial<Record<SettingsSection, SettingResult[]>>>({});
  useEffect(() => {
    if (tab === "settings") return;
    setSettingsQuery("");
    setSettingTarget(undefined);
    setIndexedSettings(previous => Object.keys(previous).length ? {} : previous);
  }, [tab]);
  const indexSettings = useCallback((section: SettingsSection, entries: SettingResult[]) => {
    setIndexedSettings(previous => ({ ...previous, [section]: entries }));
  }, []);
  const loupistSettingsReturnFocus = useRef<HTMLElement | null>(null);
  /** "What {Loupist} knows" in the Lens panel, optionally opened on one principle or method. */
  const [memoryPage, setMemoryPage] = useState<{ loupistId: string; item?: string; key: number } | null>(null);
  const [permissionNoticeRequest, setPermissionNoticeRequest] = useState(0);
  const [marketplaceEntryId, setMarketplaceEntryId] = useState<string | null>(null);
  /** A connect sheet a Chat error asked for; Settings › Models opens it once. */
  const [modelConnectTarget, setModelConnectTarget] = useState<ConnectSheetTarget | null>(null);
  const [modelReconnectProvider, setModelReconnectProvider] = useState<string | null>(null);
  const settingsSection = availableSettingsSection(selectedSettingsSection, userSkills);
  useEffect(() => {
    if (settingsSection !== selectedSettingsSection) setSettingsSection(settingsSection);
  }, [settingsSection, selectedSettingsSection]);
  const settingsReturnLoupistRef = useRef<string | null>(null);
  const settingsReturnTabRef = useRef<AppTab>("chat");
  useEffect(() => { if (tab !== "settings") settingsReturnLoupistRef.current = selectedLoupist?.id ?? null; }, [tab, selectedLoupist?.id]);
  const loupistSettingsTargetId = surface.loupistSettings?.loupistId;
  useEffect(() => {
    if (loupistSettingsTargetId && !loupists.some(item => item.id === loupistSettingsTargetId)) dispatchSurface({ type: "closeLoupistSettings" });
  }, [loupists, loupistSettingsTargetId, dispatchSurface]);
  const openLoupistSettings = async (id: string, remove: boolean, section?: LoupistSettingsSection) => {
    loupistSettingsReturnFocus.current = document.activeElement?.closest("[role=menu]") ? document.querySelector(".loupist-header-identity") : document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (id !== selectedLoupist?.id || loading) {
      const opened = await selectLoupist(id);
      if (!opened) return;
    }
    dispatchSurface({ type: "openLoupistSettings", loupistId: id, section, remove });
  };
  const openLoupistSettingsFor = (id: string, remove = false, section?: LoupistSettingsSection) => {
    if (!remove && id === loupistSettingsTargetId && section === surface.loupistSettings?.section) return;
    guardProfileLeave(() => { void openLoupistSettings(id, remove, section); });
  };
  const openSettings = useCallback((section?: SettingsSection, target: { entryId?: string | null } = {}) => guardProfileLeave(() => {
    if (section) setSettingsSection(availableSettingsSection(section, userSkills));
    if (target.entryId !== undefined) setMarketplaceEntryId(target.entryId);
    if (tab !== "settings") settingsReturnTabRef.current = tab;
    setTab("settings");
  }), [guardProfileLeave, tab, setTab, userSkills]);
  const openModelSettings = useCallback((target?: ConnectSheetTarget) => guardProfileLeave(() => {
    setModelConnectTarget(target ?? null);
    openSettings("model");
  }), [guardProfileLeave, openSettings]);
  const consumeModelConnectTarget = useCallback(() => setModelConnectTarget(null), []);
  const consumeModelReconnectProvider = useCallback(() => setModelReconnectProvider(null), []);
  const [inboxFocus, setInboxFocus] = useState<{ loupistId: string; runId: string | null; run?: ScheduledRun } | null>(null);
  const selectedLoupistIdRef = useRef(selectedLoupist?.id);
  selectedLoupistIdRef.current = selectedLoupist?.id;
  const inboxListenerRef = useRef({ guardProfileLeave, selectLoupist, setTab, setInboxFocus });
  inboxListenerRef.current = { guardProfileLeave, selectLoupist, setTab, setInboxFocus };
  useEffect(() => bridge.onInboxOpen(event => {
    const latest = inboxListenerRef.current;
    latest.guardProfileLeave(() => {
      void (async () => {
        if (event.loupistId !== selectedLoupistIdRef.current && !await latest.selectLoupist(event.loupistId)) return;
        latest.setInboxFocus(event);
        latest.setTab("schedule");
      })();
    });
  }), [bridge]);
  const [scheduledFocus, setScheduledFocus] = useState<{ loupistId: string; taskId: string } | null>(null);
  const showChat = useCallback(() => {
    setMemoryPage(null);
    dispatchSurface({ type: "closeLayers" });
    setNoteReaderOpen(false);
    setTab("chat");
  }, [dispatchSurface, setTab]);
  const memory = useKnowledgeNavigation(selectedLoupistId, tab === "map");
  const patchMap = memory.patch;
  const mapSurface = memory.navigation?.current.surface;
  const [mapVisit, setMapVisit] = useState<{ key: number; loupistId?: string; anchor?: string }>({ key: 0 });
  const startMapVisit = useCallback((location: KnowledgeLocation) => {
    const anchor = location.selection?.kind === "node" ? location.selection.id : undefined;
    setMapVisit(previous => ({ key: previous.key + 1, loupistId: location.loupistId, anchor }));
  }, []);
  const homeLoupistId = selectedLoupist?.id;
  const navigate = useCallback((destination: AppDestinationId) => guardProfileLeave(() => {
    setMemoryPage(null);
    dispatchSurface({ type: "closeAssetPage" });
    // ⌘1 is Home: the Loupist's home Thread (`home-{id}` on the host), not the last topic Chat.
    if (destination === "chat" && homeLoupistId) setActiveThreadForLoupist(homeLoupistId, `home-${homeLoupistId}`);
    if (destination === "map" && homeLoupistId) {
      const overview: KnowledgeLocation = { loupistId: homeLoupistId, surface: "world" };
      startMapVisit(overview);
      // Scope belongs to this visit; the graph inspector, list and Library keep their locations.
      if (!mapSurface || mapSurface === "home" || mapSurface === "lens") patchMap(overview);
    }
    goTo(destination);
  }), [guardProfileLeave, dispatchSurface, goTo, homeLoupistId, mapSurface, patchMap, setActiveThreadForLoupist, startMapVisit]);
  const lens = useKnowledgeNavigation(selectedLoupistId, tab === "lens");
  const { open: openMemory, back: backMemory, navigation: memoryNavigation } = memory;
  const { open: openLens } = lens;
  const noteLocation = noteReaderOpen && noteTrail.at(-1)?.loupistId === selectedLoupistId ? noteTrail.at(-1) : undefined;
  useEffect(() => { setNoteTrail([]); setNoteReaderOpen(false); }, [selectedLoupistId]);
  useEffect(() => { dispatchSurface({ type: "keepAssetPageFor", loupistId: selectedLoupistId }); }, [selectedLoupistId, dispatchSurface]);
  useEffect(() => { setMemoryPage(current => current && current.loupistId !== selectedLoupistId ? null : current); }, [selectedLoupistId]);
  const [pageFromChat, setPageFromChat] = useState(false);
  const priorTab = useRef(tab);
  useEffect(() => {
    const prior = priorTab.current;
    priorTab.current = tab;
    if (prior === "map" && tab !== "map") setMapVisit(previous => ({ key: previous.key + 1 }));
    if (!CHAT_RETURN_TABS.has(tab)) setPageFromChat(false);
    else if (prior === "chat") setPageFromChat(true);
    else if (!CHAT_RETURN_TABS.has(prior)) setPageFromChat(false);
  }, [tab]);
  const { assetPage } = surface;
  const assetOpenerRef = useRef<HTMLElement | null>(null);
  const restoreAssetFocusRef = useRef(false);
  const closeAssetPage = useCallback((options?: { restoreFocus?: boolean }) => {
    restoreAssetFocusRef.current = Boolean(options?.restoreFocus);
    dispatchSurface({ type: "closeAssetPage" });
  }, [dispatchSurface]);
  const assetPageKey = assetPage?.key;
  const nameAssetPage = useCallback((name: string) => { if (assetPageKey !== undefined) dispatchSurface({ type: "nameAssetPage", key: assetPageKey, name }); }, [assetPageKey, dispatchSurface]);
  const openAssetPage = useCallback((target: AssetPageTarget) => guardProfileLeave(() => {
    if (target.loupistId !== selectedLoupistId) return;
    if (!surface.assetPage && document.activeElement instanceof HTMLElement) {
      assetOpenerRef.current = document.activeElement;
    }
    restoreAssetFocusRef.current = false;
    setMemoryPage(null);
    dispatchSurface({ type: "openAssetPage", page: { ...target, key: Date.now() } });
  }), [guardProfileLeave, selectedLoupistId, surface.assetPage, dispatchSurface]);
  useEffect(() => {
    if (surface.assetPage || surface.loupistSettings || surface.gallery || surface.packReview) return;
    if (!restoreAssetFocusRef.current) return;
    restoreAssetFocusRef.current = false;
    const opener = assetOpenerRef.current;
    assetOpenerRef.current = null;
    requestAnimationFrame(() => {
      if (opener?.isConnected && !opener.closest("[inert], [aria-hidden='true']")) {
        opener.focus({ preventScroll: true });
        return;
      }
      document.querySelector<HTMLElement>(".app-stage-view :is(button:not(:disabled), input:not(:disabled), [tabindex='0'], h1[tabindex='-1'])")?.focus({ preventScroll: true });
    });
  }, [surface.assetPage, surface.loupistSettings, surface.gallery, surface.packReview]);
  const openPackReview = useCallback((result: PackOpenResult, use = false) => {
    closePackLink();
    clearDeepLink();
    setMemoryPage(null);
    dispatchSurface({ type: "openPackReview", result, use });
  }, [closePackLink, clearDeepLink, dispatchSurface]);
  /** A shared Loupist was added: that Loupist opens on "What {Loupist} knows" with its suggestions on top. */
  const landSharedLoupist = useCallback(async ({ loupistId }: PackAddResult) => {
    dispatchSurface({ type: "closePackReview" });
    dispatchSurface({ type: "closeGallery" });
    if (loupistId !== selectedLoupistId) {
      const added = (await bridge.loupistList().catch(() => [])).find(item => item.id === loupistId);
      const opened = added ? await adoptLoupist(added) : await selectLoupist(loupistId);
      if (!opened) return;
    }
    setTab("lens");
    setMemoryPage(current => ({ loupistId, key: (current?.key ?? 0) + 1 }));
    refreshKnowledge();
  }, [bridge, adoptLoupist, selectLoupist, selectedLoupistId, dispatchSurface, setTab, refreshKnowledge]);
  const openWhatItKnows = useCallback((item?: string) => {
    if (!selectedLoupistId) return;
    dispatchSurface({ type: "closeLayers" });
    setMemoryPage(current => ({ loupistId: selectedLoupistId, item, key: (current?.key ?? 0) + 1 }));
    setTab("lens");
  }, [selectedLoupistId, dispatchSurface, setTab]);
  const openKnowledgePage = useCallback((next: KnowledgeLocation, camera?: GraphCamera) => {
    if (next.loupistId !== selectedLoupistId) return;
    if (next.surface === "lens") {
      if (next.recordId === SHARED_SECTION_ITEM) { openWhatItKnows(sharingReleaseVisible() ? next.recordId : undefined); return; }
      setMemoryPage(null); setNoteReaderOpen(false); dispatchSurface({ type: "closeAssetPage" });
      openLens(next); setTab("lens"); return;
    }
    if (next.surface === "note" && tab === "map" && !noteReaderOpen && !memoryPage) {
      setNoteTrail([]);
      openMemory(next, camera);
      return;
    }
    if (next.surface === "note") {
      setNoteTrail((current) => [...(noteReaderOpen ? current.filter((item) => item.loupistId === next.loupistId) : []), next]);
      setNoteReaderOpen(true);
      return;
    }
    if (noteLocation) openMemory(noteLocation, camera);
    setNoteReaderOpen(false);
    setMemoryPage(null);
    if (next.surface === "world") startMapVisit(next);
    openMemory(next, camera);
    setTab("map");
  }, [openMemory, openLens, startMapVisit, setTab, dispatchSurface, selectedLoupistId, noteReaderOpen, noteLocation, openWhatItKnows, memoryPage, tab]);
  const [pendingLearningLocation, setPendingLearningLocation] = useState<KnowledgeLocation>();
  useEffect(() => {
    if (!pendingLearningLocation || pendingLearningLocation.loupistId !== selectedLoupistId) return;
    if (pendingLearningLocation.surface === "lens") openLens(pendingLearningLocation);
    else {
      if (pendingLearningLocation.surface === "world") startMapVisit(pendingLearningLocation);
      openMemory(pendingLearningLocation);
    }
    setPendingLearningLocation(undefined);
  }, [pendingLearningLocation, selectedLoupistId, openMemory, openLens, startMapVisit]);
  const showLearnedMethod = async (loupistId: string, recordId: string) => {
    if (loupistId !== selectedLoupistId && !await selectLoupist(loupistId)) throw new Error("Loupist unavailable");
    setNoteReaderOpen(false); setMemoryPage(null); dispatchSurface({ type: "closeAssetPage" });
    setPendingLearningLocation({ loupistId, surface: "lens", recordId });
    setTab("lens");
  };
  const openLearnedMethod = (loupistId: string, recordId: string) => new Promise<boolean>((resolve, reject) => {
    guardProfileLeave(() => { void showLearnedMethod(loupistId, recordId).then(() => resolve(true), reject); }, () => resolve(false));
  });
  const backKnowledgePage = useCallback(() => {
    const previous = memoryNavigation?.past.at(-1);
    if (!previous) return;
    if (previous.surface === "note" && noteTrail.some((note) => sameKnowledgeTarget(note, previous))) {
      backMemory();
      backMemory();
      if (noteTrail.at(-1) !== previous) setNoteTrail([previous]);
      setNoteReaderOpen(true);
      const origin = memoryNavigation?.past.at(-2);
      if (origin) setTab("map");
      return;
    }
    backMemory();
    setTab("map");
  }, [backMemory, memoryNavigation, noteTrail, setTab]);
  const selectLoupistFromNavigation = useCallback(async (loupistId: string, threadId?: string): Promise<boolean> => {
    dispatchSurface({ type: "closeLoupistSettings" });
    if (loupistId === selectedLoupistId && !loading) {
      keepCurrentLoupist();
      if (threadId) setActiveThreadForLoupist(loupistId, threadId);
      return true;
    }
    const epoch = navigationEpoch.current;
    const selected = await selectLoupist(loupistId, threadId);
    if (!selected || epoch !== navigationEpoch.current) return false;
    return true;
  }, [dispatchSurface, selectedLoupistId, loading, keepCurrentLoupist, setActiveThreadForLoupist, selectLoupist, navigationEpoch]);
  // Another Loupist's palette result waits for that switch. A failed or superseded
  // switch must not leave the previous Loupist on the target page.
  const openPaletteMapNode = async (loupistId: string, node: KnowledgeMapNode) => {
    const location: KnowledgeLocation = { loupistId, surface: "world", recordId: node.recordId, objectId: node.id, selection: { kind: "node", id: node.id } };
    if (loupistId === selectedLoupistId) { openKnowledgePage(location); return; }
    const epoch = navigationEpoch.current;
    dispatchSurface({ type: "closeLoupistSettings" });
    if (!await selectLoupist(loupistId)) return;
    if (epoch !== navigationEpoch.current) return;
    setNoteReaderOpen(false);
    setMemoryPage(null);
    setPendingLearningLocation(location);
    setTab("map");
  };
  const openPalettePrinciple = async (loupistId: string, recordId: string) => {
    if (loupistId === selectedLoupistId) { openWhatItKnows(recordId); return; }
    const epoch = navigationEpoch.current;
    dispatchSurface({ type: "closeLoupistSettings" });
    if (!await selectLoupist(loupistId)) return;
    if (epoch !== navigationEpoch.current) return;
    setMemoryPage({ loupistId, item: recordId, key: Date.now() });
    setTab("lens");
  };
  const openScheduledResult = async (loupistId: string, runId: string) => {
    if (loupistId !== selectedLoupistId) {
      const epoch = navigationEpoch.current;
      dispatchSurface({ type: "closeLoupistSettings" });
      if (!await selectLoupist(loupistId)) return;
      if (epoch !== navigationEpoch.current) return;
    }
    setInboxFocus({ loupistId, runId });
    setTab("schedule");
  };
  const openPaletteThread = async (loupistId: string, threadId: string) => {
    if (!await selectLoupistFromNavigation(loupistId, threadId)) return;
    setTab("chat");
  };
  const openAttention = async (item: AttentionItem) => {
    if (item.kind === "accountAttention") {
      setModelReconnectProvider(item.providerId ?? item.recordId);
      openSettings("model");
      return;
    }
    if (item.kind === "savedKeyPermission") {
      setPermissionNoticeRequest((value) => value + 1);
      openSettings("connections", { entryId: null });
      return;
    }
    if (item.kind === "unreadResults" && item.runId) {
      await openScheduledResult(item.loupistId, item.runId);
      return;
    }
    if (item.kind === "lineCrossed" && item.recordId) {
      if (!await selectLoupistFromNavigation(item.loupistId)) return;
      setMemoryPage(null);
      dispatchSurface({ type: "openAssetPage", page: { loupistId: item.loupistId, assetId: item.recordId, name: item.title, key: Date.now() } });
      return;
    }
    if ((item.kind === "approval" || item.kind === "interactiveApproval" || item.kind === "question" || item.kind === "offer" || item.kind === "ask" || item.kind === "handoffQuestion") && item.chatId) {
      if (!await selectLoupistFromNavigation(item.loupistId, item.chatId)) return;
      showChat();
      // The sheet's inert flag is cleared in this turn, before the card is focused.
      window.dispatchEvent(new Event(RELEASE_CHAT_COVER));
      const selector = item.kind === "ask" && item.recordId
        ? `[data-ask="${CSS.escape(item.recordId)}"]`
        : item.kind === "offer" && item.recordId
          ? `[data-offer="${CSS.escape(item.recordId)}"]`
          : item.kind === "handoffQuestion" && item.recordId
            ? `[data-message-id="${CSS.escape(item.messageId ?? item.recordId)}"]`
            : `[data-attention-key="${CSS.escape(attentionKey(item))}"]`;
      if (selector) {
        onAttentionChatTarget?.({
          loupistId: item.loupistId,
          threadId: item.chatId,
          selector,
          ...(item.kind === "handoffQuestion" && item.recordId ? { questionDraft: { id: item.recordId, text: item.title } } : {}),
          focusInteractive: true,
          epoch: navigationEpoch.current,
        });
      }
      return;
    }
    if (item.kind === "checkDue" && item.recordId) {
      if (!await selectLoupistFromNavigation(item.loupistId)) return;
      setPendingLearningLocation({ loupistId: item.loupistId, surface: "note", objectId: item.recordId, selection: { kind: "journal", journalId: item.recordId } });
      setTab("map");
      return;
    }
    if (!await selectLoupistFromNavigation(item.loupistId)) return;
    if ((item.kind === "proposal" || item.kind === "taskPaused" || item.kind === "triggerUpdate" || item.kind === "triggerFailing" || item.kind === "watchQuiet" || item.kind === "watchLoud") && item.recordId) {
      setScheduledFocus({ loupistId: item.loupistId, taskId: item.recordId });
    }
    setTab("schedule");
  };
  const changeSettingsSection = useCallback((section: SettingsSection, target?: SettingResult) => guardProfileLeave(() => {
    setSettingTarget(target);
    if (target?.subsection && selectedLoupistId) {
      dispatchSurface({ type: "openLoupistSettings", loupistId: selectedLoupistId, section: target.subsection, remove: false });
    } else {
      dispatchSurface({ type: "closeLoupistSettings" });
    }
    setMarketplaceEntryId(null);
    setSettingsSection(availableSettingsSection(section, userSkills));
  }), [guardProfileLeave, dispatchSurface, selectedLoupistId, userSkills]);
  const exitSettings = useCallback(() => guardProfileLeave(() => {
    if (settingsReturnLoupistRef.current) selectLoupistFromNavigation(settingsReturnLoupistRef.current);
    setTab(settingsReturnTabRef.current);
  }), [guardProfileLeave, selectLoupistFromNavigation, setTab]);

  return {
    surface, dispatchSurface, navigationEpoch, setTab, tab,
    followingSearchFocus, setFollowingSearchFocus,
    noteTrail, setNoteTrail, noteReaderOpen, setNoteReaderOpen, noteLocation,
    settingsQuery, setSettingsQuery, settingTarget, setSettingTarget, indexedSettings, setIndexedSettings, settingsSection, indexSettings, setSettingsSection,
    marketplaceEntryId, setMarketplaceEntryId, permissionNoticeRequest, modelConnectTarget, consumeModelConnectTarget,
    modelReconnectProvider, consumeModelReconnectProvider,
    openSettings, openModelSettings, loupistSettingsReturnFocus, memoryPage, setMemoryPage,
    inboxFocus, setInboxFocus, scheduledFocus, setScheduledFocus, showChat, mapVisit, memory, lens,
    navigate, pageFromChat, assetPage, closeAssetPage, nameAssetPage, openAssetPage, openPackReview, landSharedLoupist,
    openKnowledgePage, backKnowledgePage, openLearnedMethod, openLoupistSettingsFor, selectLoupistFromNavigation,
    openPaletteMapNode, openPalettePrinciple, openPaletteThread, openScheduledResult, openAttention, changeSettingsSection, exitSettings,
    pendingLearningLocation,
  };
}
