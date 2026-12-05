import { Chat } from "@ai-sdk/react";
import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onTestFinished } from "vitest";
import { App } from "../../App";
import { emptyChatThread } from "../../app/emptyChat";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { chooseLoupist } from "../../test/renderApp";
import { createOwnedMockChatBridge } from "../../test/mockChatFixture";
import { TauriChatTransport, type LoupistUIMessage } from "../../chat/ai-sdk";
import { createChatDraftSession, REPLY_STOPPED } from "../../chat/draftSession";
import type { ChatAdmission } from "../../chat/submission";
import type { ChatMessage, ChatThread } from "../../types";
import { useChatSubmission } from "./useChatSubmission";
import { useChatRunState } from "./useChatRunState";
import { PendingSaves } from "../../chat/pendingSaves";

const bridge = new MockLoupistBridge({ delay_ms: 0 });
const loupist = MOCK_LOUPISTS[0]!;
const catalog = await bridge.modelCatalogGet();
const modelSelection = { model_profile_id: "model-test", thinking_level: "low", run_options: {} };

const makeChat = (status: Chat<LoupistUIMessage>["status"] = "ready") =>
  ({ status, messages: [] }) as unknown as Chat<LoupistUIMessage>;

describe("Bot queue race and editing contracts", () => {
  it("does not submit U3 while U2 is streaming when a fresh Send resolves its model lookup after U2 resumes", async () => {
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: `home-${loupist.id}`, home: true };
    const session = createChatDraftSession();
    const chat = makeChat("ready");
    let resolveLookup!: (selection: typeof modelSelection) => void;
    const onResolveModelSelection = vi.fn(
      () => new Promise<typeof modelSelection>((resolve) => { resolveLookup = resolve; }),
    );
    let resolveU2!: (receipt: ChatAdmission) => void;
    let resolveU3!: (receipt: ChatAdmission) => void;
    const submit = vi.fn((_threadId: string, text: string): Promise<ChatAdmission> => {
      if (text === "U2") return new Promise<ChatAdmission>((resolve) => { resolveU2 = resolve; });
      if (text === "U3") return new Promise<ChatAdmission>((resolve) => { resolveU3 = resolve; });
      return Promise.resolve({ accepted: true, runId: text });
    });

    const assistant = (id: string, status: ChatMessage["status"]): ChatMessage => ({
      id, role: "assistant", content: "", created_at: thread.updated_at, status,
    });

    const { result, rerender } = renderHook(
      ({ running, messages }) => useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages, isRunning: running, memorySaving: false, submit, steer: vi.fn(),
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection,
        onModelUsed: vi.fn(), onResolveModelSelection, sessionDrafts: session,
      }),
      { initialProps: { running: true, messages: [assistant("r1", "streaming")] } },
    );

    // Queue U2 and U3 while turn 1 runs, then Stop so both are held under REPLY_STOPPED.
    await act(async () => {
      await result.current.enqueueFollowUp("U2");
      await result.current.enqueueFollowUp("U3");
    });
    rerender({ running: false, messages: [assistant("r1", "aborted")] });
    expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_STOPPED);
    expect(submit).not.toHaveBeenCalled();

    // Start a fresh Send("U4") that suspends on model configuration lookup.
    let pendingSend!: Promise<boolean>;
    await act(async () => {
      pendingSend = result.current.send("U4");
      await Promise.resolve();
    });
    expect(onResolveModelSelection).toHaveBeenCalledOnce();

    // While U4 awaits model lookup, resume held head U2 and transition into streaming.
    const u2Id = session.getSnapshot().queued[thread.id]![0]!.id;
    await act(async () => { result.current.sendQueuedNow(u2Id); });
    expect(submit.mock.calls.map(([, text]) => text)).toEqual(["U2"]);
    (chat as { status: string }).status = "streaming";
    rerender({ running: true, messages: [assistant("r1", "aborted"), assistant("r2", "streaming")] });
    await act(async () => { resolveU2({ accepted: true, runId: "U2" }); });

    // Resolving U4's lookup while U2 is streaming must append U4 and NEVER submit U3 concurrently.
    await act(async () => {
      resolveLookup(modelSelection);
      expect(await pendingSend).toBe(true);
    });
    expect(submit.mock.calls.map(([, text]) => text)).toEqual(["U2"]);
    expect(session.getSnapshot().queued[thread.id]?.map((item) => item.text)).toEqual(["U3", "U4"]);

    // Once U2 completes, U3 dispatches next while U4 stays queued behind it, then U4 dispatches after U3.
    (chat as { status: string }).status = "ready";
    rerender({ running: false, messages: [assistant("r1", "aborted"), assistant("r2", "complete")] });
    await waitFor(() => expect(submit.mock.calls.map(([, text]) => text)).toEqual(["U2", "U3"]));
    (chat as { status: string }).status = "streaming";
    rerender({ running: true, messages: [assistant("r1", "aborted"), assistant("r2", "complete"), assistant("r3", "streaming")] });
    await act(async () => { resolveU3({ accepted: true, runId: "U3" }); });
    expect(session.getSnapshot().queued[thread.id]?.map((item) => item.text)).toEqual(["U4"]);

    (chat as { status: string }).status = "ready";
    rerender({ running: false, messages: [assistant("r1", "aborted"), assistant("r2", "complete"), assistant("r3", "complete")] });
    await waitFor(() => expect(submit.mock.calls.map(([, text]) => text)).toEqual(["U2", "U3", "U4"]));
    expect(session.getSnapshot().queued[thread.id]).toEqual([]);
  });

  it("shares the per-thread admission claim across ChatView remounts so U2 is never submitted twice", async () => {
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: `home-${loupist.id}`, home: true };
    const session = createChatDraftSession();
    const chat = makeChat("ready");
    let resolveLookup!: (selection: typeof modelSelection) => void;
    const onResolveModelSelection = vi.fn(
      () => new Promise<typeof modelSelection>((resolve) => { resolveLookup = resolve; }),
    );
    let resolveU2Admission!: (receipt: ChatAdmission) => void;
    const submit = vi.fn((_threadId: string, text: string) => {
      if (text === "U2") return new Promise<ChatAdmission>((resolve) => { resolveU2Admission = resolve; });
      return Promise.resolve<ChatAdmission>({ accepted: true, runId: text });
    });

    const assistant = (id: string, status: ChatMessage["status"]): ChatMessage => ({
      id, role: "assistant", content: "", created_at: thread.updated_at, status,
    });

    // Visit 1: queue U2 and U3, stop turn 1, then start Send("U4") awaiting lookup.
    const visit1 = renderHook(
      ({ running, messages }) => useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages, isRunning: running, memorySaving: false, submit, steer: vi.fn(),
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection,
        onModelUsed: vi.fn(), onResolveModelSelection, sessionDrafts: session,
      }),
      { initialProps: { running: true, messages: [assistant("r1", "streaming")] } },
    );
    await act(async () => {
      await visit1.result.current.enqueueFollowUp("U2");
      await visit1.result.current.enqueueFollowUp("U3");
    });
    visit1.rerender({ running: false, messages: [assistant("r1", "aborted")] });
    let visit1Send!: Promise<boolean>;
    await act(async () => {
      visit1Send = visit1.result.current.send("U4");
      await Promise.resolve();
    });

    // Simulate switching Loupists and returning (unmounts Visit 1, mounts Visit 2 with same draftSession).
    visit1.unmount();
    const visit2 = renderHook(
      ({ running, messages }) => useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages, isRunning: running, memorySaving: false, submit, steer: vi.fn(),
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection,
        onModelUsed: vi.fn(), sessionDrafts: session,
      }),
      { initialProps: { running: false, messages: [assistant("r1", "aborted")] } },
    );

    // Visit 2 resumes U2 while its admission promise is still in flight.
    const u2Id = session.getSnapshot().queued[thread.id]![0]!.id;
    await act(async () => { visit2.result.current.sendQueuedNow(u2Id); });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().claiming[thread.id]).toBe(u2Id);

    // While U2 is mid-claim, Edit and Remove must refuse to mutate it out from under submission.
    expect(visit2.result.current.beginEditQueued(thread.id, u2Id)).toBe(false);
    expect(visit2.result.current.editQueuedItem(thread.id, u2Id, "Mutated U2")).toBe(false);
    expect(visit2.result.current.removeQueuedItem(thread.id, u2Id)).toBe(false);
    expect(session.getSnapshot().queued[thread.id]?.[0]?.text).toBe("U2");

    // Visit 1's old model lookup finishes now: must NOT duplicate-submit U2!
    await act(async () => {
      resolveLookup(modelSelection);
      expect(await visit1Send).toBe(true);
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().queued[thread.id]?.map((item) => item.text)).toEqual(["U2", "U3", "U4"]);

    // Resolve U2's admission; U2 leaves the queue while U3 and U4 stay queued in order.
    await act(async () => { resolveU2Admission({ accepted: true, runId: "run-u2" }); });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().claiming[thread.id]).toBeNull();
    expect(session.getSnapshot().queued[thread.id]?.map((item) => item.text)).toEqual(["U3", "U4"]);
  });

  it("gracefully dismisses an open inline edit and refreshes from host snapshot if a queued item is claimed mid-edit", async () => {
    const appBridge = createOwnedMockChatBridge();
    const release = appBridge.pauseChatStreams();
    onTestFinished(release);
    const send = vi.spyOn(appBridge, "chatSend");
    const editSpy = vi.spyOn(appBridge, "botInboxEdit");
    const snapshotSpy = vi.spyOn(appBridge, "botInboxSnapshot");

    render(<App bridge={appBridge} />);
    const composer = await screen.findByRole("textbox", { name: "Message Loupist" });
    const user = userEvent.setup();
    await user.type(composer, "First request{Enter}");
    await screen.findByRole("button", { name: "Stop response" });
    const log = screen.getByRole("log", { name: "Conversation" });

    // Queue U2 while U1 streams, then open inline Edit on U2 and type replacement text without saving yet.
    await user.type(composer, "Original second request{Enter}");
    await waitFor(() => expect(log.querySelector("[data-bot-queued]")).toHaveTextContent("Original second request"));
    const queuedTurn = log.querySelector<HTMLElement>("section.turn[data-bot-queued]")!;
    await user.click(within(queuedTurn).getByRole("button", { name: "Edit queued message" }));
    const editor = within(queuedTurn).getByRole("textbox", { name: "Queued message text" });
    await user.clear(editor);
    await user.type(editor, "Uncommitted edit");

    // Host-authoritative drain: when U1 finishes, Rust/MockBotInbox immediately claims U2,
    // gracefully dismissing the stale inline editor with zero duplicate sends.
    release();
    await waitFor(() => expect(send.mock.calls.map(([request]) => request.prompt)).toEqual([
      "First request",
      "Original second request",
    ]));
    await waitFor(() => expect(log.querySelector("[data-bot-queued]")).toBeNull());
    expect(screen.queryByRole("textbox", { name: "Queued message text" })).toBeNull();
    expect(within(log).getAllByText("Original second request")).toHaveLength(1);
    expect(editSpy).not.toHaveBeenCalled();

    // Also verify Save hitting a conflict (item claimed right before edit RPC lands) refreshes snapshot cleanly.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
    const release2 = appBridge.pauseChatStreams();
    onTestFinished(release2);
    await user.type(composer, "Third request{Enter}");
    await screen.findByRole("button", { name: "Stop response" });
    await user.type(composer, "Fourth request{Enter}");
    await waitFor(() => expect(log.querySelector("[data-bot-queued]")).toHaveTextContent("Fourth request"));
    const fourthTurn = log.querySelector<HTMLElement>("section.turn[data-bot-queued]")!;
    await user.click(within(fourthTurn).getByRole("button", { name: "Edit queued message" }));
    const fourthEditor = within(fourthTurn).getByRole("textbox", { name: "Queued message text" });
    await user.clear(fourthEditor);
    await user.type(fourthEditor, "Racing edit");
    editSpy.mockRejectedValueOnce({ code: "conflict", message: "Bot input was already claimed" });
    const snapshotsBefore = snapshotSpy.mock.calls.length;
    await user.click(within(fourthTurn).getByRole("button", { name: "Save queued message" }));
    await waitFor(() => expect(snapshotSpy.mock.calls.length).toBeGreaterThan(snapshotsBefore));
    release2();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
    await waitFor(() => expect(log.querySelector("[data-bot-queued]")).toBeNull());
    expect(send.mock.calls.filter(([request]) => request.prompt === "Fourth request")).toHaveLength(1);
  });

  it("drains original U2 on Cancel after U1 completes, and keeps U2 held after Stop", async () => {
    const thread: ChatThread = { ...emptyChatThread(loupist.id), id: `home-${loupist.id}`, home: true };
    const session = createChatDraftSession();
    const chat = makeChat("ready");
    const submit = vi.fn(async (_threadId: string, text: string): Promise<ChatAdmission> => ({ accepted: true, runId: text }));
    const assistant = (id: string, status: ChatMessage["status"]): ChatMessage => ({
      id, role: "assistant", content: "", created_at: thread.updated_at, status,
    });

    const { result, rerender } = renderHook(
      ({ running, messages }) => useChatSubmission({
        bridge, chat, loupist, threads: [thread], activeThread: thread, activeThreadId: thread.id,
        messages, isRunning: running, memorySaving: false, submit, steer: vi.fn(),
        retryLast: vi.fn(), replaceThread: vi.fn(), deepSkillEnabled: false, onOpenChat: vi.fn(),
        onCreateThread: vi.fn(), knowledgePins: [], modelCatalog: catalog, modelSelection,
        onModelUsed: vi.fn(), sessionDrafts: session,
      }),
      { initialProps: { running: true, messages: [assistant("r1", "streaming")] } },
    );

    // 1. Complete while editing -> Cancel dispatches original U2 immediately.
    await act(async () => { await result.current.enqueueFollowUp("Original U2"); });
    const u2Id = session.getSnapshot().queued[thread.id]![0]!.id;
    act(() => { expect(result.current.beginEditQueued(thread.id, u2Id)).toBe(true); });
    rerender({ running: false, messages: [assistant("r1", "complete")] });
    expect(submit).not.toHaveBeenCalled();

    act(() => { result.current.endEditQueued(thread.id, u2Id); });
    await waitFor(() => expect(submit.mock.calls.map(([, text]) => text)).toEqual(["Original U2"]));

    // 2. Stop while editing -> Save keeps U3 held under REPLY_STOPPED without auto-dispatching.
    rerender({ running: true, messages: [assistant("r1", "complete"), assistant("r2", "streaming")] });
    await act(async () => { await result.current.enqueueFollowUp("Original U3"); });
    const u3Id = session.getSnapshot().queued[thread.id]![0]!.id;
    act(() => { expect(result.current.beginEditQueued(thread.id, u3Id)).toBe(true); });
    rerender({ running: false, messages: [assistant("r1", "complete"), assistant("r2", "aborted")] });
    expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_STOPPED);
    act(() => { expect(result.current.editQueuedItem(thread.id, u3Id, "Edited U3")).toBe(true); });
    expect(submit.mock.calls.map(([, text]) => text)).toEqual(["Original U2"]);
    expect(session.getSnapshot().holds[thread.id]).toBe(REPLY_STOPPED);
    expect(session.getSnapshot().queued[thread.id]?.map((item) => item.text)).toEqual(["Edited U3"]);
  });

  it("preserves an open inline edit and hold on a held durable Bot item across switching Loupists", async () => {
    const appBridge = createOwnedMockChatBridge();
    const release = appBridge.pauseChatStreams();
    onTestFinished(release);
    const send = vi.spyOn(appBridge, "chatSend");
    const editSpy = vi.spyOn(appBridge, "botInboxEdit");
    const resumeSpy = vi.spyOn(appBridge, "botInboxResume");

    render(<App bridge={appBridge} />);
    const composer = await screen.findByRole("textbox", { name: "Message Loupist" });
    const user = userEvent.setup();
    await user.type(composer, "First request{Enter}");
    await screen.findByRole("button", { name: "Stop response" });
    const log = () => screen.getByRole("log", { name: "Conversation" });

    // Queue U2 while U1 runs, then Stop U1 so U2 is durably held (reply_stopped).
    await user.type(composer, "Original second request{Enter}");
    await waitFor(() => expect(log().querySelector("[data-bot-queued]")).toHaveTextContent("Original second request"));
    await user.click(screen.getByRole("button", { name: "Stop response" }));
    release();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
    await waitFor(() => expect(log().querySelector("[data-bot-queued]")).toHaveTextContent("Paused · reply stopped"));

    // Open inline Edit on held U2 and type replacement text without saving yet.
    const queuedTurn = log().querySelector<HTMLElement>("section.turn[data-bot-queued]")!;
    await user.click(within(queuedTurn).getByRole("button", { name: "Edit queued message" }));
    const editor = within(queuedTurn).getByRole("textbox", { name: "Queued message text" });
    await user.clear(editor);
    await user.type(editor, "Edited while away");

    // Switch to another Loupist (unmounting Bot's ChatView and BotQueuedTurn), then return.
    await chooseLoupist(user, MOCK_LOUPISTS[1]!.name);
    await waitFor(() => expect(log().querySelector("[data-bot-queued]")).toBeNull());
    await chooseLoupist(user, MOCK_LOUPISTS[0]!.name);

    const restoredTurn = await waitFor(() => {
      const el = log().querySelector<HTMLElement>("section.turn[data-bot-queued]");
      expect(el).toBeTruthy();
      return el!;
    });
    expect(send).toHaveBeenCalledOnce();
    expect(within(restoredTurn).getByRole("textbox", { name: "Queued message text" })).toHaveValue("Edited while away");

    // Clicking Save persists the edit via botInboxEdit while keeping the item held until explicit Resume.
    await user.click(within(restoredTurn).getByRole("button", { name: "Save queued message" }));
    await waitFor(() => expect(editSpy).toHaveBeenCalledWith(expect.objectContaining({
      loupist_id: MOCK_LOUPISTS[0]!.id,
      prompt: "Edited while away",
    })));
    await waitFor(() => expect(within(restoredTurn).getByText("Edited while away")).toBeVisible());
    expect(send).toHaveBeenCalledOnce();

    // Clicking Send now calls botInboxResume and dispatches the edited prompt cleanly.
    await user.click(within(restoredTurn).getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(resumeSpy).toHaveBeenCalledWith({ loupist_id: MOCK_LOUPISTS[0]!.id }));
    await waitFor(() => expect(send.mock.calls.map(([request]) => request.prompt)).toEqual([
      "First request",
      "Edited while away",
    ]));
    await waitFor(() => expect(log().querySelector("[data-bot-queued]")).toBeNull());
    expect(within(log()).getByText("Edited while away")).toBeVisible();
    expect(within(log()).queryByText("Original second request")).toBeNull();
  });

  it("keeps useHostedRun watch deferral strictly scoped to Bot Home and never defers Delegated sessions", () => {
    const delegatedThread: ChatThread = {
      ...emptyChatThread(loupist.id),
      id: "chat-delegated-1",
      home: false,
      handoff_run: { handoff_id: "h-1", run_id: "handoff-run-1" },
    };
    const pendingSaves = new PendingSaves(bridge, () => undefined);
    const watchCalls: string[] = [];
    const onWatchHostedRun = vi.fn((threadId: string) => {
      watchCalls.push(threadId);
      return () => undefined;
    });
    // Simulate a locally streaming chat so localIsRunning === true.
    const streamingChat = new Chat<LoupistUIMessage>({
      id: delegatedThread.id,
      transport: new TauriChatTransport(bridge),
    });
    Object.defineProperty(streamingChat, "status", { configurable: true, get: () => "streaming" });
    const { rerender } = renderHook(
      ({ threads, botInboxRunId }: { threads: ChatThread[]; botInboxRunId?: string }) => useChatRunState({
        bridge,
        chat: streamingChat,
        loupistId: loupist.id,
        activeThread: threads[0],
        threads,
        setThreads: vi.fn(),
        pendingSaves,
        botInboxRunId,
        onWatchHostedRun,
        onAbortRecoveredRun: vi.fn(),
      }),
      { initialProps: { threads: [delegatedThread], botInboxRunId: undefined as string | undefined } },
    );
    expect(watchCalls).toHaveLength(1);

    // On a Delegated / Research Session, a new handoff_run.run_id must attach immediately even while localIsRunning is true.
    rerender({
      threads: [{
        ...delegatedThread,
        handoff_run: { handoff_id: "h-2", run_id: "handoff-run-2" },
      }],
      botInboxRunId: undefined,
    });
    expect(watchCalls).toHaveLength(2);

    // By contrast, on Bot Home (`home-<loupistId>`), advancing botInboxRunId while localIsRunning is true defers watch switching.
    const homeThread: ChatThread = { ...emptyChatThread(loupist.id), id: `home-${loupist.id}`, home: true };
    rerender({ threads: [homeThread], botInboxRunId: "bot-1" });
    expect(watchCalls).toHaveLength(3);
    rerender({ threads: [homeThread], botInboxRunId: "bot-2" });
    expect(watchCalls).toHaveLength(3);
  });
});
