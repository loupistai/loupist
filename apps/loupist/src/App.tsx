import { chatTitle as displayThreadTitle, scheduledSessionOrigin } from "./app/chatTitle";
import { LaunchNotice } from "./components/onboarding/Notice";
import { useInboxCounts } from "./components/briefings/useInboxCounts";
import { LearningToasts, useLearningNotifications } from "./components/map/LearningToast";
import { Onboarding } from "./components/onboarding/Onboarding";
import i18n, { Trans, useTranslation } from "@/i18n";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createLoupistBridge } from "./bridge/tauriBridge";
import { FollowingPage } from "./components/briefings/FollowingPage";
import { requestLibrary } from "./components/map/libraryState";
import { ChatView } from "./components/ChatView";
import { DismissOnOpen, OpenProvider } from "./components/navigation/Open";
import { ExternalLinkError, useExternalLink } from "./components/navigation/ExternalLinkError";
import { externalUrl, type Open } from "./chat/navigation";
import { useAppOpen } from "./app/useAppOpen";
import { ScheduledSessionOrigin } from "./components/app/ScheduledSessionOrigin";
import { AppHeader } from "./components/app/AppHeader";
import { LoupistAvailabilityBoundary } from "./components/app/LoupistAvailabilityBoundary";
import { LegacyHoldingsNotice } from "./components/app/LegacyHoldingsNotice";
import { AppNavigation, useSidebarOpen } from "./components/app/AppNavigation";
import { workspaceOverlayMedia } from "./components/workspace/useWorkspacePanelResize";
import { ResearchReader } from "./components/knowledge/ResearchReader";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./components/ui/dialog";
import { Button } from "./components/ui/button";
import { ChatMapProvider } from "./components/workspace/ChatMapContext";
import { OpenEvidenceProvider } from "./components/chat/OpenEvidence";
import { ChatWorkspacePanel } from "./components/workspace/ChatWorkspacePanel";
import { ViewBoundary } from "./components/app/ViewBoundary";
import { useAppUpdate } from "./components/settings/useAppUpdate";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { Spinner } from "@/components/ui/spinner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SourceFaviconProvider } from "./components/chat/SourceFavicon";
import type {
  ChatThread,
  ScheduledRun,
  LoupistBridge,
  KnowledgePin,
  KnowledgeSourceSelectionRequest,
  KnowledgeLocation,
  KnowledgeMapNode,
  GraphCamera,
  ConfigScope,
} from "./types";
import { quoteChip } from "./chat/composerChips";
import { chartBlocks, gridBlocks } from "./chat/chartBlocks";
import { QuoteAsk } from "./components/chat/QuoteAsk";
import { chatComposer, focusComposerAtEnd } from "./components/chat/focusComposer";
import { useAttention, useFinishedWhileHidden, splitChatKey } from "./app/useAttention";
import type { AttentionItem } from "./contracts/attention";
import { notifyConfigurationChanged, useConfiguration } from "./app/useConfiguration";
import { ExtensionAvailabilityProvider, extensionAvailability } from "./app/extensionAvailability";
import { useLanguage } from "./i18n/useLanguage";
import { useTheme } from "./app/useTheme";
import { DisplayFxProvider, useDisplayFx } from "./app/useDisplayFx";
import { APP_DESTINATIONS, APP_PAGES, availableSettingsSection, settingsSections, isAppDestination, type AppDestinationId, type AppTab, type SettingsSection } from "./app/navigation";
import { surfaceView, useAppSurface } from "./app/useAppSurface";
import { useChatViewModel } from "./app/useChatViewModel";
import { chatSessionKey } from "./chat/sessionRegistry";
import { emptyWorkspaceSession } from "./chat/workspace";
import { EMPTY_CHAT_THREAD_ID, isEmptyChatThreadId } from "./app/emptyChat";
import { AppDialogs, useAppDialogs } from "./app/AppDialogs";
import { useChatSessions } from "./app/useChatSessions";
import { sameKnowledgeTarget } from "./knowledge/location";
import { useKnowledgeNavigation } from "./app/useKnowledgeNavigation";
import { useMapCatalog } from "./app/useMapCatalog";
import { useLoupistDirectory } from "./app/useLoupistDirectory";
import { useModelCatalog } from "./app/useModelCatalog";
import { useThreadActions } from "./app/useThreadActions";
import { useWorkspacePanel } from "./app/useWorkspacePanel";
import { useAppShortcuts } from "./app/useAppShortcuts";
import { GLOBAL_KEYS, shortcutFor, tabShortcut } from "./app/shortcuts";
import { chatMarkdown, exportFileName, utf8Bytes } from "./chat/exportChat";
import { printChat } from "./components/print/printDocuments";
import { commandErrorCode, errorMessage } from "./lib/errors";
import { CommandPalette, type PaletteAction, type PaletteGroup } from "./components/app/CommandPalette";
import { titledExport } from "./lib/exportTitle";
import { usePersistedChatDraft } from "./app/usePersistedChatDraft";
import { useChatDrafts } from "./app/useChatDrafts";
import { useFileDropGuard } from "./app/useFileDropGuard";
import { useScheduledRuns } from "./app/useScheduledRuns";
import { menuLanguage, useNativeMenu } from "./app/useNativeMenu";
import { useIsMobile } from "./hooks/use-mobile";
import { useLoupistVisit } from "./app/loupistVisit";
import type { ConnectSheetTarget } from "./components/settings/ConnectSheet";
import type { AssetPageTarget } from "./contracts/assets";
import { AssetPageOpenerProvider } from "./components/assets/assetOpener";
import type { SettingResult } from "./components/settings/settingSearch";
import { RequestTurnProvider } from "./components/memory/requestTurn";
import { LookBackProvider, lookBackDraft, type LookBackEntry } from "./components/knowledge/lookBack";
import { FixMemoryProvider } from "./components/memory/fixMemory";
import { SHARED_SECTION_ITEM } from "./components/sharing/SharedPacks";
import { sharingReleaseVisible } from "./sharing/releaseVisibility";
import { PackLinkDialog } from "./components/sharing/PackLinkDialog";
import { learnBlock, LearnRequestProvider } from "./components/briefings/LearnRequest";
import { DeepLinkConfirm, useDeepLinks } from "./components/sharing/DeepLinkConfirm";
import type { PackAddResult, PackOpenResult } from "./contracts/sharing";

import type { LoupistSettingsSection } from "./components/agents/LoupistSettings";
const LoupistSettings = lazy(() => import("./components/agents/LoupistSettings").then(module => ({ default: module.LoupistSettings })));
const MemoryPage = lazy(() => import("./components/memory/MemoryPage").then(module => ({ default: module.MemoryPage })));
const AssetPage = lazy(() => import("./components/assets/AssetPage").then(module => ({ default: module.AssetPage })));
const MemoryWorkspace = lazy(() => import("./components/knowledge/MemoryWorkspace").then(module => ({ default: module.MemoryWorkspace })));
const SettingsView = lazy(() => import("./components/SettingsView").then(module => ({ default: module.SettingsView })));
const ScheduleView = lazy(() => import("./components/briefings/ScheduleView").then(module => ({ default: module.ScheduleView })));
const PackReview = lazy(() => import("./components/sharing/PackReview").then(module => ({ default: module.PackReview })));
const Gallery = lazy(() => import("./components/sharing/Gallery").then(module => ({ default: module.Gallery })));

export function App(props: { bridge?: LoupistBridge }) {
  return <ViewBoundary name="Loupist" root><AppContent {...props} /></ViewBoundary>;
}

