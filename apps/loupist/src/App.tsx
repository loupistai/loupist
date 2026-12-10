import { chatTitle as displayThreadTitle, scheduledSessionOrigin } from "./app/chatTitle";
import { CURRENT_NOTICE_VERSION } from "./bridge/notice";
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
import { AttentionWorklist, attentionCountLabel, attentionWhat } from "./components/app/NeedsAttention";
import { ResearchReader } from "./components/knowledge/ResearchReader";
import { Dialog, DialogContent, DialogTitle } from "./components/ui/dialog";
import { Button } from "./components/ui/button";
import { ChatMapProvider } from "./components/workspace/ChatMapContext";
import { ChatWorkingNoteProvider } from "./components/workspace/ChatWorkingNoteContext";
import { OpenEvidenceProvider } from "./components/chat/OpenEvidence";
import { ChatWorkspacePanel } from "./components/workspace/ChatWorkspacePanel";
import { ViewBoundary } from "./components/app/ViewBoundary";
import { useAppUpdate } from "./components/settings/useAppUpdate";
import { UpdateNotificationCard } from "./components/updates/UpdateNotificationCard";
import { isNativeBrowserVisible } from "./components/updates/updateHelpers";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { Spinner } from "@/components/ui/spinner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SourceFaviconProvider } from "./components/chat/SourceFavicon";
import type {
  ChatArtifactRef,
  ChatMessage,
  ChatThread,
  KnowledgeLocation,
  LoupistBridge,
} from "./types";
import type { ChatWorkspaceTab, FilesOpenTarget, WorkspacePlacement } from "./chat/workspace";
import type { DockKind } from "./app/workspaceUiState";
import { chartBlocks, gridBlocks } from "./chat/chartBlocks";
import { workWriteRefreshKey } from "./chat/deliveredFiles";
import { QuoteAsk } from "./components/chat/QuoteAsk";
import { attentionKey, useAttentionState, useFinishedWhileHidden } from "./app/useAttention";
import type { AttentionItem } from "./contracts/attention";
import { notifyConfigurationChanged, useConfiguration } from "./app/useConfiguration";
import { ExtensionAvailabilityProvider, extensionAvailability } from "./app/extensionAvailability";
import { useLanguage } from "./i18n/useLanguage";
import { useTheme } from "./app/useTheme";
import { DisplayFxProvider, useDisplayFx } from "./app/useDisplayFx";
import { APP_DESTINATIONS, APP_PAGES, settingsSections, isAppDestination } from "./app/navigation";
import { surfaceView } from "./app/useAppSurface";
import { useShellNavigation } from "./app/useShellNavigation";
import { useChatHandoffs, type PendingChatTarget } from "./app/useChatHandoffs";
import { useChatViewModel } from "./app/useChatViewModel";
import { chatSessionKey } from "./chat/sessionRegistry";
import { useActiveBotInboxLoupists } from "./chat/botInboxStore";
import { emptyWorkspaceSession } from "./chat/workspace";
import { EMPTY_CHAT_THREAD_ID, isEmptyChatThreadId } from "./app/emptyChat";
import { AppDialogs, useAppDialogs } from "./app/AppDialogs";
import { useChatSessions } from "./app/useChatSessions";
import { useMapCatalog } from "./app/useMapCatalog";
import { useLoupistDirectory } from "./app/useLoupistDirectory";
import { useModelCatalog } from "./app/useModelCatalog";
import { useThreadActions } from "./app/useThreadActions";
import { useWorkspacePanel } from "./app/useWorkspacePanel";
import { useAppShortcuts } from "./app/useAppShortcuts";
import { GLOBAL_KEYS, shortcutFor, tabShortcut } from "./app/shortcuts";
import { chatMarkdown, exportFileName, resolveThreadExportContext, utf8Bytes } from "./chat/exportChat";
import { printChat } from "./components/print/printDocuments";
import { commandErrorCode, errorMessage } from "./lib/errors";
import { CommandPalette, type PaletteAction, type PaletteGroup } from "./components/app/CommandPalette";
import { titledExport } from "./lib/exportTitle";
import { usePersistedChatDraft } from "./app/usePersistedChatDraft";
import { usePersistedDraftFiles } from "./app/usePersistedDraftFiles";
import { useOnboardingGate } from "./app/useOnboardingGate";
import { useProfileLeaveGuard } from "./app/useProfileLeaveGuard";
import { useChatDrafts } from "./app/useChatDrafts";
import { useFileDropGuard } from "./app/useFileDropGuard";
import { useScheduledRuns } from "./app/useScheduledRuns";
import { menuLanguage, useNativeMenu } from "./app/useNativeMenu";
import { useIsMobile } from "./hooks/use-mobile";
import { useLoupistVisit } from "./app/loupistVisit";
import { loupistOptionLabel } from "./lib/loupistFolder";
import { AssetPageOpenerProvider } from "./components/assets/assetOpener";
import { RequestTurnProvider } from "./components/memory/requestTurn";
import { LookBackProvider } from "./components/knowledge/lookBack";
import { FixMemoryProvider } from "./components/memory/fixMemory";
import { sharingReleaseVisible } from "./sharing/releaseVisibility";
import { PackLinkDialog } from "./components/sharing/PackLinkDialog";
import { learnBlock, LearnRequestProvider } from "./components/briefings/LearnRequest";
import { DeepLinkConfirm, useDeepLinks } from "./components/sharing/DeepLinkConfirm";

