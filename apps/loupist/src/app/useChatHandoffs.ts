import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import i18n from "@/i18n";
import { notifyConfigurationChanged } from "./useConfiguration";
import { extensionAvailability } from "./extensionAvailability";
import { chatSessionKey } from "../chat/sessionRegistry";
import { quoteChip } from "../chat/composerChips";
import { chatComposer, focusComposerAtEnd } from "../components/chat/focusComposer";
import { lookBackDraft, type LookBackEntry } from "../components/knowledge/lookBack";
import { workspaceOverlayMedia } from "../components/workspace/useWorkspacePanelResize";
import type { ChatArtifactRef } from "../contracts/chat";
import type { WorkspaceFile } from "../contracts/workspace";
import { EMPTY_CHAT_THREAD_ID, isEmptyChatThreadId } from "./emptyChat";
import { restoreChatDraft, storedChatDraft } from "./usePersistedChatDraft";
import type { ChatDraft } from "./useChatDrafts";
import type { AppTab } from "./navigation";
import type {
  ChatThread,
  ConfigScope,
  KnowledgePin,
  KnowledgeSourceSelectionRequest,
  LoupistBridge,
} from "../types";

type DraftStore = {
  get: (key: string) => ChatDraft;
  addPin: (draft: ChatDraft, pin: KnowledgePin) => void;
  refresh: () => void;
};

export type PendingChatTarget = {
  loupistId: string;
  threadId: string;
  messageId?: string;
  selector?: string;
  questionDraft?: { id: string; text: string };
  focusInteractive?: boolean;
  epoch: number;
};

type SurfaceDispatch = (action: { type: "closeFollowingAsset" } | { type: "closeLayers" }) => void;

/** Writes a seeded draft under its new thread before navigation, including when the reader has already left. */
async function persistCreatedDraft(bridge: LoupistBridge, loupistId: string, threadId: string, draft: ChatDraft) {
  try {
    await bridge.chatDraftWrite({ loupist_id: loupistId, thread_id: threadId }, storedChatDraft(draft));
  } catch {
    // The in-memory draft remains. Visiting that chat writes it again.
  }
}

/**
 * Closes the reading layers, points the composer at one thread, and shows Chat.
 * Callers seed the draft before this runs. Nothing here sends.
 */
function focusDraftInChat({
  loupistId,
  threadId,
  sessionKey,
  closeOverlays,
  setMemoryPage,
  dispatchSurface,
  setNoteReaderOpen,
  closeWorkspace,
  requestComposerFocus,
  openDraftChatForLoupist,
  setActiveThreadForLoupist,
  setTab,
}: {
  loupistId: string;
  threadId: string;
  sessionKey: string;
  closeOverlays: boolean;
  setMemoryPage: (value: null) => void;
  dispatchSurface: SurfaceDispatch;
  setNoteReaderOpen: (open: boolean) => void;
  closeWorkspace: () => void;
  requestComposerFocus: (key: string) => void;
  openDraftChatForLoupist: (loupistId: string) => Promise<void>;
  setActiveThreadForLoupist: (loupistId: string, threadId: string) => void;
  setTab: (tab: AppTab) => void;
}) {
  if (closeOverlays) {
    setMemoryPage(null);
    dispatchSurface({ type: "closeFollowingAsset" });
    setNoteReaderOpen(false);
    if (window.matchMedia(workspaceOverlayMedia).matches) closeWorkspace();
  }
  requestComposerFocus(sessionKey);
  if (isEmptyChatThreadId(threadId)) void openDraftChatForLoupist(loupistId);
  else setActiveThreadForLoupist(loupistId, threadId);
  setTab("chat");
}

