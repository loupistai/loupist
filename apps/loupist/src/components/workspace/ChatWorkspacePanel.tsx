import i18n, { useTranslation } from "@/i18n";
import { WorkspaceEvidence, LivePageButton } from "./WorkspaceEvidence";
import { WorkspaceFiles } from "./WorkspaceFiles";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { ArrowLeftIcon, ChevronLeftIcon, ChevronRightIcon, Maximize2Icon, MoreHorizontalIcon, PanelBottomIcon, PanelRightIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { formatNumber } from "@/i18n/format";
import { citationPageUrl } from "../../chat/evidence";
import { parseCredentialFreeHttpUrl } from "../../lib/credentialFreeUrl";
import type {
  ChatArtifactRef,
  ChatArtifactView,
  ChatMessage,
  LoupistBridge,
  KnowledgeLocation,
  KnowledgePin,
  WorkspaceFile,
} from "../../types";
import {
  CHAT_MAP_TAB_ID,
  EVIDENCE_TAB_ID,
  WORK_TAB_ID,
  currentEvidenceEntry,
  fixedTabShown,
  showEvidenceList,
  updateCurrentEvidenceEntry,
  workFileTab,
  workNoteTab,
  workSelectionOf,
  workTab,
  workWorkspaceTab,
  workspaceTabButtonId,
  workspaceTabPanelId,
  type ChatWorkspaceSession,
  type ChatWorkspaceTab,
  type EvidenceEntry,
  type EvidenceWorkspaceTab,
  type WorkspacePlacement,
} from "../../chat/workspace";
import { writtenWorkspaceFiles } from "../../chat/deliveredFiles";
import { useChatWorkingNote, WorkspaceWorkingNote } from "./ChatWorkingNoteContext";
import { RELEASE_CHAT_COVER } from "../../app/releaseChatCover";
import { defaultWorkspaceLayout, type DockKind } from "../../app/workspaceUiState";
import { WorkspaceSources } from "./WorkspaceSources";
import { CITATION_SELECTOR, citationInAnswer, showCitedSentence } from "./citedSentence";
import { WorkspaceWorkList, type BuildingWork } from "./WorkspaceWorkList";
import { WorkVersionBar, WorkVersionMenu } from "./WorkspaceWorkVersions";
import { evidenceProvenance } from "../../chat/evidence";
import { errorMessage } from "../../lib/errors";
import { focusForKeyboard } from "../../lib/inputModality";
import { deepReport } from "../chat/deepResearch";
import { ArtifactContent, ArtifactStatus, chatArtifactRef } from "../artifacts/ArtifactContent";
import { WorkspaceFileProvider } from "./WorkspaceFileContext";
import { BrowserWorkspaceView } from "./BrowserWorkspaceView";
import { useNativeBrowserTabs } from "./useNativeBrowserTabs";
import {
  useWorkspacePanelResize,
  useWorkspaceOverlay,
  workspacePanelBounds,
} from "./useWorkspacePanelResize";
import { WorkspaceKnowledgeReader } from "./WorkspaceKnowledgeReader";
import { ChatMiniMap } from "./ChatMiniMap";
import { useChatMap } from "./ChatMapContext";
import { WorkspaceTabBar } from "./WorkspaceTabBar";
import { titledExport } from "../../lib/exportTitle";
import { focusWouldScroll } from "../../lib/revealFocused";

const t = i18n.getFixedT(null, "chat");

// Remember a keyboard header activation until the panel opens. The header remains visible;
// its menu closes before focus settles on Close. A chat switch can detach any earlier opener.
let focusCloseAfterOpen = false;
export function notePanelOpenedFromHeader(keyboard: boolean) {
  focusCloseAfterOpen = keyboard;
}
function takeFocusCloseAfterOpen() {
  const keyboard = focusCloseAfterOpen;
  focusCloseAfterOpen = false;
  return keyboard;
}

type Props = {
  bridge: LoupistBridge;
  loupistId: string;
  threadId: string;
  /** Shown in the Evidence status line for this Loupist's saved Memory. */
  loupistName?: string;
  workspacePath?: string;
  onOpenFiles?: (target?: string | import("../../chat/workspace").FilesOpenTarget) => void;
  onAskFile?: (file: WorkspaceFile) => void;
  open: boolean;
  /** Charts the visible chat is still building, shown on top of the Work list. */
  buildingWork?: readonly BuildingWork[];
  workMessages?: readonly ChatMessage[];
  /** Changes when the visible chat publishes work, so the Work list re-reads. */
  workRefreshKey?: string | number;
  session: ChatWorkspaceSession;
  theme: "light" | "dark";
  width: number;
  height: number;
  placement: WorkspacePlacement;
  onWidthChange: (width: number) => void;
  onHeightChange: (height: number) => void;
  onPlacementToggle: (placement: WorkspacePlacement, kind: DockKind) => void;
  /** The content kind on screen changed (side-panel.md P7): re-dock for it. */
  onDockKind?: (kind: DockKind) => void;
  /** Every content kind docks at the current placement ("Always dock at side" or "at bottom"). */
  placementPinned?: boolean;
  onPinPlacement?: (pinned: boolean) => void;
  onSelectTab: (tabId: string) => void;
  onUpdateTab: (
    tabId: string,
    update: (tab: ChatWorkspaceTab) => ChatWorkspaceTab,
  ) => void;
  onCloseTab: (tab: ChatWorkspaceTab) => void;
  /** Opens a chart or document in the Work tab; `threadId` is the chat that made it. */
  onOpenArtifact: (artifact: ChatArtifactRef, threadId: string) => void;
  onAskArtifact: (artifact: ChatArtifactRef) => void;
  askArtifactDisabled?: boolean;
  onNewBrowser: () => void;
  onOpenKnowledge: (location: KnowledgeLocation) => void;
  onOpenKnowledgePage: (location: KnowledgeLocation) => void;
  onAskKnowledge: (pin: KnowledgePin, threadId?: string) => void;
  onOpenLink: (url: string) => void;
  onRevealProgress?: (itemId: string) => void;
  /** Moves the Evidence reader through its history. */
  onMoveEvidence?: (delta: -1 | 1) => void;
  /** Pointer or key activity inside the panel; recent activity turns new content into a badge. */
  onInteract?: () => void;
  onClose: () => void;
};

const knowledgeKindLabel = (location: KnowledgeLocation) => {
  if (location.surface === "source") return t("workspaceEvidence.kind.savedSource");
  if (location.surface === "lens") return t("workspaceEvidence.kind.lens");
  if (location.surface === "note") return location.selection?.kind === "journal" ? t("workspaceEvidence.kind.journal") : t("workspaceEvidence.kind.note");
  return location.surface === "world" ? t("workspaceEvidence.kind.world") : t("workspaceEvidence.kind.source");
};

/** The Evidence reader header identifies the source and its date when known. */
const evidenceStatus = (entry: EvidenceEntry, loupistName?: string) => {
  if (entry.kind === "knowledge") return [knowledgeKindLabel(entry.location), loupistName].filter(Boolean).join(" · ");
  const evidence = entry.evidence;
  const kind = evidence.kind === "local_file" ? t("workspaceEvidence.kind.file") : t("workspaceEvidence.kind.source");
  const origin = evidenceProvenance(evidence);
  return [kind, origin.attribution, evidence.memory_origin ? origin.publication?.label : origin.fetchLabel].filter(Boolean).join(" · ");
};

const isTextEntry = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

export const ChatWorkspacePanel = memo(function ChatWorkspacePanel(props: Props) {
  useTranslation("chat");
  return <ScopedChatWorkspacePanel key={JSON.stringify([props.loupistId, props.threadId])} {...props} />;
});

function ScopedChatWorkspacePanel({
  bridge,
  loupistId,
  threadId,
  loupistName,
  workspacePath,
  onOpenFiles,
  onAskFile,
  open,
  buildingWork = [],
  workMessages,
  workRefreshKey = 0,
  session,
  theme,
  width,
  height,
  placement,
  onWidthChange,
  onHeightChange,
  onPlacementToggle,
  onDockKind,
  placementPinned = false,
  onPinPlacement,
  onSelectTab,
  onUpdateTab,
  onCloseTab,
  onOpenArtifact,
  onAskArtifact,
  askArtifactDisabled,
  onNewBrowser,
  onOpenKnowledge,
  onOpenKnowledgePage,
  onAskKnowledge,
  onOpenLink,
  onRevealProgress,
  onMoveEvidence,
  onInteract,
  onClose,
}: Props) {
  useTranslation("chat");
  const chatMap = useChatMap();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- clears the map selection when the panel tab changes.
  useEffect(() => { chatMap?.deselect(); }, [session.active_tab_id]);
  const [view, setView] = useState<ChatArtifactView | null>(null);
  const [loadingArtifact, setLoadingArtifact] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const overlay = useWorkspaceOverlay();
  const [menuOpen, setMenuOpen] = useState(false);
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const readRequest = useRef(0);
  // Monotonic token invalidated on every Work selection/tab/open change so a late artifact pre-read
  // can never displace a newer file/Working Note choice or reopen a closed panel.
  const workActionToken = useRef(0);
  // The panel is keyed by Loupist and chat; a read that finishes after the scope changed must not open anything.
  const scopeLive = useRef(true);
  useEffect(() => {
    scopeLive.current = true;
    return () => { scopeLive.current = false; workActionToken.current += 1; };
  }, []);
  const activeLayoutButtonRef = useRef<HTMLButtonElement>(null);
  // Expand (side-panel.md §2.4) shows the open tab as a reading column over the main area; it resets when the
  // panel closes, turns into the narrow sheet or re-docks.
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { if (!open || overlay) setExpanded(false); }, [open, overlay, placement]);
  const expandButtonRef = useRef<HTMLButtonElement>(null);
  // Expand closes the menu; skip the menu's focus return so the reading column can take it.
  const expandOnClose = useRef(false);
  const backToChatRef = useRef<HTMLButtonElement>(null);
  const wasExpanded = useRef(false);
  // An earlier version of the open Work item, shown read-only; `null` is the current one.
  const [shownRevision, setShownRevision] = useState<number | null>(null);
  const [restored, setRestored] = useState<{ artifactId: string; threadId: string; from: number; to: number } | null>(null);
  const versionTriggerRef = useRef<HTMLButtonElement>(null);
  // "All work" replaces the open item with the list; the item's row takes focus back once the list is shown.
  const allWorkRef = useRef<HTMLButtonElement>(null);
  const [returnToWork, setReturnToWork] = useState<string | null>(null);
  const workReturned = useCallback(() => setReturnToWork(null), []);
  // The open item's view switch and actions render into the status row (chat design change 24).
  const [statusSlot, setStatusSlot] = useState<HTMLSpanElement | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const sideBounds = workspacePanelBounds("side", stageSize.width);
  const bottomBounds = workspacePanelBounds("bottom", stageSize.height);
  const renderedWidth = overlay ? width : Math.min(width, sideBounds.max);
  const renderedHeight = overlay ? height : Math.min(height, bottomBounds.max);
  const resizeBounds = placement === "side" ? sideBounds : bottomBounds;
  const openerRef = useRef<HTMLElement | null>(null);
  const previousOpenRef = useRef(false);

  const activeTab = useMemo(
    () => session.tabs.find((tab) => tab.id === session.active_tab_id),
    [session.active_tab_id, session.tabs],
  );
  useLayoutEffect(() => {
    const focusClose = takeFocusCloseAfterOpen();
    const opened = open && !previousOpenRef.current;
    if (!open && openerRef.current && !isWorkspaceFocusable(openerRef.current, document.body)) openerRef.current = null;
    if (opened) {
      const current = document.activeElement;
      const live = current instanceof HTMLElement && current !== document.body && !panelRef.current?.contains(current) ? current : null;
      // Only an opener that is still in this chat. A detached header button is not stored.
      openerRef.current = live && isWorkspaceFocusable(live, document.body) ? live : null;
      if (focusClose) focusForKeyboard(activeLayoutButtonRef.current);
    } else if (!open && previousOpenRef.current) {
      const opener = openerRef.current;
      openerRef.current = null;
      const current = document.activeElement;
      const focusAlreadyOutside = current instanceof HTMLElement && current !== document.body && current.isConnected && !panelRef.current?.contains(current) && isWorkspaceFocusable(current, document.body);
      const chatVisible = isChatSurfaceVisible();
      if (!focusAlreadyOutside && chatVisible) restoreWorkspaceOpener(opener);
    } else if (open && openerRef.current && !isWorkspaceFocusable(openerRef.current, document.body)) {
      // The chat that held the opener was hidden. The next close uses the Panel button on screen.
      openerRef.current = null;
    }
    previousOpenRef.current = open;
  }, [open, overlay, activeTab?.id, threadId]);

  const activeBrowserTab =
    !chatMap?.active && activeTab?.kind === "browser" ? activeTab : undefined;
  const savedPassageIndex = useMemo(() => {
    const evidenceTab = session.tabs.find((tab): tab is EvidenceWorkspaceTab => tab.kind === "evidence");
    if (!activeBrowserTab || !evidenceTab) return -1;
    // Each browser tab keeps the citation that opened it, including after the page redirects.
    const bound = activeBrowserTab.evidence_key;
    if (bound) {
      const index = evidenceTab.entries.findIndex((entry) => entry.key === bound);
      if (index >= 0) return index;
    }
    if (!activeBrowserTab.url) return -1;
    const href = parseCredentialFreeHttpUrl(activeBrowserTab.url)?.href;
    if (!href) return -1;
    const current = evidenceTab.entries[evidenceTab.index];
    if (current?.kind === "evidence" && citationPageUrl(current.evidence) === href) return evidenceTab.index;
    for (let index = evidenceTab.entries.length - 1; index >= 0; index -= 1) {
      const entry = evidenceTab.entries[index];
      if (entry?.kind === "evidence" && citationPageUrl(entry.evidence) === href) return index;
    }
    return -1;
  }, [activeBrowserTab, session.tabs]);
  const viewSavedPassage = savedPassageIndex < 0 ? undefined : () => {
    onUpdateTab(EVIDENCE_TAB_ID, (tab) => tab.kind === "evidence" ? { ...tab, index: savedPassageIndex, list: undefined } : tab);
    onSelectTab(EVIDENCE_TAB_ID);
  };
  // One function decides the fixed tab for the tab bar and the body; Sources is the tab of a panel with nothing chosen.
  const fixedShown = fixedTabShown(session, Boolean(chatMap?.active));
  const showMap = fixedShown === CHAT_MAP_TAB_ID;
  const workSelected = fixedShown === WORK_TAB_ID;
  const work = workTab(session);
  const workSelection = workSelectionOf(work);
  const workSelectionSig = `${open}:${fixedShown}:${workSelection.kind}:${workSelection.kind === "artifact" ? workSelection.artifact.artifact_id : workSelection.kind === "file" ? workSelection.path : workSelection.kind === "working_note" ? (workSelection.recordId ?? "") : ""}`;
  useEffect(() => { workActionToken.current += 1; }, [workSelectionSig]);
  const openWork = workSelected && workSelection.kind === "artifact"
    ? { artifact: workSelection.artifact, threadId: workSelection.producerThreadId, pinned: workSelection.pinned }
    : undefined;
  const openWorkFilePath = workSelected && workSelection.kind === "file" ? workSelection.path : undefined;
  const openWorkNote = workSelected && workSelection.kind === "working_note" ? { recordId: workSelection.recordId } : undefined;
  const writtenFilesByPath = useMemo(() => writtenWorkspaceFiles(workMessages ?? []), [workMessages]);
  const workingNoteContext = useChatWorkingNote();
  const workingNote = workingNoteContext && workingNoteContext.loupistId === loupistId && workingNoteContext.chatId === threadId
    ? workingNoteContext.note
    : null;
  const activeEvidenceTab: EvidenceWorkspaceTab | undefined = !showMap && activeTab?.kind === "evidence" ? activeTab : undefined;
  const evidenceSelected = fixedShown === EVIDENCE_TAB_ID;
  // Charts read best below the chat, everything else beside it (side-panel.md P7).
  const dockKind: DockKind = openWork?.artifact.kind === "chart" ? "chart" : "reading";
  // Only a change of kind while the panel is in use re-docks: the placement restored at start-up
  // and the user's own Dock choice are not overridden by the first render.
  const dockKindSeen = useRef<DockKind | null>(null);
  useEffect(() => {
    if (!open || overlay) return;
    const previous = dockKindSeen.current;
    dockKindSeen.current = dockKind;
    if (previous !== null && previous !== dockKind) onDockKind?.(dockKind);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `onDockKind` is the parent's inline callback; this runs when the content kind changes.
  }, [dockKind, open, overlay]);
  const evidenceEntryCurrent = currentEvidenceEntry(activeEvidenceTab);
  // "All sources" shows the index and keeps the current entry for its mark and the way back.
  const evidenceEntryShown = activeEvidenceTab?.list ? undefined : evidenceEntryCurrent;
  const currentSourceId = evidenceEntryCurrent?.kind === "evidence" ? evidenceEntryCurrent.evidence.id : undefined;
  const allSourcesRef = useRef<HTMLButtonElement>(null);
  const [returnToSource, setReturnToSource] = useState(false);
  const sourceReturned = useCallback(() => setReturnToSource(false), []);
  // "Show in answer" is offered only while a citation of the shown source is in the conversation on screen.
  const shownSourceId = evidenceEntryShown?.kind === "evidence" ? evidenceEntryShown.evidence.id : undefined;
  const passage = useRef<{ id: string; index: number; scroll: Array<[number, number]>; ref: ReturnType<typeof chatArtifactRef>; thread: string } | null>(null);
  const [restoringPassage, setRestoringPassage] = useState(false);
  const backToPassage = Boolean(shownSourceId && passage.current?.id === shownSourceId);
  useEffect(() => {
    const saved = passage.current;
    if (!restoringPassage || !saved || view?.revision.digest !== saved.ref.digest || !workSelected) return;
    const panel = panelRef.current;
    if (!panel) return;
    const restore = () => {
      const chip = panel.querySelectorAll<HTMLElement>(`.artifact-markdown ${CITATION_SELECTOR}`)[saved.index];
      if (chip?.dataset.evidenceId === saved.id) {
        showCitedSentence(saved.id, i18n.language, chip);
        let node: HTMLElement | null = chip;
        for (const [top, left] of saved.scroll) {
          if (!node) break;
          node.scrollTop = top;
          node.scrollLeft = left;
          node = node.parentElement;
        }
        setRestoringPassage(false);
      }
    };
    const observer = new MutationObserver(restore);
    observer.observe(panel, { childList: true, subtree: true });
    const frame = requestAnimationFrame(restore);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [restoringPassage, view, workSelected]);
  const [citedInAnswer, setCitedInAnswer] = useState(false);
  useEffect(() => { setCitedInAnswer(Boolean(open && shownSourceId && citationInAnswer(shownSourceId))); }, [open, shownSourceId, workMessages]);
  const skipExpandFocusRef = useRef(false);
  const releaseRef = useRef({ overlay, expanded, onClose });
  releaseRef.current = { overlay, expanded, onClose };
  useEffect(() => {
    const release = () => {
      const { overlay: isOverlay, expanded: isExpanded, onClose: close } = releaseRef.current;
      if (!isOverlay && !isExpanded) return;
      const background = panelRef.current?.closest(".app-stage")?.querySelector<HTMLElement>(".app-stage-main");
      if (background) background.inert = false;
      if (isExpanded) {
        skipExpandFocusRef.current = true;
        setExpanded(false);
      }
      if (isOverlay) close();
    };
    window.addEventListener(RELEASE_CHAT_COVER, release);
    return () => window.removeEventListener(RELEASE_CHAT_COVER, release);
  }, []);
  const showInAnswer = () => {
    if (!shownSourceId) return;
    const saved = passage.current;
    if (saved?.id === shownSourceId) {
      onUpdateTab(WORK_TAB_ID, () => workWorkspaceTab(saved.ref, saved.thread, true));
      setRestoringPassage(true);
      onSelectTab(WORK_TAB_ID);
      return;
    }
    if (!overlay && !expanded) { showCitedSentence(shownSourceId, i18n.language); return; }
    // The sheet or expanded column covers the conversation and holds it inert: leave it first, then mark.
    if (overlay) onClose();
    else {
      skipExpandFocusRef.current = true;
      setExpanded(false);
    }
    window.setTimeout(() => showCitedSentence(shownSourceId, i18n.language), 0);
  };
  const moveEvidence = (delta: -1 | 1) => {
    if (!activeEvidenceTab) return;
    const target = activeEvidenceTab.index + delta;
    if (target >= 0 && target < activeEvidenceTab.entries.length) onMoveEvidence?.(delta);
  };

  useEffect(() => {
    if (!open) { setMenuOpen(false); setActionsMenuOpen(false); }
  }, [open]);

  const { resizing, resizeWithKeyboard, startResize } = useWorkspacePanelResize(
    {
      placement,
      width: renderedWidth,
      height: renderedHeight,
      onWidthChange,
      onHeightChange,
    },
  );
  const browser = useNativeBrowserTabs({
    bridge,
    loupistId,
    threadId,
    open,
    session,
    activeTab: activeBrowserTab,
    menuOpen: menuOpen || actionsMenuOpen,
    placement,
    width: renderedWidth,
    height: renderedHeight,
    onUpdateTab,
    onOpenLink,
  });

  useLayoutEffect(() => {
    if (!open) return;
    const stage = panelRef.current?.closest<HTMLElement>(".app-stage");
    if (!stage) return;
    const fitPanel = () => {
      const rect = stage.getBoundingClientRect();
      // Fitting a smaller window is temporary; only a deliberate resize changes
      // the remembered preference, which returns when the window has room again.
      setStageSize(previous => previous.width === rect.width && previous.height === rect.height
        ? previous : { width: rect.width, height: rect.height });
    };
    fitPanel();
    const observer = new ResizeObserver(fitPanel);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [open]);
  // Under 840px of stage the sheet covers the conversation, so Close says where it leads.
  const coversStage = overlay && stageSize.width > 0 && stageSize.width < 840;

  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || menuOpen || actionsMenuOpen) return;
      // Esc leaves the expanded reading column first; the next one closes the panel.
      if (expanded) setExpanded(false);
      else onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [actionsMenuOpen, expanded, menuOpen, onClose, open]);

  // The expanded column covers the chat: the chat leaves the focus order, and focus moves between
  // "Back to chat" and Expand as the column opens and closes.
  useEffect(() => {
    if (!expanded) {
      const skipFocus = skipExpandFocusRef.current;
      skipExpandFocusRef.current = false;
      if (wasExpanded.current && !skipFocus) focusForKeyboard(expandButtonRef.current);
      wasExpanded.current = false;
      return;
    }
    wasExpanded.current = true;
    const background = panelRef.current?.closest(".app-stage")?.querySelector<HTMLElement>(".app-stage-main");
    const previousInert = Boolean(background?.inert);
    if (background) background.inert = true;
    // The menu closes after this effect and would drop focus. Move it once the menu is gone.
    focusForKeyboard(backToChatRef.current);
    queueMicrotask(() => focusForKeyboard(backToChatRef.current));
    return () => { if (background) background.inert = previousInert; };
  }, [expanded]);

  useEffect(() => {
    if (!open || !overlay) return;
    const panel = panelRef.current;
    const background = panel
      ?.closest(".app-stage")
      ?.querySelector<HTMLElement>(".app-stage-main");
    if (!panel || !background) return;

    const previousFocus = openerRef.current;
    const previousInert = Boolean(background.inert);
    background.inert = true;

    const focusableElements = () =>
      Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), summary, [href], [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => isWorkspaceFocusable(element, panel));
    const trapFocus = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const focusable = focusableElements();
      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || !last) {
        event.preventDefault();
        activeLayoutButtonRef.current?.focus();
        return;
      }
      const current = document.activeElement;
      if (event.shiftKey && (current === first || !panel.contains(current))) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (current === last || !panel.contains(current))
      ) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", trapFocus);
    activeLayoutButtonRef.current?.focus();
    return () => {
      document.removeEventListener("keydown", trapFocus);
      background.inert = previousInert;
      const chatStillShown = () => isChatSurfaceVisible();
      const restoreFocus = () => {
        if (!chatStillShown()) return;
        const current = document.activeElement;
        if (current instanceof HTMLElement && current !== document.body && current.isConnected && !panel.contains(current) && isWorkspaceFocusable(current, document.body)) return;
        restoreWorkspaceOpener(previousFocus);
      };
      restoreFocus();
      queueMicrotask(() => {
        if (!chatStillShown() || document.activeElement !== document.body) return;
        restoreFocus();
      });
      window.setTimeout(() => {
        if (!chatStillShown() || document.activeElement !== document.body) return;
        restoreFocus();
      }, 0);
    };
  }, [open, overlay]);

  const readArtifact = useCallback(
    async (artifactThreadId: string, artifactId: string, revision: number | null, expectedDigest?: string) => {
      const request = ++readRequest.current;
      setLoadingArtifact(true);
      setReadError(null);
      try {
        const next = await bridge.chatArtifactRead(loupistId, artifactThreadId, artifactId, revision ?? undefined);
        if (request !== readRequest.current) return;
        if (revision !== null && expectedDigest && next.revision.digest !== expectedDigest) {
          setView(null);
          setReadError(t("workVersions.unavailable"));
          return;
        }
        setView(next);
      } catch (cause) {
        if (request === readRequest.current) {
          setView(null);
          setReadError(errorMessage(cause, t("chatWorkspacePanel.couldNotOpenThisItem")));
        }
      } finally {
        if (request === readRequest.current) setLoadingArtifact(false);
      }
    },
    [bridge, loupistId],
  );

  const openArtifactId = openWork?.artifact.artifact_id;
  const openArtifactThread = openWork?.threadId;
  // A newly published revision of the open item re-reads it in place; a pinned historical ref opens that exact revision.
  const openArtifactRevision = openWork?.artifact.revision;
  const openArtifactPinned = openWork?.pinned ?? false;
  const openArtifactDigest = openWork?.artifact.digest;
  const initialRevision = openArtifactPinned && openArtifactRevision !== undefined ? openArtifactRevision : null;
  const [selectionAnchor, setSelectionAnchor] = useState<string>("");
  const currentAnchor = `${openArtifactId ?? ""}:${openArtifactThread ?? ""}:${openArtifactPinned ? openArtifactRevision ?? "" : "latest"}:${openArtifactPinned ? openArtifactDigest ?? "" : ""}`;
  if (selectionAnchor !== currentAnchor) {
    setSelectionAnchor(currentAnchor);
    setShownRevision(initialRevision);
    // Restoring a pinned version advances this same Work item's selection to latest.
    if (openArtifactPinned || restored?.artifactId !== openArtifactId
      || restored?.threadId !== openArtifactThread || restored?.to !== openArtifactRevision) {
      setRestored(null);
    }
  }
  useEffect(() => {
    if (!openArtifactId || !openArtifactThread) {
      ++readRequest.current;
      setLoadingArtifact(false);
      setView(null);
      setReadError(null);
      return;
    }
    const pinnedMismatchCheck = openArtifactPinned && shownRevision === openArtifactRevision ? openArtifactDigest : undefined;
    void readArtifact(openArtifactThread, openArtifactId, shownRevision, pinnedMismatchCheck);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a request counter, not a DOM node: cleanup invalidates the request that is in flight.
    return () => { ++readRequest.current; };
  }, [openArtifactId, openArtifactThread, openArtifactRevision, openArtifactPinned, openArtifactDigest, shownRevision, readArtifact]);
  const showRevision = (revision: number | null) => {
    setRestored(null);
    setShownRevision(revision);
    if (revision === null && openWork?.pinned) {
      onUpdateTab(WORK_TAB_ID, (tab) => tab.kind === "work" && openWork ? workWorkspaceTab(openWork.artifact, openWork.threadId, false) : tab);
    }
  };

  // The full Map is a page: the chat keeps this panel as it was for the way back.
  const openFullMap = (location: KnowledgeLocation) => onOpenKnowledgePage(location);
  // Expand on the Map opens the full Map on the name selected here; any other tab becomes a reading column.
  const expand = () => {
    if (showMap && chatMap) {
      const [focal] = chatMap.highlightIds.size === 1 ? [...chatMap.highlightIds] : [];
      openFullMap({ loupistId: chatMap.loupistId, surface: "world", selection: focal ? { kind: "node", id: focal } : undefined });
      return;
    }
    expandOnClose.current = true;
    setExpanded(true);
  };
  useEffect(() => { if (showMap) setExpanded(false); }, [showMap]);
  const backToCurrent = () => {
    showRevision(null);
    requestAnimationFrame(() => focusForKeyboard(versionTriggerRef.current));
  };

  const workspaceFileScope = useMemo(() => ({ bridge, loupistId }), [bridge, loupistId]);
  const exportArtifact = useCallback(
    (request: { suggestedName: string; bytes: number[]; kind: "csv" | "md" | "png" }) => bridge.exportSave(titledExport(request)),
    [bridge],
  );
  const artifactSourceMessage = useMemo(
    () => (view ? workMessages?.find((message) => message.id === view.revision.source_message_id) : undefined),
    [view, workMessages],
  );

  const reportSummary = coversStage && openWork?.artifact.kind === "markdown" && openWork.threadId === threadId
    ? workMessages?.find(message => {
      const ref = deepReport(message);
      return ref?.artifact_id === openWork.artifact.artifact_id && ref.revision === openWork.artifact.revision && ref.digest === openWork.artifact.digest;
    }) : undefined;
  const backToSummary = () => {
    onClose();
    if (reportSummary) requestAnimationFrame(() => {
      const button = document.querySelector<HTMLButtonElement>(`[data-message-id="${CSS.escape(reportSummary.id)}"] [data-deep-research-report] button`);
      button?.scrollIntoView({ block: "center" });
      button?.focus({ preventScroll: true });
    });
  };

  if (!open) return null;

  const evidencePanel = evidenceSelected ? (
    <div
      className="workspace-tabpanel workspace-evidence-tab"
      role="tabpanel"
      id={workspaceTabPanelId(EVIDENCE_TAB_ID)}
      aria-labelledby={workspaceTabButtonId(EVIDENCE_TAB_ID)}
    >
      {evidenceEntryShown && activeEvidenceTab ? <div className="workspace-status">
        <Button ref={allSourcesRef} type="button" variant="ghost" size="sm" data-all-sources onClick={() => { setReturnToSource(true); onUpdateTab(EVIDENCE_TAB_ID, (tab) => tab.kind === "evidence" ? showEvidenceList(tab) : tab); }}><ChevronLeftIcon aria-hidden="true" />{t("sidePanel.sources.all")}</Button>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={t("workspaceEvidence.back")} title={t("workspaceEvidence.back")} disabled={activeEvidenceTab.index <= 0} onClick={() => moveEvidence(-1)}><ChevronLeftIcon /></Button>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={t("workspaceEvidence.forward")} title={t("workspaceEvidence.forward")} disabled={activeEvidenceTab.index >= activeEvidenceTab.entries.length - 1} onClick={() => moveEvidence(1)}><ChevronRightIcon /></Button>
        <span className="workspace-status-text">{evidenceStatus(evidenceEntryShown, loupistName)}</span>
        {backToPassage || citedInAnswer ? <Button type="button" variant="ghost" size="sm" className="workspace-status-action" data-show-in-answer onClick={showInAnswer}>{t(backToPassage ? "artifactContent.backToPassage" : "sidePanel.sources.showInAnswer")}</Button> : null}
        {evidenceEntryShown.kind === "evidence" ? <LivePageButton evidence={evidenceEntryShown.evidence} /> : null}
      </div> : null}
      <div className="workspace-tab-body">
      {!evidenceEntryShown ? <WorkspaceSources messages={workMessages ?? []} loupistId={loupistId} currentEvidenceId={currentSourceId} focusCurrent={returnToSource} focusMessageId={activeEvidenceTab?.focusMessageId} focusNonce={activeEvidenceTab?.focusNonce} onFocused={sourceReturned} />
      : evidenceEntryShown.kind === "evidence" ? <WorkspaceEvidence key={evidenceEntryShown.key} evidence={evidenceEntryShown.evidence} step={evidenceEntryShown.step} onRevealStep={onRevealProgress} />
      : <WorkspaceKnowledgeReader key={`${loupistId}:${evidenceEntryShown.key}`} bridge={bridge} location={evidenceEntryShown.location} sourceOpen={evidenceEntryShown.sourceOpen} onOpen={onOpenKnowledge} onOpenPage={onOpenKnowledgePage} onAsk={onAskKnowledge} onOpenLink={onOpenLink}
        onPatch={(location) => onUpdateTab(EVIDENCE_TAB_ID, (tab) => tab.kind === "evidence" ? updateCurrentEvidenceEntry(tab, (entry) => entry.kind === "knowledge" && entry.key === evidenceEntryShown.key ? { ...entry, location } : entry) : tab)} />}
      </div>
    </div>
  ) : null;

  const parentDirectory = (filePath: string) => filePath.split("/").slice(0, -1).join("/");
  const pinnedVersionBar = Boolean(view && shownRevision !== null && view.revision.revision !== view.artifact.current_revision && !loadingArtifact && !readError);

  const workPanel = workSelected ? (
    <div
      className="workspace-tabpanel workspace-work-tab"
      role="tabpanel"
      id={workspaceTabPanelId(WORK_TAB_ID)}
      aria-labelledby={workspaceTabButtonId(WORK_TAB_ID)}
    >
      {openWork ? <>
        <div className="workspace-status">
          <Button ref={allWorkRef} type="button" variant="ghost" size="sm" onClick={() => { setReturnToWork(openWork.artifact.artifact_id); onUpdateTab(WORK_TAB_ID, () => workWorkspaceTab()); }}><ChevronLeftIcon aria-hidden="true" />{t("workList.allWork")}</Button>
          {/* The row stays while another version loads, so the version control keeps focus. */}
          {view && view.artifact.id === openWork.artifact.artifact_id && !readError ? <ArtifactStatus view={view} version={
            <WorkVersionMenu key={view.artifact.id} bridge={bridge} loupistId={loupistId} threadId={openWork.threadId} view={view} triggerRef={versionTriggerRef} onChoose={showRevision} />
          } /> : null}
          <span className="workspace-status-slot" ref={setStatusSlot} />
        </div>
        {pinnedVersionBar && view ? <WorkVersionBar key={`${view.artifact.id}:${view.revision.revision}`} bridge={bridge} loupistId={loupistId} threadId={openWork.threadId} view={view}
          onBack={backToCurrent}
          onRestored={(next, from) => {
            setView(next);
            setShownRevision(null);
            setRestored({ artifactId: next.artifact.id, threadId: openWork.threadId, from, to: next.revision.revision });
            // The panel's reference follows the new current revision; answers keep the ones they showed.
            onUpdateTab(WORK_TAB_ID, (tab) => tab.kind === "work" && tab.artifactThreadId ? workWorkspaceTab(chatArtifactRef(next), tab.artifactThreadId) : tab);
            requestAnimationFrame(() => focusForKeyboard(versionTriggerRef.current));
          }} /> : null}
        {restored && shownRevision === null ? <p className="work-version-restored" role="status" data-work-version-restored>
          {t("workVersions.restored", { from: formatNumber(restored.from), to: formatNumber(restored.to) })}
        </p> : null}
        <div className="workspace-tab-body">
        {loadingArtifact ? (
          <div className="artifact-panel-state" role="status">
            <Spinner />
            <span>{t("chatWorkspacePanel.openingDocument")}</span>
          </div>
        ) : readError ? (
          <div className="artifact-panel-state" role="alert">
            <strong>{t(shownRevision === null ? "chatWorkspacePanel.couldNotOpenWorkspaceItem" : "workVersions.unavailable")}</strong>
            {shownRevision === null ? <p>{readError}</p> : null}
            <Button type="button" variant="outline" size="sm" onClick={() => void readArtifact(openWork.threadId, openWork.artifact.artifact_id, shownRevision, openArtifactPinned && shownRevision === openArtifactRevision ? openArtifactDigest : undefined)}>{t("chatWorkspacePanel.tryAgain")}</Button>
            {shownRevision !== null ? <Button type="button" variant="ghost" size="sm" onClick={() => showRevision(null)}>{t("workVersions.backToCurrent")}</Button> : null}
          </div>
        ) : view ? (
          <ArtifactContent
            view={view}
            theme={theme}
            workspacePath={workspacePath}
            loupistId={loupistId}
            sourceMessage={artifactSourceMessage}
            onAsk={onAskArtifact}
            askDisabled={askArtifactDisabled}
            onExport={exportArtifact}
            toolbarTarget={statusSlot}
          />
        ) : null}
        </div>
      </> : openWorkFilePath ? (
        <div className="workspace-tab-body workspace-work-file-body">
          <WorkspaceFiles
            mode="work-file"
            bridge={bridge}
            loupistId={loupistId}
            rootPath={workspacePath}
            path={parentDirectory(openWorkFilePath)}
            filePath={openWorkFilePath}
            writeIdentity={writtenFilesByPath.get(openWorkFilePath)?.identity}
            backButtonRef={allWorkRef}
            onBackToWork={() => {
              workActionToken.current += 1;
              setReturnToWork(`file:${openWorkFilePath}`);
              onUpdateTab(WORK_TAB_ID, () => workWorkspaceTab());
            }}
            onOpenContainingFolder={(dir) => {
              workActionToken.current += 1;
              onOpenFiles?.({ kind: "directory", path: dir });
            }}
            onNavigate={(nextPath, nextFilePath) => {
              workActionToken.current += 1;
              if (nextFilePath) onUpdateTab(WORK_TAB_ID, () => workFileTab(nextFilePath));
              else onOpenFiles?.({ kind: "directory", path: nextPath });
            }}
            onAsk={(file) => onAskFile?.(file)}
          />
        </div>
      ) : openWorkNote ? <>
        <div className="workspace-status">
          <Button ref={allWorkRef} type="button" variant="ghost" size="sm" onClick={() => { workActionToken.current += 1; setReturnToWork("working-note"); onUpdateTab(WORK_TAB_ID, () => workWorkspaceTab()); }}>
            <ChevronLeftIcon aria-hidden="true" />{t("workList.allWork")}
          </Button>
          <span className="workspace-status-text">{t("chatWorkingContext.workingNote")}</span>
        </div>
        <div className="workspace-tab-body">
          <WorkspaceWorkingNote
            bridge={bridge}
            loupistId={loupistId}
            threadId={threadId}
            recordId={openWorkNote.recordId}
            workspacePath={workspacePath}
            onAdvanceRecordId={(nextRecordId) => {
              workActionToken.current += 1;
              onUpdateTab(WORK_TAB_ID, () => workNoteTab(nextRecordId));
            }}
            onAskForChange={workingNoteContext ? () => {
              // Release any covering layer that marks the chat inert before focusing the composer.
              if (overlay) {
                onClose();
                requestAnimationFrame(() => workingNoteContext.askForChange());
              } else if (expanded) {
                setExpanded(false);
                requestAnimationFrame(() => workingNoteContext.askForChange());
              } else {
                workingNoteContext.askForChange();
              }
            } : undefined}
          />
        </div>
      </> : <div className="workspace-tab-body"><WorkspaceWorkList bridge={bridge} loupistId={loupistId} threadId={threadId} messages={workMessages} workingNote={workingNote}
        onOpenWorkingNote={(recordId) => {
          workActionToken.current += 1;
          onUpdateTab(WORK_TAB_ID, () => workNoteTab(recordId));
          requestAnimationFrame(() => focusForKeyboard(allWorkRef.current));
        }}
        onOpenFile={(filePath) => {
          workActionToken.current += 1;
          onUpdateTab(WORK_TAB_ID, () => workFileTab(filePath));
          requestAnimationFrame(() => focusForKeyboard(allWorkRef.current));
        }}
        refreshKey={workRefreshKey} building={buildingWork} returnTo={returnToWork} onReturned={workReturned}
        onOpen={async (artifact) => {
          const token = ++workActionToken.current;
          // Read first: the reference the panel keeps carries the revision's digest.
          const opened = await bridge.chatArtifactRead(loupistId, artifact.chat_session_id, artifact.id);
          if (!scopeLive.current || workActionToken.current !== token) return;
          onOpenArtifact(chatArtifactRef(opened), artifact.chat_session_id);
          // The pressed row gives way to the item; keyboard focus moves to the way back.
          requestAnimationFrame(() => {
            if (scopeLive.current) focusForKeyboard(allWorkRef.current);
          });
        }} /></div>}
    </div>
  ) : null;

  const tabPanel = evidencePanel ?? workPanel ?? (activeTab ? (
    <div
      className="workspace-tabpanel"
      role="tabpanel"
      id={workspaceTabPanelId(activeTab.id)}
      aria-labelledby={workspaceTabButtonId(activeTab.id)}
    >
      <div className="workspace-tab-body">
      {activeTab.kind === "files" ? <WorkspaceFiles bridge={bridge} loupistId={loupistId} rootPath={workspacePath} path={activeTab.path} filePath={activeTab.filePath}
        writeIdentity={activeTab.filePath ? writtenFilesByPath.get(activeTab.filePath)?.identity : undefined}
        onNavigate={(path, filePath) => onUpdateTab(activeTab.id, (tab) => tab.kind === "files" ? { ...tab, path, filePath } : tab)}
        onAsk={(file) => onAskFile?.(file)} />
      : activeBrowserTab ? (
        <BrowserWorkspaceView
          tab={activeBrowserTab}
          address={browser.address}
          viewportRef={browser.viewportRef}
          onAddressChange={browser.setAddress}
          onNavigate={(event) => void browser.navigate(event)}
          onAction={(action) => void browser.performAction(action)}
          onRetry={() => void browser.retry()}
          onOpenExternal={(url) => void browser.openExternal(url)}
          onViewSaved={viewSavedPassage}
        />
      ) : null}
      </div>
    </div>
  ) : null);

  return (
    <WorkspaceFileProvider value={workspaceFileScope}>
      {overlay && <button
        type="button"
        className="artifact-panel-backdrop"
        aria-label={t("chatWorkspacePanel.closePanel")}
        aria-hidden="true"
        tabIndex={-1}
        onClick={onClose}
      />}
      <aside
        onClickCapture={event => {
          const chip = event.target instanceof Element && event.target.closest<HTMLElement>(`.artifact-markdown ${CITATION_SELECTOR}`);
          if (!chip || !view || !openWork || !chip.dataset.evidenceId) return;
          const chips = event.currentTarget.querySelectorAll(`.artifact-markdown ${CITATION_SELECTOR}`);
          const scroll: Array<[number, number]> = [];
          for (let node: HTMLElement | null = chip; node && node !== event.currentTarget.parentElement; node = node.parentElement) scroll.push([node.scrollTop, node.scrollLeft]);
          passage.current = { id: chip.dataset.evidenceId, index: Array.from(chips).indexOf(chip), scroll, ref: chatArtifactRef(view), thread: openWork.threadId };
        }}
        ref={panelRef}
        id="workspace-panel"
        tabIndex={-1}
        className="artifact-panel workspace-panel"
        data-placement={placement}
        data-open-artifact={openWork?.artifact.artifact_id}
        data-open-revision={openWork ? String(openWork.artifact.revision) : undefined}
        data-expanded={expanded || undefined}
        data-resizing={resizing || undefined}
        data-covers-stage={coversStage || undefined}
        style={
          {
            "--artifact-panel-width": `${renderedWidth}px`,
            "--artifact-panel-height": `${renderedHeight}px`,
          } as CSSProperties
        }
        aria-label={t("chatWorkspacePanel.panel")}
        aria-modal={overlay || undefined}
        role={overlay ? "dialog" : "complementary"}
        onPointerDownCapture={onInteract}
        onKeyDownCapture={(event) => {
          onInteract?.();
          if (!event.altKey || event.metaKey || event.ctrlKey || !evidenceEntryShown || isTextEntry(event.target)) return;
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          moveEvidence(event.key === "ArrowLeft" ? -1 : 1);
        }}
      >
        <div
          className="artifact-resize-handle"
          role="separator"
          aria-label={t("chatWorkspacePanel.resizePanel")}
          aria-orientation={placement === "side" ? "vertical" : "horizontal"}
          aria-valuemin={resizeBounds.min}
          aria-valuemax={resizeBounds.max}
          aria-valuenow={placement === "side" ? renderedWidth : renderedHeight}
          tabIndex={0}
          title={t("sidePanel.resetWidth")}
          onPointerDown={startResize}
          onKeyDown={resizeWithKeyboard}
          onDoubleClick={() => {
            const initial = defaultWorkspaceLayout();
            if (placement === "side") onWidthChange(Math.min(initial.width, sideBounds.max));
            else onHeightChange(Math.min(initial.height, bottomBounds.max));
          }}
        />
        <WorkspaceTabBar
          session={session}
          activeTab={activeTab}
          menuOpen={menuOpen}
          onMenuOpenChange={setMenuOpen}
          onSelectTab={onSelectTab}
          onCloseTab={onCloseTab}
          onNewBrowser={onNewBrowser}
          onOpenFiles={onOpenFiles}
          layoutControls={<>{overlay ? null : <DropdownMenu open={actionsMenuOpen} onOpenChange={setActionsMenuOpen}>
            <DropdownMenuTrigger asChild><Button ref={expandButtonRef} type="button" variant="ghost" size="icon-sm" className="workspace-dock-options" aria-label={t("chatWorkspacePanel.panelActions")} title={t("chatWorkspacePanel.panelActions")}><MoreHorizontalIcon aria-hidden="true" /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="workspace-dock-menu" onCloseAutoFocus={(event) => { if (expandOnClose.current) { expandOnClose.current = false; event.preventDefault(); } }}>
              <DropdownMenuItem data-workspace-expand onSelect={expand}><Maximize2Icon aria-hidden="true" />{t("chatWorkspacePanel.expand")}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onPlacementToggle(placement === "side" ? "bottom" : "side", dockKind)}>{placement === "side" ? <PanelBottomIcon aria-hidden="true" /> : <PanelRightIcon aria-hidden="true" />}{t(placement === "side" ? "chatWorkspacePanel.dockBottom" : "chatWorkspacePanel.dockSide")}</DropdownMenuItem>
              {onPinPlacement ? <><DropdownMenuSeparator /><DropdownMenuCheckboxItem checked={placementPinned} onCheckedChange={(checked) => onPinPlacement(checked === true)}>{t(placement === "side" ? "chatWorkspacePanel.alwaysDockSide" : "chatWorkspacePanel.alwaysDockBottom")}</DropdownMenuCheckboxItem></> : null}
            </DropdownMenuContent>
          </DropdownMenu>}{reportSummary ? null : coversStage
            ? <Button ref={activeLayoutButtonRef} type="button" variant="ghost" size="sm" data-workspace-close data-back-to-chat onClick={onClose}><ArrowLeftIcon aria-hidden="true" />{t("chatWorkspacePanel.backToChat")}</Button>
            : <Button ref={activeLayoutButtonRef} type="button" variant="ghost" size="icon-sm" data-workspace-close aria-label={t("chatWorkspacePanel.closePanel")} title={t("chatWorkspacePanel.closePanel")} onClick={onClose}><XIcon aria-hidden="true" /></Button>}</>}
        />
        {reportSummary && <div className="workspace-expanded-bar">
          <Button ref={activeLayoutButtonRef} type="button" variant="ghost" size="sm" data-workspace-close data-back-to-summary onClick={backToSummary}>
            <ArrowLeftIcon aria-hidden="true" />{t("chatWorkspacePanel.backToSummary")}
          </Button>
        </div>}
        {expanded ? <div className="workspace-expanded-bar">
          <Button ref={backToChatRef} type="button" variant="ghost" onClick={() => setExpanded(false)}><ArrowLeftIcon aria-hidden="true" />{t("chatWorkspacePanel.backToChat")}</Button>
        </div> : null}
        <div className="workspace-materials-content">
        {showMap ? <div className="workspace-tabpanel" role="tabpanel" id={workspaceTabPanelId(CHAT_MAP_TAB_ID)} aria-labelledby={workspaceTabButtonId(CHAT_MAP_TAB_ID)}><div className="workspace-tab-body"><ChatMiniMap onOpenFull={openFullMap} /></div></div>
          // One wrapper in both modes, so expanding keeps the reader's state and scroll position.
          : <div className="workspace-reading-column">{tabPanel}</div>}
        </div>
      </aside>
    </WorkspaceFileProvider>
  );
}

