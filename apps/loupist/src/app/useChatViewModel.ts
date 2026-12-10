import { useCallback, useEffect, useState, type ComponentProps, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { Chat } from "@ai-sdk/react";
import i18n from "@/i18n";
import type { ChatView } from "../components/ChatView";
import type { ConnectSheetTarget } from "../components/settings/ConnectSheet";
import type { LoupistUIMessage } from "../chat/ai-sdk";
import type { RecoveredChatRun } from "../chat/loupistRunRegistry";
import { chatSessionKey, type HostedWatchPhase } from "../chat/sessionRegistry";
import { modelRunSelection, resolveExplicitSelection, sameRunSelection, subscriptionSelection, usableCatalogModel } from "../lib/modelSelection";
import type { ChatArtifactRef, ChatThread, KnowledgePin, LoupistBridge, LoupistSummary, ModelRunSelection } from "../types";
import type { ComposerChip } from "../chat/composerChips";
import type { ChatDraft, useChatDrafts } from "./useChatDrafts";

const EMPTY_KNOWLEDGE_PINS: KnowledgePin[] = [];
import type { DraftSaveError } from "./usePersistedChatDraft";
import type { useChatSessions } from "./useChatSessions";
import type { useConfiguration } from "./useConfiguration";
import type { useLoupistDirectory } from "./useLoupistDirectory";
import type { useModelCatalog } from "./useModelCatalog";
import type { useThreadActions } from "./useThreadActions";
import type { useWorkspacePanel } from "./useWorkspacePanel";
import { EMPTY_CHAT_THREAD_ID, isEmptyChatThreadId } from "./emptyChat";

type ChatViewModelInput = {
  bridge: LoupistBridge;
  /** The Chat is on screen and not paused behind Loupist settings. */
  active: boolean;
  theme: "light" | "dark";
  selectedLoupist: LoupistSummary | null;
  activeChat: Chat<LoupistUIMessage> | undefined;
  recoveredChat: RecoveredChatRun | undefined;
  threads: ChatThread[];
  activeThreadId: string | null;
  effectiveThreadId: string | null;
  persistedThreadId: string | null;
  effectiveChatKey: string | null;
  activeDraft: ChatDraft | null;
  draftSaveError?: DraftSaveError | null;
  progressFocus: string | null;
  chat: ReturnType<typeof useChatSessions>;
  model: ReturnType<typeof useModelCatalog>;
  configuration: ReturnType<typeof useConfiguration>;
  loupist: Pick<ReturnType<typeof useLoupistDirectory>, "recordLastModel">;
  workspace: Pick<ReturnType<typeof useWorkspacePanel>, "selectedArtifacts" | "selectArtifactForChat" | "consumeArtifactForChat">;
  drafts: ReturnType<typeof useChatDrafts>;
  threadActions: Pick<ReturnType<typeof useThreadActions>, "createThreadForLoupist" | "renameThread">;
  /** Draft text and file writes queue behind these, so an adopted draft is cleared after its last write. */
  draftWrites: MutableRefObject<Promise<void>>;
  fileWrites: MutableRefObject<Promise<void>>;
  /** A turn or a World job changed what the Loupist knows. */
  refreshKnowledge: () => void;
  onOpenModelSettings: (target?: ConnectSheetTarget) => void;
  onOpenChatPreferences: (loupistId: string) => void;
  /** Opens the Following page with its search field focused (Bot's "Add assets to follow" card). */
  onOpenFollowing: () => void;
};

/**
 * The props of the visible Chat: its thread, model and draft wiring. Returns null
 * until a Loupist and its Chat session exist.
 */
export function useChatViewModel({
  bridge, active, theme, selectedLoupist, activeChat, recoveredChat, threads, activeThreadId,
  effectiveThreadId, persistedThreadId, effectiveChatKey, activeDraft, draftSaveError, progressFocus,
  chat, model, configuration, loupist, workspace, drafts, threadActions, draftWrites, fileWrites,
  refreshKnowledge, onOpenModelSettings, onOpenChatPreferences, onOpenFollowing,
}: ChatViewModelInput): ComponentProps<typeof ChatView> | null {
  const selectedLoupistId = selectedLoupist?.id ?? null;
  const resolved = configuration.snapshot?.modelSelection ?? model.catalog?.default_selection;
  // Each saved Chat restores its own selection. A new Chat can inherit the last model sent.
  const choice = effectiveChatKey && Object.hasOwn(model.selections, effectiveChatKey) ? model.selections[effectiveChatKey] : undefined;
  const { restoreSelection } = model;
  const workspaceAvailable = selectedLoupist?.availability?.status === "available";
  useEffect(() => {
    if (active && workspaceAvailable && persistedThreadId && effectiveChatKey && choice === undefined) {
      return restoreSelection(effectiveChatKey);
    }
  }, [active, workspaceAvailable, persistedThreadId, effectiveChatKey, choice, restoreSelection]);
  const selectionReady = isEmptyChatThreadId(effectiveThreadId) ? model.lastSentLoaded : !persistedThreadId || choice !== undefined;
  const selectionError = !selectionReady && model.selectionReadError?.key === effectiveChatKey
    ? model.selectionReadError.message : undefined;
  const carried = choice === undefined && isEmptyChatThreadId(effectiveThreadId) ? model.lastSent : undefined;
  const carriedChoice = carried && (subscriptionSelection(carried) || usableCatalogModel(model.catalog, carried.model_profile_id))
    && !sameRunSelection(resolveExplicitSelection(model.catalog, carried), modelRunSelection(resolved)) ? carried : undefined;
  const chosen = choice === undefined ? carriedChoice : choice ?? undefined;
  const modelSelection = chosen ? resolveExplicitSelection(model.catalog, chosen) : modelRunSelection(resolved);
  const { createThreadForLoupist } = threadActions;
  // A Research Session created from the empty draft has no model of its own yet.
  // Keep the host notice id from that moment so only that one line stays hidden.
  const [birthNoticeByThread, setBirthNoticeByThread] = useState<ReadonlyMap<string, string | null>>(() => new Map());
  const { adopt, get: getDraft, refresh: refreshDraft } = drafts;
  const { moveSelection } = model;
  // The new chat's choice as shown: what was picked in it, its Default row, or what it started from.
  const draftChoice = choice === null ? null : chosen;
  const createThread = useCallback(
    async () => {
      if (!selectedLoupist) return null;
      const created = await createThreadForLoupist(selectedLoupist.id);
      if (created) {
        const birthNoticeId = configuration.snapshot?.defaultModelChange?.id ?? null;
        setBirthNoticeByThread((current) => {
          if (current.has(created.id)) return current;
          const next = new Map(current);
          next.set(created.id, birthNoticeId);
          return next;
        });
        const loupistId = selectedLoupist.id;
        const savedId = { loupist_id: loupistId, thread_id: created.id };
        const emptyId = { loupist_id: loupistId, thread_id: EMPTY_CHAT_THREAD_ID };
        moveSelection(chatSessionKey(loupistId, EMPTY_CHAT_THREAD_ID), chatSessionKey(loupistId, created.id), draftChoice);
        adopt(chatSessionKey(loupistId, EMPTY_CHAT_THREAD_ID), chatSessionKey(loupistId, created.id));
        const adopted = getDraft(chatSessionKey(loupistId, created.id));
        // The empty draft's read may still be in flight. Wait for it and for edits
        // already queued, keep whichever tray is newer, write that to the saved
        // thread, and only then clear the empty key.
        const owner = adopted.filesOwner;
        // Copied before any await. Dropping these fields on the owner later does not cancel this transfer.
        const pendingRead = owner?.pendingRead;
        const baseline = owner?.hydrationBaseline;
        if (owner) owner.identity = savedId;
        fileWrites.current = fileWrites.current.then(async () => {
          let loaded: Awaited<ReturnType<LoupistBridge["chatDraftFilesRead"]>> = [];
          let readFailed = false;
          if (pendingRead) {
            try {
              loaded = await pendingRead;
            } catch {
              readFailed = true;
            }
          }
          const superseded = () => baseline !== undefined && adopted.files !== baseline;
          // The first read can fail before the user edits. Retry inside this transfer.
          // The new thread mounts while that read is outstanding, so yield once before
          // replacing the tray. An edit during the retry replaces the recovered list.
          if (readFailed && !superseded()) {
            await new Promise((resolve) => { window.setTimeout(resolve, 0); });
            if (!superseded()) {
              try {
                loaded = await bridge.chatDraftFilesRead(emptyId);
                readFailed = false;
              } catch {
                // An edit during the retry is the tray to keep. An unknown source stays put.
                if (!superseded()) {
                  owner?.report(i18n.t("chat:messageSchedules.draftFilesFailed"));
                  return;
                }
              }
            }
          }
          if (!readFailed && loaded.length && baseline && !superseded()) {
            adopted.files = loaded.map((file) => ({ ...file, type: "file" as const }));
            refreshDraft();
          }
          const snapshot = adopted.files.map((file) => ({
            id: file.id,
            filename: file.filename ?? "attachment",
            mediaType: file.mediaType,
            url: file.url,
          }));
          if (snapshot.length) await bridge.chatDraftFilesWrite(savedId, snapshot);
          await bridge.chatDraftFilesWrite(emptyId, []);
        }).catch(() => {});
        draftWrites.current = draftWrites.current.then(() => bridge.chatDraftWrite(emptyId, { prompt: "" })).catch(() => {});
      }
      return created;
    },
    [createThreadForLoupist, selectedLoupist, adopt, getDraft, refreshDraft, bridge, draftWrites, fileWrites, moveSelection, draftChoice, configuration],
  );
  const { changeSelection } = model;
  const changeSelectedModel = useCallback(
    (selection: ModelRunSelection) => {
      if (!effectiveChatKey) return;
      const modelProvider = model.catalog?.models.find(item => item.id === selection.model_profile_id)?.provider;
      const account = model.catalog?.providers.find(item => item.id === modelProvider);
      const { plan_provider: _previousPlan, ...choice } = selection;
      changeSelection(effectiveChatKey, (selection.plan_provider === "openai" && selection.model_profile_id === modelSelection.model_profile_id) ||
        (account?.id === "openai" && account.status?.credential_kind === "plan")
        ? { ...choice, plan_provider: "openai" } : choice);
    },
    [changeSelection, effectiveChatKey, model.catalog, modelSelection.model_profile_id],
  );
  const { recordLastModel } = loupist;
  const recordSelectedModel = useCallback(
    (selection: ModelRunSelection) => {
      // Rust records the model it resolved for an unset request.
      if (!selectedLoupistId || !selection.model_profile_id) return;
      recordLastModel(selectedLoupistId, selection.model_profile_id);
    },
    [recordLastModel, selectedLoupistId],
  );
  const { setThreadsForLoupist, setActiveThreadForLoupist, runRegistry, chatRegistry } = chat;
  const setVisibleThreads = useCallback<Dispatch<SetStateAction<ChatThread[]>>>(
    (action) => {
      if (selectedLoupistId) setThreadsForLoupist(selectedLoupistId, action);
    },
    [selectedLoupistId, setThreadsForLoupist],
  );
  const setVisibleActiveThreadId = useCallback(
    (threadId: string) => {
      if (selectedLoupistId) setActiveThreadForLoupist(selectedLoupistId, threadId);
    },
    [selectedLoupistId, setActiveThreadForLoupist],
  );
  const watchHostedRun = useCallback(
    (threadId: string, onPhase: (phase: HostedWatchPhase) => void) =>
      selectedLoupistId ? chatRegistry.watchHosted(selectedLoupistId, threadId, onPhase) : () => {},
    [chatRegistry, selectedLoupistId],
  );
  const abortVisibleRecoveredChat = useCallback(() => {
    if (selectedLoupistId && persistedThreadId) {
      runRegistry.abortRecoveredChat(selectedLoupistId, persistedThreadId);
    }
  }, [persistedThreadId, runRegistry, selectedLoupistId]);

  // Every answer card receives these; a new function on each app render would redraw every card while a reply streams.
  const { refresh: refreshDrafts, setPrompt: setDraftPrompt, setDraftPrompt: setPromptForDraft } = drafts;
  const { selectArtifactForChat } = workspace;
  const readWorldJob = useCallback(
    (jobId: string) => bridge.knowledgeGraphJob({ loupistId: selectedLoupistId ?? "", jobId }),
    [bridge, selectedLoupistId],
  );
  const selectArtifact = useCallback(
    (artifact: ChatArtifactRef) => { if (effectiveChatKey) selectArtifactForChat(effectiveChatKey, artifact); },
    [effectiveChatKey, selectArtifactForChat],
  );
  const changeDraft = useCallback((prompt: string, target?: ChatDraft) => {
    if (target) {
      if (setPromptForDraft) { setPromptForDraft(target, prompt); return; }
      if (target.prompt !== prompt) { target.prompt = prompt; refreshDrafts(); }
      return;
    }
    if (!effectiveChatKey || !effectiveThreadId) return;
    if (setDraftPrompt) setDraftPrompt(effectiveChatKey, prompt);
    else if (activeDraft) { activeDraft.prompt = prompt; refreshDrafts(); }
  }, [activeDraft, effectiveChatKey, effectiveThreadId, refreshDrafts, setDraftPrompt, setPromptForDraft]);
  const changeChips = useCallback((chips: ComposerChip[]) => {
    if (activeDraft) { activeDraft.chips = chips; refreshDrafts(); }
  }, [activeDraft, refreshDrafts]);
  const changeAsOf = useCallback((asOf: string | undefined) => {
    if (activeDraft) { activeDraft.asOf = asOf; refreshDrafts(); }
  }, [activeDraft, refreshDrafts]);

  if (!selectedLoupist || !activeChat) return null;
  const loupistId = selectedLoupist.id;
  const { snapshot } = configuration;
  return {
    active,
    theme,
    bridge,
    chat: activeChat,
    recoveredRun: recoveredChat,
    pendingSaves: chat.pendingSaves,
    botInbox: chat.botInbox,
    onWaitForMemory: runRegistry?.waitForMemory,
    loupist: selectedLoupist,
    threads,
    setThreads: setVisibleThreads,
    activeThreadId,
    setActiveThreadId: setVisibleActiveThreadId,
    onCreateThread: createThread,
    modelCatalog: model.catalog,
    modelSelection,
    skillPreferences: snapshot?.effective.skills,
    memoryDefaults: snapshot?.effective.chat,
    configurationReady: selectionReady && Boolean(snapshot) && !configuration.error && !snapshot?.diagnostics.length,
    configurationError: selectionError ?? configuration.error ?? (snapshot?.diagnostics.length ? i18n.t("app:app.correctTheConfigurationFileInSettingsChat") : snapshot && !model.needsVisibleModels && resolved?.unavailable_reason && resolved.unavailable_reason !== "no_connected_account" && !chosen ? i18n.t("app:app.theConfiguredChatDefaultsAreUnavailableFor") : undefined),
    onModelSelectionChange: changeSelectedModel,
    modelName: chosen ? undefined : resolved?.model?.name,
    modelIsDefault: !chosen && Boolean(resolved?.is_default),
    noAccount: resolved && resolved.unavailable_reason === "no_connected_account" &&
      !model.catalog?.models.some(item => item.provider === "google-antigravity" && item.credential_source === "saved"),
    onChooseDefault: () => { if (effectiveChatKey) model.resetSelection(effectiveChatKey); },
    onModelUsed: recordSelectedModel,
    onResolveModelSelection: async () => {
      if (!selectionReady) throw new Error(selectionError ?? i18n.t("app:useModelCatalog.couldNotLoadModelSettings"));
      const next = await configuration.reload();
      if (!next || next.diagnostics.length) throw new Error(i18n.t("app:app.correctTheConfigurationFileBeforeSending"));
      const catalog = model.catalog ? { ...model.catalog, hidden_model_profile_ids: next.effective.models.hidden_model_profile_ids } : null;
      const override = chosen;
      if (override?.model_profile_id.startsWith("google-antigravity/") && !usableCatalogModel(catalog, override.model_profile_id)) {
        throw new Error(i18n.t("onboarding:wizard.googleConnectionFailed"));
      }
      if (override?.plan_provider && (
        !usableCatalogModel(catalog, override.model_profile_id) ||
        !catalog?.providers.some(account => account.id === override.plan_provider &&
          account.status?.state === "connected" && account.status.credential_kind === "plan")
      )) throw new Error(i18n.t("app:useModelCatalog.subscriptionDisconnected"));
      if (override && usableCatalogModel(catalog, override.model_profile_id)) {
        const picked = resolveExplicitSelection(catalog, override);
        return { ...picked, composerModel: { selection: override, lastSent: picked }, memoryDefaults: next.effective.chat };
      }
      // A pick Chat can no longer answer with never goes out: the Loupist's default answers.
      if (override && effectiveChatKey) model.resetSelection(effectiveChatKey);
      const selection = next.modelSelection;
      const lastSent = modelRunSelection(selection);
      const composerModel = { selection: null, lastSent };
      if (selection?.is_default && selection.model) {
        return { model_profile_id: "", thinking_level: next.effective.chat.thinking_level ?? "", run_options: { ...next.effective.chat.run_options }, auto: true, composerModel, memoryDefaults: next.effective.chat };
      }
      return { ...lastSent, composerModel, memoryDefaults: next.effective.chat };
    },
    onStoreComposerModel: async (threadId, { selection, lastSent } = { selection: chosen ?? null, lastSent: modelSelection }) => {
      if (!selectionReady) throw new Error(selectionError ?? i18n.t("app:useModelCatalog.couldNotLoadModelSettings"));
      await model.saveSent(chatSessionKey(loupistId, threadId), selection, lastSent);
    },
    selectedArtifact: effectiveChatKey ? workspace.selectedArtifacts[effectiveChatKey] : undefined,
    onClearSelectedArtifact: () => { if (effectiveChatKey) workspace.selectArtifactForChat(effectiveChatKey); },
    onConsumeSelectedArtifact: (artifact, threadId) => { const key = threadId ? chatSessionKey(loupistId, threadId) : effectiveChatKey; if (key) workspace.consumeArtifactForChat(key, artifact); },
    knowledgePins: activeDraft?.pins ?? EMPTY_KNOWLEDGE_PINS,
    onRemoveKnowledgePin: (pin) => { if (activeDraft) drafts.removePin(activeDraft, pin); },
    onAddKnowledgePin: (pin) => { if (activeDraft) drafts.addPin(activeDraft, pin); },
    onSelectArtifact: selectArtifact,
    onConsumeKnowledgePins: (pins) => { if (activeDraft) pins.forEach((pin) => drafts.removePin(activeDraft, pin)); },
    onReadWorldJob: readWorldJob,
    onWorldChanged: refreshKnowledge,
    progressFocus,
    onAbortRecoveredRun: abortVisibleRecoveredChat,
    onWatchHostedRun: watchHostedRun,
    draft: activeDraft ?? undefined,
    draftRevision: drafts.getRevision?.() ?? 0,
    draftSaveError: draftSaveError ?? null,
    sessionDrafts: drafts.getSession(loupistId),
    initialPrompt: activeDraft?.prompt ?? "",
    onDraftChange: changeDraft,
    onRenameThread: threadActions.renameThread,
    onChipsChange: changeChips,
    onAsOfChange: changeAsOf,
    onTurnComplete: refreshKnowledge,
    modelSetupMessage: model.needsVisibleModels ? i18n.t("app:app.showOrLoadAModelInSettings") : undefined,
    onOpenModelSettings,
    modelNotice: (() => {
      // The host line is for a conversation that already had a model. Hide the
      // notice that was already current when this session was created, the empty
      // draft, a selection that is still loading, and an explicit pick. A later
      // notice id in that same session still shows.
      const notice = snapshot?.defaultModelChange ?? null;
      const birthNoticeId = effectiveThreadId ? birthNoticeByThread.get(effectiveThreadId) : undefined;
      const suppressedBirth = birthNoticeId !== undefined && notice?.id === birthNoticeId;
      if (!selectionReady || !snapshot || isEmptyChatThreadId(effectiveThreadId) || suppressedBirth || chosen) return null;
      return notice;
    })(),
    onAcknowledgeModelNotice: model.acknowledgeModelNotice,
    hostAuto: !chosen && Boolean(resolved?.is_default),
    onOpenChatPreferences: () => onOpenChatPreferences(loupistId),
    onOpenFollowing,
  };
}
