import { useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { Chat } from "@ai-sdk/react";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import i18n, { useTranslation } from "@/i18n";
import { EMPTY_CHAT_THREAD_ID, emptyChatThread } from "../../app/emptyChat";
import { useChatViewModel } from "../../app/useChatViewModel";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { MEMORY_BUSY, OFFLINE_WAIT, REPLY_FAILED } from "../../chat/draftSession";
import { createChatDraftSession } from "../../chat/draftSession";
import { BotInboxStore } from "../../chat/botInboxStore";
import { LoupistRunRegistry } from "../../chat/loupistRunRegistry";
import { type LoupistUIMessage } from "../../chat/ai-sdk";
import type { ChatMessage, ChatThread, LoupistBridge, ModelCatalog } from "../../types";
import { useChatDrafts } from "../../app/useChatDrafts";
import { usePersistedChatDraft } from "../../app/usePersistedChatDraft";
import { chatSessionKey } from "../../chat/sessionRegistry";
import { LoupistChatItem } from "../app/LoupistChatItem";
import { SidebarProvider } from "@/components/ui/sidebar";
import { useChatSubmission } from "./useChatSubmission";

const catalog = {
  models: [{ id: "model-test", credential_source: "saved" }],
  providers: [],
  custom_providers: [],
  hidden_model_profile_ids: [],
  model_notice: null,
} as unknown as ModelCatalog;

const modelSelection = { model_profile_id: "model-test", thinking_level: "low", run_options: {} };
const loupist = MOCK_LOUPISTS[0]!;
const chat = { status: "ready", messages: [], lastMessage: { metadata: { status: "streaming" }, parts: [{ type: "data-run", data: { run_id: "run" } }] } } as unknown as Chat<LoupistUIMessage>;
const bridge = {} as LoupistBridge;

const setOnline = (online: boolean) => {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => online });
};

afterEach(async () => {
  setOnline(true);
  await i18n.changeLanguage("en");
});

async function expectOfflineTerminal(terminal: "aborted" | "error", hold: typeof REPLY_FAILED) {
  setOnline(false);
  const submit = vi.fn(async () => ({ accepted: true as const, runId: "run" }));
  const session = createChatDraftSession();
  const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "chat-1", title: "Margins" };
  const streaming = { id: "asst", role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" as const };
  const api: { send?: (text: string) => Promise<boolean> } = {};
  function Queue({ running, settled }: { running: boolean; settled: boolean }) {
    const submission = useChatSubmission({
      bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
      messages: running ? [streaming] : settled ? [{ ...streaming, status: terminal }] : [],
      isRunning: running, submit,
      retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
      onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
      sessionDrafts: session,
    });
    api.send = submission.send;
    return null;
  }
  const view = render(<Queue running={false} settled={false} />);
  await act(async () => { await api.send!("Waiting offline"); });
  expect(submit).not.toHaveBeenCalled();
  expect(session.getSnapshot().holds[thread.id]).toBe(OFFLINE_WAIT);
  view.rerender(<Queue running settled={false} />);
  await act(async () => { await Promise.resolve(); });
  view.rerender(<Queue running={false} settled />);
  await act(async () => { await Promise.resolve(); });
  expect(session.getSnapshot().holds[thread.id]).toBe(hold);
  setOnline(true);
  await act(async () => { window.dispatchEvent(new Event("online")); await Promise.resolve(); });
  expect(submit).not.toHaveBeenCalled();
  expect(session.getSnapshot().holds[thread.id]).toBe(hold);
}

