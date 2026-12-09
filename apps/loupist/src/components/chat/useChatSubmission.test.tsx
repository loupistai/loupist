import { useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { Chat } from "@ai-sdk/react";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import i18n, { useTranslation } from "@/i18n";
import { EMPTY_CHAT_THREAD_ID, emptyChatThread } from "../../app/emptyChat";
import { useChatViewModel } from "../../app/useChatViewModel";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { MEMORY_BUSY, OFFLINE_WAIT, REPLY_FAILED, REPLY_STOPPED } from "../../chat/draftSession";
import { createChatDraftSession } from "../../chat/draftSession";
import { BotInboxStore } from "../../chat/botInboxStore";
import { LoupistRunRegistry } from "../../chat/loupistRunRegistry";
import { toLoupistUIMessage, type LoupistUIMessage } from "../../chat/ai-sdk";
import { useLoupistChat } from "../../chat/useLoupistChat";
import { deliveredSteerMessage } from "../../chat/visibleSteers";
import type { ChatControlReceipt, ChatMessage, ChatThread, LoupistBridge, ModelCatalog } from "../../types";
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
const steerReceipt = (message_id: string, prompt: string, clientId: string): ChatControlReceipt => ({
  message_id, prompt, created_at: "2026-11-01T00:00:05.000Z", mode: "steer",
  steering: { clientId, runId: "run", answerId: "asst", answerByteOffset: 0, deliveryState: "delivered" },
});
const bridge = {} as LoupistBridge;

function renderSteeringSubmission(answer: ChatMessage) {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const chat = new Chat<LoupistUIMessage>({ messages: [toLoupistUIMessage(answer)] });
  const thread = { ...emptyChatThread(loupist.id), id: "steering-session", title: "Margins" };
  const sessionDrafts = createChatDraftSession();
  const render = renderHook(() => {
    const run = useLoupistChat({ bridge, chat, loupistId: loupist.id, activeThread: thread, setThreads: vi.fn() });
    return useChatSubmission({
      bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
      messages: run.messages, isRunning: true, memorySaving: false, submit: vi.fn(), steer: run.steer,
      retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
      onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(), sessionDrafts,
    });
  });
  return { ...render, request: vi.spyOn(bridge, "chatSteer"), chat, sessionDrafts, threadId: thread.id };
}

const streamingAnswer: ChatMessage = { id: "asst", role: "assistant", content: "Writing", created_at: "2026-11-01T00:00:00Z", status: "streaming", run_id: "run" };

const setOnline = (online: boolean) => {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => online });
};

afterEach(async () => {
  setOnline(true);
  await i18n.changeLanguage("en");
});