function AppContent({ bridge: providedBridge }: { bridge?: LoupistBridge }) {
  useTranslation();
  useFileDropGuard();
  const [bridge] = useState(() => providedBridge ?? createLoupistBridge());
  const appUpdate = useAppUpdate(bridge);
  const workspace = useWorkspacePanel(bridge);
  const { surface, dispatch: dispatchSurface, navigationEpoch: surfaceNavigationEpoch, setTab: setSurfaceTab, goTo } = useAppSurface();
  const profileDirty = useRef(false);
  const profileLeaveFocus = useRef<HTMLElement | null>(null);
  const pendingProfileLeave = useRef<{ leave: () => void; cancel?: () => void; restoreFocus?: HTMLElement | null } | null>(null);
  const [confirmProfileLeave, setConfirmProfileLeave] = useState(false);
  const onProfileDirtyChange = useCallback((dirty: boolean) => { profileDirty.current = dirty; }, []);
  const guardProfileLeave = useCallback((leave: () => void, cancel?: () => void, restoreFocus?: HTMLElement | null) => {
    if (pendingProfileLeave.current) { cancel?.(); return; }
    if (!profileDirty.current) { leave(); return; }
    profileLeaveFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    pendingProfileLeave.current = { leave, cancel, restoreFocus };
    setConfirmProfileLeave(true);
  }, []);
  const cancelProfileLeave = () => {
    pendingProfileLeave.current?.cancel?.();
    pendingProfileLeave.current = null;
    setConfirmProfileLeave(false);
  };
  const setTab = useCallback((next: AppTab) => guardProfileLeave(() => setSurfaceTab(next)), [guardProfileLeave, setSurfaceTab]);
  const { tab } = surface;
  const surfaceKey = `${tab}:${Boolean(surface.loupistSettings)}:${surface.assetPage?.key ?? ""}:${surface.gallery}:${Boolean(surface.packReview)}`;
  const mountedSurface = useRef<string | null>(null);
  useEffect(() => {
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
  // Settings opens on General; Loupists are reached from the sidebar's switcher.
  const [selectedSettingsSection, setSettingsSection] =
    useState<SettingsSection>("general");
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
  const {
    preference: theme,
    resolved: resolvedTheme,
    setPreference: setTheme,
    configuration: appearanceConfiguration,
  } = useTheme(bridge);
  const extensions = useMemo(() => extensionAvailability(appearanceConfiguration.snapshot), [appearanceConfiguration.snapshot]);
  const { userSkills, customConnections } = extensions;
  const settingsSection = availableSettingsSection(selectedSettingsSection, userSkills);
  useEffect(() => {
    if (settingsSection !== selectedSettingsSection) setSettingsSection(settingsSection);
  }, [settingsSection, selectedSettingsSection]);
  const { preference: language, resolved: interfaceLanguage, setPreference: setLanguage } = useLanguage(appearanceConfiguration);
  const settingsReturnLoupistRef = useRef<string | null>(null);
  const settingsReturnTabRef = useRef<AppTab>("chat");
  const drafts = useChatDrafts();
  const { refresh: refreshDrafts, get: getDraft, addPin: addDraftPin } = drafts;
  const pendingComposerFocus = useRef<string | null>(null);
  const pendingChatMessage = useRef<{ loupistId: string; threadId: string; messageId: string; epoch: number } | null>(null);
  const [knowledgeRefresh, setKnowledgeRefresh] = useState(0);
  const refreshKnowledge = useCallback(() => setKnowledgeRefresh((value) => value + 1), []);

  const dialogs = useAppDialogs();
  const openCreateLoupist = () => guardProfileLeave(dialogs.openCreateLoupist);
  const sidebar = useSidebarOpen();
  const model = useModelCatalog(bridge);
  const chat = useChatSessions(bridge);
  const loupist = useLoupistDirectory(bridge, {
    chat,
    removeLoupistSessions: workspace.removeLoupistSessions,
    closeWorkspace: workspace.close,
    onSelectionStarted: dialogs.closeThreadDialogs,
    onFolderReconnected: () => { refreshKnowledge(); notifyConfigurationChanged(); },
  });
  const threadActions = useThreadActions(bridge, { chat, loupist, workspace });
  // Callbacks depend on these stable members, not on the hook objects that hold them.
  const { setActiveThreadForLoupist } = chat;
  const { createThreadForLoupist, openDraftChatForLoupist } = threadActions;
  const { close: closeWorkspace } = workspace;
  chat.handlersRef.current = {
    publishArtifact: workspace.publishArtifact,
    refreshLoupistAvailability: loupist.refreshLoupistAvailability,
    applyRecoveredLoupist: loupist.applyRecoveredLoupist,
    onMemoryChanged: refreshKnowledge,
  };
  const { loupists, selectedLoupist, adoptLoupist, selectLoupist } = loupist;
  const [onboardingActive, setOnboardingActive] = useState(false);
  const [noticeAcknowledgedVersion, setNoticeAcknowledgedVersion] = useState<number | null>(null);
  useEffect(() => {
    let active = true;
    void bridge.noticeSettingsGet().then(settings => {
      if (active) setNoticeAcknowledgedVersion(settings.notice_acknowledged_version);
    }).catch(() => { if (active) setNoticeAcknowledgedVersion(0); });
    return () => { active = false; };
  }, [bridge]);
  const [onboardingFinished, setOnboardingFinished] = useState(false);
  // A new profile has a default Loupist before onboarding finishes. After the
  // notice has been accepted, losing the last AI account must not hide saved research.
  // Finishing onboarding ends the first run even when saving the acknowledgment fails.
  const needsOnboarding = model.resolved && noticeAcknowledgedVersion !== null && !loupist.loading && !loupist.error
    && (loupists.length === 0 || (model.needsProviderSetup && noticeAcknowledgedVersion === 0 && !onboardingFinished));
  // Onboarding opens when it becomes needed and stays open until it finishes, even when
  // connecting an account or creating the Loupist clears the need on the way. This is
  // set while rendering, not in an effect: without an AI account, creating the Loupist
  // makes onboarding needed again until the notice is saved, and the effect of that
  // commit could run after finishOnboarding and reopen the name step.
  const [onboardingNeeded, setOnboardingNeeded] = useState(false);
  if (needsOnboarding !== onboardingNeeded) {
    setOnboardingNeeded(needsOnboarding);
    if (needsOnboarding) setOnboardingActive(true);
  }
  const finishOnboarding = useCallback(async () => {
    setOnboardingFinished(true);
    // A failed save leaves the shell notice gate active, where the user can retry.
    await bridge.noticeAcknowledge().then(settings => setNoticeAcknowledgedVersion(settings.notice_acknowledged_version)).catch(() => {});
    setOnboardingActive(false);
    if (selectedLoupist) setActiveThreadForLoupist(selectedLoupist.id, `home-${selectedLoupist.id}`);
    setTab("chat");
  }, [bridge, setTab, selectedLoupist, setActiveThreadForLoupist]);
  useEffect(() => { if (tab !== "settings") settingsReturnLoupistRef.current = selectedLoupist?.id ?? null; }, [tab, selectedLoupist?.id]);
  const loupistSettingsTargetId = surface.loupistSettings?.loupistId;
  useEffect(() => {
    if (loupistSettingsTargetId && !loupists.some(item => item.id === loupistSettingsTargetId)) dispatchSurface({ type: "closeLoupistSettings" });
  }, [loupists, loupistSettingsTargetId, dispatchSurface]);
  const openLoupistSettingsFor = (id: string, remove = false, section?: LoupistSettingsSection) => {
    if (!remove && id === loupistSettingsTargetId && section === surface.loupistSettings?.section) return;
    guardProfileLeave(() => { void openLoupistSettings(id, remove, section); });
  };
  const openLoupistSettings = async (id: string, remove: boolean, section?: LoupistSettingsSection) => {
    loupistSettingsReturnFocus.current = document.activeElement?.closest("[role=menu]") ? document.querySelector(".loupist-header-identity") : document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (id !== selectedLoupist?.id || loupist.loading) {
      const opened = await loupist.selectLoupist(id);
      if (!opened) return;
    }
    dispatchSurface({ type: "openLoupistSettings", loupistId: id, section, remove });
  };
  const skillDraftLoupist = selectedLoupist;
  const configuration = useConfiguration(bridge, selectedLoupist ? { kind: "project", loupistId: selectedLoupist.id } : { kind: "global" });

  const draftWrites = useRef(Promise.resolve());
  const fileWrites = useRef(Promise.resolve());

  /** Opens app-wide Settings and remembers where to return. */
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
  const [briefingToast, setBriefingToast] = useState<string | null>(null);
  useEffect(() => { if (briefingToast) { const timer = setTimeout(() => setBriefingToast(null), 8000); return () => clearTimeout(timer); } }, [briefingToast]);
  /** Sharing (W19.4, W19.8): the link/file dialog, the review page and held deep links. */
  const [packLinkOpen, setPackLinkOpen] = useState(false);
  /** W19.6: the community Gallery and the pack review are surface layers; Use from a card focuses Add. */
  const { packReview } = surface;
  const [indexConfigured, setIndexConfigured] = useState(false);
  const sharingVisible = sharingReleaseVisible();
  // Only the sharing entry points use the answer, and reading it touches the credential store.
  useEffect(() => { if (sharingVisible) void bridge.githubAccount().then(account => setIndexConfigured(account.indexConfigured)).catch(() => undefined); }, [bridge, sharingVisible]);
  const deepLinks = useDeepLinks(bridge, model.resolved && !loupist.loading && !loupist.error && !onboardingActive && !needsOnboarding, setBriefingToast);
  // The morning message reads "last seen" per Loupist; leaving a Loupist (or Settings) records the visit.
  const closeProposalVisit = useCallback((loupist_id: string, visit: number) => {
    void bridge.scheduledProposalVisitEnd({ loupist_id, visit }).catch(() => undefined);
  }, [bridge]);
  useLoupistVisit(selectedLoupist?.id ?? null, tab !== "settings" && !onboardingActive, closeProposalVisit);
  const inboxCounts = useInboxCounts(bridge, loupists.map(loupist => loupist.id).join(","));
  const [inboxFocus, setInboxFocus] = useState<{ loupistId: string; runId: string | null; run?: ScheduledRun } | null>(null);
  useEffect(() => bridge.onInboxOpen(event => guardProfileLeave(() => {
    void (async () => {
      if (event.loupistId !== selectedLoupist?.id && !await selectLoupist(event.loupistId)) return;
      setInboxFocus(event); setTab("schedule");
    })();
  })), [bridge, guardProfileLeave, selectLoupist, loupists, selectedLoupist?.id, setTab]);
  const [scheduledFocus, setScheduledFocus] = useState<{ loupistId: string; taskId: string } | null>(null);
  const showChat = useCallback(() => {
    setMemoryPage(null);
    dispatchSurface({ type: "closeLayers" });
    setNoteReaderOpen(false);
    setTab("chat");
  }, [dispatchSurface, setTab]);
  const selectedLoupistId = selectedLoupist?.id ?? null;
  const mapCatalog = useMapCatalog(bridge, selectedLoupist?.availability.status === "available" ? selectedLoupistId : null, knowledgeRefresh);
  const memory = useKnowledgeNavigation(selectedLoupistId, tab === "map");
  const patchMap = memory.patch;
  const mapSurface = memory.navigation?.current.surface;
  const [mapVisit, setMapVisit] = useState<{ key: number; loupistId?: string; anchor?: string }>({ key: 0 });
  const startMapVisit = useCallback((location: KnowledgeLocation) => {
    const anchor = location.selection?.kind === "node" ? location.selection.id : undefined;
    setMapVisit(previous => ({ key: previous.key + 1, loupistId: location.loupistId, anchor }));
  }, []);
  /** Destinations from the native View menu, keyboard shortcuts, sidebar and palette. */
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
  const startChatFor = useCallback((loupistId: string) => guardProfileLeave(() => {
    pendingComposerFocus.current = chatSessionKey(loupistId, EMPTY_CHAT_THREAD_ID);
    showChat();
    void openDraftChatForLoupist(loupistId);
  }), [guardProfileLeave, showChat, openDraftChatForLoupist]);
  const startNewChat = useCallback(() => { if (selectedLoupist) startChatFor(selectedLoupist.id); }, [selectedLoupist, startChatFor]);
  const shellMenuReady = model.resolved && noticeAcknowledgedVersion !== null && !loupist.loading && !onboardingActive && !needsOnboarding;
  const canCreateChat = selectedLoupist?.availability.status === "available";
  // ⌘K and the sidebar search open the command palette (X7); "{n} more" opens it on what needs attention.
  const [palette, setPalette] = useState<{ open: boolean; focus?: PaletteGroup }>({ open: false });
  const openPalette = useCallback(() => setPalette({ open: true }), []);
  useAppShortcuts({ onSettings: openSettings, onNewChat: startNewChat, onPalette: openPalette,
    canCreateChat, enabled: shellMenuReady });

  // One display-currency query per window, for the open Loupist whose storage is available.
  const displayFx = useDisplayFx(bridge, selectedLoupist?.availability.status === "available" ? selectedLoupist.id : null, appearanceConfiguration);
  const scheduled = useScheduledRuns(bridge, selectedLoupistId, chat);
  const lens = useKnowledgeNavigation(selectedLoupistId, tab === "lens");
  const { open: openMemory, back: backMemory, navigation: memoryNavigation } = memory;
  const { open: openLens } = lens;
  const { refreshThreads } = scheduled;
  const noteLocation = noteReaderOpen && noteTrail.at(-1)?.loupistId === selectedLoupistId ? noteTrail.at(-1) : undefined;
  useEffect(() => { setNoteTrail([]); setNoteReaderOpen(false); }, [selectedLoupistId]);
  useEffect(() => { dispatchSurface({ type: "keepAssetPageFor", loupistId: selectedLoupistId }); }, [selectedLoupistId, dispatchSurface]);
  useEffect(() => { setMemoryPage(current => current && current.loupistId !== selectedLoupistId ? null : current); }, [selectedLoupistId]);
  const view = surfaceView(surface, selectedLoupistId);
  const [pageFromChat, setPageFromChat] = useState(false);
  const priorTab = useRef(tab);
  useEffect(() => {
    const prior = priorTab.current;
    priorTab.current = tab;
    if (prior === "map" && tab !== "map") setMapVisit(previous => ({ key: previous.key + 1 }));
    if (tab !== "map" && tab !== "lens") setPageFromChat(false);
    else if (prior === "chat") setPageFromChat(true);
    else if (prior !== "map" && prior !== "lens") setPageFromChat(false);
  }, [tab]);
  const { assetPage } = surface;
  const closeAssetPage = () => dispatchSurface({ type: "closeAssetPage" });
  const assetPageKey = assetPage?.key;
  const nameAssetPage = useCallback((name: string) => { if (assetPageKey !== undefined) dispatchSurface({ type: "nameAssetPage", key: assetPageKey, name }); }, [assetPageKey, dispatchSurface]);
  const openAssetPage = useCallback((target: AssetPageTarget) => guardProfileLeave(() => {
    if (target.loupistId !== selectedLoupistId) return;
    setMemoryPage(null);
    dispatchSurface({ type: "openAssetPage", page: { ...target, key: Date.now() } });
  }), [guardProfileLeave, selectedLoupistId, dispatchSurface]);
  const { clear: clearDeepLink } = deepLinks;
  const openPackReview = useCallback((result: PackOpenResult, use = false) => {
    setPackLinkOpen(false);
    clearDeepLink();
    setMemoryPage(null);
    dispatchSurface({ type: "openPackReview", result, use });
  }, [clearDeepLink, dispatchSurface]);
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
  const threads = (
    selectedLoupistId ? (chat.threadsByLoupist[selectedLoupistId] ?? []) : []
  ).filter((thread) => !isEmptyChatThreadId(thread.id));
  const activeThreadId = selectedLoupistId
    ? (chat.activeThreadIds[selectedLoupistId] ?? null)
    : null;
  const effectiveThreadId = isEmptyChatThreadId(activeThreadId)
    ? EMPTY_CHAT_THREAD_ID
    : (activeThreadId ?? threads.find((thread) => thread.home)?.id ?? threads[0]?.id ?? null);
  const visibleBot = view.chatVisible && !onboardingActive && !needsOnboarding &&
    selectedLoupistId && effectiveThreadId === `home-${selectedLoupistId}` ? selectedLoupistId : null;
  useEffect(() => {
    void bridge.notificationBotFocusSet({ loupist_id: visibleBot }).catch(() => undefined);
  }, [bridge, visibleBot]);
  const persistedThreadId = isEmptyChatThreadId(effectiveThreadId)
    ? null
    : effectiveThreadId;
  const activeChat = selectedLoupistId
    ? chat.chatRegistry.get(
        selectedLoupistId,
        effectiveThreadId ?? EMPTY_CHAT_THREAD_ID,
      )
    : undefined;
  const [progressFocus, setProgressFocus] = useState<string | null>(null);
  const workspaceThreadId =
    effectiveThreadId ?? (activeChat ? EMPTY_CHAT_THREAD_ID : null);
  const effectiveChatKey =
    selectedLoupistId && workspaceThreadId
      ? chatSessionKey(selectedLoupistId, workspaceThreadId)
      : null;
  // A handoff is complete when its Chat is committed, even if the native
  // webview is not producing animation frames. Keep the request until it mounts.
  useLayoutEffect(() => {
    if (tab !== "chat" || !effectiveChatKey || pendingComposerFocus.current !== effectiveChatKey) return;
    if (focusComposerAtEnd(document.querySelector<HTMLTextAreaElement>("#main-panel-chat textarea[data-chat-composer]"))) pendingComposerFocus.current = null;
  });
  useLayoutEffect(() => {
    const target = pendingChatMessage.current;
    if (!target) return;
    if (target.epoch !== surfaceNavigationEpoch.current) { pendingChatMessage.current = null; return; }
    if (tab !== "chat" || selectedLoupistId !== target.loupistId || effectiveThreadId !== target.threadId) return;
    const message = document.querySelector<HTMLElement>(`#main-panel-chat [data-message-id="${CSS.escape(target.messageId)}"]`);
    if (message) { message.scrollIntoView({ block: "center" }); pendingChatMessage.current = null; }
  });
  const requestTurn = (messageId: string) => {
    if (!selectedLoupistId) return;
    for (const thread of threads) {
      const message = thread.messages.find(item => item.id === messageId && item.role === "user");
      if (message) return { date: message.created_at, open: () => {
        chat.setActiveThreadForLoupist(selectedLoupistId, thread.id);
        setTab("chat");
        pendingChatMessage.current = { loupistId: selectedLoupistId, threadId: thread.id, messageId, epoch: surfaceNavigationEpoch.current };
      } };
    }
  };
  const activeDraft = effectiveChatKey ? drafts.get(effectiveChatKey) : null;

  useEffect(() => {
    if (!activeDraft || !selectedLoupistId || !effectiveThreadId) return;
    const identity = { loupist_id: selectedLoupistId, thread_id: effectiveThreadId };
    const initialFiles = activeDraft.files;
    let current = true;
    if (!initialFiles.length) void fileWrites.current.then(() => bridge.chatDraftFilesRead(identity)).then(files => {
      if (current && activeDraft.files === initialFiles && files.length) {
        activeDraft.files = files.map(file => ({ ...file, type: "file" as const }));
        refreshDrafts();
      }
    }).catch(() => {});
    activeDraft.onFilesChanged = files => {
      // The tray holds each file as the data: URL it read when the file was added. Commit snapshots in edit order.
      const value = files.map(file => ({ id: file.id, filename: file.filename ?? "attachment", mediaType: file.mediaType, url: file.url }));
      fileWrites.current = fileWrites.current.then(async () => {
        if (value.some(file => !file.url.startsWith("data:"))) throw new Error("draft_attachment_unreadable");
        await bridge.chatDraftFilesWrite(identity, value);
      }).catch(() => { if (current) setBriefingToast(i18n.t("chat:messageSchedules.draftFilesFailed")); });
    };
    return () => { current = false; delete activeDraft.onFilesChanged; };
  }, [bridge, activeDraft, selectedLoupistId, effectiveThreadId, refreshDrafts]);

  usePersistedChatDraft(bridge, activeDraft, effectiveChatKey, selectedLoupistId, effectiveThreadId,
    effectiveChatKey ? workspace.selectedArtifacts[effectiveChatKey] : undefined, workspace.selectArtifactForChat,
    drafts.refresh, draftWrites);
  useEffect(() => {
    if (selectedLoupistId && effectiveThreadId && !loupist.loading) {
      localStorage.setItem("loupist.lastConversation", JSON.stringify([selectedLoupistId, effectiveThreadId]));
    }
  }, [selectedLoupistId, effectiveThreadId, loupist.loading]);

  const quoteReaderSelection = useCallback(async (sourceId: string, text: string, retained?: KnowledgeSourceSelectionRequest) => {
    if (!activeDraft) return;
    const epoch = surfaceNavigationEpoch.current;
    if (retained) {
      if (retained.source.loupistId !== selectedLoupistId) return;
      const pin = await bridge.knowledgeSourceSelectionResolve(retained);
      if (epoch !== surfaceNavigationEpoch.current) return;
      drafts.addPin(activeDraft, pin);
    } else {
      const chip = quoteChip(sourceId, text);
      activeDraft.chips = [...(activeDraft.chips ?? []).filter((existing) => existing.key !== chip.key), chip];
    }
    if (window.matchMedia(workspaceOverlayMedia).matches) closeWorkspace();
    pendingComposerFocus.current = effectiveChatKey;
    drafts.refresh();
    // The overlay restores its opener during cleanup, after layout effects.
    // Complete this explicit handoff once that cleanup has finished.
    requestAnimationFrame(() => {
      if (epoch === surfaceNavigationEpoch.current) focusComposerAtEnd(document.querySelector<HTMLTextAreaElement>("#main-panel-chat textarea[data-chat-composer]"));
    });
  }, [activeDraft, drafts, bridge, selectedLoupistId, effectiveChatKey, closeWorkspace, surfaceNavigationEpoch]);
  const [botReceipt, setBotReceipt] = useState<{ loupistId: string; taskId: string } | null>(null);
  const openScheduledTask = useCallback((taskId: string, handoffReceipt = false) => {
    if (!selectedLoupist) return;
    const homeId = `home-${selectedLoupist.id}`;
    if (handoffReceipt && activeThreadId !== homeId) {
      setBotReceipt({ loupistId: selectedLoupist.id, taskId });
      setActiveThreadForLoupist(selectedLoupist.id, homeId);
      void refreshThreads(selectedLoupist.id).catch(() => {});
      setTab("chat");
      return;
    }
    setScheduledFocus({ loupistId: selectedLoupist.id, taskId });
    setTab("schedule");
  }, [selectedLoupist, activeThreadId, setActiveThreadForLoupist, refreshThreads, setTab]);
  useEffect(() => {
    if (!botReceipt || botReceipt.loupistId !== selectedLoupistId || activeThreadId !== `home-${selectedLoupistId}`) return;
    const receipt = document.querySelector(`[data-message-id="${CSS.escape(botReceipt.taskId)}"]`);
    if (receipt) { receipt.scrollIntoView({ block: "center" }); setBotReceipt(null); return; }
    if (tab !== "chat") return;
    const timer = setTimeout(() => void refreshThreads(botReceipt.loupistId).catch(() => setBotReceipt(null)), 2000);
    return () => clearTimeout(timer);
  }, [botReceipt, selectedLoupistId, activeThreadId, threads, tab, refreshThreads]);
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
  const learningNotifications = useLearningNotifications(bridge, tab === "map" ? selectedLoupistId ?? undefined : undefined, refreshKnowledge);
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
  const openLearnedMethod = (loupistId: string, recordId: string) => new Promise<boolean>((resolve, reject) => {
    guardProfileLeave(() => { void showLearnedMethod(loupistId, recordId).then(() => resolve(true), reject); }, () => resolve(false));
  });
  const showLearnedMethod = async (loupistId: string, recordId: string) => {
    if (loupistId !== selectedLoupistId && !await loupist.selectLoupist(loupistId)) throw new Error("Loupist unavailable");
    setNoteReaderOpen(false); setMemoryPage(null); dispatchSurface({ type: "closeAssetPage" });
    setPendingLearningLocation({ loupistId, surface: "lens", recordId });
    setTab("lens");
  };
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
  const addKnowledgeToChat = useCallback((pin: KnowledgePin, threadId?: string, options?: { correct?: boolean }) => {
    if (!selectedLoupistId) return;
    setNoteTrail([]);
    setNoteReaderOpen(false);
    if (window.matchMedia(workspaceOverlayMedia).matches) closeWorkspace();
    const targetThreadId = threadId
      ? threads.find((thread) => thread.id === threadId)?.id ?? EMPTY_CHAT_THREAD_ID
      : pin.kind === "lens" ? `home-${selectedLoupistId}` : effectiveThreadId ?? EMPTY_CHAT_THREAD_ID;
    pendingComposerFocus.current = chatSessionKey(selectedLoupistId, targetThreadId);
    const draft = getDraft(chatSessionKey(selectedLoupistId, targetThreadId));
    addDraftPin(draft, pin);
    if (pin.kind === "lens") {
      const question = options?.correct ? i18n.t("app:app.correctThis") : i18n.t("app:app.discussThisLensWhatShouldWeRevise", { label: pin.label });
      if (!draft.prompt.includes(question)) draft.prompt = [draft.prompt.trimEnd(), question].filter(Boolean).join("\n\n");
    }
    if (isEmptyChatThreadId(targetThreadId)) void openDraftChatForLoupist(selectedLoupistId);
    else setActiveThreadForLoupist(selectedLoupistId, targetThreadId);
    setTab("chat");
  }, [selectedLoupistId, threads, effectiveThreadId, getDraft, addDraftPin, openDraftChatForLoupist, setActiveThreadForLoupist, closeWorkspace, setTab]);
  const fixMemory = useCallback((pin: KnowledgePin) => addKnowledgeToChat(pin, undefined, { correct: true }), [addKnowledgeToChat]);
  /**
   * Look back (finance-point-in-time.md §2.5): a new topic Chat whose composer
   * holds the entry's as-of date, its journal pin and the question. Never sends.
   */
  const lookBack = useCallback((entry: LookBackEntry) => {
    const loupistId = entry.loupistId;
    const draft = lookBackDraft(entry);
    void createThreadForLoupist(loupistId, draft.title).then((created) => {
      if (!created) return;
      const key = chatSessionKey(loupistId, created.id);
      const target = drafts.get(key);
      target.asOf = draft.asOf;
      target.prompt = draft.prompt;
      drafts.addPin(target, draft.pin);
      pendingComposerFocus.current = key;
      setMemoryPage(null);
      dispatchSurface({ type: "closeAssetPage" });
      setNoteReaderOpen(false);
      if (window.matchMedia(workspaceOverlayMedia).matches) closeWorkspace();
      setActiveThreadForLoupist(loupistId, created.id);
      setTab("chat");
    });
  }, [createThreadForLoupist, drafts, setActiveThreadForLoupist, closeWorkspace, dispatchSurface, setTab]);
  /**
   * Explain the disagreement (finance-korea-retail-disagreement.md §2.3): a new
   * topic Chat whose composer holds the entity and relation chips and the
   * question. Never sends.
   */
  const explainDisagreement = useCallback((pins: KnowledgePin[]) => {
    const loupistId = pins[0]?.loupistId;
    if (!loupistId) return;
    void createThreadForLoupist(loupistId, pins[0]!.label).then((created) => {
      if (!created) return;
      const key = chatSessionKey(loupistId, created.id);
      const target = drafts.get(key);
      target.prompt = i18n.t("chat:conflict.askPrompt");
      for (const pin of pins) drafts.addPin(target, pin);
      pendingComposerFocus.current = key;
      setMemoryPage(null);
      dispatchSurface({ type: "closeAssetPage" });
      setNoteReaderOpen(false);
      if (window.matchMedia(workspaceOverlayMedia).matches) closeWorkspace();
      setActiveThreadForLoupist(loupistId, created.id);
      setTab("chat");
    });
  }, [createThreadForLoupist, drafts, setActiveThreadForLoupist, closeWorkspace, dispatchSurface, setTab]);
  /** Puts text into the current Chat's composer (never sends), as the morning questions do. */
  const askInChat = useCallback((text: string, threadId = effectiveThreadId) => {
    if (!selectedLoupistId) return;
    const targetThreadId = threadId ?? EMPTY_CHAT_THREAD_ID;
    pendingComposerFocus.current = chatSessionKey(selectedLoupistId, targetThreadId);
    const draft = drafts.get(chatSessionKey(selectedLoupistId, targetThreadId));
    if (!draft.prompt.includes(text.trim())) draft.prompt = [draft.prompt.trimEnd(), text].filter(Boolean).join(draft.prompt.trim() ? "\n\n" : "");
    drafts.refresh();
    if (isEmptyChatThreadId(targetThreadId)) void openDraftChatForLoupist(selectedLoupistId);
    else setActiveThreadForLoupist(selectedLoupistId, targetThreadId);
    setTab("chat");
  }, [selectedLoupistId, effectiveThreadId, drafts, openDraftChatForLoupist, setActiveThreadForLoupist, setTab]);
  /**
   * "Tell Loupist this is wrong" (plan 4.6): the correction goes into the current research
   * session's composer, or a new one's when the current Chat is Bot or none. Never sends.
   */
  const correctClaim = useCallback((text: string) => {
    const session = threads.find((thread) => thread.id === effectiveThreadId && !thread.home);
    askInChat(text, session?.id ?? EMPTY_CHAT_THREAD_ID);
  }, [threads, effectiveThreadId, askInChat]);
  /**
   * The Learn entry points (plan 4.4): Bot receives the request as the user's message and the
   * user lands on Bot, where its proposal card arrives. ChatView sends it once Bot is open and idle.
   */
  const [botRequest, setBotRequest] = useState<{ id: number; loupistId: string; threadId: string; text: string } | null>(null);
  const askBot = useCallback((text: string) => {
    if (!selectedLoupistId) return;
    const threadId = `home-${selectedLoupistId}`;
    setBotRequest({ id: Date.now(), loupistId: selectedLoupistId, threadId, text });
    setMemoryPage(null);
    dispatchSurface({ type: "closeAssetPage" });
    setNoteReaderOpen(false);
    if (window.matchMedia(workspaceOverlayMedia).matches) closeWorkspace();
    setActiveThreadForLoupist(selectedLoupistId, threadId);
    setTab("chat");
  }, [selectedLoupistId, dispatchSurface, closeWorkspace, setActiveThreadForLoupist, setTab]);
  const learnRequests = useMemo(() => ({ block: learnBlock(model.catalog, configuration.snapshot?.effective.chat), ask: askBot }), [model.catalog, configuration.snapshot, askBot]);
  // The Work tab lists charts the visible chat is still building, and re-reads when it publishes.
  const workspaceMessages = threads.find((thread) => thread.id === workspaceThreadId)?.messages;
  const buildingWork = useMemo(() => (workspaceMessages ?? []).flatMap((message) => message.role === "assistant" && message.status === "streaming"
    ? [...chartBlocks(message), ...gridBlocks(message)].flatMap((block) => block.kind === "building" ? [{ key: block.key, title: block.title }] : []) : []), [workspaceMessages]);
  const workRefreshKey = useMemo(() => (workspaceMessages ?? []).reduce((count, message) => count + (message.artifact_refs?.length ?? 0), 0), [workspaceMessages]);
  const workspaceSession = effectiveChatKey
    ? (workspace.sessions[effectiveChatKey] ?? emptyWorkspaceSession())
    : emptyWorkspaceSession();
  const recoveredChat =
    selectedLoupistId && persistedThreadId
      ? chat.runRegistry.getRecoveredChat(selectedLoupistId, persistedThreadId)
      : undefined;
  const runningThreadKeys = useMemo(() => {
    const active = new Set(Object.keys(chat.chatStatuses));
    for (const recovered of chat.runRegistrySnapshot.active_chat_threads) {
      active.add(chatSessionKey(recovered.loupist_id, recovered.thread_id));
    }
    return active;
  }, [chat.chatStatuses, chat.runRegistrySnapshot.active_chat_threads]);
  // Needs-you (S7, E1): what waits across Loupists, and runs that ended out of sight.
  const runEndKey = useMemo(() => [...runningThreadKeys].sort().join("|"), [runningThreadKeys]);
  const allAttention = useAttention(bridge, runEndKey, chat.threadsByLoupist);
  const attention = useMemo(() => customConnections ? allAttention : allAttention.filter(item => item.kind !== "approval"), [allAttention, customConnections]);
  const visibleChatKey = tab === "chat" && effectiveChatKey && !isEmptyChatThreadId(workspaceThreadId) ? effectiveChatKey : null;
  const finishedRuns = useFinishedWhileHidden({ bridge, loupists, runningThreadKeys, visibleChatKey });
  const notifiedApprovals = useRef(new Set<string>());
  useEffect(() => {
    for (const item of attention) {
      if (item.kind !== "approval" || !item.chatId) continue;
      const key = `${item.loupistId}:${item.chatId}:${item.atMs}`;
      if (notifiedApprovals.current.has(key)) continue;
      notifiedApprovals.current.add(key);
      const watching = visibleChatKey !== null && splitChatKey(visibleChatKey).chatId === item.chatId && document.visibilityState === "visible" && document.hasFocus();
      if (!watching) void bridge.attentionNotify({ loupistId: item.loupistId, chatId: item.chatId, title: i18n.t("app:notifications.approval", { loupist: item.loupistName }) }).catch(() => undefined);
    }
  }, [attention, bridge, visibleChatKey]);
  // Export a chat (X9) from the loaded messages: Markdown through the Rust save dialog, or the
  // same transcript through the print dialog, where macOS offers Save as PDF.
  // A closed dialog resolves empty or rejects as cancelled and stays quiet. A real rejection
  // uses the toast, which is on screen; the thread dialogs are closed and only they read
  // the rename and delete error. Profile leave keeps its own confirmation.
  const reportChatFileFailure = (cause: unknown, fallback: string) => {
    if (commandErrorCode(cause) === "cancelled") return;
    setBriefingToast(errorMessage(cause, fallback));
  };
  const exportThread = (thread: ChatThread, format: "md" | "pdf" = "md") => {
    const loupistName = loupists.find((item) => item.id === thread.loupist_id)?.name ?? "";
    if (format === "pdf") {
      void printChat(thread, loupistName).catch((cause) => reportChatFileFailure(cause, i18n.t("app:app.couldNotPrint")));
      return;
    }
    void bridge.exportSave(titledExport({ suggestedName: `${exportFileName(thread.title)}.md`, kind: "md" as const, bytes: utf8Bytes(chatMarkdown(thread, loupistName)) }))
      .then((saved) => { if (saved == null) return; }, (cause) => reportChatFileFailure(cause, i18n.t("app:app.couldNotExport")));
  };
  const activeExportThread = threads.find((thread) => thread.id === activeThreadId && thread.messages.length > 0);
  const sidebarCanToggle = useIsMobile() || tab !== "settings";
  useNativeMenu(bridge, {
    language: menuLanguage(interfaceLanguage),
    shell: shellMenuReady,
    loupist: canCreateChat,
    print: Boolean(activeExportThread),
    sidebar: sidebarCanToggle,
  }, action => {
    if (!shellMenuReady) return;
    if (action === "settings") openSettings();
    else if (action === "new-chat" && canCreateChat) startNewChat();
    else if (action === "new-loupist") openCreateLoupist();
    else if (isAppDestination(action) && canCreateChat) navigate(action);
    else if (action === "check-updates") openSettings("updates");
    else if (action === "print-chat" && activeExportThread) exportThread(activeExportThread, "pdf");
    // Use the sidebar's own shortcut so it also toggles the narrow navigation sheet.
    else if (action === "toggle-sidebar" && sidebarCanToggle) window.dispatchEvent(new KeyboardEvent("keydown", { key: GLOBAL_KEYS.sidebar, metaKey: true, ctrlKey: true, bubbles: true }));
  });
  const paletteActions: PaletteAction[] = [
    ...(selectedLoupist ? [{ id: "new-chat", label: i18n.t("app:palette.actions.newChat"), keys: shortcutFor("newChat"), run: startNewChat }] : []),
    ...APP_DESTINATIONS.map((destination, index) => ({ id: destination.id, label: destination.action, aliases: destination.searchAliases, keys: tabShortcut(index + 1), run: () => navigate(destination.id) })),
    { id: "panel", label: i18n.t("app:palette.actions.togglePanel"), keys: shortcutFor("panel"), run: () => { if (workspace.open) workspace.dismiss(effectiveChatKey ?? undefined); else workspace.show(effectiveChatKey ?? undefined); } },
    ...(activeExportThread ? [
      { id: "export-chat", label: i18n.t("app:palette.actions.exportChat"), run: () => exportThread(activeExportThread) },
      { id: "print-chat", label: i18n.t("app:palette.actions.printChat"), run: () => exportThread(activeExportThread, "pdf") },
    ] : []),
    ...(selectedLoupist ? [{ id: "new-journal-entry", label: i18n.t("app:palette.actions.newJournalEntry"), run: () => guardProfileLeave(() => { requestLibrary(bridge, selectedLoupist.id, "journal", { journalNew: true }); navigate("map"); }) }] : []),
    { id: "settings", label: i18n.t("app:palette.actions.settings"), keys: shortcutFor("settings"), run: () => openSettings() },
    { id: "keyboard", label: i18n.t("app:palette.actions.keyboard"), run: () => openSettings("keyboard") },
  ];
  useEffect(() => {
    const sync = () => {
      const templates = i18n.getFixedT(null, "settings");
      void bridge.notificationTemplatesSet({ language: i18n.language, templates: {
        result: templates("notifications.template.result", { loupist: "{loupist}", task: "{task}" }),
        privateResult: templates("notifications.template.privateResult", { loupist: "{loupist}" }),
        digest: templates("notifications.template.digest", { total: "{count}", loupist: "{loupist}" }),
        lineCrossed: templates("notifications.template.lineCrossed"),
      } }).catch(() => undefined);
    };
    sync();
    i18n.on("languageChanged", sync);
    return () => { i18n.off("languageChanged", sync); };
  }, [bridge]);
  const openAttention = async (item: AttentionItem) => {
    if (item.kind === "savedKeyPermission") {
      setPermissionNoticeRequest((value) => value + 1);
      openSettings("connections", { entryId: null });
      return;
    }
    if (item.kind === "approval" && !customConnections) return;
    if (item.kind === "lineCrossed" && item.recordId) {
      if (item.loupistId !== selectedLoupistId && !await loupist.selectLoupist(item.loupistId)) return;
      setMemoryPage(null);
      dispatchSurface({ type: "openAssetPage", page: { loupistId: item.loupistId, assetId: item.recordId, name: item.title, key: Date.now() } });
      return;
    }
    // An approval or a question is answered in its chat.
    if ((item.kind === "approval" || item.kind === "question" || item.kind === "offer" || item.kind === "ask") && item.chatId) {
      selectLoupistFromNavigation(item.loupistId, item.chatId);
      setTab("chat");
      return;
    }
    if (item.kind === "checkDue" && item.recordId) {
      if (item.loupistId !== selectedLoupistId && !await loupist.selectLoupist(item.loupistId)) return;
      setPendingLearningLocation({ loupistId: item.loupistId, surface: "note", objectId: item.recordId, selection: { kind: "journal", journalId: item.recordId } });
      setTab("map");
      return;
    }
    selectLoupistFromNavigation(item.loupistId);
    if ((item.kind === "proposal" || item.kind === "taskPaused") && item.recordId) {
      setScheduledFocus({ loupistId: item.loupistId, taskId: item.recordId });
    }
    setTab("schedule");
  };
  const openAttentionFromNavigation = (item: AttentionItem) => guardProfileLeave(() => { void openAttention(item); });
  workspace.visibleRef.current = {
    loupistId: selectedLoupistId,
    threadId: effectiveThreadId,
    tab,
  };
  const { open: appOpen, openIn: appOpenIn, announcement: panelAnnouncement } = useAppOpen({
    openExternalUrl: (url) => bridge.openExternalUrl(url),
    readArtifact: (loupistId, threadId, artifactId) => bridge.chatArtifactRead(loupistId, threadId, artifactId),
    loupistId: selectedLoupistId,
    threadId: workspaceThreadId,
    panel: workspace,
    showThread: (loupistId, threadId) => { chat.setActiveThreadForLoupist(loupistId, threadId); setTab("chat"); },
    openScheduledRun: async (loupistId, taskId, runId) => {
      const request = { loupist_id: loupistId, task_id: taskId };
      if (!await bridge.scheduledTaskGet(request)) return false;
      const run = (await bridge.scheduledTaskRuns(request)).find(item => item.run_id === runId);
      if (!run) return false;
      if (loupist.desiredLoupistIdRef.current === loupistId) {
        setInboxFocus({ loupistId, runId, run });
        setTab("schedule");
      }
      return true;
    },
    openKnowledgePage,
    openAssetPage,
    openScheduledTask,
    showBriefing: (loupistId, runId) => { setInboxFocus({ loupistId, runId }); setTab("schedule"); },
    openSettings,
    openFollowing: () => setTab("following"),
  });
  const openLink = useCallback((url: string) => appOpenIn(null, { kind: "link", url }), [appOpenIn]);
  const openBrowser = useCallback((url: string) => bridge.openExternalUrl(url), [bridge]);
  const { open: openBrowserLink, failedUrl, clear: clearBrowserError } = useExternalLink(openBrowser);
  useEffect(() => { clearBrowserError(); }, [tab, selectedLoupistId, clearBrowserError]);
  const openOnSurface = useCallback<Open>((to, how) => {
    const url = how?.external || (!view.chatVisible && to.kind === "link") ? externalUrl(to) : null;
    return url ? openBrowserLink(url) : appOpen(to, how);
  }, [view.chatVisible, appOpen, openBrowserLink]);
  const selectLoupistFromNavigation = (loupistId: string, threadId?: string) => {
    dispatchSurface({ type: "closeLoupistSettings" });
    if (loupistId === selectedLoupistId && !loupist.loading) {
      loupist.keepCurrentLoupist();
      if (threadId) chat.setActiveThreadForLoupist(loupistId, threadId);
      return;
    }
    void loupist.selectLoupist(loupistId, threadId);
  };

  // The palette finds names and principles in every Loupist (shell spec X7); another Loupist's
  // result switches to it first and opens once it is selected.
  const openPaletteMapNode = (loupistId: string, node: KnowledgeMapNode) => {
    const location: KnowledgeLocation = { loupistId, surface: "world", recordId: node.recordId, objectId: node.id, selection: { kind: "node", id: node.id } };
    if (loupistId === selectedLoupistId) { openKnowledgePage(location); return; }
    selectLoupistFromNavigation(loupistId);
    setNoteReaderOpen(false); setMemoryPage(null);
    setPendingLearningLocation(location);
    setTab("map");
  };
  const openPalettePrinciple = (loupistId: string, recordId: string) => {
    if (loupistId === selectedLoupistId) { openWhatItKnows(recordId); return; }
    selectLoupistFromNavigation(loupistId);
    setMemoryPage({ loupistId, item: recordId, key: Date.now() });
    setTab("lens");
  };

  const draftSkill = userSkills && skillDraftLoupist?.availability.status === "available" ? async (scope: ConfigScope, brief: string) => {
    const loupistId = scope.kind === "project" ? scope.loupistId : skillDraftLoupist.id;
    const config = await bridge.configRead({ scope });
    if (!extensionAvailability(config).userSkills) return;
    if (config.effective.skills["skill-creator"]?.enabled !== true) {
      await bridge.configUpdate({
        scope,
        expectedRevision: config.revision,
        set: { skills: { "skill-creator": { enabled: true } } },
        unset: [],
      });
      notifyConfigurationChanged();
      setBriefingToast(i18n.t(scope.kind === "global" ? "app:app.skillCreatorTurnedOnForAllLoupists" : "app:app.skillCreatorTurnedOnForThisLoupist"));
    }
    await threadActions.openDraftChatForLoupist(loupistId);
    const draft = drafts.get(chatSessionKey(loupistId, EMPTY_CHAT_THREAD_ID));
    const request = scope.kind === "global"
      ? brief ? i18n.t("app:app.skillDraftGlobal", { skill: "$skill-creator", brief }) : i18n.t("app:app.skillDraftGlobalEmpty", { skill: "$skill-creator" })
      : brief ? i18n.t("app:app.skillDraftLoupist", { skill: "$skill-creator", brief }) : i18n.t("app:app.skillDraftLoupistEmpty", { skill: "$skill-creator" });
    draft.prompt = [draft.prompt.trimEnd(), request].filter(Boolean).join("\n\n");
    drafts.refresh(); setTab("chat");
  } : undefined;

  const chatViewProps = useChatViewModel({
    bridge, active: view.chatActive, theme: resolvedTheme, selectedLoupist, activeChat, recoveredChat, threads, activeThreadId,
    effectiveThreadId, persistedThreadId, effectiveChatKey, activeDraft, progressFocus,
    chat, model, configuration, loupist, workspace, drafts, threadActions, draftWrites, fileWrites,
    refreshKnowledge, onOpenModelSettings: openModelSettings,
    onOpenChatPreferences: (loupistId) => { void openLoupistSettingsFor(loupistId, false, "chat"); },
    onOpenFollowing: () => { setFollowingSearchFocus(true); setTab("following"); },
  });

  const runningLoupists = new Set([...chat.runRegistrySnapshot.active_loupist_ids, ...loupists.filter(item => (chat.threadsByLoupist[item.id] ?? []).some(thread => runningThreadKeys.has(chatSessionKey(item.id, thread.id)))).map(item => item.id)]);
  /** The page header names the page; on Bot it shows the Loupist instead. */
  const visibleThread = threads.find(thread => thread.id === activeThreadId);
  const sessionOrigin = tab === "chat" && !view.covered && visibleThread ? scheduledSessionOrigin(visibleThread) : null;
  const pageTitle = tab === "settings" ? settingsSections(userSkills).find(item => item.id === settingsSection)?.label ?? APP_PAGES.settings.label
    : view.loupistSettingsOpen ? i18n.t("app:shell.loupistSettings")
      : view.assetPageOpen && assetPage ? assetPage.name ?? assetPage.ticker ?? APP_PAGES.following.label
        : tab !== "chat" ? APP_PAGES[tab].label
          : visibleThread && !visibleThread.home ? displayThreadTitle(visibleThread)
            : isEmptyChatThreadId(activeThreadId) ? displayThreadTitle({ title: "", home: false }) : null;
  const materials = tab === "chat" && !view.covered && selectedLoupist && workspaceThreadId ? {
    open: workspace.open,
    onToggle: () => { if (workspace.open) workspace.dismiss(effectiveChatKey ?? undefined); else workspace.show(effectiveChatKey ?? undefined); },
  } : null;
  const appDialogs = <AppDialogs
          dialogs={dialogs}
          onFollowStarter={async (loupistId, name) => { await bridge.assetFollowName({ loupistId, name }); }}
          selectedLoupistName={selectedLoupist?.name}
          currentWorkspacePath={selectedLoupist?.workspace_path}
          loupistMutationBusy={loupist.mutationBusy}
          loupistMutationError={loupist.mutationError}
          threadMutationBusy={threadActions.mutationBusy}
          threadMutationError={threadActions.mutationError}
          onCreateLoupist={loupist.addLoupist}
          onImportLoupist={async request => {
            const imported = await loupist.importLoupist(request);
            if (imported) await finishOnboarding();
            return imported;
          }}
          onChooseFolder={() => bridge.loupistChooseFolder()}
          onUseLinkOrFile={sharingVisible ? () => { dialogs.setCreateLoupistOpen(false); setPackLinkOpen(true); } : undefined}
          onBrowseGallery={sharingVisible && indexConfigured ? () => { dialogs.setCreateLoupistOpen(false); setMemoryPage(null); dispatchSurface({ type: "openGallery" }); } : undefined}
          onReconnectLoupist={loupist.reconnectLoupist}
          onRenameThread={threadActions.renameThread}
          onDeleteThread={threadActions.deleteThread}
        />;

  if (onboardingActive || needsOnboarding) return <TooltipProvider><Onboarding bridge={bridge} catalog={model.catalog}
    onImport={dialogs.openImportLoupist} onCatalogChange={model.setCatalog} onCreate={loupist.addLoupist} onComplete={finishOnboarding}
    busy={loupist.mutationBusy} error={loupist.mutationError} hasLoupist={loupists.length > 0}
    loupist={selectedLoupist ?? loupists[0] ?? null} onLoupistUpdated={loupist.updateLoupist} />{appDialogs}</TooltipProvider>;

  return (
    <TooltipProvider>
      <ExtensionAvailabilityProvider value={extensions}><DisplayFxProvider value={displayFx}><AssetPageOpenerProvider value={openAssetPage}><RequestTurnProvider value={requestTurn}><LookBackProvider value={lookBack}><FixMemoryProvider value={fixMemory}><LearnRequestProvider value={learnRequests}>
      <OpenProvider open={openOnSurface} externalLinks={!view.chatVisible}>
      <SourceFaviconProvider bridge={bridge}>
      <SidebarProvider
        open={sidebar.open} onOpenChange={sidebar.setOpen}
        className="app-shell" data-testid="app-shell"
        data-theme={resolvedTheme}
      >
        <LaunchNotice bridge={bridge} enabled={model.resolved && !loupist.loading && !loupist.error} />
        {briefingToast && <div className="briefings-toast" role="status">{briefingToast}</div>}
        {failedUrl ? <div className="external-link-toast"><ExternalLinkError url={failedUrl} /></div> : null}
        <LearningToasts notifications={learningNotifications} onView={openLearnedMethod} />
        <div className="app-body">
        <AppNavigation
          tab={tab}
          covered={view.covered}
          loupistSettingsOpen={view.loupistSettingsOpen}
          loupists={loupists}
          runningLoupists={runningLoupists}
          unreadCounts={inboxCounts}
          onSelectLoupist={id => guardProfileLeave(() => { selectLoupistFromNavigation(id, chat.threadsByLoupist[id]?.find(thread => thread.home)?.id ?? `home-${id}`); showChat(); })}
          onCreateLoupist={openCreateLoupist}
          onLoupistSettings={() => { if (selectedLoupistId) void openLoupistSettingsFor(selectedLoupistId); }}
          scheduleUnread={selectedLoupist ? inboxCounts[selectedLoupist.id] ?? 0 : 0}
          scheduleRunning={scheduled.runningTitles}
          mapProcessing={mapCatalog.processing.activity}
          onDestination={navigate}
          selectedLoupist={selectedLoupist}
          loading={loupist.loading}
          threadsByLoupist={chat.threadsByLoupist}
          activeThreadId={view.chatVisible ? activeThreadId : null}
          attention={attention}
          finishedThreadKeys={finishedRuns.finishedKeys}
          onOpenAttention={openAttentionFromNavigation}
          runningThreadKeys={runningThreadKeys}
          savingThreadKeys={chat.savingThreadKeys}
          draftThreadKeys={drafts.unsentKeys()}
          settingsQuery={settingsQuery} onSettingsQuery={value => { setSettingsQuery(value); setSettingTarget(undefined); if (!value.trim()) setIndexedSettings({}); }}
          indexedSettings={indexedSettings} settingsSection={settingsSection}
          updateAvailable={Boolean(appUpdate.status?.offer)}
          onTabChange={(nextTab) => { if (nextTab === "settings") openSettings(); else setTab(nextTab); }}
          onSearch={openPalette}
          onMoreAttention={() => setPalette({ open: true, focus: "attention" })}
          onSettingsSectionChange={(section, target) => guardProfileLeave(() => { setSettingTarget(target); dispatchSurface({ type: "closeLoupistSettings" }); setMarketplaceEntryId(null); setSettingsSection(availableSettingsSection(section, userSkills)); })}
          onExitSettings={() => guardProfileLeave(() => { if (settingsReturnLoupistRef.current) selectLoupistFromNavigation(settingsReturnLoupistRef.current); setTab(settingsReturnTabRef.current); })}
          onCreateThread={startChatFor}
          onRenameThread={(thread) => {
            threadActions.setMutationError(null);
            dialogs.openRenameThread(thread);
          }}
          onDeleteThread={(thread) => {
            threadActions.setMutationError(null);
            dialogs.setThreadToDelete(thread);
          }}
          onExportThread={exportThread}
          onSelectThread={(thread) => guardProfileLeave(() => {
            selectLoupistFromNavigation(thread.loupist_id, thread.id);
            showChat();
          })}
        />

        <SidebarInset className="app-frame">
          <AppHeader
            tab={tab}
            loupist={selectedLoupist}
            running={selectedLoupistId !== null && runningLoupists.has(selectedLoupistId)}
            title={pageTitle}
            origin={sessionOrigin && selectedLoupistId ? <ScheduledSessionOrigin key={sessionOrigin.turn.run_id} bridge={bridge} loupistId={selectedLoupistId} origin={sessionOrigin} /> : null}
            back={(tab === "map" || tab === "lens") && pageFromChat && !view.covered ? { label: i18n.t("app:shell.backToChat"), onBack: () => setTab("chat") } : null}
            onNavigate={navigate}
            materials={materials}
            workspaceOpen={workspace.open}
            workspacePlacement={workspace.placement}
            onWorkspaceToggle={() => { if (workspace.open) workspace.dismiss(effectiveChatKey ?? undefined); else workspace.show(effectiveChatKey ?? undefined); }}
            onWorkspaceSplit={placement => workspace.selectSplit(placement, effectiveChatKey ?? undefined)}
          />
          <h1 id="current-location" className="sr-only" tabIndex={-1}>{APP_PAGES[tab].heading ?? displayThreadTitle(threads.find(thread => thread.id === activeThreadId) ?? { title: "", home: false })}</h1>
          {tab === "chat" && activeDraft ? <QuoteAsk scope="reader" onQuote={quoteReaderSelection} /> : null}

          {loupist.error && selectedLoupist && !loupist.loading ? (
            <section className="app-selection-error" role="alert" aria-label={loupist.failedSelectionId ? i18n.t("app:app.loupistSelectionFailed") : i18n.t("app:app.workspaceError")}>
              <p>{loupist.error}</p>
              {loupist.failedSelectionId ? <button type="button" className="ghost-button" onClick={() => guardProfileLeave(() => { void loupist.retrySelection(); })}>{i18n.t("app:app.tryAgain")}</button> : null}
              <button type="button" className="ghost-button" onClick={loupist.keepCurrentLoupist}>{loupist.failedSelectionId ? i18n.t("app:app.keepCurrentLoupist") : i18n.t("app:app.dismiss")}</button>
            </section>
          ) : null}

          {loupist.mutationError && !dialogs.createLoupistOpen && !dialogs.reconnectLoupistOpen && !view.loupistSettingsOpen ? <section className="app-selection-error" role="alert"><p>{loupist.mutationError}</p><button type="button" className="ghost-button" onClick={() => loupist.setMutationError(null)}>{i18n.t("app:app.dismiss")}</button></section> : null}

          {selectedLoupist?.availability.status === "workspace_unavailable" && tab === "chat" ? (
            <section className="app-selection-error" role="status" aria-label={i18n.t("app:app.workspaceFolderUnavailable")}>
              <p><Trans ns="app" i18nKey="app.workspaceUnavailableDescription" components={[<strong />]} /></p>
              <button type="button" className="ghost-button" onClick={dialogs.openReconnectLoupist}>{i18n.t("app:app.reconnectFolder")}</button>
            </section>
          ) : null}

          <LegacyHoldingsNotice bridge={bridge} hidden={tab === "following"} onGone={() => document.getElementById("current-location")?.focus({ preventScroll: true })} />

          <ChatMapProvider bridge={bridge} loupistId={selectedLoupist?.id ?? ""} chatId={workspaceThreadId ?? ""} refreshKey={knowledgeRefresh} messages={threads.find(thread => thread.id === workspaceThreadId)?.messages ?? []} onOpen={() => workspace.show(effectiveChatKey ?? undefined)} onFirstNames={() => selectedLoupist && workspaceThreadId ? workspace.revealMap(selectedLoupist.id, workspaceThreadId) : "none"}>
          <OpenEvidenceProvider session={workspaceSession} open={tab === "chat" && workspace.open}>
          <div
            className={`app-stage artifact-placement-${workspace.placement}`}
          >
            <div
              className="app-stage-main"
            >
              {surface.loupistSettings && selectedLoupist && selectedLoupist.id === surface.loupistSettings.loupistId ? <div className="loupist-settings-page-layer"><Suspense fallback={<Spinner />}>
                    <LoupistSettings
                      onConnectAccount={() => openModelSettings({ kind: "picker" })}
                      onChatDefaultSaved={model.yieldToChatDefault}
                      key={`${selectedLoupist.id}:${surface.loupistSettings.section ?? "profile"}`}
                      catalog={model.catalog}
                      onChanged={refreshKnowledge}
                      initialSection={surface.loupistSettings.section}
                      onBack={() => guardProfileLeave(() => {
                        dispatchSurface({ type: "closeLoupistSettings" });
                        requestAnimationFrame(() => {
                          if (document.activeElement === document.body) loupistSettingsReturnFocus.current?.focus();
                        });
                      }, undefined, loupistSettingsReturnFocus.current)}
                      onProfileDirtyChange={onProfileDirtyChange}
                      onManageProviders={() => openSettings("model")}
                      onDraftSkill={draftSkill}
                      initialRemove={surface.loupistSettings.remove}
                      bridge={bridge}
                      selectedAgent={selectedLoupist}
                      mutationBusy={loupist.mutationBusy}
                      mutationError={dialogs.createLoupistOpen || dialogs.reconnectLoupistOpen ? null : loupist.mutationError}
                      onReconnect={dialogs.openReconnectLoupist}
                      onOpenMarketplace={(entryId) => openSettings("connections", { entryId: entryId ?? null })}
                      onDelete={loupist.deleteLoupist}
                      onAgentUpdated={loupist.updateLoupist}
                    />
              </Suspense></div> : null}
              {view.assetPageOpen && assetPage && selectedLoupist ? <div className="asset-page-layer" inert={view.loupistSettingsOpen || undefined} aria-hidden={view.loupistSettingsOpen || undefined} onFocus={event => { if (event.target instanceof HTMLElement) event.target.scrollIntoView({ block: "nearest", inline: "nearest" }); }}><Suspense fallback={<Spinner />}>
                <AssetPage key={assetPage.key} bridge={bridge} loupist={selectedLoupist} target={assetPage} threads={threads}
                  onBack={closeAssetPage}
                  onAsk={text => { closeAssetPage(); askInChat(text); }}
                  onOpenChat={threadId => { closeAssetPage(); chat.setActiveThreadForLoupist(selectedLoupist.id, threadId); setTab("chat"); }}
                  onOpenMap={entityId => { closeAssetPage(); openKnowledgePage({ loupistId: selectedLoupist.id, surface: "world", ...(entityId ? { selection: { kind: "node", id: entityId } } : {}) }); }}
                  onOpenLink={openLink}
                  onOpenSource={recordId => { closeAssetPage(); openKnowledgePage({ loupistId: selectedLoupist.id, surface: "source", recordId }); }}
                  onOpenConnections={() => { closeAssetPage(); openSettings("connections"); }}
                  onChanged={refreshKnowledge} onName={nameAssetPage} />
              </Suspense></div> : null}
              {sharingVisible && surface.gallery && !packReview ? <div className="pack-review-layer" onFocus={event => { if (event.target instanceof HTMLElement) event.target.scrollIntoView({ block: "nearest", inline: "nearest" }); }}><Suspense fallback={<Spinner />}>
                <Gallery bridge={bridge} onBack={() => dispatchSurface({ type: "closeGallery" })} onOpened={(result, use) => openPackReview(result, use)} onUseLinkOrFile={() => setPackLinkOpen(true)} />
              </Suspense></div> : null}
              {sharingVisible && packReview ? <div className="pack-review-layer"><Suspense fallback={<Spinner />}>
                <PackReview bridge={bridge} result={packReview.result} loupists={loupists} currentLoupistId={selectedLoupistId} focusAdd={packReview.use} onBack={() => dispatchSurface({ type: "closePackReview" })} onAdded={added => void landSharedLoupist(added)} />
              </Suspense></div> : null}
              <div className="app-stage-view" inert={view.covered || undefined} aria-hidden={view.covered || undefined}>
              <ViewBoundary name={APP_PAGES[tab].label} resetKey={`${tab}:${selectedLoupistId ?? ""}:${settingsSection}`}>
              <Suspense fallback={<div className="app-loading" role="status" aria-label={i18n.t("app:app.openingView", { view: APP_PAGES[tab].label })}><Spinner className="size-6" /><strong>{i18n.t("app:app.openingView", { view: APP_PAGES[tab].label })}</strong></div>}>
              {tab === "settings" ? (
                <div className="app-main">
                  <div
                    className="app-panel"
                    id="main-panel-settings"
                    aria-label={i18n.t("app:shell.settings")}
                  >
                    <SettingsView searching={Boolean(settingsQuery.trim())} target={settingTarget} onIndexed={indexSettings}
                      onConnectAccount={() => openModelSettings({ kind: "picker" })}
                      onChatDefaultSaved={model.yieldToChatDefault}
                      bridge={bridge}
                      loupists={loupists}
                      connectionsEntryId={marketplaceEntryId}
                      permissionNoticeRequest={permissionNoticeRequest}
                      onOpenLoupistSettings={id => { void openLoupistSettingsFor(id); }}
                      onCreateLoupist={() => { loupist.setMutationError(null); dialogs.openCreateLoupist(); }}
                      onImportLoupist={() => { loupist.setMutationError(null); dialogs.openImportLoupist(); }}
                      onRemoveLoupist={id => { void openLoupistSettingsFor(id, true); }}
                      onOpenLoupists={() => { setMarketplaceEntryId(null); setSettingsSection("loupists"); }}
                      onOpenLoupistConnections={id => { setMarketplaceEntryId(null); setSettingsSection("loupists"); void openLoupistSettingsFor(id, false, "connections"); }}
                      currentLoupistId={selectedLoupistId}
                      onManageProviders={() => openSettings("model")}
                      onOpenUsage={() => openSettings("usage")}
                      onOpenUsageProgram={(loupistId, taskId) => {
                        void (async () => {
                          if (loupistId !== selectedLoupistId && !await selectLoupist(loupistId)) return;
                          setInboxFocus(null);
                          setScheduledFocus({ loupistId, taskId });
                          setTab("schedule");
                        })();
                      }}
                      onDraftSkill={draftSkill}
                      appearanceConfiguration={appearanceConfiguration}
                      section={settingsSection}
                      catalog={model.catalog}
                      theme={theme}
                      loadError={model.settingsError}
                      language={language}
                      onLanguageChange={setLanguage}
                      onThemeChange={setTheme}
                      providerActions={model.providerActions}
                      connectTarget={modelConnectTarget}
                      onConnectTargetConsumed={consumeModelConnectTarget}
                      update={appUpdate}
                    />
                  </div>
                </div>
              ) : loupist.loading || (noticeAcknowledgedVersion === null && model.resolved) || (!model.resolved && !selectedLoupist) ? (
                <main className="app-loading" aria-label={i18n.t("app:app.openingLoupist")}>
                  <Spinner className="size-6" />
                  <strong>{i18n.t("app:app.opening")}</strong>
                </main>
              ) : loupist.error && !selectedLoupist ? (
                <main className="fatal-error" role="alert">
                  <h1>{i18n.t("app:app.couldNotOpenLoupist")}</h1>
                  <p>{loupist.error}</p>
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => window.location.reload()}
                  >
                    {i18n.t("app:app.tryAgain")}</button>
                </main>
              ) : selectedLoupist && (selectedLoupist.availability.status === "earlier_version" || selectedLoupist.availability.status === "newer_version") ? (
                <LoupistAvailabilityBoundary
                  availability={selectedLoupist.availability}
                  busy={loupist.mutationBusy}
                  error={loupist.mutationError}
                  onReconnect={dialogs.openReconnectLoupist}
                  onRemove={() => void openLoupistSettingsFor(selectedLoupist.id, true)}
                />
              ) : selectedLoupist ? (
                <main className="app-main">
                  <div
                    id="main-panel-chat"
                    className="app-panel chat-tab-panel"
                    aria-labelledby="current-location"
                    aria-hidden={tab !== "chat"}
                    hidden={tab !== "chat"}
                    inert={tab !== "chat"}
                  >
                    {chatViewProps ? <ChatView key={selectedLoupist.id} {...chatViewProps} pendingSend={botRequest?.loupistId === selectedLoupist.id ? botRequest : undefined}
                      onPendingSendDone={id => setBotRequest(current => current?.id === id ? null : current)} attentionItems={attention} onOpenAttention={openAttentionFromNavigation} /> : null}
                  </div>
                  {tab === "following" ? <div className="app-panel following-route" id="main-panel-following" aria-labelledby="current-location">
                    <FollowingPage key={selectedLoupist.id} bridge={bridge} loupist={selectedLoupist} focusSearch={followingSearchFocus} onAskInChat={askInChat} onOpenTask={openScheduledTask} onOpenConnections={connectionId => openSettings("connections", { entryId: connectionId })} />
                  </div> : null}
                  {tab === "schedule" ? <div className="app-panel" id="main-panel-schedule" aria-labelledby="current-location">
                    <ScheduleView onOpenModelSettings={() => openSettings("model")} onAskHome={text => askInChat(text, `home-${selectedLoupist.id}`)} modelCatalog={model.catalog} initialRun={inboxFocus?.loupistId === selectedLoupist.id ? inboxFocus.run : undefined} initialRunId={inboxFocus?.loupistId === selectedLoupist.id ? inboxFocus.runId ?? undefined : undefined} initialTaskId={scheduledFocus?.loupistId === selectedLoupist.id ? scheduledFocus.taskId : undefined} onInitialConsumed={() => { setInboxFocus(null); setScheduledFocus(null); }} key={`${selectedLoupist.id}:${selectedLoupist.workspace_path}`} bridge={bridge} loupist={selectedLoupist} theme={resolvedTheme}
                      open={(item, to, how) => {
                        const url = how?.external || (!item.threadId && to.kind === "link") ? externalUrl(to) : null;
                        return url ? openBrowserLink(url) : appOpenIn(item.threadId, to, how);
                      }}
                      onOpenMap={disputedEntityIds => {
                        if (disputedEntityIds?.length) {
                          openKnowledgePage({ loupistId: selectedLoupist.id, surface: "world", view: { onlyDisputed: true, highlightEntityIds: disputedEntityIds } });
                        } else navigate("map");
                      }}
                      onOpenChat={async item => {
                        if (!item.threadId) return false;
                        const loupistId = selectedLoupist.id;
                        const surfaceEpoch = surfaceNavigationEpoch.current;
                        const threadEpoch = chat.activeThreadEpochsRef.current[loupistId] ?? 0;
                        // A run's session goes with the run; a reader opened before that has none to show.
                        if (!(await scheduled.refreshThreads(loupistId)).has(item.threadId)) return false;
                        if (loupist.desiredLoupistIdRef.current !== loupistId || surfaceNavigationEpoch.current !== surfaceEpoch || (chat.activeThreadEpochsRef.current[loupistId] ?? 0) !== threadEpoch) return true;
                        chat.setActiveThreadForLoupist(loupistId, item.threadId);
                        setTab("chat");
                        if (item.messageId) pendingChatMessage.current = { loupistId, threadId: item.threadId, messageId: item.messageId, epoch: surfaceNavigationEpoch.current };
                        return true;
                      }} />
                  </div> : null}
                  {tab === "map" ? <div className="app-panel map-page" id="main-panel-map" aria-labelledby="current-location">
                    {memory.navigation ? (
                      <MemoryWorkspace
                        key={selectedLoupist.id}
                        bridge={bridge}
                        loupist={selectedLoupist}
                        mapVisit={mapVisit.loupistId === selectedLoupist.id ? mapVisit : undefined}
                        navigation={memory.navigation}
                        catalogState={mapCatalog}
                        onPatch={memory.patch}
                        onOpen={openKnowledgePage}
                        onBack={backKnowledgePage}
                        onOpenChat={threadId => { chat.setActiveThreadForLoupist(selectedLoupist.id, threadId); setTab("chat"); }}
                        onAsk={addKnowledgeToChat}
                        onExplainDisagreement={explainDisagreement}
                        onCorrectClaim={correctClaim}
                        onAskInChat={() => { pendingComposerFocus.current = effectiveChatKey; setTab("chat"); }}
                        onOpenLink={openLink}
                        onManageProviders={() => openSettings("model")}
                        onManageProcessing={() => { void openLoupistSettingsFor(selectedLoupist.id, false, "world"); }}
                      />
                    ) : null}
                  </div> : null}
                  {tab === "lens" ? <div className="app-panel lens-page" id="main-panel-lens" aria-labelledby="current-location">
                    <MemoryPage key={`${selectedLoupist.id}:${memoryPage?.loupistId === selectedLoupist.id ? memoryPage.key : lens.navigation?.current.recordId ?? ""}`} bridge={bridge} loupist={selectedLoupist}
                      threads={threads} initialItem={memoryPage?.loupistId === selectedLoupist.id ? memoryPage.item : lens.navigation?.current.recordId}
                      onOpenChat={id => { chat.setActiveThreadForLoupist(selectedLoupist.id, id); setTab("chat"); }}
                      onOpenMap={() => navigate("map")} onChanged={refreshKnowledge} onOpenLink={openLink}
                      onOpenKnowledge={openKnowledgePage} onAsk={addKnowledgeToChat} />
                  </div> : null}

                </main>
              ) : null}
              </Suspense>
              </ViewBoundary>
              </div>
            </div>
            {selectedLoupist &&
              workspaceThreadId && (
                <ChatWorkspacePanel
                  bridge={bridge}
                  loupistId={selectedLoupist.id}
                  threadId={workspaceThreadId}
                  loupistName={selectedLoupist.name}
                  workspacePath={selectedLoupist.workspace_path}
                  onRevealProgress={setProgressFocus}
                  onOpenFiles={(path) => workspace.openFiles(selectedLoupist.id, workspaceThreadId, path)}
                  onAskFile={(file) => {
                    if (!effectiveChatKey) return;
                    setTab("chat");
                    const draft = drafts.get(effectiveChatKey);
                    const chips = draft.chips ?? [];
                    if (!chips.some(chip => chip.kind === "file" && chip.id === file.path)) {
                      draft.chips = [...chips, { key: `file:${file.path}`, kind: "file", id: file.path, label: file.path.split("/").at(-1) || file.path }];
                    }
                    drafts.refresh();
                    if (window.matchMedia(workspaceOverlayMedia).matches) workspace.close();
                    pendingComposerFocus.current = effectiveChatKey;
                    requestAnimationFrame(() => focusComposerAtEnd(chatComposer()));
                  }}
                  workMessages={workspaceMessages}
                  buildingWork={buildingWork}
                  workRefreshKey={workRefreshKey}
                  open={!loupist.loading && view.chatVisible && workspace.open}
                  session={workspaceSession}
                  theme={resolvedTheme}
                  width={workspace.panelWidth}
                  height={workspace.panelHeight}
                  placement={workspace.placement}
                  onWidthChange={workspace.setPanelWidth}
                  onHeightChange={workspace.setPanelHeight}
                  onPlacementToggle={(next, kind) => workspace.togglePlacement(next, effectiveChatKey ?? undefined, kind)}
                  onDockKind={workspace.applyDockKind}
                  placementPinned={workspace.placementPinned}
                  onPinPlacement={workspace.pinPlacement}
                  onMoveEvidence={(delta) => { if (effectiveChatKey) workspace.moveEvidence(effectiveChatKey, delta); }}
                  onInteract={workspace.noteInteraction}
                  onSelectTab={(tabId) => {
                    if (effectiveChatKey) workspace.selectTab(effectiveChatKey, tabId);
                  }}
                  onUpdateTab={(tabId, update) => {
                    if (effectiveChatKey) {
                      workspace.updateTab(effectiveChatKey, tabId, update);
                    }
                  }}
                  onCloseTab={(workspaceTab) => {
                    if (effectiveChatKey) {
                      workspace.closeTab(effectiveChatKey, workspaceTab);
                    }
                  }}
                  onOpenArtifact={(artifact, artifactThreadId) =>
                    workspace.openArtifact(
                      selectedLoupist.id,
                      workspaceThreadId,
                      artifact,
                      artifactThreadId,
                    )
                  }
                  onAskArtifact={(artifact) => {
                    if (!effectiveChatKey) return;
                    setTab("chat");
                    pendingComposerFocus.current = effectiveChatKey;
                    workspace.selectArtifactForChat(effectiveChatKey, artifact);
                    if (window.matchMedia(workspaceOverlayMedia).matches) workspace.close();
                  }}
                  askArtifactDisabled={activeChat?.status === "streaming" || activeChat?.status === "submitted" || Boolean(recoveredChat)}
                  onOpenKnowledge={(location) => {
                    if (location.surface === "world") openKnowledgePage(location);
                    else workspace.openMemory(selectedLoupist.id, workspaceThreadId, location, location.surface === "note" ? i18n.t("app:app.savedNote") : location.surface === "lens" ? i18n.t("chat:workspaceEvidence.kind.lens") : i18n.t("app:app.source"));
                  }}
                  onOpenKnowledgePage={openKnowledgePage}
                  onAskKnowledge={addKnowledgeToChat}
                  onNewBrowser={() =>
                    workspace.openBrowser(selectedLoupist.id, workspaceThreadId)
                  }
                  onOpenLink={(url) =>
                    workspace.openBrowser(selectedLoupist.id, workspaceThreadId, url)
                  }
                  onClose={() => workspace.dismiss(effectiveChatKey ?? undefined)}
                />
              )}
          </div>
          </OpenEvidenceProvider>
          </ChatMapProvider>
        </SidebarInset>
        </div>
        <Dialog open={Boolean(noteLocation)} onOpenChange={(open) => { if (!open) { setNoteTrail([]); setNoteReaderOpen(false); } }}>
          <DialogContent className="knowledge-note-dialog sm:max-w-2xl">
            <DialogTitle className="sr-only">{i18n.t("app:app.savedNote")}</DialogTitle>
            {noteTrail.length > 1 ? <Button variant="ghost" onClick={() => setNoteTrail((current) => current.slice(0, -1))}>{i18n.t("app:app.backToNote")}</Button> : null}
            {noteLocation ? <DismissOnOpen dismiss={() => setNoteReaderOpen(false)}><ResearchReader bridge={bridge} location={noteLocation} onOpen={openKnowledgePage} onAsk={addKnowledgeToChat} refreshKey={knowledgeRefresh} /></DismissOnOpen> : null}
          </DialogContent>
        </Dialog>

        {appDialogs}
        <Dialog open={confirmProfileLeave} onOpenChange={open => { if (!open) cancelProfileLeave(); }}>
          <DialogContent size="sm" onCloseAutoFocus={event => {
            event.preventDefault();
            const target = profileLeaveFocus.current;
            if (target) (target.isConnected && target !== document.body ? target : document.getElementById("loupist-profile-name"))?.focus();
            profileLeaveFocus.current = null;
          }}>
            <DialogHeader>
              <DialogTitle>{i18n.t("app:loupistProfile.leaveTitle")}</DialogTitle>
              <DialogDescription>{i18n.t("app:loupistProfile.leaveBody")}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={cancelProfileLeave}>{i18n.t("app:loupistProfile.keepEditing")}</Button>
              <Button variant="destructive" onClick={() => {
                const pending = pendingProfileLeave.current;
                pendingProfileLeave.current = null;
                profileDirty.current = false;
                const returnFocus = pending?.restoreFocus;
                profileLeaveFocus.current = returnFocus && returnFocus.isConnected && returnFocus !== document.body ? returnFocus : null;
                setConfirmProfileLeave(false);
                dispatchSurface({ type: "closeLoupistSettings" });
                pending?.leave();
              }}>{i18n.t("app:loupistProfile.discard")}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        {sharingVisible ? <PackLinkDialog bridge={bridge} open={packLinkOpen} onOpenChange={setPackLinkOpen} onOpened={result => openPackReview(result)} /> : null}
        {sharingVisible ? <DeepLinkConfirm bridge={bridge} source={packReview ? null : deepLinks.link} onClose={deepLinks.clear} onOpened={result => openPackReview(result)} /> : null}
        <CommandPalette
          open={palette.open}
          focusGroup={palette.focus}
          onOpenChange={(next) => setPalette((current) => ({ ...current, open: next }))}
          bridge={bridge}
          loupists={loupists}
          selectedLoupistId={selectedLoupistId}
          threadsByLoupist={chat.threadsByLoupist}
          attention={attention}
          actions={paletteActions}
          onOpenAttention={openAttentionFromNavigation}
          onOpenThread={(loupistId, threadId) => guardProfileLeave(() => { selectLoupistFromNavigation(loupistId, threadId); setTab("chat"); })}
          onOpenMapNode={(loupistId, node) => guardProfileLeave(() => openPaletteMapNode(loupistId, node))}
          onOpenPrinciple={(loupistId, recordId) => guardProfileLeave(() => openPalettePrinciple(loupistId, recordId))}
          onOpenBriefing={(loupistId, runId) => guardProfileLeave(() => { if (loupistId !== selectedLoupistId) selectLoupistFromNavigation(loupistId); setInboxFocus({ loupistId, runId }); setTab("schedule"); })}
        />
      </SidebarProvider>
      </SourceFaviconProvider>
      <p className="sr-only" role="status" aria-live="polite" data-panel-announcement="">{panelAnnouncement ? <span key={panelAnnouncement.key}>{panelAnnouncement.text}</span> : null}</p>
      </OpenProvider>
      </LearnRequestProvider></FixMemoryProvider></LookBackProvider></RequestTurnProvider></AssetPageOpenerProvider></DisplayFxProvider></ExtensionAvailabilityProvider>
    </TooltipProvider>
  );
}