describe("useChatSubmission", () => {
  it("retries in Bot with Auto when model resolution drops its composer pick", async () => {
    const user: ChatMessage = { id: "question", role: "user", content: "Check capacity", status: "complete", created_at: "2026-11-01T00:00:00Z" };
    const reply: ChatMessage = { ...user, id: "reply", role: "assistant", content: "Stopped", status: "aborted" };
    const thread = { ...emptyChatThread(loupist.id), id: `home-${loupist.id}`, home: true, messages: [user, reply] };
    const retry = { user_message_id: user.id, assistant_message_id: reply.id };
    const pinned = { model_profile_id: "retired-model", thinking_level: "high", run_options: { performance: "fast" } };
    const beforeRefresh = { ...catalog, models: [...catalog.models, { ...catalog.models[0]!, id: pinned.model_profile_id }] };
    const auto = { model_profile_id: "", thinking_level: "", run_options: {}, auto: true,
      composerModel: { selection: null, lastSent: modelSelection } };
    const storeModel = vi.fn().mockResolvedValue(undefined);
    const submit = vi.fn<Parameters<typeof useChatSubmission>[0]["submit"]>().mockResolvedValue({ accepted: true, runId: "direct" });
    const botInbox = new BotInboxStore(bridge);
    const enqueue = vi.spyOn(botInbox, "submit");
    const { result } = renderHook(() => useChatSubmission({
      bridge: { ...bridge, loupistSelect: async () => ({ loupist, threads: [thread] }) },
      chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id, messages: thread.messages,
      isRunning: false, submit,
      retryLast: async () => ({ prompt: user.content, files: [], replaceLastExchange: retry }), replaceThread: vi.fn(),
      deepSkillEnabled: false, onOpenChat: vi.fn(), onCreateThread: vi.fn(), knowledgePins: [],
      modelCatalog: beforeRefresh, modelSelection: pinned, onModelUsed: vi.fn(), onResolveModelSelection: async () => auto,
      onStoreComposerModel: storeModel, botInbox,
    }));
      act(() => result.current.retryFailed());
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(storeModel).toHaveBeenCalledExactlyOnceWith(thread.id, auto.composerModel);
    expect(enqueue).not.toHaveBeenCalled();
    const call = submit.mock.calls[0]!;
    expect(call.slice(3, 6)).toEqual(["", "", {}]);
    expect(call[11]).toEqual(retry);
  });

  it.each([
    ["error", REPLY_FAILED],
  ] as const)("holds Bot messages in FIFO order after %s, including a later Send", async (terminal, hold) => {
    const thread = { ...emptyChatThread(loupist.id), id: `home-${loupist.id}`, home: true };
    const session = createChatDraftSession();
    const submit = vi.fn(async (_threadId: string, text: string) => ({ accepted: true as const, runId: text }));
    const { result, rerender } = renderHook(({ running }) => useChatSubmission({
      bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
      messages: [{ id: "reply", role: "assistant", content: "", created_at: thread.updated_at, status: running ? "streaming" : terminal }],
      isRunning: running, submit,
      retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
      onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
      sessionDrafts: session,
    }), { initialProps: { running: true } });
    const pending = () => session.getSnapshot().queued[thread.id]?.map((item) => item.text) ?? [];
    await act(async () => {
      await result.current.enqueueFollowUp("U2");
      await result.current.enqueueFollowUp("U3");
    });
    rerender({ running: false });
    expect(session.getSnapshot().holds[thread.id]).toBe(hold);
    expect(pending()).toEqual(["U2", "U3"]);
    expect(submit).not.toHaveBeenCalled();

    // A fresh Send on the now-idle Bot must never jump ahead of either held message.
    await act(async () => { expect(await result.current.send("U4")).toBe(true); });
    expect([...submit.mock.calls.map(([, text]) => text), ...pending()]).toEqual(["U2", "U3", "U4"]);
  });

  it("submits a draft on the Chat that committed while the session was being created", async () => {
    setOnline(true);
    const accepted = async (threadId: string, text: string) => ({ accepted: true as const, runId: "run", threadId, text });
    const submitDraft = vi.fn(accepted);
    const submitLive = vi.fn(accepted);
    const empty = emptyChatThread(loupist.id);
    const created: ChatThread = { ...empty, id: "session-1", title: "New session" };
    const api: { send?: (text: string) => Promise<boolean>; viewKey?: string } = {};
    function Harness() {
      const [phase, setPhase] = useState<"draft" | "live">("draft");
      const submission = useChatSubmission({
        bridge,
        chat,
        loupist,
        threads: phase === "draft" ? [empty] : [empty, created],
        activeThread: phase === "draft" ? empty : created,
        activeThreadId: phase === "draft" ? empty.id : created.id,
        messages: [],
        isRunning: false,
        submit: phase === "draft" ? submitDraft : submitLive,
        retryLast: vi.fn(),
        replaceThread: vi.fn(),
        deepSkillEnabled: false,
        onOpenChat: vi.fn(),
        onCreateThread: async () => {
          flushSync(() => setPhase("live"));
          return created;
        },
        knowledgePins: [],
        modelCatalog: catalog,
        modelSelection,
        onModelUsed: vi.fn(),
      });
      api.send = submission.send;
      api.viewKey = submission.viewKey;
      return <p>{submission.viewKey}</p>;
    }
    render(<Harness />);
    expect(api.viewKey).toBe("draft:0");
    await act(async () => { await api.send!("Where does the margin go"); });
    expect(submitDraft).not.toHaveBeenCalled();
    expect(submitLive).toHaveBeenCalledOnce();
    expect(submitLive.mock.calls[0]?.[0]).toBe("session-1");
    expect(api.viewKey).toBe("draft:0");
  });

  it("keeps an offline hold across a language change and sends it when the connection returns", async () => {
    setOnline(false);
    const submit = vi.fn(async (threadId: string, text: string) => ({ accepted: true as const, runId: "run-1", threadId, text }));
    const session = createChatDraftSession();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "chat-1", title: "Margins" };
    const api: { send?: (text: string) => Promise<boolean> } = {};
    function Hold() {
      const { t } = useTranslation("chat");
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: [], isRunning: false, submit,
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        sessionDrafts: session,
      });
      api.send = submission.send;
      const hold = submission.queueHoldByThread[thread.id];
      const text = hold === OFFLINE_WAIT ? t("chatError.waitingOffline") : "";
      return <p>{text}</p>;
    }
    render(<Hold />);
    await act(async () => { await api.send!("Compare the margins once you're back"); });
    expect(session.getSnapshot().holds[thread.id]).toBe(OFFLINE_WAIT);
    expect(screen.getByText("Waiting to send until you're back online.")).toBeVisible();
    expect(submit).not.toHaveBeenCalled();

    await act(async () => { await i18n.changeLanguage("ko"); });
    expect(session.getSnapshot().holds[thread.id]).toBe(OFFLINE_WAIT);
    expect(screen.getByText("다시 연결되면 보냅니다.")).toBeVisible();

    setOnline(true);
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]?.[0]).toBe("chat-1");
    expect(submit.mock.calls[0]?.[1]).toBe("Compare the margins once you're back");
  });

  it("resumes a Memory wait through the Chat that queued it", async () => {
    const stateA = { status: "ready" as "ready" | "submitted" | "streaming" };
    const chatA = stateA as Chat<LoupistUIMessage>;
    const chatB = { status: "ready" } as Chat<LoupistUIMessage>;
    const submitA = vi.fn()
      .mockResolvedValueOnce({ accepted: false as const, code: "memory_busy", error: "busy" })
      .mockResolvedValue({ accepted: true as const, runId: "run-a" });
    const submitB = vi.fn(async () => ({ accepted: true as const, runId: "run-b" }));
    let resume: (() => boolean) | undefined;
    const threadA: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const threadB: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-b", title: "B" };
    const api: { send?: (text: string) => Promise<boolean> } = {};
    const session = createChatDraftSession();
    function Bound({ active, submit, current }: { active: ChatThread; submit: typeof submitA; current: Chat<LoupistUIMessage> }) {
      const submission = useChatSubmission({
        bridge, chat: current, loupist, threads: [threadA, threadB], activeThread: active, activeThreadId: active.id,
        messages: [], isRunning: false, submit,
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        sessionDrafts: session,
        onWaitForMemory: (_loupistId, _threadId, next) => { resume = next; },
      });
      api.send = submission.send;
      return null;
    }
    const view = render(<Bound active={threadA} submit={submitA} current={chatA} />);
    await act(async () => { await api.send!("Private prompt"); });
    expect(submitA.mock.calls[0]?.slice(0, 2)).toEqual(["thread-a", "Private prompt"]);
    expect(resume).toBeTypeOf("function");
    stateA.status = "streaming";
    view.rerender(<Bound active={threadB} submit={submitB} current={chatB} />);
    let kept = true;
    act(() => { kept = resume!(); });
    expect(kept).toBe(false);
    expect(submitB).not.toHaveBeenCalled();
    expect(submitA).toHaveBeenCalledTimes(1);
    stateA.status = "ready";
    await act(async () => { expect(resume!()).toBe(true); });
    await waitFor(() => expect(submitA).toHaveBeenCalledTimes(2));
    expect(submitA.mock.calls[1]?.slice(0, 2)).toEqual(["thread-a", "Private prompt"]);
    expect(submitB).not.toHaveBeenCalled();
  });

  it("does not resume a failed Memory-held request when the registry polls again", async () => {
    const state = { status: "ready" as "ready" | "submitted" | "streaming" };
    const current = state as Chat<LoupistUIMessage>;
    const submit = vi.fn(async () => ({ accepted: false as const, code: "memory_busy" as const, error: "busy" }));
    const session = createChatDraftSession();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const native = { runActivityList: vi.fn(async () => []) } as unknown as LoupistBridge;
    const registry = new LoupistRunRegistry(native);
    registry.activate();
    const streaming = { id: "other", role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" as const };
    const aborted = { ...streaming, status: "error" as const };
    const api: { send?: (text: string) => Promise<boolean> } = {};
    function Memory({ phase }: { phase: "idle" | "running" | "failed" }) {
      const submission = useChatSubmission({
        bridge, chat: current, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: phase === "idle" ? [] : [phase === "running" ? streaming : aborted],
        isRunning: phase === "running", submit,
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        sessionDrafts: session, onWaitForMemory: registry.waitForMemory,
      });
      api.send = submission.send;
      return null;
    }
    const view = render(<Memory phase="idle" />);
    try {
      await act(async () => { await api.send!("waiting for Memory"); });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(registry.hasMemoryWaiters).toBe(true);
      expect(session.getSnapshot().holds[thread.id]).toBe(MEMORY_BUSY);
      state.status = "streaming";
      view.rerender(<Memory phase="running" />);
      await act(async () => { await registry.hydrateActivities([loupist.id]); });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(registry.hasMemoryWaiters).toBe(true);
      state.status = "ready";
      view.rerender(<Memory phase="failed" />);
      await act(async () => { await registry.hydrateActivities([loupist.id]); });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(registry.hasMemoryWaiters).toBe(false);
      expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_FAILED);
      expect(session.getSnapshot().queued[thread.id]?.map((item) => item.text)).toEqual(["waiting for Memory"]);
    } finally {
      registry.dispose();
    }
  });

  it("keeps the terminal hold if a Memory-busy admission reply arrives after failure", async () => {
    const state = { status: "ready" as "ready" | "submitted" | "streaming" };
    const current = state as Chat<LoupistUIMessage>;
    let resolveAdmission: (receipt: { accepted: false; code: "memory_busy"; error: string }) => void = () => {};
    const admission = new Promise<{ accepted: false; code: "memory_busy"; error: string }>((resolve) => { resolveAdmission = resolve; });
    const submit = vi.fn(async () => admission);
    const session = createChatDraftSession();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const native = { runActivityList: vi.fn(async () => []) } as unknown as LoupistBridge;
    const registry = new LoupistRunRegistry(native);
    registry.activate();
    const streaming = { id: "other", role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" as const };
    const aborted = { ...streaming, status: "error" as const };
    const api: { send?: (text: string) => Promise<boolean> } = {};
    function Memory({ phase }: { phase: "idle" | "running" | "failed" }) {
      const submission = useChatSubmission({
        bridge, chat: current, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: phase === "idle" ? [] : [phase === "running" ? streaming : aborted],
        isRunning: phase === "running", submit,
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        sessionDrafts: session, onWaitForMemory: registry.waitForMemory,
      });
      api.send = submission.send;
      return null;
    }
    const view = render(<Memory phase="idle" />);
    try {
      await act(async () => { await api.send!("waiting for admission"); });
      expect(submit).toHaveBeenCalledTimes(1);
      state.status = "streaming";
      view.rerender(<Memory phase="running" />);
      state.status = "ready";
      view.rerender(<Memory phase="failed" />);
      await act(async () => { await Promise.resolve(); });
      expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_FAILED);
      await act(async () => { resolveAdmission({ accepted: false, code: "memory_busy", error: "busy" }); await Promise.resolve(); });
      expect(registry.hasMemoryWaiters).toBe(false);
      expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_FAILED);
      await act(async () => { await registry.hydrateActivities([loupist.id]); });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(registry.hasMemoryWaiters).toBe(false);
      expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_FAILED);
      expect(session.getSnapshot().queued[thread.id]?.map((item) => item.text)).toEqual(["waiting for admission"]);
    } finally {
      registry.dispose();
    }
  });

  it("clears composer, durable draft storage, and sidebar draft dot when the first send adopts an empty thread", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const empty = emptyChatThread(loupist.id);
    const created: ChatThread = { ...empty, id: "first-adopted-thread", title: "Revenue mix" };
    const emptyKey = chatSessionKey(loupist.id, EMPTY_CHAT_THREAD_ID);
    const savedKey = chatSessionKey(loupist.id, created.id);
    const emptyIdentity = { loupist_id: loupist.id, thread_id: EMPTY_CHAT_THREAD_ID };
    const savedIdentity = { loupist_id: loupist.id, thread_id: created.id };
    const firstPrompt = "Analyze Q4 revenue mix";
    const submit = vi.fn(async (_threadId: string, _text: string) => ({ accepted: true as const, runId: "first-run" }));
    const api: { send?: () => Promise<boolean>; setPrompt?: (value: string) => void; prompt?: string; unsent?: string[] } = {};

    function FirstSendAdoption() {
      const [activeThreadId, setActiveThreadId] = useState<string>(EMPTY_CHAT_THREAD_ID);
      const [threads, setThreads] = useState<ChatThread[]>([]);
      const drafts = useChatDrafts();
      const draftWrites = useRef(Promise.resolve());
      const fileWrites = useRef(Promise.resolve());
      const effectiveChatKey = chatSessionKey(loupist.id, activeThreadId);
      const activeDraft = drafts.get(effectiveChatKey);
      usePersistedChatDraft(
        bridge,
        activeDraft,
        effectiveChatKey,
        loupist.id,
        activeThreadId,
        undefined,
        () => {},
        drafts.refresh,
        draftWrites,
        drafts.subscribePrompt,
      );
      const unsent = useSyncExternalStore(drafts.unsentStore.subscribe, drafts.unsentStore.getSnapshot);
      const viewModel = useChatViewModel({
        bridge,
        active: true,
        theme: "dark",
        selectedLoupist: loupist,
        activeChat: chat,
        recoveredChat: undefined,
        threads,
        activeThreadId,
        effectiveThreadId: activeThreadId,
        persistedThreadId: activeThreadId === EMPTY_CHAT_THREAD_ID ? null : activeThreadId,
        effectiveChatKey,
        activeDraft,
        draftSaveError: null,
        progressFocus: null,
        chat: {
          setThreadsForLoupist: vi.fn(),
          setActiveThreadForLoupist: vi.fn(),
          runRegistry: { abortRecoveredChat: vi.fn(), waitForMemory: vi.fn() },
          chatRegistry: { watchHosted: vi.fn(() => () => {}) },
          pendingSaves: undefined,
          botInbox: undefined,
        },
        model: {
          catalog,
          selections: {},
          lastSentLoaded: true,
          lastSent: undefined,
          selectionReadError: null,
          needsVisibleModels: false,
          restoreSelection: vi.fn(),
          moveSelection: vi.fn(),
          changeSelection: vi.fn(),
          resetSelection: vi.fn(),
          acknowledgeModelNotice: vi.fn(),
          saveSent: vi.fn(async () => {
            // Yield a macrotask so React commits the adopted thread render before applyCleanup runs,
            // matching real native persistence timing.
            await new Promise((resolve) => setTimeout(resolve, 0));
          }),
        },
        configuration: {
          snapshot: {
            modelSelection: { model: catalog.models[0], is_default: false, thinking_level: "low", run_controls: [], run_options: {} },
            diagnostics: [],
            effective: { chat: { use_memory: true, update_memory: true, thinking_level: "low", run_options: {} }, models: { hidden_model_profile_ids: [] }, skills: {} },
          },
          error: undefined,
          reload: async () => null,
        },
        loupist: { recordLastModel: vi.fn() },
        workspace: { selectedArtifacts: {}, selectArtifactForChat: vi.fn(), consumeArtifactForChat: vi.fn() },
        drafts,
        threadActions: {
          createThreadForLoupist: async () => {
            setThreads([created]);
            setActiveThreadId(created.id);
            return created;
          },
          renameThread: vi.fn(),
        },
        draftWrites,
        fileWrites,
        refreshKnowledge: vi.fn(),
        onOpenModelSettings: vi.fn(),
        onOpenChatPreferences: vi.fn(),
        onOpenFollowing: vi.fn(),
      } as unknown as Parameters<typeof useChatViewModel>[0])!;

      const activeThread = threads.find((thread) => thread.id === activeThreadId) ?? empty;
      const submission = useChatSubmission({
        bridge,
        chat,
        loupist,
        threads,
        activeThread,
        activeThreadId,
        messages: [],
        isRunning: false,
        submit,
        retryLast: vi.fn(),
        replaceThread: vi.fn(),
        deepSkillEnabled: false,
        onOpenChat: vi.fn(),
        onCreateThread: viewModel.onCreateThread,
        knowledgePins: [],
        modelCatalog: catalog,
        modelSelection,
        onModelUsed: vi.fn(),
        onStoreComposerModel: viewModel.onStoreComposerModel,
        sessionDrafts: viewModel.sessionDrafts,
        draft: viewModel.draft,
        draftRevision: viewModel.draftRevision,
        initialPrompt: viewModel.initialPrompt,
        onDraftChange: viewModel.onDraftChange,
      });

      api.send = () => submission.send();
      api.setPrompt = submission.setPrompt;
      api.prompt = submission.prompt;
      api.unsent = Array.from(unsent);

      return (
        <SidebarProvider>
          <textarea
            aria-label="Message Loupist"
            value={submission.prompt}
            onChange={(event) => submission.setPrompt(event.target.value)}
          />
          <div data-testid="empty-dot">{unsent.has(emptyKey) ? "dot" : ""}</div>
          {threads.map((thread) => (
            <LoupistChatItem
              key={thread.id}
              thread={thread}
              active={activeThreadId === thread.id}
              running={false}
              draft={unsent.has(chatSessionKey(loupist.id, thread.id))}
              onSelect={() => {}}
              onRename={() => {}}
              onDelete={() => {}}
            />
          ))}
        </SidebarProvider>
      );
    }

    const view = render(<FirstSendAdoption />);
    act(() => api.setPrompt!(firstPrompt));
    await waitFor(async () => {
      expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveValue(firstPrompt);
      expect(screen.getByTestId("empty-dot")).toHaveTextContent("dot");
      expect((await bridge.chatDraftRead(emptyIdentity))?.prompt).toBe(firstPrompt);
    });

    await act(async () => {
      expect(await api.send!()).toBe(true);
    });

    await waitFor(async () => {
      expect(submit).toHaveBeenCalledOnce();
      expect(submit.mock.calls[0]?.[0]).toBe(created.id);
      expect(submit.mock.calls[0]?.[1]).toBe(firstPrompt);
      expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveValue("");
      expect(api.prompt).toBe("");
      expect(api.unsent).toEqual([]);
      expect(screen.getByTestId("empty-dot")).toHaveTextContent("");
      expect(view.container.querySelector(".loupist-draft-dot")).not.toBeInTheDocument();
      expect((await bridge.chatDraftRead(savedIdentity))?.prompt ?? "").toBe("");
      expect((await bridge.chatDraftRead(emptyIdentity))?.prompt ?? "").toBe("");
    });

    // Stay cleared past the persistence debounce / drain window.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 750)); });
    expect(screen.getByRole("textbox", { name: "Message Loupist" })).toHaveValue("");
    expect(api.prompt).toBe("");
    expect(api.unsent).toEqual([]);
    expect(screen.getByTestId("empty-dot")).toHaveTextContent("");
    expect(view.container.querySelector(".loupist-draft-dot")).not.toBeInTheDocument();
    expect((await bridge.chatDraftRead(savedIdentity))?.prompt ?? "").toBe("");
    expect((await bridge.chatDraftRead(emptyIdentity))?.prompt ?? "").toBe("");
    expect(savedKey).not.toBe(emptyKey);
    view.unmount();
  });

  it("dispatches a follow-up whose model write finishes after the reply settles", async () => {
    let resolveStore: () => void = () => {};
    const onStoreComposerModel = vi.fn(() => new Promise<void>((resolve) => { resolveStore = resolve; }));
    const submit = vi.fn(async () => ({ accepted: true as const, runId: "run-1" }));
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "chat-1", title: "Margins" };
    const streaming = { id: "asst", role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" as const };
    const done = { ...streaming, status: "complete" as const, content: "Done" };
    const file = { type: "file" as const, mediaType: "text/plain", url: "data:text/plain,hi", filename: "a.txt" };
    const api: { send?: (text: string, files?: typeof file[]) => Promise<boolean> } = {};
    function FollowUp({ running }: { running: boolean }) {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: running ? [streaming] : [done], isRunning: running, submit,
        retryLast: vi.fn(), replaceThread: vi.fn(),
        deepSkillEnabled: false, onOpenChat: vi.fn(), onCreateThread: vi.fn(), knowledgePins: [],
        modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(), onStoreComposerModel,
      });
      api.send = submission.send;
      return null;
    }
    const view = render(<FollowUp running />);
    let queued: Promise<boolean> = Promise.resolve(false);
    await act(async () => { queued = api.send!("Send this next", [file]); });
    expect(onStoreComposerModel).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
    view.rerender(<FollowUp running={false} />);
    await act(async () => { await Promise.resolve(); });
    expect(submit).not.toHaveBeenCalled();
    await act(async () => { resolveStore(); await queued; });
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]?.slice(0, 2)).toEqual(["chat-1", "Send this next"]);
  });

  it("does not create a thread after the draft unmounts during model lookup", async () => {
    let resolveModel: (selection: typeof modelSelection) => void = () => {};
    const onResolveModelSelection = vi.fn(() => new Promise<typeof modelSelection>((resolve) => { resolveModel = resolve; }));
    const onCreateThread = vi.fn(async () => ({ ...emptyChatThread(loupist.id), id: "created", title: "Created" }));
    const empty = emptyChatThread(loupist.id);
    const api: { send?: (text: string) => Promise<boolean> } = {};
    function Draft() {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [empty], activeThread: empty, activeThreadId: empty.id,
        messages: [], isRunning: false, submit: vi.fn(),
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread, knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        onResolveModelSelection,
      });
      api.send = submission.send;
      return null;
    }
    const view = render(<Draft />);
    let pending: Promise<boolean> = Promise.resolve(false);
    await act(async () => { pending = api.send!("Open a new chat"); await Promise.resolve(); });
    expect(onResolveModelSelection).toHaveBeenCalledOnce();
    view.unmount();
    await act(async () => {
      resolveModel(modelSelection);
      await pending;
    });
    expect(onCreateThread).not.toHaveBeenCalled();
  });

  it("dispatches each parked send when its own thread is shown again", async () => {
    const resolvers: Array<() => void> = [];
    const onStoreComposerModel = vi.fn(() => new Promise<void>((resolve) => { resolvers.push(resolve); }));
    const submit = vi.fn(async (threadId: string) => ({ accepted: true as const, runId: threadId }));
    const threadA: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const threadB: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-b", title: "B" };
    const threadC: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-c", title: "C" };
    const api: { send?: (text: string) => Promise<boolean>; show?: (thread: ChatThread) => void } = {};
    function Parked() {
      const [active, setActive] = useState(threadA);
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [threadA, threadB, threadC], activeThread: active, activeThreadId: active.id,
        messages: [], isRunning: false, submit,
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        onStoreComposerModel,
      });
      api.send = submission.send;
      api.show = setActive;
      return null;
    }
    render(<Parked />);
    let first: Promise<boolean> = Promise.resolve(false);
    await act(async () => { first = api.send!("alpha"); await Promise.resolve(); });
    expect(resolvers).toHaveLength(1);
    await act(async () => { api.show!(threadB); });
    await act(async () => { resolvers[0]!(); await first; });
    expect(submit).not.toHaveBeenCalled();
    let second: Promise<boolean> = Promise.resolve(false);
    await act(async () => { second = api.send!("beta"); await Promise.resolve(); });
    expect(resolvers).toHaveLength(2);
    await act(async () => { api.show!(threadC); });
    await act(async () => { resolvers[1]!(); await second; });
    expect(submit).not.toHaveBeenCalled();
    await act(async () => { api.show!(threadA); });
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]?.slice(0, 2)).toEqual(["thread-a", "alpha"]);
    await act(async () => { api.show!(threadB); });
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1]?.slice(0, 2)).toEqual(["thread-b", "beta"]);
  });

  it("dispatches two parked sends on one thread in queue order", async () => {
    const resolvers: Array<() => void> = [];
    const onStoreComposerModel = vi.fn(() => new Promise<void>((resolve) => { resolvers.push(resolve); }));
    const submit = vi.fn(async (_threadId: string, text: string) => ({ accepted: true as const, runId: "run", text }));
    const threadA: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const threadB: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-b", title: "B" };
    const api: { send?: (text: string) => Promise<boolean>; show?: (thread: ChatThread) => void } = {};
    function Parked() {
      const [active, setActive] = useState(threadA);
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [threadA, threadB], activeThread: active, activeThreadId: active.id,
        messages: [], isRunning: false, submit,
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        onStoreComposerModel,
      });
      api.send = submission.send;
      api.show = setActive;
      return null;
    }
    render(<Parked />);
    let first: Promise<boolean> = Promise.resolve(false);
    await act(async () => { first = api.send!("alpha"); await Promise.resolve(); });
    await act(async () => { api.show!(threadB); });
    await act(async () => { api.show!(threadA); });
    let second: Promise<boolean> = Promise.resolve(false);
    await act(async () => { second = api.send!("beta"); await Promise.resolve(); });
    await act(async () => { api.show!(threadB); });
    await act(async () => { resolvers[0]!(); await first; resolvers[1]!(); await second; });
    expect(submit).not.toHaveBeenCalled();
    await act(async () => { api.show!(threadA); });
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls.map((call) => call[1])).toEqual(["alpha", "beta"]);
  });

  it("counts a failure whose stored id replaces the local id while another chat is open", async () => {
    let resolveStore: () => void = () => {};
    const onStoreComposerModel = vi.fn(() => new Promise<void>((resolve) => { resolveStore = resolve; }));
    const submit = vi.fn(async () => ({ accepted: true as const, runId: "run" }));
    const session = createChatDraftSession();
    const threadA: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const threadB: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-b", title: "B" };
    const message = (id: string, status: "streaming" | "aborted" | "error") => ({
      id, role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status,
    });
    const api: { send?: (text: string) => Promise<boolean> } = {};
    function Away({ active, phase }: { active: ChatThread; phase: "first-streaming" | "first-stopped" | "local" | "stored" | "away" }) {
      const messages = phase === "first-streaming" ? [message("first", "streaming")]
        : phase === "first-stopped" || phase === "away" ? [message("first", "aborted")]
        : phase === "local" ? [message("first", "aborted"), message("local", "streaming")]
        : [message("first", "aborted"), message("canonical-failure-message", "error")];
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [threadA, threadB], activeThread: active, activeThreadId: active.id,
        messages: active.id === threadA.id && phase !== "away" ? messages : [],
        isRunning: active.id === threadA.id && (phase === "first-streaming" || phase === "local"),
        submit, retryLast: vi.fn(),
        replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(), onCreateThread: vi.fn(),
        knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        onStoreComposerModel, sessionDrafts: session,
      });
      api.send = submission.send;
      return null;
    }
    const view = render(<Away active={threadA} phase="first-streaming" />);
    await act(async () => { await Promise.resolve(); });
    view.rerender(<Away active={threadA} phase="first-stopped" />);
    await act(async () => { await Promise.resolve(); });
    expect(session.getSnapshot().terminalGeneration[threadA.id]).toBeUndefined();
    let fresh: Promise<boolean> = Promise.resolve(false);
    await act(async () => { fresh = api.send!("Explicit message after Stop"); await Promise.resolve(); });
    expect(onStoreComposerModel).toHaveBeenCalledOnce();
    view.rerender(<Away active={threadA} phase="local" />);
    await act(async () => { await Promise.resolve(); });
    view.rerender(<Away active={threadB} phase="away" />);
    await act(async () => { await Promise.resolve(); });
    view.rerender(<Away active={threadA} phase="stored" />);
    await act(async () => { await Promise.resolve(); });
    expect(session.getSnapshot().terminalGeneration[threadA.id]).toBe(1);
    expect(session.getSnapshot().holds[threadA.id]).toBe(REPLY_FAILED);
    await act(async () => { resolveStore(); await fresh; });
    expect(submit).not.toHaveBeenCalled();
  });

  it("does not send a queued offline request when the active reply fails before reconnect", async () => {
    await expectOfflineTerminal("error", REPLY_FAILED);
  });

  it("drops a removed outbox item from readiness", async () => {
    let resolveStore: () => void = () => {};
    const onStoreComposerModel = vi.fn(() => new Promise<void>((resolve) => { resolveStore = resolve; }));
    const submit = vi.fn(async () => ({ accepted: true as const, runId: "run" }));
    const session = createChatDraftSession();
    const threadA: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const threadB: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-b", title: "B" };
    const streaming = { id: "asst", role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" as const };
    const api: { send?: (text: string) => Promise<boolean>; update?: ReturnType<typeof useChatSubmission>["updateQueued"] } = {};
    function Parked({ active, running }: { active: ChatThread; running: boolean }) {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [threadA, threadB], activeThread: active, activeThreadId: active.id,
        messages: running ? [streaming] : [], isRunning: running, submit,
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false,
        onOpenChat: vi.fn(), onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection,
        onModelUsed: vi.fn(), onStoreComposerModel, sessionDrafts: session,
      });
      api.send = submission.send;
      api.update = submission.updateQueued;
      return null;
    }
    const view = render(<Parked active={threadA} running={false} />);
    let parked: Promise<boolean> = Promise.resolve(false);
    await act(async () => { parked = api.send!("parked"); await Promise.resolve(); });
    view.rerender(<Parked active={threadB} running={false} />);
    await act(async () => { resolveStore(); await parked; });
    const id = session.getSnapshot().queued[threadA.id]?.[0]?.id;
    expect(id).toBeTruthy();
    expect(session.getSnapshot().ready[threadA.id]).toContain(id);
    view.rerender(<Parked active={threadA} running />);
    await act(async () => { await Promise.resolve(); });
    expect(submit).not.toHaveBeenCalled();
    act(() => { api.update!(threadA.id, (items) => items.filter((item) => item.id !== id)); });
    expect(session.getSnapshot().queued[threadA.id]).toEqual([]);
    expect(session.getSnapshot().ready[threadA.id] ?? []).not.toContain(id);
  });

  it.each([true, false])("keeps an unsent draft when a Bot request arrives while streaming (model available=%s)", async (available) => {
    const session = createChatDraftSession();
    const done = vi.fn();
    const submit = vi.fn(async () => ({ accepted: true as const, runId: "run" }));
    const thread = { ...emptyChatThread(loupist.id), id: `home-${loupist.id}` };
    const request = { id: 1, threadId: thread.id, text: "Keep learning" };
    function Pending({ running }: { running: boolean }) {
      const submission = useChatSubmission({
        bridge, chat, loupist, activeThreadId: thread.id, activeThread: thread, threads: [thread],
        messages: [{ id: "a", role: "assistant", content: "answer", created_at: "2026-11-01", status: running ? "streaming" : "complete" }],
        isRunning: running, submit, retryLast: vi.fn(),
        replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(), onCreateThread: vi.fn(), knowledgePins: [],
        modelCatalog: available ? catalog : null, modelSelection, onModelUsed: vi.fn(),
        initialPrompt: "My unsent analysis", pendingSend: request, onPendingSendDone: done, sessionDrafts: session,
      });
      return <>
        <p data-testid="draft">{submission.prompt}</p>
        {(submission.queuedByThread[thread.id] ?? []).map((item) => <p key={item.id}>{item.text}</p>)}
      </>;
    }
    const view = render(<Pending running />);
    expect(done).toHaveBeenCalledOnce();
    expect(screen.getByTestId("draft")).toHaveTextContent("My unsent analysis");
    expect(screen.getByText("Keep learning")).toBeVisible();
    expect(submit).not.toHaveBeenCalled();
    if (!available) return;
    view.rerender(<Pending running={false} />);
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(screen.getByTestId("draft")).toHaveTextContent("My unsent analysis");
  });
});