/** Chat is on screen only when its panel is mounted, shown, and not under a covering layer. */
function isChatSurfaceVisible() {
  const panel = document.getElementById("main-panel-chat");
  return panel !== null && !panel.hidden && !panel.closest("[hidden], [inert], [aria-hidden='true']");
}

/** Close returns to the opener when it is still in this chat, otherwise the Panel button now on screen. */
function restoreWorkspaceOpener(opener: HTMLElement | null) {
  if (opener?.isConnected && isWorkspaceFocusable(opener, document.body) && !focusWouldScroll(opener)) {
    opener.focus({ preventScroll: true });
    return;
  }
  const panelButton = document.querySelector<HTMLElement>(".header-panel-toggle");
  if (panelButton && isWorkspaceFocusable(panelButton, document.body)) panelButton.focus({ preventScroll: true });
}

/** Closed disclosures and retained inactive tabs must not enter the overlay's focus loop. */
function isWorkspaceFocusable(element: HTMLElement, panel: HTMLElement) {
  if (element.matches('.artifact-resize-handle, [tabindex="-1"], :disabled')) return false;
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    if (current.hidden || current.inert || current.hasAttribute("inert") || current.getAttribute("aria-hidden") === "true") return false;
    const style = window.getComputedStyle(current);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    if (current instanceof HTMLDetailsElement && !current.open) {
      const summary = [...current.children].find((child) => child.tagName === "SUMMARY");
      if (!summary?.contains(element)) return false;
    }
    if (current === panel) break;
  }
  return true;
}