const LoupistSettings = lazy(() => import("./components/agents/LoupistSettings").then(module => ({ default: module.LoupistSettings })));
const MemoryPage = lazy(() => import("./components/memory/MemoryPage").then(module => ({ default: module.MemoryPage })));
const MemoryWorkspace = lazy(() => import("./components/knowledge/MemoryWorkspace").then(module => ({ default: module.MemoryWorkspace })));
const SettingsView = lazy(() => import("./components/SettingsView").then(module => ({ default: module.SettingsView })));
const ScheduleView = lazy(() => import("./components/briefings/ScheduleView").then(module => ({ default: module.ScheduleView })));
const PackReview = lazy(() => import("./components/sharing/PackReview").then(module => ({ default: module.PackReview })));
const Gallery = lazy(() => import("./components/sharing/Gallery").then(module => ({ default: module.Gallery })));

const EMPTY_WORKSPACE_SESSION = emptyWorkspaceSession();
const EMPTY_CHAT_MESSAGES: ChatMessage[] = [];

export function App(props: { bridge?: LoupistBridge }) {
  return <ViewBoundary name="Loupist" root><AppContent {...props} /></ViewBoundary>;
}

function AppContent({ bridge: providedBridge }: { bridge?: LoupistBridge }) {
  useTranslation();
  useFileDropGuard();
  const [bridge] = useState(() => providedBridge ?? createLoupistBridge());
  const appUpdate = useAppUpdate(bridge);
  const workspace = useWorkspacePanel(bridge);
  const closeLoupistSettingsRef = useRef<() => void>(() => {});
  const {
    onProfileDirtyChange,
    guardProfileLeave,
    cancelProfileLeave,
    confirmProfileLeave,
    confirmDiscard,
    onDialogCloseAutoFocus,
  } = useProfileLeaveGuard(() => closeLoupistSettingsRef.current());
  const {
    preference: theme,
    resolved: resolvedTheme,
    setPreference: setTheme,
    configuration: appearanceConfiguration,
  } = useTheme(bridge);
  const extensions = useMemo(() => extensionAvailability(appearanceConfiguration.snapshot), [appearanceConfiguration.snapshot]);
  const { userSkills } = extensions;
  const { preference: language, resolved: interfaceLanguage, setPreference: setLanguage } = useLanguage(appearanceConfiguration);
  const drafts = useChatDrafts();
  const { refresh: refreshDrafts } = drafts;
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
  const {
    close: closeWorkspace,
    show: showWorkspace,
    dismiss: dismissWorkspace,
    revealMap: revealWorkspaceMap,
    openFiles: openWorkspaceFiles,
    togglePlacement: toggleWorkspacePlacement,
    moveEvidence: moveWorkspaceEvidence,
    selectTab: selectWorkspaceTab,
    updateTab: updateWorkspaceTab,
    closeTab: closeWorkspaceTab,
    openArtifact: openWorkspaceArtifact,
    openMemory: openWorkspaceMemory,
    openBrowser: openWorkspaceBrowser,
  } = workspace;
  chat.handlersRef.current = {
    publishArtifact: workspace.publishArtifact,
    refreshLoupistAvailability: loupist.refreshLoupistAvailability,
    applyRecoveredLoupist: loupist.applyRecoveredLoupist,
    onMemoryChanged: refreshKnowledge,
  };
  const { loupists, selectedLoupist, selectLoupist } = loupist;
  const [packLinkOpen, setPackLinkOpen] = useState(false);
  const closePackLink = useCallback(() => setPackLinkOpen(false), []);
  const clearDeepLinkRef = useRef<() => void>(() => {});
  const clearDeepLink = useCallback(() => { clearDeepLinkRef.current(); }, []);
  const rememberChatTargetRef = useRef<(target: PendingChatTarget) => void>(() => {});
  const onAttentionChatTarget = useCallback((target: PendingChatTarget) => {
    rememberChatTargetRef.current(target);
  }, []);
  const {
    surface, dispatchSurface, navigationEpoch: surfaceNavigationEpoch, setTab, tab,
    followingSearchFocus, setFollowingSearchFocus,
    noteTrail, setNoteTrail, setNoteReaderOpen, noteLocation,
    settingsQuery, setSettingsQuery, settingTarget, setSettingTarget, indexedSettings, setIndexedSettings, settingsSection, indexSettings, setSettingsSection,
    marketplaceEntryId, setMarketplaceEntryId, permissionNoticeRequest, modelConnectTarget, consumeModelConnectTarget,
    modelReconnectProvider, consumeModelReconnectProvider,
    openSettings, openModelSettings, loupistSettingsReturnFocus, memoryPage, setMemoryPage,
    inboxFocus, setInboxFocus, scheduledFocus, setScheduledFocus, showChat, mapVisit, memory, lens,
    navigate, pageFromChat, followingAsset, selectFollowingAsset, closeFollowingAsset, openAssetPage, openPackReview, landSharedLoupist,
    openKnowledgePage, backKnowledgePage, openLearnedMethod, openLoupistSettingsFor, selectLoupistFromNavigation,
    openPaletteMapNode, openPalettePrinciple, openPaletteThread, openScheduledResult, openAttention, changeSettingsSection, exitSettings,
  } = useShellNavigation({
    bridge, guardProfileLeave, userSkills, loupist, chat, refreshKnowledge, clearDeepLink, closePackLink, onAttentionChatTarget,
  });
  closeLoupistSettingsRef.current = () => dispatchSurface({ type: "closeLoupistSettings" });
  const recovering = Boolean(loupist.error || (selectedLoupist && selectedLoupist.availability.status !== "available"));
  const {
    launchPending,
    onboardingActive,
    noticeAcknowledgedVersion, noticeReadFailed, readNotice, acknowledgeNotice,
    needsOnboarding,
    shellMenuReady,
    finishOnboarding,
  } = useOnboardingGate({
    bridge,
    catalogRead: model.catalog !== null || model.resolved,
    needsProviderSetup: model.needsProviderSetup,
    loupistLoading: loupist.loading,
    recovering,
    loupistCount: loupists.length,
    selectedLoupistId: selectedLoupist?.id ?? null,
    setActiveThreadForLoupist,
    setTab,
  });
  const configuration = useConfiguration(bridge, selectedLoupist ? { kind: "project", loupistId: selectedLoupist.id } : { kind: "global" });

  const draftWrites = useRef(Promise.resolve());
  const fileWrites = useRef(Promise.resolve());
  const [briefingToast, setBriefingToast] = useState<string | null>(null);
  useEffect(() => { if (briefingToast) { const timer = setTimeout(() => setBriefingToast(null), 8000); return () => clearTimeout(timer); } }, [briefingToast]);
  /** W19.6: the community Gallery and the pack review are surface layers; Use from a card focuses Add. */
  const { packReview } = surface;
  const [indexConfigured, setIndexConfigured] = useState(false);
  const sharingVisible = sharingReleaseVisible();
  // Only the sharing entry points use the answer, and reading it touches the credential store.
  useEffect(() => { if (sharingVisible) void bridge.githubAccount().then(account => setIndexConfigured(account.indexConfigured)).catch(() => undefined); }, [bridge, sharingVisible]);
  const deepLinks = useDeepLinks(bridge, model.resolved && !loupist.loading && !loupist.error && !onboardingActive && !needsOnboarding, setBriefingToast);
  clearDeepLinkRef.current = deepLinks.clear;
  // The morning message reads "last seen" per Loupist; leaving a Loupist (or Settings) records the visit.
  useLoupistVisit(selectedLoupist?.id ?? null, tab !== "settings" && !onboardingActive, bridge);
  const inboxCounts = useInboxCounts(bridge, loupists.map(loupist => loupist.id).join(","));
  const selectedLoupistId = selectedLoupist?.id ?? null;
  const mapCatalog = useMapCatalog(bridge, selectedLoupist?.availability.status === "available" ? selectedLoupistId : null, knowledgeRefresh);
  const canCreateChat = selectedLoupist?.availability.status === "available";
  // ⌘K and the sidebar search open the same palette.
  const [palette, setPalette] = useState<{ open: boolean; focus?: PaletteGroup }>({ open: false });
  const openPalette = useCallback(() => setPalette({ open: true }), []);
  // One display-currency query per window, for the open Loupist whose storage is available.
  const displayFx = useDisplayFx(bridge, selectedLoupist?.availability.status === "available" ? selectedLoupist.id : null, appearanceConfiguration);
  const scheduled = useScheduledRuns(bridge, selectedLoupistId, chat);
  const { refreshThreads } = scheduled;
  const view = surfaceView(surface);
  const threads = useMemo(() => (
    selectedLoupistId ? (chat.threadsByLoupist[selectedLoupistId] ?? []) : []
  ).filter((thread) => !isEmptyChatThreadId(thread.id)), [chat.threadsByLoupist, selectedLoupistId]);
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
  const activeDraft = effectiveChatKey ? drafts.get(effectiveChatKey) : null;

  usePersistedDraftFiles(bridge, activeDraft, selectedLoupistId, effectiveThreadId, refreshDrafts, fileWrites, setBriefingToast);

  const draftSaveError = usePersistedChatDraft(bridge, activeDraft, effectiveChatKey, selectedLoupistId, effectiveThreadId,
    effectiveChatKey ? workspace.selectedArtifacts[effectiveChatKey] : undefined, workspace.selectArtifactForChat,
    drafts.refresh, draftWrites, drafts.subscribePrompt);
  useEffect(() => {
    if (selectedLoupistId && effectiveThreadId && !loupist.loading) {
      localStorage.setItem("loupist.lastConversation", JSON.stringify([selectedLoupistId, effectiveThreadId]));
    }
  }, [selectedLoupistId, effectiveThreadId, loupist.loading]);

  const {
    quoteReaderSelection, addKnowledgeToChat, fixMemory, lookBack, explainDisagreement, askBotDraft, correctClaim,
    askBot, askFile, askArtifact, draftSkill, openScheduledTask, openBotPost, requestTurn, botRequest, setBotRequest,
    rememberChatMessage, startChatFor, focusOpenChat,
  } = useChatHandoffs({
    bridge, tab, setTab, dispatchSurface, navigationEpoch: surfaceNavigationEpoch, showChat, guardProfileLeave,
    setMemoryPage, setNoteReaderOpen, setNoteTrail, setScheduledFocus, closeWorkspace,
    selectedLoupistId, selectedLoupist, threads, activeThreadId, effectiveThreadId, effectiveChatKey, activeDraft, drafts,
    setActiveThreadForLoupist, openDraftChatForLoupist, createThreadForLoupist, refreshThreads,
    selectArtifactForChat: workspace.selectArtifactForChat, userSkills, setBriefingToast,
  });
  rememberChatTargetRef.current = rememberChatMessage;
  const startNewChat = useCallback(() => { if (selectedLoupist) startChatFor(selectedLoupist.id); }, [selectedLoupist, startChatFor]);

  const learningNotifications = useLearningNotifications(bridge, tab === "map" ? selectedLoupistId ?? undefined : undefined, refreshKnowledge);
  const learnRequests = useMemo(() => ({ block: learnBlock(model.catalog, configuration.snapshot?.effective.chat), ask: askBot }), [model.catalog, configuration.snapshot, askBot]);
  // The Work tab lists charts the visible chat is still building, and re-reads when artifacts or files update.
  const workspaceMessages = threads.find((thread) => thread.id === workspaceThreadId)?.messages;
  const buildingWork = useMemo(() => (workspaceMessages ?? []).flatMap((message) => message.role === "assistant" && message.status === "streaming"
    ? [...chartBlocks(message), ...gridBlocks(message)].flatMap((block) => block.kind === "building" ? [{ key: block.key, title: block.title }] : []) : []), [workspaceMessages]);
  const workRefreshKey = useMemo(() => workWriteRefreshKey(workspaceMessages), [workspaceMessages]);
  const workspaceSession = effectiveChatKey
    ? (workspace.sessions[effectiveChatKey] ?? EMPTY_WORKSPACE_SESSION)
    : EMPTY_WORKSPACE_SESSION;
  const handleMapOpen = useCallback(() => {
    showWorkspace(effectiveChatKey ?? undefined);
  }, [showWorkspace, effectiveChatKey]);
  const handleMapFirstNames = useCallback(() => (
    selectedLoupistId && workspaceThreadId ? revealWorkspaceMap(selectedLoupistId, workspaceThreadId) : "none" as const
  ), [selectedLoupistId, workspaceThreadId, revealWorkspaceMap]);
  const handleWorkspaceOpenFiles = useCallback((path?: string | FilesOpenTarget) => {
    if (selectedLoupistId && workspaceThreadId) openWorkspaceFiles(selectedLoupistId, workspaceThreadId, path);
  }, [selectedLoupistId, workspaceThreadId, openWorkspaceFiles]);
  const handleWorkspacePlacementToggle = useCallback((next: WorkspacePlacement, kind: DockKind) => {
    toggleWorkspacePlacement(next, effectiveChatKey ?? undefined, kind);
  }, [toggleWorkspacePlacement, effectiveChatKey]);
  const handleWorkspaceMoveEvidence = useCallback((delta: -1 | 1) => {
    if (effectiveChatKey) moveWorkspaceEvidence(effectiveChatKey, delta);
  }, [moveWorkspaceEvidence, effectiveChatKey]);
  const handleWorkspaceSelectTab = useCallback((tabId: string) => {
    if (effectiveChatKey) selectWorkspaceTab(effectiveChatKey, tabId);
  }, [selectWorkspaceTab, effectiveChatKey]);
  const handleWorkspaceUpdateTab = useCallback((tabId: string, update: (tab: ChatWorkspaceTab) => ChatWorkspaceTab) => {
    if (effectiveChatKey) updateWorkspaceTab(effectiveChatKey, tabId, update);
  }, [updateWorkspaceTab, effectiveChatKey]);
  const handleWorkspaceCloseTab = useCallback((workspaceTab: ChatWorkspaceTab) => {
    if (effectiveChatKey) closeWorkspaceTab(effectiveChatKey, workspaceTab);
  }, [closeWorkspaceTab, effectiveChatKey]);
  const handleWorkspaceOpenArtifact = useCallback((artifact: ChatArtifactRef, artifactThreadId: string) => {
    if (selectedLoupistId && workspaceThreadId) {
      openWorkspaceArtifact(selectedLoupistId, workspaceThreadId, artifact, artifactThreadId);
    }
  }, [selectedLoupistId, workspaceThreadId, openWorkspaceArtifact]);
  const handleWorkspaceOpenKnowledge = useCallback((location: KnowledgeLocation) => {
    if (location.surface === "world") openKnowledgePage(location);
    else if (selectedLoupistId && workspaceThreadId) {
      openWorkspaceMemory(selectedLoupistId, workspaceThreadId, location, location.surface === "note" ? i18n.t("app:app.savedNote") : location.surface === "lens" ? i18n.t("chat:workspaceEvidence.kind.lens") : i18n.t("app:app.source"));
    }
  }, [openKnowledgePage, selectedLoupistId, workspaceThreadId, openWorkspaceMemory]);
  const handleWorkspaceNewBrowser = useCallback(() => {
    if (selectedLoupistId && workspaceThreadId) openWorkspaceBrowser(selectedLoupistId, workspaceThreadId);
  }, [selectedLoupistId, workspaceThreadId, openWorkspaceBrowser]);
  const handleWorkspaceOpenLink = useCallback((url: string) => {
    if (selectedLoupistId && workspaceThreadId) openWorkspaceBrowser(selectedLoupistId, workspaceThreadId, url);
  }, [selectedLoupistId, workspaceThreadId, openWorkspaceBrowser]);
  const handleWorkspaceClose = useCallback(() => {
    dismissWorkspace(effectiveChatKey ?? undefined);
  }, [dismissWorkspace, effectiveChatKey]);
  const handleResearchStarted = useCallback(async (chatId: string) => (
    selectedLoupistId ? (await refreshThreads(selectedLoupistId)).has(chatId) : false
  ), [selectedLoupistId, refreshThreads]);
  const handlePendingSendDone = useCallback((id: number) => {
    setBotRequest(current => current?.id === id ? null : current);
  }, [setBotRequest]);
  const openAttentionRef = useRef<(item: AttentionItem) => void>(() => {});
  const handleChatOpenAttention = useCallback((item: AttentionItem) => {
    if (item.approval || item.question || item.offer || item.ask || item.kind === "approval") setWorklist({ review: item });
    else openAttentionRef.current(item);
  }, []);
  const recoveredChat =
    selectedLoupistId && persistedThreadId
      ? chat.runRegistry.getRecoveredChat(selectedLoupistId, persistedThreadId)
      : undefined;
  const activeBotInboxLoupists = useActiveBotInboxLoupists(chat.botInbox);
  const runningThreadKeys = useMemo(() => {
    const active = new Set(Object.keys(chat.chatStatuses));
    for (const recovered of chat.runRegistrySnapshot.active_chat_threads) {
      active.add(chatSessionKey(recovered.loupist_id, recovered.thread_id));
    }
    for (const loupistId of activeBotInboxLoupists) {
      active.add(chatSessionKey(loupistId, `home-${loupistId}`));
    }
    return active;
  }, [activeBotInboxLoupists, chat.chatStatuses, chat.runRegistrySnapshot.active_chat_threads]);
  // Needs-you (S7, E1): what waits across Loupists, and runs that ended out of sight.
  const { snapshot: attentionSnapshot, items: attention, error: attentionError } = useAttentionState(bridge);
  const attentionIncomplete = Boolean(attentionError || attentionSnapshot?.unavailableScopes.length);
  const count = attentionSnapshot ? attention.length : null;
  const [worklist, setWorklist] = useState<{ review?: AttentionItem } | null>(null);
  const openWorklist = () => setWorklist({});
  const [arrival, setArrival] = useState<{ key: string; text: string }>();
  const visibleChatKey = tab === "chat" && effectiveChatKey && !isEmptyChatThreadId(workspaceThreadId) ? effectiveChatKey : null;
  const finishedRuns = useFinishedWhileHidden({ bridge, loupists, runningThreadKeys, visibleChatKey });
  const announcedRequests = useRef(new Set<string>());
  useEffect(() => {
    const arrived: { key: string; text: string }[] = [];
    for (const item of attention) {
      if ((item.kind !== "interactiveApproval" && item.kind !== "question") || !item.chatId) continue;
      const key = attentionKey(item);
      if (announcedRequests.current.has(key)) continue;
      announcedRequests.current.add(key);
      const owner = loupists.find(profile => profile.id === item.loupistId);
      const name = owner ? loupistOptionLabel(owner, loupists) : item.loupistName;
      arrived.push({ key, text: `${name} · ${attentionWhat(item)}` });
      const watching = visibleChatKey === chatSessionKey(item.loupistId, item.chatId) && document.visibilityState === "visible" && document.hasFocus();
      if (item.kind === "interactiveApproval" && !watching) void bridge.attentionNotify({ loupistId: item.loupistId, chatId: item.chatId, title: i18n.t("app:notifications.approval", { loupist: item.loupistName }) }).catch(() => undefined);
    }
    if (arrived.length) setArrival({ key: arrived.map(item => item.key).join("\n"), text: arrived.map(item => item.text).join("\n") });
  }, [attention, bridge, loupists, visibleChatKey]);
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
    void resolveThreadExportContext(bridge, thread.loupist_id, thread, threads)
      .then((context) => {
        if (format === "pdf") {
          return printChat(thread, loupistName, context).catch((cause) => reportChatFileFailure(cause, i18n.t("app:app.couldNotPrint")));
        }
        return bridge.exportSave(titledExport({
          suggestedName: `${exportFileName(thread.title)}.md`,
          kind: "md" as const,
          bytes: utf8Bytes(chatMarkdown(thread, loupistName, Date.now(), { context })),
        })).then((saved) => { if (saved == null) return; }, (cause) => reportChatFileFailure(cause, i18n.t("app:app.couldNotExport")));
      }).catch(cause => reportChatFileFailure(cause, i18n.t("app:app.couldNotExport")));
  };
  const activeExportThread = threads.find((thread) => thread.id === activeThreadId && thread.messages.length > 0);
  useAppShortcuts({
    onSettings: openSettings,
    onNewChat: startNewChat,
    onPalette: openPalette,
    onPrint: activeExportThread ? () => exportThread(activeExportThread, "pdf") : undefined,
    canCreateChat,
    enabled: shellMenuReady,
  });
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
    else if (action === "check-updates") {
      openSettings("updates");
      void appUpdate.checkForUpdates();
    }
    else if (action === "print-chat" && activeExportThread) exportThread(activeExportThread, "pdf");
    // Use the sidebar's own shortcut so it also toggles the narrow navigation sheet.
    else if (action === "toggle-sidebar" && sidebarCanToggle) window.dispatchEvent(new KeyboardEvent("keydown", { key: GLOBAL_KEYS.sidebar, metaKey: true, ctrlKey: true, bubbles: true }));
  });
  const paletteActions: PaletteAction[] = [
    { id: "needs-you", label: attentionCountLabel(count, attentionIncomplete), run: openWorklist },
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
  const openAttentionFromNavigation = (item: AttentionItem) => guardProfileLeave(() => { void openAttention(item); });
  openAttentionRef.current = openAttentionFromNavigation;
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
    openChat: async (loupistId, threadId) => {
      const epochs = chat.activeThreadEpochsRef.current;
      const intent = (epochs[loupistId] ?? 0) + 1;
      epochs[loupistId] = intent;
      const surfaceEpoch = surfaceNavigationEpoch.current;
      const current = () => loupist.desiredLoupistIdRef.current === loupistId
        && epochs[loupistId] === intent && surfaceNavigationEpoch.current === surfaceEpoch;
      let available = chat.threadsByLoupistRef.current[loupistId]?.some(thread => thread.id === threadId);
      if (!available) {
        try {
          available = (await refreshThreads(loupistId)).has(threadId);
        } catch (error) {
          if (current()) throw error;
          return;
        }
      }
      if (!current()) return;
      if (!available) throw new Error("Chat is unavailable");
      chat.setActiveThreadForLoupist(loupistId, threadId);
      setTab("chat");
    },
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
    openBotPost,
    openSettings,
    openFollowing: () => setTab("following"),
    askBotDraft,
  });
  const openLink = useCallback((url: string) => appOpenIn(null, { kind: "link", url }), [appOpenIn]);
  const openBrowser = useCallback((url: string) => bridge.openExternalUrl(url), [bridge]);
  const { open: openBrowserLink, failedUrl, clear: clearBrowserError } = useExternalLink(openBrowser);
  useEffect(() => { clearBrowserError(); }, [tab, selectedLoupistId, clearBrowserError]);
  const openOnSurface = useCallback<Open>((to, how) => {
    const url = how?.external || (!view.chatVisible && to.kind === "link") ? externalUrl(to) : null;
    return url ? openBrowserLink(url) : appOpen(to, how);
  }, [view.chatVisible, appOpen, openBrowserLink]);
  const chatViewProps = useChatViewModel({
    bridge, active: view.chatActive, theme: resolvedTheme, selectedLoupist, activeChat, recoveredChat, threads, activeThreadId,
    effectiveThreadId, persistedThreadId, effectiveChatKey, activeDraft, draftSaveError, progressFocus,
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
      : tab !== "chat" ? APP_PAGES[tab].label
        : visibleThread && !visibleThread.home ? displayThreadTitle(visibleThread)
          : isEmptyChatThreadId(activeThreadId) ? displayThreadTitle({ title: "", home: false }) : null;
  const materials = tab === "chat" && !view.covered && selectedLoupist && workspaceThreadId ? {
    open: workspace.open,
    onToggle: () => { if (workspace.open) workspace.dismiss(effectiveChatKey ?? undefined); else workspace.show(effectiveChatKey ?? undefined); },
  } : null;
  const appDialogs = <AppDialogs
          dialogs={dialogs}
          profileLeave={{
            open: confirmProfileLeave,
            onCancel: cancelProfileLeave,
            onDiscard: confirmDiscard,
            onCloseAutoFocus: onDialogCloseAutoFocus,
          }}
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

  if (launchPending) return null;
  if (!recovering && (onboardingActive || needsOnboarding)) return <TooltipProvider><Onboarding bridge={bridge} catalog={model.catalog}
    onImport={dialogs.openImportLoupist} onCatalogChange={model.providerActions.onCatalogChange} onCreate={loupist.addLoupist} onComplete={finishOnboarding}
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
        {!recovering && !loupist.loading && noticeAcknowledgedVersion !== null && noticeAcknowledgedVersion < CURRENT_NOTICE_VERSION && (
          <LaunchNotice readFailed={noticeReadFailed} onRetry={readNotice} onAcknowledge={acknowledgeNotice} />
        )}
        {briefingToast && <div className="briefings-toast" role="status">{briefingToast}</div>}
        {failedUrl ? <div className="external-link-toast"><ExternalLinkError url={failedUrl} /></div> : null}
        <LearningToasts notifications={learningNotifications} onView={openLearnedMethod} />
        <UpdateNotificationCard
          status={appUpdate.status}
          phase={appUpdate.phase}
          error={appUpdate.error}
          hidden={
            (tab === "settings" && settingsSection === "updates") ||
            Boolean(briefingToast) ||
            Boolean(failedUrl) ||
            learningNotifications.toasts.some((item) => Boolean(item.title)) ||
            isNativeBrowserVisible(
              Boolean(selectedLoupist && workspaceThreadId && !loupist.loading && view.chatVisible && workspace.open),
              workspaceSession.tabs,
              workspaceSession.active_tab_id,
            )
          }
          onInstall={appUpdate.installUpdate}
          onOpenExternalUrl={openBrowser}
        />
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
          finishedThreadKeys={finishedRuns.finishedKeys}
          attentionCount={count} attentionIncomplete={attentionIncomplete}
          onOpenAttention={openWorklist}
          runningThreadKeys={runningThreadKeys}
          savingThreadKeys={chat.savingThreadKeys}
          draftThreadKeysStore={drafts.unsentStore}
          settingsQuery={settingsQuery} onSettingsQuery={value => { setSettingsQuery(value); setSettingTarget(undefined); if (!value.trim()) setIndexedSettings({}); }}
          indexedSettings={indexedSettings} settingsSection={settingsSection}
          updateAvailable={Boolean(appUpdate.status?.supported && appUpdate.status.offer)}
          onTabChange={(nextTab) => { if (nextTab === "settings") openSettings(); else setTab(nextTab); }}
          onSearch={openPalette}
          onAllSessions={() => setPalette({ open: true, focus: "chats" })}
          onSettingsSectionChange={changeSettingsSection}
          onExitSettings={exitSettings}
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
            attentionCount={count} attentionIncomplete={attentionIncomplete} onOpenAttention={openWorklist}
            tab={tab}
            chatVisible={view.chatVisible}
            loupist={selectedLoupist}
            running={selectedLoupistId !== null && runningLoupists.has(selectedLoupistId)}
            activeThreadRunning={Boolean(
              view.chatVisible
                && selectedLoupistId
                && activeThreadId
                && (runningThreadKeys.has(chatSessionKey(selectedLoupistId, activeThreadId))
                  || (!visibleThread?.home && Boolean(visibleThread?.handoff_run))),
            )}
            title={pageTitle}
            origin={sessionOrigin && selectedLoupistId ? <ScheduledSessionOrigin key={sessionOrigin.turn.run_id} bridge={bridge} loupistId={selectedLoupistId} origin={sessionOrigin} /> : null}
            back={(tab === "map" || tab === "lens" || tab === "following") && pageFromChat && !view.covered ? {
              label: (() => {
                const current = threads.find((thread) => thread.id === activeThreadId);
                if (current?.home || (selectedLoupistId && activeThreadId === `home-${selectedLoupistId}`)) return i18n.t("app:shell.backToBot");
                if (current) return i18n.t("app:shell.backToSession", { title: displayThreadTitle(current) });
                return i18n.t("app:shell.backToChat");
              })(),
              onBack: () => setTab("chat"),
            } : null}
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

          <ChatMapProvider bridge={bridge} loupistId={selectedLoupist?.id ?? ""} chatId={workspaceThreadId ?? ""} refreshKey={knowledgeRefresh} messages={workspaceMessages ?? EMPTY_CHAT_MESSAGES} onOpen={handleMapOpen} onFirstNames={handleMapFirstNames}>
          <ChatWorkingNoteProvider bridge={bridge} loupistId={selectedLoupist?.id ?? ""} chatId={workspaceThreadId ?? ""} isRunning={Boolean(effectiveChatKey && runningThreadKeys.has(effectiveChatKey))} updateKey={`${knowledgeRefresh}:${workRefreshKey}`}>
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
                      key={selectedLoupist.id}
                      catalog={model.catalog}
                      onChanged={refreshKnowledge}
                      location={surface.loupistSettings}
                      onBack={() => guardProfileLeave(() => {
                        dispatchSurface({ type: "closeLoupistSettings" });
                        requestAnimationFrame(() => {
                          if (document.activeElement === document.body) loupistSettingsReturnFocus.current?.focus();
                        });
                      }, undefined, loupistSettingsReturnFocus.current)}
                      onProfileDirtyChange={onProfileDirtyChange}
                      onManageProviders={() => openSettings("model")}
                      onDraftSkill={draftSkill}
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
                      onOpenLoupistSettings={id => { void openLoupistSettingsFor(id, false, settingTarget?.section === "loupists" ? settingTarget.subsection : undefined); }}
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
                      reconnectProvider={modelReconnectProvider}
                      onReconnectProviderConsumed={consumeModelReconnectProvider}
                      update={appUpdate}
                    />
                  </div>
                </div>
              ) : loupist.loading ? (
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
                      onResearchStarted={handleResearchStarted}
                      onPendingSendDone={handlePendingSendDone} onOpenAttention={handleChatOpenAttention} /> : null}
                  </div>
                  {tab === "following" ? <div className="app-panel following-route" id="main-panel-following" aria-labelledby="current-location">
                    <FollowingPage
                      key={selectedLoupist.id}
                      bridge={bridge}
                      loupist={selectedLoupist}
                      focusSearch={followingSearchFocus}
                      selectedAsset={followingAsset?.loupistId === selectedLoupist.id ? followingAsset : null}
                      onSelectAsset={selectFollowingAsset}
                      threads={threads}
                      mapProcessing={mapCatalog.processing.activity}
                      onAskInChat={askBotDraft}
                      onOpenTask={openScheduledTask}
                      onOpenChat={threadId => { closeFollowingAsset(); chat.setActiveThreadForLoupist(selectedLoupist.id, threadId); setTab("chat"); }}
                      onOpenMap={entityId => { closeFollowingAsset(); openKnowledgePage({ loupistId: selectedLoupist.id, surface: "world", ...(entityId ? { selection: { kind: "node", id: entityId } } : {}) }); }}
                      onOpenLink={openLink}
                      onOpenSource={(recordId, passage) => { closeFollowingAsset(); openKnowledgePage({ ...passage, loupistId: selectedLoupist.id, surface: "source", recordId }); }}
                      onOpenConnections={connectionId => { closeFollowingAsset(); openSettings("connections", { entryId: connectionId }); }}
                      onChanged={refreshKnowledge}
                    />
                  </div> : null}
                  {tab === "schedule" ? <div className="app-panel" id="main-panel-schedule" aria-labelledby="current-location">
                    <ScheduleView covered={view.covered} onOpenModelSettings={() => openSettings("model")} onAskHome={askBotDraft} modelCatalog={model.catalog} initialRun={inboxFocus?.loupistId === selectedLoupist.id ? inboxFocus.run : undefined} initialRunId={inboxFocus?.loupistId === selectedLoupist.id ? inboxFocus.runId ?? undefined : undefined} initialTaskId={scheduledFocus?.loupistId === selectedLoupist.id ? scheduledFocus.taskId : undefined} onInitialConsumed={() => { setInboxFocus(null); setScheduledFocus(null); }} key={`${selectedLoupist.id}:${selectedLoupist.workspace_path}`} bridge={bridge} loupist={selectedLoupist} theme={resolvedTheme}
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
                        if (item.messageId) rememberChatMessage({ loupistId, threadId: item.threadId, messageId: item.messageId, epoch: surfaceNavigationEpoch.current });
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
                        onOpenChat={(threadId, messageId) => {
                          chat.setActiveThreadForLoupist(selectedLoupist.id, threadId);
                          showChat();
                          if (messageId) rememberChatMessage({ loupistId: selectedLoupist.id, threadId, messageId, epoch: surfaceNavigationEpoch.current });
                        }}
                        onAsk={addKnowledgeToChat}
                        onExplainDisagreement={explainDisagreement}
                        onCorrectClaim={correctClaim}
                        onAskInChat={focusOpenChat}
                        onOpenLink={openLink}
                        onManageProviders={() => openSettings("model")}
                        onManageProcessing={() => { void openLoupistSettingsFor(selectedLoupist.id, false, "world"); }}
                      />
                    ) : null}
                  </div> : null}
                  {tab === "lens" ? <div className="app-panel lens-page" id="main-panel-lens" aria-labelledby="current-location">
                    <MemoryPage key={`${selectedLoupist.id}:${memoryPage?.loupistId === selectedLoupist.id ? memoryPage.key : lens.navigation?.current.recordId ?? ""}`} bridge={bridge} loupist={selectedLoupist}
                      threads={threads} initialItem={memoryPage?.loupistId === selectedLoupist.id ? memoryPage.item : lens.navigation?.current.recordId}
                      onOpenChat={(id, messageId) => {
                        chat.setActiveThreadForLoupist(selectedLoupist.id, id);
                        showChat();
                        if (messageId) rememberChatMessage({ loupistId: selectedLoupist.id, threadId: id, messageId, epoch: surfaceNavigationEpoch.current });
                      }}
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
                  onOpenFiles={handleWorkspaceOpenFiles}
                  onAskFile={askFile}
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
                  onPlacementToggle={handleWorkspacePlacementToggle}
                  onDockKind={workspace.applyDockKind}
                  placementPinned={workspace.placementPinned}
                  onPinPlacement={workspace.pinPlacement}
                  onMoveEvidence={handleWorkspaceMoveEvidence}
                  onInteract={workspace.noteInteraction}
                  onSelectTab={handleWorkspaceSelectTab}
                  onUpdateTab={handleWorkspaceUpdateTab}
                  onCloseTab={handleWorkspaceCloseTab}
                  onOpenArtifact={handleWorkspaceOpenArtifact}
                  onAskArtifact={askArtifact}
                  askArtifactDisabled={activeChat?.status === "streaming" || activeChat?.status === "submitted" || Boolean(recoveredChat)}
                  onOpenKnowledge={handleWorkspaceOpenKnowledge}
                  onOpenKnowledgePage={openKnowledgePage}
                  onAskKnowledge={addKnowledgeToChat}
                  onNewBrowser={handleWorkspaceNewBrowser}
                  onOpenLink={handleWorkspaceOpenLink}
                  onClose={handleWorkspaceClose}
                />
              )}
          </div>
          </OpenEvidenceProvider>
          </ChatWorkingNoteProvider>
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
        {sharingVisible ? <PackLinkDialog bridge={bridge} open={packLinkOpen} onOpenChange={setPackLinkOpen} onOpened={result => openPackReview(result)} /> : null}
        {sharingVisible ? <DeepLinkConfirm bridge={bridge} source={packReview ? null : deepLinks.link} onClose={deepLinks.clear} onOpened={result => openPackReview(result)} /> : null}
        <span className="sr-only" aria-live="polite" aria-atomic="true">{arrival && <span key={arrival.key}>{arrival.text}</span>}</span>
        <AttentionWorklist bridge={bridge} loupists={loupists} open={worklist !== null} initialReview={worklist?.review}
          onOpenChange={open => setWorklist(open ? {} : null)} onNavigate={openAttentionFromNavigation} />
        <CommandPalette
          open={palette.open}
          focusGroup={palette.focus}
          onOpenChange={(next) => setPalette((current) => ({ ...current, open: next }))}
          bridge={bridge}
          loupists={loupists}
          selectedLoupistId={selectedLoupistId}
          threadsByLoupist={chat.threadsByLoupist}
          actions={paletteActions}
          onOpenThread={(loupistId, threadId) => guardProfileLeave(() => { void openPaletteThread(loupistId, threadId); })}
          onOpenMapNode={(loupistId, node) => guardProfileLeave(() => { void openPaletteMapNode(loupistId, node); })}
          onOpenPrinciple={(loupistId, recordId) => guardProfileLeave(() => { void openPalettePrinciple(loupistId, recordId); })}
          onOpenScheduledResult={(loupistId, runId) => guardProfileLeave(() => { void openScheduledResult(loupistId, runId); })}
        />
      </SidebarProvider>
      </SourceFaviconProvider>
      <p className="sr-only" role="status" aria-live="polite" data-panel-announcement="">{panelAnnouncement ? <span key={panelAnnouncement.key}>{panelAnnouncement.text}</span> : null}</p>
      </OpenProvider>
      </LearnRequestProvider></FixMemoryProvider></LookBackProvider></RequestTurnProvider></AssetPageOpenerProvider></DisplayFxProvider></ExtensionAvailabilityProvider>
    </TooltipProvider>
  );
}