export type ChatHandoffInput = {
  bridge: LoupistBridge;
  tab: AppTab;
  setTab: (tab: AppTab) => void;
  dispatchSurface: SurfaceDispatch;
  navigationEpoch: MutableRefObject<number>;
  showChat: () => void;
  guardProfileLeave: (leave: () => void) => void;
  setMemoryPage: (value: null) => void;
  setNoteReaderOpen: (open: boolean) => void;
  setNoteTrail: (value: []) => void;
  setScheduledFocus: (focus: { loupistId: string; taskId: string }) => void;
  closeWorkspace: () => void;
  selectedLoupistId: string | null;
  selectedLoupist: { id: string; availability: { status: string } } | null;
  threads: ChatThread[];
  activeThreadId: string | null;
  effectiveThreadId: string | null;
  effectiveChatKey: string | null;
  activeDraft: ChatDraft | null;
  drafts: DraftStore;
  setActiveThreadForLoupist: (loupistId: string, threadId: string) => void;
  openDraftChatForLoupist: (loupistId: string) => Promise<void>;
  createThreadForLoupist: (loupistId: string, title?: string, options?: { select?: boolean }) => Promise<{ id: string } | null | undefined>;
  refreshThreads: (loupistId: string) => Promise<unknown>;
  selectArtifactForChat: (chatKey: string, artifact?: ChatArtifactRef) => void;
  userSkills: boolean;
  setBriefingToast: (message: string) => void;
};