async function expectOfflineTerminal(terminal: "aborted" | "error", hold: typeof REPLY_STOPPED | typeof REPLY_FAILED) {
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
      isRunning: running, memorySaving: false, submit, steer: vi.fn(),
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
  it.each(["retry", "edit"] as const)("sends a direct Bot %s with Auto when model resolution drops its composer pick", async (action) => {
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
      isRunning: false, memorySaving: false, submit, steer: vi.fn(),
      retryLast: async () => ({ prompt: user.content, files: [], replaceLastExchange: retry }), replaceThread: vi.fn(),
      deepSkillEnabled: false, onOpenChat: vi.fn(), onCreateThread: vi.fn(), knowledgePins: [],
      modelCatalog: beforeRefresh, modelSelection: pinned, onModelUsed: vi.fn(), onResolveModelSelection: async () => auto,
      onStoreComposerModel: storeModel, botInbox,
    }));
    if (action === "retry") {
      act(() => result.current.retryFailed());
    } else {
      act(() => result.current.editUser(user, 0));
      await act(async () => { expect(await result.current.send("Check next year's capacity")).toBe(true); });
    }
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(storeModel).toHaveBeenCalledExactlyOnceWith(thread.id, auto.composerModel);
    expect(enqueue).not.toHaveBeenCalled();
    const call = submit.mock.calls[0]!;
    expect(call.slice(3, 6)).toEqual(["", "", {}]);
    expect(call.slice(11, 13)).toEqual(action === "retry" ? [retry, undefined] : [undefined, user.id]);
  });

  it("advances Bot's send scroll token exactly once when an edit is accepted", async () => {
    const message: ChatMessage = {
      id: "user-original", role: "user", content: "Original message",
      status: "complete", created_at: "2026-11-01T00:00:00Z",
    };
    const thread = { ...emptyChatThread(loupist.id), id: `home-${loupist.id}`, home: true, messages: [message] };
    const submit = vi.fn<Parameters<typeof useChatSubmission>[0]["submit"]>()
      .mockResolvedValueOnce({ accepted: false, error: "Rejected edit" })
      .mockResolvedValueOnce({ accepted: true, runId: "edited-run" });
    const { result } = renderHook(() => useChatSubmission({
      bridge: { ...bridge, loupistSelect: async () => ({ loupist, threads: [thread] }) },
      chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
      messages: thread.messages, isRunning: false, memorySaving: false, submit,
      steer: vi.fn(), retryLast: vi.fn(), replaceThread: vi.fn(),
      deepSkillEnabled: false, onOpenChat: vi.fn(), onCreateThread: vi.fn(), knowledgePins: [],
      modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
    }));

    const initialToken = result.current.localSendToken;
    act(() => result.current.editUser(message, 0));
    await act(async () => { expect(await result.current.send("Edited message")).toBe(false); });
    expect(result.current.localSendToken).toBe(initialToken);
    expect(result.current.isEditingHere).toBe(true);

    await act(async () => { expect(await result.current.send("Edited message")).toBe(true); });
    expect(submit.mock.calls[1]?.[12]).toBe(message.id);
    expect(result.current.localSendToken).toBe(initialToken + 1);
    expect(result.current.isEditingHere).toBe(false);
  });

  it.each([
    ["aborted", REPLY_STOPPED],
    ["error", REPLY_FAILED],
  ] as const)("holds Bot messages in FIFO order after %s, including a later Send", async (terminal, hold) => {
    const thread = { ...emptyChatThread(loupist.id), id: `home-${loupist.id}`, home: true };
    const session = createChatDraftSession();
    const submit = vi.fn(async (_threadId: string, text: string) => ({ accepted: true as const, runId: text }));
    const { result, rerender } = renderHook(({ running }) => useChatSubmission({
      bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
      messages: [{ id: "reply", role: "assistant", content: "", created_at: thread.updated_at, status: running ? "streaming" : terminal }],
      isRunning: running, memorySaving: false, submit, steer: vi.fn(),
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
        memorySaving: false,
        submit: phase === "draft" ? submitDraft : submitLive,
        steer: vi.fn(),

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
        messages: [], isRunning: false, memorySaving: false, submit, steer: vi.fn(),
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
        messages: [], isRunning: false, memorySaving: false, submit, steer: vi.fn(),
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

  it("does not resume a stopped Memory-held request when the registry polls again", async () => {
    const state = { status: "ready" as "ready" | "submitted" | "streaming" };
    const current = state as Chat<LoupistUIMessage>;
    const submit = vi.fn(async () => ({ accepted: false as const, code: "memory_busy" as const, error: "busy" }));
    const session = createChatDraftSession();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const native = { runActivityList: vi.fn(async () => []) } as unknown as LoupistBridge;
    const registry = new LoupistRunRegistry(native);
    registry.activate();
    const streaming = { id: "other", role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" as const };
    const aborted = { ...streaming, status: "aborted" as const };
    const api: { send?: (text: string) => Promise<boolean> } = {};
    function Memory({ phase }: { phase: "idle" | "running" | "stopped" }) {
      const submission = useChatSubmission({
        bridge, chat: current, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: phase === "idle" ? [] : [phase === "running" ? streaming : aborted],
        isRunning: phase === "running", memorySaving: false, submit, steer: vi.fn(),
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
      view.rerender(<Memory phase="stopped" />);
      await act(async () => { await registry.hydrateActivities([loupist.id]); });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(registry.hasMemoryWaiters).toBe(false);
      expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_STOPPED);
      expect(session.getSnapshot().queued[thread.id]?.map((item) => item.text)).toEqual(["waiting for Memory"]);
    } finally {
      registry.dispose();
    }
  });

  it("keeps the terminal hold if a Memory-busy admission reply arrives after Stop", async () => {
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
    const aborted = { ...streaming, status: "aborted" as const };
    const api: { send?: (text: string) => Promise<boolean> } = {};
    function Memory({ phase }: { phase: "idle" | "running" | "stopped" }) {
      const submission = useChatSubmission({
        bridge, chat: current, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: phase === "idle" ? [] : [phase === "running" ? streaming : aborted],
        isRunning: phase === "running", memorySaving: false, submit, steer: vi.fn(),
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
      view.rerender(<Memory phase="stopped" />);
      await act(async () => { await Promise.resolve(); });
      expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_STOPPED);
      await act(async () => { resolveAdmission({ accepted: false, code: "memory_busy", error: "busy" }); await Promise.resolve(); });
      expect(registry.hasMemoryWaiters).toBe(false);
      expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_STOPPED);
      await act(async () => { await registry.hydrateActivities([loupist.id]); });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(registry.hasMemoryWaiters).toBe(false);
      expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_STOPPED);
      expect(session.getSnapshot().queued[thread.id]?.map((item) => item.text)).toEqual(["waiting for admission"]);
    } finally {
      registry.dispose();
    }
  });

  it("steers a plain-text send while a reply is running", async () => {
    const steer = vi.fn(async (text: string, clientId: string) => steerReceipt("steer-1", text, clientId));
    const submit = vi.fn();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "chat-1", title: "Margins" };
    const api: { send?: (text: string) => Promise<boolean> } = {};
    function Running() {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: [{ id: "asst", role: "assistant", content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" }],
        isRunning: true, memorySaving: false, submit, steer,
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
      });
      api.send = submission.send;
      return null;
    }
    render(<Running />);
    await act(async () => { expect(await api.send!("look at cash")).toBe(true); });
    expect(steer).toHaveBeenCalledWith("look at cash", expect.any(String), "run");
    expect(submit).not.toHaveBeenCalled();
  });

  it("clears the sidebar draft dot and the saved draft while Guide now is still awaiting acknowledgment", async () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "inventory", title: "Inventory" };
    const text = "Check inventory days";
    const identity = { loupist_id: loupist.id, thread_id: thread.id };
    let release: (receipt: ChatControlReceipt) => void = () => {};
    const steer = vi.fn((sent: string, clientId: string) => new Promise<ChatControlReceipt>((resolve) => {
      release = () => resolve(steerReceipt("ack", sent, clientId));
    }));
    const api: { send?: () => Promise<boolean>; setPrompt?: (value: string) => void; prompt?: string; unsent?: string[] } = {};
    function GuideNow() {
      const drafts = useChatDrafts();
      const key = chatSessionKey(loupist.id, thread.id);
      const draft = drafts.get(key);
      const writes = useRef(Promise.resolve());
      usePersistedChatDraft(
        bridge, draft, key, loupist.id, thread.id, undefined, () => {}, drafts.refresh, writes, drafts.subscribePrompt,
      );
      const unsent = useSyncExternalStore(drafts.unsentStore.subscribe, drafts.unsentStore.getSnapshot);
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: [{ id: "asst", role: "assistant", content: "Writing", created_at: "2026-11-01T00:00:00Z", status: "streaming" }],
        isRunning: true, memorySaving: false, submit: vi.fn(), steer, retryLast: vi.fn(),
        replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(), onCreateThread: vi.fn(),
        knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        sessionDrafts: drafts.getSession(loupist.id), draft, onDraftChange: (prompt) => drafts.setPrompt(key, prompt),
      });
      api.send = () => submission.send();
      api.setPrompt = submission.setPrompt;
      api.prompt = submission.prompt;
      api.unsent = Array.from(unsent);
      return (
        <SidebarProvider>
          <LoupistChatItem
            thread={thread} active={false} running={false} draft={unsent.has(key)}
            onSelect={() => {}} onRename={() => {}} onDelete={() => {}}
          />
        </SidebarProvider>
      );
    }
    const view = render(<GuideNow />);
    act(() => api.setPrompt!(text));
    await waitFor(async () => {
      expect(view.container.querySelector(".loupist-draft-dot")).toBeInTheDocument();
      expect((await bridge.chatDraftRead(identity))?.prompt).toBe(text);
    });
    let pending!: Promise<boolean>;
    act(() => { pending = api.send!(); });
    await waitFor(async () => {
      expect(view.container.querySelector(".loupist-draft-dot")).not.toBeInTheDocument();
      expect((await bridge.chatDraftRead(identity))?.prompt).toBe("");
    });
    expect(api.prompt).toBe("");
    expect(steer).toHaveBeenCalledOnce();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 750)); });
    expect(view.container.querySelector(".loupist-draft-dot")).not.toBeInTheDocument();
    expect((await bridge.chatDraftRead(identity))?.prompt).toBe("");
    await act(async () => {
      release(steerReceipt("ack", text, steer.mock.calls[0]![1]));
      expect(await pending).toBe(true);
    });
    expect(view.container.querySelector(".loupist-draft-dot")).not.toBeInTheDocument();
    expect((await bridge.chatDraftRead(identity))?.prompt).toBe("");
    view.unmount();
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
        memorySaving: false,
        submit,
        steer: vi.fn(),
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

  it("restores a lost-receipt draft on return to the thread and retries with its original client ID", async () => {
    const sessionDrafts = createChatDraftSession();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "chat-steer-retry", title: "Margins" };
    let loseReceipt!: (value: null) => void;
    const steer = vi.fn((_text: string, _clientId: string, _runId: string): Promise<ChatControlReceipt | null> =>
      new Promise((resolve) => { loseReceipt = resolve; }));
    const show = () => renderHook(() => useChatSubmission({
      bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
      messages: [{ id: "asst", role: "assistant", content: "Writing", created_at: "2026-11-01T00:00:00Z", status: "streaming" }],
      isRunning: true, memorySaving: false, submit: vi.fn(), steer, retryLast: vi.fn(),
      replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(), onCreateThread: vi.fn(),
      knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(), sessionDrafts,
    }));
    const first = show();
    const text = "Check the December filing";
    act(() => first.result.current.setPrompt(text));
    let pending!: Promise<boolean>;
    act(() => { pending = first.result.current.send(text); });
    expect(first.result.current.prompt).toBe("");
    expect(first.result.current.pendingSteering).toBe(true);
    const request = steer.mock.calls[0]!;
    first.unmount();
    await act(async () => { loseReceipt(null); expect(await pending).toBe(false); });

    const reopened = show();
    await waitFor(() => expect(reopened.result.current.prompt).toBe(text));
    expect(reopened.result.current.unsentSteer).toMatchObject({ text, restored: { prompt: text } });
    steer.mockResolvedValueOnce(steerReceipt("delivered", text, request[1]));
    await act(async () => { expect(await reopened.result.current.send(text)).toBe(true); });
    expect(steer.mock.calls).toEqual([request, request]);
    expect(reopened.result.current.pendingSteering).toBe(false);
  });

  it.each(["stream", "replay"] as const)("reconciles a late %s delivery after both IPC receipts were lost", async (source) => {
    const { result, request, chat, sessionDrafts, threadId } = renderSteeringSubmission(streamingAnswer);
    request.mockRejectedValue(new Error("Lost IPC receipt"));
    const text = "Check the December filing";
    act(() => result.current.setPrompt(text));
    await act(async () => { expect(await result.current.send(text)).toBe(false); });
    const sent = request.mock.calls[0]![0];
    expect(request.mock.calls).toEqual([[sent], [sent]]);
    expect(result.current.prompt).toBe(text);
    expect(result.current.unsentSteer).toMatchObject({ clientId: sent.client_id, restored: { prompt: text } });

    const newerDraft = "I also want the filed statements";
    if (source === "replay") act(() => result.current.setPrompt(newerDraft));
    const receipt = steerReceipt("late-guide", text, sent.client_id);
    act(() => {
      const delivered = source === "stream" ? [{ ...streamingAnswer, delivered_instructions: [receipt] }]
        : [deliveredSteerMessage(receipt), streamingAnswer];
      chat.messages = delivered.map(toLoupistUIMessage);
    });
    await waitFor(() => expect(result.current.unsentSteer).toBeUndefined());
    expect(result.current.prompt).toBe(source === "stream" ? "" : newerDraft);
    expect(result.current.steerAnnouncement).toBe("delivered");
    expect(sessionDrafts.getSnapshot().steerRetries[threadId]).toEqual([]);
  });

  it.each([false, true])("allocates a fresh client ID after definitive rejection (lost first IPC receipt: %s)", async (lostFirstReceipt) => {
    const { result, request } = renderSteeringSubmission(streamingAnswer);
    if (lostFirstReceipt) request.mockRejectedValueOnce(new Error("Lost IPC receipt"));
    request.mockRejectedValueOnce({ code: "conflict", message: "Instruction was rejected" });
    const text = "Check the December filing";
    act(() => result.current.setPrompt(text));
    await act(async () => { expect(await result.current.send(text)).toBe(false); });
    expect(request).toHaveBeenCalledTimes(lostFirstReceipt ? 2 : 1);
    const rejected = request.mock.calls[0]![0];
    expect(request.mock.calls.every(([sent]) => sent.client_id === rejected.client_id)).toBe(true);
    expect(result.current.prompt).toBe(text);

    request.mockImplementation(async (sent) => {
      if (sent.client_id === rejected.client_id) throw { code: "conflict", message: "This ID was rejected" };
      return steerReceipt("new-guide", sent.prompt, sent.client_id);
    });
    await act(async () => { expect(await result.current.send(text)).toBe(true); });
    expect(request.mock.lastCall?.[0]).toEqual({ ...rejected, client_id: expect.any(String) });
    expect(request.mock.lastCall?.[0].client_id).not.toBe(rejected.client_id);
  });

  it("keeps the draft and waits for a streaming run ID before offering steering", async () => {
    const { result, request, chat } = renderSteeringSubmission({ ...streamingAnswer, status: "complete", run_id: "previous-run" });
    const text = "Guide the new reply";
    act(() => result.current.setPrompt(text));
    expect(result.current.waitingForSteerRun).toBe(true);
    await act(async () => { expect(await result.current.send(text)).toBe(false); });
    expect(result.current.prompt).toBe(text);
    expect(request).not.toHaveBeenCalled();

    act(() => { chat.messages = [toLoupistUIMessage(streamingAnswer)]; });
    await waitFor(() => expect(result.current.waitingForSteerRun).toBe(false));
    request.mockImplementation(async (sent) => steerReceipt("new-guide", sent.prompt, sent.client_id));
    await act(async () => { expect(await result.current.send(text)).toBe(true); });
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expected_run_id: "run", prompt: text }));
    expect(result.current.prompt).toBe("");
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
        messages: running ? [streaming] : [done], isRunning: running, memorySaving: false, submit,
        steer: vi.fn(), retryLast: vi.fn(), replaceThread: vi.fn(),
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
        messages: [], isRunning: false, memorySaving: false, submit: vi.fn(), steer: vi.fn(),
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
        messages: [], isRunning: false, memorySaving: false, submit, steer: vi.fn(),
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
        messages: [], isRunning: false, memorySaving: false, submit, steer: vi.fn(),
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

  it("does not submit a parked message when the open reply is stopped", async () => {
    let resolveStore: () => void = () => {};
    const onStoreComposerModel = vi.fn(() => new Promise<void>((resolve) => { resolveStore = resolve; }));
    const submit = vi.fn(async () => ({ accepted: true as const, runId: "run" }));
    const threadA: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const threadB: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-b", title: "B" };
    const streaming = { id: "asst", role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" as const };
    const aborted = { ...streaming, status: "aborted" as const };
    const api: { send?: (text: string) => Promise<boolean> } = {};
    function Stopped({ active, running }: { active: ChatThread; running: boolean }) {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [threadA, threadB], activeThread: active, activeThreadId: active.id,
        messages: active.id === threadA.id ? [running ? streaming : aborted] : [],
        isRunning: running, memorySaving: false, submit, steer: vi.fn(),
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        onStoreComposerModel,
      });
      api.send = submission.send;
      return null;
    }
    const view = render(<Stopped active={threadA} running={false} />);
    let parked: Promise<boolean> = Promise.resolve(false);
    await act(async () => { parked = api.send!("parked"); await Promise.resolve(); });
    view.rerender(<Stopped active={threadB} running={false} />);
    await act(async () => { resolveStore(); await parked; });
    expect(submit).not.toHaveBeenCalled();
    view.rerender(<Stopped active={threadA} running />);
    await act(async () => { await Promise.resolve(); });
    view.rerender(<Stopped active={threadA} running={false} />);
    await act(async () => { await Promise.resolve(); });
    expect(submit).not.toHaveBeenCalled();
  });

  it("does not submit a send whose model write finishes after Stop", async () => {
    let resolveStore: () => void = () => {};
    const onStoreComposerModel = vi.fn(() => new Promise<void>((resolve) => { resolveStore = resolve; }));
    const submit = vi.fn(async (_threadId: string, text: string) => ({ accepted: true as const, runId: "run", text }));
    const session = createChatDraftSession();
    const threadA: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const threadB: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-b", title: "B" };
    const streaming = { id: "asst", role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" as const };
    const aborted = { ...streaming, status: "aborted" as const };
    const api: { send?: (text: string) => Promise<boolean>; sendNow?: (id: string) => void } = {};
    function Stopped({ active, phase }: { active: ChatThread; phase: "idle" | "running" | "stopped" }) {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [threadA, threadB], activeThread: active, activeThreadId: active.id,
        messages: active.id === threadA.id && phase !== "idle" ? [phase === "running" ? streaming : aborted] : [],
        isRunning: phase === "running", memorySaving: false, submit, steer: vi.fn(),
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        onStoreComposerModel, sessionDrafts: session,
      });
      api.send = submission.send;
      api.sendNow = submission.sendQueuedNow;
      return null;
    }
    const view = render(<Stopped active={threadA} phase="idle" />);
    let parked: Promise<boolean> = Promise.resolve(false);
    await act(async () => { parked = api.send!("before stop"); await Promise.resolve(); });
    view.rerender(<Stopped active={threadB} phase="idle" />);
    view.rerender(<Stopped active={threadA} phase="running" />);
    await act(async () => { await Promise.resolve(); });
    view.rerender(<Stopped active={threadA} phase="stopped" />);
    await act(async () => { await Promise.resolve(); });
    expect(session.getSnapshot().holds[threadA.id]).toBe(REPLY_STOPPED);
    await act(async () => { resolveStore(); await parked; });
    expect(submit).not.toHaveBeenCalled();
    expect(session.getSnapshot().holds[threadA.id]).toBe(REPLY_STOPPED);
    const parkedId = session.getSnapshot().queued[threadA.id]?.find((item) => item.text === "before stop")?.id;
    expect(parkedId).toBeTruthy();
    onStoreComposerModel.mockResolvedValue(undefined);
    await act(async () => { expect(await api.send!("after stop")).toBe(true); });
    expect(submit.mock.calls.map((call) => call[1])).toEqual(["after stop"]);
    await act(async () => { api.sendNow!(parkedId!); });
    await waitFor(() => expect(submit.mock.calls.map((call) => call[1])).toEqual(["after stop", "before stop"]));
  });

  it("holds a send when Stop lands during configuration lookup", async () => {
    let resolveLookup: (selection: typeof modelSelection) => void = () => {};
    const onResolveModelSelection = vi.fn(() => new Promise<typeof modelSelection>((resolve) => { resolveLookup = resolve; }));
    const onStoreComposerModel = vi.fn(async () => undefined);
    const submit = vi.fn(async (_threadId: string, text: string) => ({ accepted: true as const, runId: "run", text }));
    const session = createChatDraftSession();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const streaming = { id: "asst", role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" as const };
    const aborted = { ...streaming, status: "aborted" as const };
    const api: { send?: (text: string) => Promise<boolean>; sendNow?: (id: string) => void } = {};
    function Lookup({ phase }: { phase: "idle" | "running" | "stopped" }) {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: phase === "idle" ? [] : [phase === "running" ? streaming : aborted],
        isRunning: phase === "running", memorySaving: false, submit, steer: vi.fn(),
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        onResolveModelSelection, onStoreComposerModel, sessionDrafts: session,
      });
      api.send = submission.send;
      api.sendNow = submission.sendQueuedNow;
      return null;
    }
    const view = render(<Lookup phase="idle" />);
    let parked: Promise<boolean> = Promise.resolve(false);
    await act(async () => { parked = api.send!("before the lookup finishes"); await Promise.resolve(); });
    expect(onStoreComposerModel).not.toHaveBeenCalled();
    view.rerender(<Lookup phase="running" />);
    await act(async () => { await Promise.resolve(); });
    view.rerender(<Lookup phase="stopped" />);
    await act(async () => { await Promise.resolve(); });
    expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_STOPPED);
    expect(session.getSnapshot().terminalGeneration[thread.id]).toBe(1);
    expect(onStoreComposerModel).not.toHaveBeenCalled();
    await act(async () => { resolveLookup(modelSelection); await parked; });
    expect(onStoreComposerModel).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
    const parkedId = session.getSnapshot().queued[thread.id]?.find((item) => item.text === "before the lookup finishes")?.id;
    expect(parkedId).toBeTruthy();
    await act(async () => { api.sendNow!(parkedId!); });
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]?.[1]).toBe("before the lookup finishes");
  });

  it("holds a post-Stop send when a second Stop keeps the same hold", async () => {
    let resolveStore: () => void = () => {};
    const onStoreComposerModel = vi.fn(() => new Promise<void>((resolve) => { resolveStore = resolve; }));
    const submit = vi.fn(async (_threadId: string, text: string) => ({ accepted: true as const, runId: "run", text }));
    const session = createChatDraftSession();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const message = (id: string, status: "streaming" | "aborted") => ({
      id, role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status,
    });
    const api: { send?: (text: string) => Promise<boolean>; sendNow?: (id: string) => void } = {};
    function Stopped({ phase }: { phase: { id: string; status: "streaming" | "aborted" } | null }) {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: phase ? [message(phase.id, phase.status)] : [],
        isRunning: phase?.status === "streaming", memorySaving: false, submit, steer: vi.fn(),
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false,
        onOpenChat: vi.fn(), onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection,
        onModelUsed: vi.fn(), onStoreComposerModel, sessionDrafts: session,
      });
      api.send = submission.send;
      api.sendNow = submission.sendQueuedNow;
      return null;
    }
    const view = render(<Stopped phase={null} />);
    view.rerender(<Stopped phase={{ id: "first", status: "streaming" }} />);
    await act(async () => { await Promise.resolve(); });
    view.rerender(<Stopped phase={{ id: "first", status: "aborted" }} />);
    await act(async () => { await Promise.resolve(); });
    expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_STOPPED);
    expect(session.getSnapshot().terminalGeneration[thread.id]).toBe(1);
    let parked: Promise<boolean> = Promise.resolve(false);
    await act(async () => { parked = api.send!("between two stops"); await Promise.resolve(); });
    expect(onStoreComposerModel).toHaveBeenCalledOnce();
    view.rerender(<Stopped phase={{ id: "second", status: "streaming" }} />);
    await act(async () => { await Promise.resolve(); });
    view.rerender(<Stopped phase={{ id: "second", status: "aborted" }} />);
    await act(async () => { await Promise.resolve(); });
    expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_STOPPED);
    expect(session.getSnapshot().terminalGeneration[thread.id]).toBe(2);
    await act(async () => { resolveStore(); await parked; });
    expect(submit).not.toHaveBeenCalled();
    onStoreComposerModel.mockResolvedValue(undefined);
    await act(async () => { expect(await api.send!("after both stops")).toBe(true); });
    expect(submit.mock.calls.map((call) => call[1])).toEqual(["after both stops"]);
    const parkedId = session.getSnapshot().queued[thread.id]?.find((item) => item.text === "between two stops")?.id;
    expect(parkedId).toBeTruthy();
    await act(async () => { api.sendNow!(parkedId!); });
    await waitFor(() => expect(submit.mock.calls.map((call) => call[1])).toEqual(["after both stops", "between two stops"]));
  });

  it("allows a fresh explicit Send when an earlier Send next finishes storing after the same Stop", async () => {
    let resolvePre: () => void = () => {};
    let resolvePost: () => void = () => {};
    const onStoreComposerModel = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolvePre = resolve; }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolvePost = resolve; }));
    const submit = vi.fn(async (_threadId: string, text: string) => ({ accepted: true as const, runId: "run", text }));
    const session = createChatDraftSession();
    const threadA: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const threadB: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-b", title: "B" };
    const message = { id: "same-run", role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" as const };
    const aborted = { ...message, status: "aborted" as const };
    const api: { send?: (text: string) => Promise<boolean>; enqueue?: (text: string) => Promise<boolean> } = {};
    function Stopped({ active, phase }: { active: ChatThread; phase: "other" | "streaming" | "stopped" }) {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [threadA, threadB], activeThread: active, activeThreadId: active.id,
        messages: active.id === threadA.id && phase !== "other" ? [phase === "streaming" ? message : aborted] : [],
        isRunning: phase === "streaming", memorySaving: false, submit, steer: vi.fn(),
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        onStoreComposerModel, sessionDrafts: session,
      });
      api.send = submission.send;
      api.enqueue = submission.enqueueFollowUp;
      return null;
    }
    const view = render(<Stopped active={threadA} phase="streaming" />);
    let follow: Promise<boolean> = Promise.resolve(false);
    await act(async () => { follow = api.enqueue!("follow-up from before Stop"); await Promise.resolve(); });
    view.rerender(<Stopped active={threadA} phase="stopped" />);
    await act(async () => { await Promise.resolve(); });
    expect(session.getSnapshot().holds[threadA.id]).toBe(REPLY_STOPPED);
    expect(session.getSnapshot().terminalGeneration[threadA.id]).toBe(1);
    view.rerender(<Stopped active={threadB} phase="other" />);
    view.rerender(<Stopped active={threadA} phase="stopped" />);
    let fresh: Promise<boolean> = Promise.resolve(false);
    await act(async () => { fresh = api.send!("new explicit instruction after Stop"); await Promise.resolve(); });
    expect(onStoreComposerModel).toHaveBeenCalledTimes(2);
    await act(async () => { resolvePre(); await follow; });
    expect(submit).not.toHaveBeenCalled();
    expect(session.getSnapshot().terminalGeneration[threadA.id]).toBe(1);
    expect(session.getSnapshot().queued[threadA.id]?.map((item) => item.text)).toEqual(["follow-up from before Stop"]);
    expect(session.getSnapshot().holds[threadA.id]).toBe(REPLY_STOPPED);
    await act(async () => { resolvePost(); await fresh; });
    expect(submit.mock.calls.map((call) => call[1])).toEqual(["new explicit instruction after Stop"]);
    expect(session.getSnapshot().queued[threadA.id]?.map((item) => item.text)).toEqual(["follow-up from before Stop"]);
    expect(session.getSnapshot().terminalGeneration[threadA.id]).toBe(1);
  });

  it("counts Stop during admission and ignores a refusal that shows the same reply", async () => {
    const submit = vi.fn(async () => ({ accepted: true as const, runId: "run" }));
    const session = createChatDraftSession();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const message = { id: "asst", role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" as const };
    function Phase({ running, stopping = false, status }: { running: boolean; stopping?: boolean; status: "streaming" | "aborted" }) {
      useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: [{ ...message, status }],
        isRunning: running, stopping, memorySaving: false, submit, steer: vi.fn(),
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        sessionDrafts: session,
      });
      return null;
    }
    const view = render(<Phase running status="streaming" />);
    await act(async () => { await Promise.resolve(); });
    view.rerender(<Phase running={false} status="aborted" />);
    await act(async () => { await Promise.resolve(); });
    expect(session.getSnapshot().terminalGeneration[thread.id]).toBe(1);
    view.rerender(<Phase running status="aborted" />);
    await act(async () => { await Promise.resolve(); });
    view.rerender(<Phase running={false} status="aborted" />);
    await act(async () => { await Promise.resolve(); });
    expect(session.getSnapshot().terminalGeneration[thread.id]).toBe(1);
    view.rerender(<Phase running stopping status="aborted" />);
    await act(async () => { await Promise.resolve(); });
    view.rerender(<Phase running={false} stopping={false} status="aborted" />);
    await act(async () => { await Promise.resolve(); });
    expect(session.getSnapshot().terminalGeneration[thread.id]).toBe(2);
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
        memorySaving: false, submit, steer: vi.fn(), retryLast: vi.fn(),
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
    expect(session.getSnapshot().terminalGeneration[threadA.id]).toBe(1);
    let fresh: Promise<boolean> = Promise.resolve(false);
    await act(async () => { fresh = api.send!("Explicit message after Stop"); await Promise.resolve(); });
    expect(onStoreComposerModel).toHaveBeenCalledOnce();
    view.rerender(<Away active={threadA} phase="local" />);
    await act(async () => { await Promise.resolve(); });
    view.rerender(<Away active={threadB} phase="away" />);
    await act(async () => { await Promise.resolve(); });
    view.rerender(<Away active={threadA} phase="stored" />);
    await act(async () => { await Promise.resolve(); });
    expect(session.getSnapshot().terminalGeneration[threadA.id]).toBe(2);
    expect(session.getSnapshot().holds[threadA.id]).toBe(REPLY_STOPPED);
    await act(async () => { resolveStore(); await fresh; });
    expect(submit).not.toHaveBeenCalled();
  });

  it("does not send a queued offline request when the active reply stops before reconnect", async () => {
    await expectOfflineTerminal("aborted", REPLY_STOPPED);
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
        messages: running ? [streaming] : [], isRunning: running, memorySaving: false, submit, steer: vi.fn(),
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

  it("removes a steer's chips from the originating draft after the composer has left", async () => {
    const world = { key: "skill:world", kind: "skill" as const, id: "world", label: "World" };
    const valuation = { key: "skill:valuation", kind: "skill" as const, id: "valuation", label: "Valuation" };
    const draftA = { prompt: "Focus on cash", pins: [], files: [], chips: [world] };
    const draftB = { prompt: "", pins: [], files: [], chips: [] as typeof draftA.chips };
    let resolveSteer: (receipt: ChatControlReceipt | null) => void = () => {};
    const steer = vi.fn((_text: string, _clientId: string) => new Promise<ChatControlReceipt | null>((resolve) => { resolveSteer = resolve; }));
    const onChipsChange = vi.fn();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-a", title: "A" };
    const streaming = { id: "asst", role: "assistant" as const, content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" as const };
    const api: { send?: (text: string, files?: [], options?: { draftText?: string; submittedChips?: readonly typeof world[] }) => Promise<boolean> } = {};
    function Steering({ current }: { current: typeof draftA }) {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: [streaming], isRunning: true, memorySaving: false, submit: vi.fn(), steer,
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(),
        draft: current, onChipsChange,
      });
      api.send = submission.send;
      return null;
    }
    const view = render(<Steering current={draftA} />);
    let steered: Promise<boolean> = Promise.resolve(false);
    await act(async () => {
      steered = api.send!("Focus on cash", [], { draftText: "Focus on cash", submittedChips: [world] });
      await Promise.resolve();
    });
    expect(draftA.chips).toEqual([]);
    draftA.chips = [valuation];
    view.rerender(<Steering current={draftB} />);
    await act(async () => {
      resolveSteer(steerReceipt("steer-1", "Focus on cash", steer.mock.calls.at(-1)![1]));
      await steered;
    });
    expect(draftA.chips).toEqual([valuation]);
    expect(draftB.chips).toEqual([]);
    expect(onChipsChange).toHaveBeenCalledExactlyOnceWith([]);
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
        isRunning: running, memorySaving: false, submit, steer: vi.fn(), retryLast: vi.fn(),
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

  it("steers a queued item on success, keeps it on failure, deduplicates double-clicks, and blocks non-steerable context", async () => {
    const session = createChatDraftSession();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-steer", title: "Research" };
    const queuedPlain = {
      id: "q-plain",
      text: "Check Q4 gross margin guidance",
      createdAt: "2026-11-01T00:00:00.000Z",
      privateChat: false,
      modelProfileId: catalog.models[0]!.id,
      thinkingLevel: "medium",
      runOptions: {},
      files: [],
      pins: [],
    };
    const queuedWithFile = {
      ...queuedPlain,
      id: "q-file",
      text: "Read this attachment",
      files: [{ type: "file" as const, filename: "notes.txt", mediaType: "text/plain", url: "data:text/plain;base64,aGk=" }],
    };
    session.update((current) => ({
      ...current,
      queued: { ...current.queued, [thread.id]: [queuedPlain, queuedWithFile] },
    }));

    let resolveSteer!: (value: ChatControlReceipt | null) => void;
    const steer = vi.fn((_text: string, _clientId: string) => new Promise<ChatControlReceipt | null>((resolve) => { resolveSteer = resolve; }));
    const api: { steerQueued?: (id: string) => Promise<boolean>; steeringQueuedId?: string | null } = {};
    function Harness() {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: [{ id: "asst-1", role: "assistant", content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" }],
        isRunning: true, memorySaving: false, submit: vi.fn(), steer, retryLast: vi.fn(),
        replaceThread: vi.fn(), deepSkillEnabled: true, onOpenChat: vi.fn(), onCreateThread: vi.fn(),
        knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(), sessionDrafts: session,
      });
      api.steerQueued = submission.steerQueued;
      api.steeringQueuedId = submission.steeringQueuedId;
      return null;
    }
    render(<Harness />);

    // Context-bearing queued item cannot steer.
    await act(async () => { expect(await api.steerQueued!("q-file")).toBe(false); });
    expect(steer).not.toHaveBeenCalled();

    // Double-invocation while first steer is in flight fires only once.
    let firstCall!: Promise<boolean>;
    let secondCall!: Promise<boolean>;
    await act(async () => {
      firstCall = api.steerQueued!("q-plain");
      secondCall = api.steerQueued!("q-plain");
      await Promise.resolve();
    });
    expect(steer).toHaveBeenCalledExactlyOnceWith("Check Q4 gross margin guidance", expect.any(String), "run");
    expect(api.steeringQueuedId).toBe("q-plain");
    expect(await secondCall).toBe(false);

    // Zero-loss rule: rejected/failed steer keeps the queued item intact.
    await act(async () => { resolveSteer(null); expect(await firstCall).toBe(false); });
    expect(session.getSnapshot().queued[thread.id]?.map((item) => item.id)).toEqual(["q-plain", "q-file"]);
    expect(api.steeringQueuedId).toBeUndefined();

    // Succeeding steer commits and removes only the steered item from the queue.
    const receipt = steerReceipt("steer-1", "Check Q4 gross margin guidance", steer.mock.calls.at(-1)![1]);
    steer.mockResolvedValueOnce(receipt);
    await act(async () => { expect(await api.steerQueued!("q-plain")).toBe(true); });
    expect(steer.mock.calls[1]![1]).toBe(steer.mock.calls[0]![1]);
    expect(session.getSnapshot().pendingSteers[thread.id]).toEqual([expect.objectContaining({ receipt })]);
    expect(session.getSnapshot().queued[thread.id]?.map((item) => item.id)).toEqual(["q-file"]);
  });

  it("blocks steering for a Memory-off (privateChat) queued message on a Memory-on run", async () => {
    const session = createChatDraftSession();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-private-steer", title: "Research", use_memory: true, update_memory: true };
    const queuedPrivate = {
      id: "q-private",
      text: "Keep this off memory",
      createdAt: "2026-11-01T00:00:00.000Z",
      privateChat: true,
      modelProfileId: catalog.models[0]!.id,
      thinkingLevel: "medium",
      runOptions: {},
      files: [],
      pins: [],
    };
    session.update((current) => ({
      ...current,
      queued: { ...current.queued, [thread.id]: [queuedPrivate] },
    }));
    const steer = vi.fn();
    const api: { steerQueued?: (id: string) => Promise<boolean> } = {};
    function Harness() {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: [{ id: "asst-1", role: "assistant", content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" }],
        isRunning: true, memorySaving: false, submit: vi.fn(), steer, retryLast: vi.fn(),
        replaceThread: vi.fn(), deepSkillEnabled: true, onOpenChat: vi.fn(), onCreateThread: vi.fn(),
        knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(), sessionDrafts: session,
      });
      api.steerQueued = submission.steerQueued;
      return null;
    }
    render(<Harness />);
    await act(async () => { expect(await api.steerQueued!("q-private")).toBe(false); });
    expect(steer).not.toHaveBeenCalled();
    expect(session.getSnapshot().queued[thread.id]?.map((item) => item.id)).toEqual(["q-private"]);
  });

  it("removes an accepted steered item from the captured draftSession even after Loupist switch or unmount", async () => {
    const session = createChatDraftSession();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-switch-steer", title: "Research" };
    const item = {
      id: "q-switch",
      text: "Check HBM4 pricing",
      createdAt: "2026-11-01T00:00:00.000Z",
      privateChat: false,
      modelProfileId: catalog.models[0]!.id,
      thinkingLevel: "medium",
      runOptions: {},
      files: [],
      pins: [],
    };
    session.update((current) => ({ ...current, queued: { ...current.queued, [thread.id]: [item] } }));

    let resolveSteer!: (value: ChatControlReceipt | null) => void;
    const steer = vi.fn((_text: string, _clientId: string) => new Promise<ChatControlReceipt | null>((resolve) => { resolveSteer = resolve; }));
    const api: { steerQueued?: (id: string) => Promise<boolean> } = {};
    function Harness() {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: [{ id: "asst-1", role: "assistant", content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" }],
        isRunning: true, memorySaving: false, submit: vi.fn(), steer, retryLast: vi.fn(),
        replaceThread: vi.fn(), deepSkillEnabled: true, onOpenChat: vi.fn(), onCreateThread: vi.fn(),
        knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(), sessionDrafts: session,
      });
      api.steerQueued = submission.steerQueued;
      return null;
    }
    const view = render(<Harness />);
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = api.steerQueued!("q-switch");
      await Promise.resolve();
    });
    // Unmount (same effect as switching away / closing panel) before steer resolves.
    view.unmount();

    const receipt = steerReceipt("steer-unmounted", "Check HBM4 pricing", steer.mock.calls.at(-1)![1]);
    await act(async () => {
      resolveSteer(receipt);
      expect(await pending).toBe(true);
    });
    // Captured draftSession is reconciled so returning to this thread cannot resend q-switch.
    expect(session.getSnapshot().queued[thread.id]).toEqual([]);
    expect(session.getSnapshot().pendingSteers[thread.id]).toEqual([expect.objectContaining({ receipt })]);
  });

  it("holds settlement auto-dispatch while a queued steer is in flight and resumes cleanly after acceptance or rejection", async () => {
    const session = createChatDraftSession();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-settle-race", title: "Research" };
    const q1 = {
      id: "q-head",
      text: "Check capex split",
      createdAt: "2026-11-01T00:00:00.000Z",
      privateChat: false,
      modelProfileId: catalog.models[0]!.id,
      thinkingLevel: "medium",
      runOptions: {},
      files: [],
      pins: [],
    };
    const q2 = { ...q1, id: "q-next", text: "Check cash flow" };
    session.update((current) => ({ ...current, queued: { ...current.queued, [thread.id]: [q1, q2] } }));

    let resolveSteer!: (value: ChatControlReceipt | null) => void;
    const steer = vi.fn((_text: string, _clientId: string) => new Promise<ChatControlReceipt | null>((resolve) => { resolveSteer = resolve; }));
    const submit = vi.fn(async (_threadId: string, _text: string) => ({ accepted: true as const, runId: "run-next" }));
    const api: { steerQueued?: (id: string) => Promise<boolean> } = {};
    function Harness({ running }: { running: boolean }) {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: [{ id: "asst-1", role: "assistant", content: "Done.", created_at: "2026-11-01T00:00:00.000Z", status: running ? "streaming" : "complete" }],
        isRunning: running, memorySaving: false, submit, steer, retryLast: vi.fn(),
        replaceThread: vi.fn(), deepSkillEnabled: true, onOpenChat: vi.fn(), onCreateThread: vi.fn(),
        knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(), sessionDrafts: session,
      });
      api.steerQueued = submission.steerQueued;
      return null;
    }
    const view = render(<Harness running />);
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = api.steerQueued!("q-head");
      await Promise.resolve();
    });

    // Turn settles before the steer receipt arrives: settlement MUST NOT duplicate-dispatch q-head!
    view.rerender(<Harness running={false} />);
    await act(async () => { await Promise.resolve(); });
    expect(submit).not.toHaveBeenCalled();

    // Once steer accepts, q-head is dropped and settlement advances cleanly to q-next only.
    const receipt = steerReceipt("steer-race", "Check capex split", steer.mock.calls.at(-1)![1]);
    await act(async () => {
      resolveSteer(receipt);
      expect(await pending).toBe(true);
    });
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![1]).toBe("Check cash flow");
  });

  it("does not delete a queued item after steer acceptance if its text was edited to a newer message while steering", async () => {
    const session = createChatDraftSession();
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: "thread-edit-steer", title: "Research" };
    const item = {
      id: "q-edit",
      text: "Original steer text",
      createdAt: "2026-11-01T00:00:00.000Z",
      privateChat: false,
      modelProfileId: catalog.models[0]!.id,
      thinkingLevel: "medium",
      runOptions: {},
      files: [],
      pins: [],
    };
    session.update((current) => ({ ...current, queued: { ...current.queued, [thread.id]: [item] } }));

    let resolveSteer!: (value: ChatControlReceipt | null) => void;
    const steer = vi.fn((_text: string, _clientId: string) => new Promise<ChatControlReceipt | null>((resolve) => { resolveSteer = resolve; }));
    const api: { steerQueued?: (id: string) => Promise<boolean> } = {};
    function Harness() {
      const submission = useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages: [{ id: "asst-1", role: "assistant", content: "", created_at: "2026-11-01T00:00:00.000Z", status: "streaming" }],
        isRunning: true, memorySaving: false, submit: vi.fn(), steer, retryLast: vi.fn(),
        replaceThread: vi.fn(), deepSkillEnabled: true, onOpenChat: vi.fn(), onCreateThread: vi.fn(),
        knowledgePins: [], modelCatalog: catalog, modelSelection, onModelUsed: vi.fn(), sessionDrafts: session,
      });
      api.steerQueued = submission.steerQueued;
      return null;
    }
    render(<Harness />);
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = api.steerQueued!("q-edit");
      await Promise.resolve();
    });

    // Simulate newer edited text arriving for the same queued id before steer resolves.
    session.update((current) => ({
      ...current,
      queued: {
        ...current.queued,
        [thread.id]: (current.queued[thread.id] ?? []).map((entry) =>
          entry.id === "q-edit" ? { ...entry, text: "Newer edited follow-up" } : entry),
      },
    }));

    const receipt = steerReceipt("steer-old", "Original steer text", steer.mock.calls.at(-1)![1]);
    await act(async () => {
      resolveSteer(receipt);
      expect(await pending).toBe(true);
    });
    expect(session.getSnapshot().queued[thread.id]).toEqual([expect.objectContaining({ id: "q-edit", text: "Newer edited follow-up" })]);
  });
});