/** Cross-surface jumps that land in a composer or on a scheduled task. None of them send. */
export function useChatHandoffs({
  bridge,
  tab,
  setTab,
  dispatchSurface,
  navigationEpoch,
  showChat,
  guardProfileLeave,
  setMemoryPage,
  setNoteReaderOpen,
  setNoteTrail,
  setScheduledFocus,
  closeWorkspace,
  selectedLoupistId,
  selectedLoupist,
  threads,
  activeThreadId,
  effectiveThreadId,
  effectiveChatKey,
  activeDraft,
  drafts,
  setActiveThreadForLoupist,
  openDraftChatForLoupist,
  createThreadForLoupist,
  refreshThreads,
  selectArtifactForChat,
  userSkills,
  setBriefingToast,
}: ChatHandoffInput) {
  const pendingComposerFocus = useRef<string | null>(null);
  const pendingChatMessage = useRef<PendingChatTarget | null>(null);
  const liveNavigation = useRef({ tab, loupistId: selectedLoupistId, threadId: activeThreadId });
  liveNavigation.current = { tab, loupistId: selectedLoupistId, threadId: activeThreadId };
  const targetTurnTimer = useRef<{ element: HTMLElement; timer: ReturnType<typeof setTimeout> } | null>(null);
  const [handoffTick, setHandoffTick] = useState(0);
  useEffect(() => () => {
    if (targetTurnTimer.current) {
      clearTimeout(targetTurnTimer.current.timer);
      targetTurnTimer.current.element.removeAttribute("data-target-turn");
      targetTurnTimer.current = null;
    }
  }, []);
  const requestComposerFocus = useCallback((key: string) => {
    pendingComposerFocus.current = key;
    setHandoffTick(value => value + 1);
  }, []);
  const rememberChatMessage = useCallback((target: PendingChatTarget) => {
    pendingChatMessage.current = target;
    setHandoffTick(value => value + 1);
  }, []);
  useLayoutEffect(() => {
    if (tab !== "chat" || !effectiveChatKey || pendingComposerFocus.current !== effectiveChatKey) return;
    if (focusComposerAtEnd(document.querySelector<HTMLTextAreaElement>("#main-panel-chat textarea[data-chat-composer]"))) pendingComposerFocus.current = null;
  }, [tab, effectiveChatKey, selectedLoupistId, effectiveThreadId, threads, handoffTick]);
  useLayoutEffect(() => {
    const target = pendingChatMessage.current;
    if (!target) return;
    if (target.epoch !== navigationEpoch.current) { pendingChatMessage.current = null; return; }
    if (tab !== "chat" || selectedLoupistId !== target.loupistId || effectiveThreadId !== target.threadId) return;
    const root = document.getElementById("main-panel-chat");
    const element = !root ? null
      : target.messageId
        ? root.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(target.messageId)}"]`)
        : target.selector
          ? root.querySelector<HTMLElement>(target.selector)
          : null;
    if (!element && target.questionDraft && activeDraft && root) {
      // Busy Bot may still be delivering this post. Quote its exact question into the owner's existing draft.
      const chip = quoteChip(target.questionDraft.id, target.questionDraft.text);
      activeDraft.chips = [...(activeDraft.chips ?? []).filter(other => other.key !== chip.key), chip];
      pendingChatMessage.current = null;
      drafts.refresh();
      focusComposerAtEnd(root.querySelector<HTMLTextAreaElement>("textarea[data-chat-composer]"));
      return;
    }
    if (!element) return;
    const scroller = element.closest<HTMLElement>('[data-slot="conversation-scroll"]');
    scroller?.dispatchEvent(new CustomEvent("loupist:hold-scroll"));
    element.scrollIntoView({ block: "center" });
    scroller?.dispatchEvent(new CustomEvent("loupist:hold-scroll"));
    if (targetTurnTimer.current) {
      clearTimeout(targetTurnTimer.current.timer);
      targetTurnTimer.current.element.removeAttribute("data-target-turn");
    }
    element.setAttribute("data-target-turn", "true");
    const timer = setTimeout(() => {
      element.removeAttribute("data-target-turn");
      if (targetTurnTimer.current?.element === element) targetTurnTimer.current = null;
    }, 2400);
    targetTurnTimer.current = { element, timer };
    if (target.focusInteractive) {
      const control = element.querySelector<HTMLElement>("button:not(:disabled), textarea:not(:disabled)");
      if (control) control.focus({ preventScroll: true });
      else if (target.questionDraft) focusComposerAtEnd(root?.querySelector<HTMLTextAreaElement>("textarea[data-chat-composer]") ?? null);
      else element.focus({ preventScroll: true });
    }
    pendingChatMessage.current = null;
  }, [tab, effectiveChatKey, selectedLoupistId, effectiveThreadId, threads, handoffTick, navigationEpoch, activeDraft, drafts]);
  const quoteReaderSelection = useCallback(async (sourceId: string, text: string, retained?: KnowledgeSourceSelectionRequest) => {
    if (!activeDraft) return;
    const epoch = navigationEpoch.current;
    if (retained) {
      if (retained.source.loupistId !== selectedLoupistId) return;
      const pin = await bridge.knowledgeSourceSelectionResolve(retained);
      if (epoch !== navigationEpoch.current) return;
      drafts.addPin(activeDraft, pin);
    } else {
      const chip = quoteChip(sourceId, text);
      activeDraft.chips = [...(activeDraft.chips ?? []).filter((existing) => existing.key !== chip.key), chip];
    }
    if (window.matchMedia(workspaceOverlayMedia).matches) closeWorkspace();
    if (effectiveChatKey) requestComposerFocus(effectiveChatKey);
    drafts.refresh();
    // The overlay restores its opener during cleanup, after layout effects.
    // Complete this explicit handoff once that cleanup has finished.
    requestAnimationFrame(() => {
      if (epoch === navigationEpoch.current) focusComposerAtEnd(document.querySelector<HTMLTextAreaElement>("#main-panel-chat textarea[data-chat-composer]"));
    });
  }, [activeDraft, drafts, bridge, selectedLoupistId, effectiveChatKey, closeWorkspace, navigationEpoch, requestComposerFocus]);
  const [botReceipt, setBotReceipt] = useState<{ loupistId: string; postId: string; epoch: number } | null>(null);
  const openBotPost = useCallback((postId: string, questionDraft?: PendingChatTarget["questionDraft"]) => {
    if (!selectedLoupist) return;
    const loupistId = selectedLoupist.id;
    const homeId = `home-${loupistId}`;
    guardProfileLeave(() => {
      dispatchSurface({ type: "closeFollowingAsset" });
      setMemoryPage(null);
      setNoteReaderOpen(false);
      if (window.matchMedia(workspaceOverlayMedia).matches) closeWorkspace();
      setActiveThreadForLoupist(loupistId, homeId);
      setTab("chat");
      // Record the post target with the epoch resulting from our own `setTab("chat")` navigation
      // so the guard does not immediately self-invalidate, while later user navigation cancels it.
      if (questionDraft) {
        rememberChatMessage({ loupistId, threadId: homeId, messageId: postId, questionDraft, focusInteractive: true, epoch: navigationEpoch.current });
      } else {
        setBotReceipt({ loupistId, postId, epoch: navigationEpoch.current });
      }
      void refreshThreads(loupistId).catch(() => {});
    });
  }, [selectedLoupist, guardProfileLeave, dispatchSurface, setMemoryPage, setNoteReaderOpen, closeWorkspace, navigationEpoch, setActiveThreadForLoupist, refreshThreads, setTab, rememberChatMessage]);
  const openScheduledTask = useCallback((taskId: string, handoffReceipt = false) => {
    if (!selectedLoupist) return;
    const homeId = `home-${selectedLoupist.id}`;
    dispatchSurface({ type: "closeFollowingAsset" });
    if (handoffReceipt && activeThreadId !== homeId) {
      openBotPost(taskId);
      return;
    }
    setScheduledFocus({ loupistId: selectedLoupist.id, taskId });
    setTab("schedule");
  }, [selectedLoupist, activeThreadId, dispatchSurface, openBotPost, setTab, setScheduledFocus]);
  useEffect(() => {
    if (!botReceipt) return;
    if (botReceipt.epoch !== navigationEpoch.current) { setBotReceipt(null); return; }
    if (botReceipt.loupistId !== selectedLoupistId || activeThreadId !== `home-${selectedLoupistId}`) return;
    const receipt = document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(botReceipt.postId)}"]`);
    if (receipt) {
      const scroller = receipt.closest<HTMLElement>('[data-slot="conversation-scroll"]');
      scroller?.dispatchEvent(new CustomEvent("loupist:hold-scroll"));
      receipt.scrollIntoView({ block: "center" });
      scroller?.dispatchEvent(new CustomEvent("loupist:hold-scroll"));
      if (!receipt.hasAttribute("tabindex")) receipt.setAttribute("tabindex", "-1");
      receipt.focus({ preventScroll: true });
      setBotReceipt(null);
      return;
    }
    if (tab !== "chat") return;
    const timer = setTimeout(() => void refreshThreads(botReceipt.loupistId).catch(() => setBotReceipt(null)), 2000);
    return () => clearTimeout(timer);
  }, [botReceipt, selectedLoupistId, activeThreadId, threads, tab, refreshThreads, navigationEpoch]);
  const addKnowledgeToChat = useCallback((pin: KnowledgePin, threadId?: string, options?: { correct?: boolean }) => {
    if (!selectedLoupistId) return;
    setNoteTrail([]);
    setNoteReaderOpen(false);
    if (window.matchMedia(workspaceOverlayMedia).matches) closeWorkspace();
    const targetThreadId = threadId
      ? threads.find((thread) => thread.id === threadId)?.id ?? EMPTY_CHAT_THREAD_ID
      : tab === "chat" && effectiveThreadId
        ? effectiveThreadId
        : `home-${selectedLoupistId}`;
    const draft = drafts.get(chatSessionKey(selectedLoupistId, targetThreadId));
    drafts.addPin(draft, pin);
    if (pin.kind === "lens" && options?.correct) {
      const question = i18n.t("app:app.correctThis");
      if (!draft.prompt.includes(question)) {
        draft.prompt = [draft.prompt.trimEnd(), question].filter(Boolean).join("\n\n");
        drafts.refresh();
      }
    }
    focusDraftInChat({
      loupistId: selectedLoupistId, threadId: targetThreadId, sessionKey: chatSessionKey(selectedLoupistId, targetThreadId),
      closeOverlays: false, setMemoryPage, dispatchSurface, setNoteReaderOpen, closeWorkspace, requestComposerFocus,
      openDraftChatForLoupist, setActiveThreadForLoupist, setTab,
    });
  }, [selectedLoupistId, tab, threads, effectiveThreadId, drafts, openDraftChatForLoupist, setActiveThreadForLoupist, closeWorkspace, setTab, setNoteTrail, setNoteReaderOpen, setMemoryPage, dispatchSurface, requestComposerFocus]);
  const fixMemory = useCallback((pin: KnowledgePin) => addKnowledgeToChat(pin, undefined, { correct: true }), [addKnowledgeToChat]);
  const openCreatedDraft = useCallback((
    loupistId: string,
    threadId: string,
    epoch: number,
    started: { tab: AppTab; loupistId: string | null; threadId: string | null },
  ) => {
    if (epoch !== navigationEpoch.current) return;
    const now = liveNavigation.current;
    if (now.tab !== started.tab || now.loupistId !== started.loupistId || now.threadId !== started.threadId) return;
    focusDraftInChat({
      loupistId, threadId, sessionKey: chatSessionKey(loupistId, threadId), closeOverlays: true,
      setMemoryPage, dispatchSurface, setNoteReaderOpen, closeWorkspace, requestComposerFocus,
      openDraftChatForLoupist, setActiveThreadForLoupist, setTab,
    });
  }, [closeWorkspace, dispatchSurface, navigationEpoch, openDraftChatForLoupist, requestComposerFocus, setActiveThreadForLoupist, setMemoryPage, setNoteReaderOpen, setTab]);
  const lookBack = useCallback((entry: LookBackEntry) => {
    const loupistId = entry.loupistId;
    const epoch = navigationEpoch.current;
    const started = { ...liveNavigation.current };
    const draft = lookBackDraft(entry);
    void createThreadForLoupist(loupistId, draft.title, { select: false }).then((created) => {
      if (!created) return;
      const target = drafts.get(chatSessionKey(loupistId, created.id));
      target.asOf = draft.asOf;
      target.prompt = draft.prompt;
      drafts.addPin(target, draft.pin);
      void persistCreatedDraft(bridge, loupistId, created.id, target);
      openCreatedDraft(loupistId, created.id, epoch, started);
    });
  }, [bridge, createThreadForLoupist, drafts, navigationEpoch, openCreatedDraft]);
  const explainDisagreement = useCallback((pins: KnowledgePin[]) => {
    const loupistId = pins[0]?.loupistId;
    if (!loupistId) return;
    const epoch = navigationEpoch.current;
    const started = { ...liveNavigation.current };
    void createThreadForLoupist(loupistId, pins[0]!.label, { select: false }).then((created) => {
      if (!created) return;
      const target = drafts.get(chatSessionKey(loupistId, created.id));
      target.prompt = i18n.t("chat:conflict.askPrompt");
      for (const pin of pins) drafts.addPin(target, pin);
      void persistCreatedDraft(bridge, loupistId, created.id, target);
      openCreatedDraft(loupistId, created.id, epoch, started);
    });
  }, [bridge, createThreadForLoupist, drafts, navigationEpoch, openCreatedDraft]);
  const askInChat = useCallback((text: string, threadId?: string) => {
    if (!selectedLoupistId) return;
    const targetThreadId = threadId ?? (tab === "chat" ? effectiveThreadId ?? EMPTY_CHAT_THREAD_ID : `home-${selectedLoupistId}`);
    const draft = drafts.get(chatSessionKey(selectedLoupistId, targetThreadId));
    if (!draft.prompt.split("\n\n").some(paragraph => paragraph.trimEnd() === text.trimEnd())) {
      draft.prompt += (draft.prompt ? "\n\n" : "") + text;
    }
    drafts.refresh();
    focusDraftInChat({
      loupistId: selectedLoupistId, threadId: targetThreadId, sessionKey: chatSessionKey(selectedLoupistId, targetThreadId),
      closeOverlays: targetThreadId === `home-${selectedLoupistId}`, setMemoryPage, dispatchSurface, setNoteReaderOpen, closeWorkspace, requestComposerFocus,
      openDraftChatForLoupist, setActiveThreadForLoupist, setTab,
    });
  }, [selectedLoupistId, tab, effectiveThreadId, drafts, openDraftChatForLoupist, setActiveThreadForLoupist, setTab, setMemoryPage, dispatchSurface, setNoteReaderOpen, closeWorkspace, requestComposerFocus]);
  // Home may never have been visited this session. Restore its saved draft before seeding the composer.
  const askBotDraft = useCallback(async (text: string) => {
    if (!selectedLoupistId) return;
    const owner = selectedLoupistId;
    const threadId = "home-" + owner;
    const key = chatSessionKey(owner, threadId);
    const draft = drafts.get(key);
    if (!draft.initialized && !draft.prompt && !storedChatDraft(draft).context) {
      const epoch = navigationEpoch.current;
      try {
        const stored = await bridge.chatDraftRead({ loupist_id: owner, thread_id: threadId });
        if (epoch !== navigationEpoch.current || liveNavigation.current.loupistId !== owner) return;
        if (!draft.initialized && !draft.prompt && !storedChatDraft(draft).context && stored) {
          restoreChatDraft(draft, stored, owner);
          if (stored.context?.artifact) selectArtifactForChat(key, stored.context.artifact);
        }
        draft.initialized = true;
      } catch {
        if (liveNavigation.current.loupistId === owner) setBriefingToast(i18n.t("chat:chatComposer.draftReadFailed"));
        return;
      }
    }
    askInChat(text, threadId);
  }, [askInChat, bridge, drafts, navigationEpoch, selectArtifactForChat, selectedLoupistId, setBriefingToast]);
  const correctClaim = useCallback((text: string) => {
    if (!selectedLoupistId) return;
    if (tab === "chat") {
      const session = threads.find((thread) => thread.id === effectiveThreadId && !thread.home);
      askInChat(text, session?.id ?? EMPTY_CHAT_THREAD_ID);
      return;
    }
    askInChat(text, `home-${selectedLoupistId}`);
  }, [selectedLoupistId, tab, threads, effectiveThreadId, askInChat]);
  const [botRequest, setBotRequest] = useState<{ id: number; clientUuid: string; loupistId: string; threadId: string; text: string } | null>(null);
  const askBot = useCallback((text: string) => {
    if (!selectedLoupistId) return;
    const threadId = `home-${selectedLoupistId}`;
    setBotRequest({ id: Date.now(), clientUuid: crypto.randomUUID(), loupistId: selectedLoupistId, threadId, text });
    setMemoryPage(null);
    dispatchSurface({ type: "closeFollowingAsset" });
    setNoteReaderOpen(false);
    if (window.matchMedia(workspaceOverlayMedia).matches) closeWorkspace();
    setActiveThreadForLoupist(selectedLoupistId, threadId);
    setTab("chat");
  }, [selectedLoupistId, dispatchSurface, closeWorkspace, setActiveThreadForLoupist, setTab, setMemoryPage, setNoteReaderOpen]);
  const askFile = useCallback((file: WorkspaceFile) => {
    if (!effectiveChatKey) return;
    setTab("chat");
    const draft = drafts.get(effectiveChatKey);
    const chips = draft.chips ?? [];
    if (!chips.some(chip => chip.kind === "file" && chip.id === file.path)) {
      draft.chips = [...chips, { key: `file:${file.path}`, kind: "file", id: file.path, label: file.path.split("/").at(-1) || file.path }];
    }
    drafts.refresh();
    if (window.matchMedia(workspaceOverlayMedia).matches) closeWorkspace();
    requestComposerFocus(effectiveChatKey);
    requestAnimationFrame(() => focusComposerAtEnd(chatComposer()));
  }, [effectiveChatKey, setTab, drafts, closeWorkspace, requestComposerFocus]);
  const askArtifact = useCallback((artifact: ChatArtifactRef) => {
    if (!effectiveChatKey) return;
    setTab("chat");
    requestComposerFocus(effectiveChatKey);
    selectArtifactForChat(effectiveChatKey, artifact);
    if (window.matchMedia(workspaceOverlayMedia).matches) closeWorkspace();
  }, [effectiveChatKey, setTab, requestComposerFocus, selectArtifactForChat, closeWorkspace]);
  const draftSkill = userSkills && selectedLoupist?.availability.status === "available" ? async (scope: ConfigScope, brief: string) => {
    const loupistId = scope.kind === "project" ? scope.loupistId : selectedLoupist.id;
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
    await openDraftChatForLoupist(loupistId);
    const draft = drafts.get(chatSessionKey(loupistId, EMPTY_CHAT_THREAD_ID));
    const request = scope.kind === "global"
      ? brief ? i18n.t("app:app.skillDraftGlobal", { skill: "$skill-creator", brief }) : i18n.t("app:app.skillDraftGlobalEmpty", { skill: "$skill-creator" })
      : brief ? i18n.t("app:app.skillDraftLoupist", { skill: "$skill-creator", brief }) : i18n.t("app:app.skillDraftLoupistEmpty", { skill: "$skill-creator" });
    draft.prompt = [draft.prompt.trimEnd(), request].filter(Boolean).join("\n\n");
    drafts.refresh();
    setTab("chat");
  } : undefined;
  const requestTurn = (messageId: string) => {
    if (!selectedLoupistId) return;
    for (const thread of threads) {
      const message = thread.messages.find(item => item.id === messageId && item.role === "user");
      if (message) return { date: message.created_at, open: () => {
        setActiveThreadForLoupist(selectedLoupistId, thread.id);
        setTab("chat");
        rememberChatMessage({ loupistId: selectedLoupistId, threadId: thread.id, messageId, epoch: navigationEpoch.current });
      } };
    }
  };
  const startChatFor = useCallback((loupistId: string) => guardProfileLeave(() => {
    requestComposerFocus(chatSessionKey(loupistId, EMPTY_CHAT_THREAD_ID));
    showChat();
    void openDraftChatForLoupist(loupistId);
  }), [guardProfileLeave, requestComposerFocus, showChat, openDraftChatForLoupist]);
  const focusOpenChat = useCallback(() => {
    if (tab !== "chat" && selectedLoupistId) {
      const homeId = `home-${selectedLoupistId}`;
      focusDraftInChat({
        loupistId: selectedLoupistId, threadId: homeId, sessionKey: chatSessionKey(selectedLoupistId, homeId),
        closeOverlays: true, setMemoryPage, dispatchSurface, setNoteReaderOpen, closeWorkspace, requestComposerFocus,
        openDraftChatForLoupist, setActiveThreadForLoupist, setTab,
      });
      return;
    }
    if (effectiveChatKey) requestComposerFocus(effectiveChatKey);
    setTab("chat");
  }, [tab, selectedLoupistId, effectiveChatKey, setMemoryPage, dispatchSurface, setNoteReaderOpen, closeWorkspace, requestComposerFocus, openDraftChatForLoupist, setActiveThreadForLoupist, setTab]);

  return {
    quoteReaderSelection, addKnowledgeToChat, fixMemory, lookBack, explainDisagreement, askInChat, askBotDraft, correctClaim,
    askBot, askFile, askArtifact, draftSkill, openScheduledTask, openBotPost, requestTurn, botRequest, setBotRequest,
    rememberChatMessage, startChatFor, focusOpenChat,
  };
}
