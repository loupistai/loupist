import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { setPreviewLanguage } from "../../i18n/useLanguage";
import { App } from "../../App";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";
import { createOwnedMockChatBridge } from "../mockChatFixture";
import { chooseLoupist } from "../renderApp";
import type { BotInboxChanged, BotInboxHold, BotInboxItem, ChatMessage } from "../../types";

afterEach(async () => {
  setPreviewLanguage("en");
  await i18n.changeLanguage("en");
});

describe("Durable Bot inbox integration", () => {
  it("subscribes before snapshot, merges replay monotonically, and delivers identical prompts distinctly", async () => {
    const bridge = createOwnedMockChatBridge();
    const owner = MOCK_LOUPISTS[0]!.id;
    const callOrder: string[] = [];
    const origSubscribe = bridge.onBotInboxChanged.bind(bridge);
    const origSnapshot = bridge.botInboxSnapshot.bind(bridge);
    vi.spyOn(bridge, "onBotInboxChanged").mockImplementation((handler, ready) => {
      callOrder.push("subscribe");
      return origSubscribe(handler, ready);
    });
    vi.spyOn(bridge, "botInboxSnapshot").mockImplementation(async (request) => {
      callOrder.push("snapshot");
      return origSnapshot(request);
    });
    const send = vi.spyOn(bridge, "chatSend");
    const submit = vi.spyOn(bridge, "botSubmit");

    const release = bridge.pauseChatStreams();

    render(<App bridge={bridge} />);
    const composer = await screen.findByRole("textbox", { name: "Message Loupist" });
    await waitFor(() => expect(callOrder.slice(0, 2)).toEqual(["subscribe", "snapshot"]));

    const user = userEvent.setup();
    await user.type(composer, "Compare margins{Enter}");
    await screen.findByRole("button", { name: "Stop response" });
    const log = screen.getByRole("log", { name: "Conversation" });

    // Submit two identical prompts while U1 is running: distinct client_uuids keep both turns separate.
    await user.type(composer, "Compare margins{Enter}");
    await waitFor(() => expect(composer).toHaveValue(""));
    await user.type(composer, "Compare margins{Enter}");
    await waitFor(() => expect(composer).toHaveValue(""));

    expect(submit).toHaveBeenCalledTimes(3);
    const uuids = submit.mock.calls.map(([req]) => req.client_uuid);
    expect(new Set(uuids).size).toBe(3);
    await waitFor(() => expect(log.querySelectorAll("[data-bot-queued]")).toHaveLength(2));

    release();
    await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
    await waitFor(() => expect(log.querySelector("[data-bot-queued]")).toBeNull());
    expect(within(log).getAllByText("Compare margins")).toHaveLength(3);
    await waitFor(async () => {
      const inbox = await bridge.botInboxSnapshot({ loupist_id: owner });
      expect(inbox.map(({ state }) => state)).toEqual(["completed", "completed", "completed"]);
    });
  });

  it("closes a paused reply and a deferred Bot wake when the test owner disposes the bridge", async () => {
    const bridge = createOwnedMockChatBridge();
    const release = bridge.pauseChatStreams();
    const submit = vi.spyOn(bridge, "botSubmit");
    const events = vi.fn();
    const chatSend = bridge.chatSend.bind(bridge);
    const send = vi.spyOn(bridge, "chatSend").mockImplementation((request, observer) =>
      chatSend(request, (event) => {
        events(event);
        observer(event);
      }),
    );
    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    const composer = await screen.findByRole("textbox", { name: "Message Loupist" });
    await user.type(composer, "A paused reply{Enter}");
    await screen.findByRole("button", { name: "Stop response" });
    await waitFor(() => expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: "started" })));
    const [submission] = submit.mock.calls[0]!;

    cleanup();
    const queued = await bridge.botSubmit({
      ...submission,
      client_uuid: "40000000-0000-4000-8000-000000000001",
      draft: { ...submission.draft, prompt: "Do not start this successor" },
    });
    expect(queued.state).toBe("queued");
    const deliveredBeforeDisposal = events.mock.calls.length;
    await bridge.disposeChatForTest();
    release();
    await new Promise<void>(resolve => window.setTimeout(resolve, 0));
    expect(await bridge.runActivityList()).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledTimes(deliveredBeforeDisposal);
  });

  it("recovers held and interrupted Bot items across app restart and exercises durable Edit, Withdraw, and Resume", async () => {
    const bridge = createOwnedMockChatBridge();
    const owner = MOCK_LOUPISTS[0]!.id;
    const release = bridge.pauseChatStreams();

    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    const composer = await screen.findByRole("textbox", { name: "Message Loupist" });
    await user.type(composer, "In-flight turn before crash{Enter}");
    await screen.findByRole("button", { name: "Stop response" });

    await user.type(composer, "Keep and edit after restart{Enter}");
    await waitFor(() => expect(composer).toHaveValue(""));
    await user.type(composer, "Remove after restart{Enter}");
    await waitFor(() => expect(composer).toHaveValue(""));

    // Simulate app kill + restart recovery (matching Rust bot_inbox::recover).
    cleanup();
    release();
    bridge.simulateBotInboxRestart();

    const sendAfterRestart = vi.spyOn(bridge, "chatSend");
    const editSpy = vi.spyOn(bridge, "botInboxEdit");
    const withdrawSpy = vi.spyOn(bridge, "botInboxWithdraw");
    const resumeSpy = vi.spyOn(bridge, "botInboxResume");

    render(<App bridge={bridge} />);
    await screen.findByRole("textbox", { name: "Message Loupist" });
    const log = screen.getByRole("log", { name: "Conversation" });

    // Interrupted admitted turn shows its recovery notice and NEVER auto-replays.
    await waitFor(() => {
      expect(log.querySelector("[data-bot-interrupted-recovery]")).toHaveTextContent(
        "Interrupted · didn't resend automatically",
      );
    });
    // Both queued successors recovered as held ("Paused · app restarted").
    const queuedSections = () => [...log.querySelectorAll<HTMLElement>("section.turn[data-bot-queued]")];
    await waitFor(() => expect(queuedSections()).toHaveLength(2));
    expect(queuedSections()[0]).toHaveAttribute("data-bot-queued-state", "held");
    expect(queuedSections()[0]).toHaveTextContent("Paused · app restarted");
    expect(within(queuedSections()[0]!).getByRole("button", { name: "Send now" })).toBeEnabled();
    expect(within(queuedSections()[1]!).queryByRole("button", { name: "Send now" })).toBeNull();
    expect(sendAfterRestart).not.toHaveBeenCalled();

    // Durable Edit on the first held item.
    await user.click(within(queuedSections()[0]!).getByRole("button", { name: "Edit queued message" }));
    const editor = within(queuedSections()[0]!).getByRole("textbox", { name: "Queued message text" });
    await user.clear(editor);
    await user.type(editor, "Edited after restart{Enter}");
    await waitFor(() => expect(editSpy).toHaveBeenCalledWith(expect.objectContaining({
      loupist_id: owner,
      prompt: "Edited after restart",
    })));
    await waitFor(() => expect(queuedSections()[0]).toHaveTextContent("Edited after restart"));

    // Durable Withdraw on the second held item.
    await user.click(within(queuedSections()[1]!).getByRole("button", { name: "Remove queued message" }));
    await waitFor(() => expect(withdrawSpy).toHaveBeenCalledOnce());
    await waitFor(() => expect(queuedSections()).toHaveLength(1));

    // Durable Resume dispatches only the edited survivor and never the withdrawn or interrupted turns.
    await user.click(within(queuedSections()[0]!).getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(resumeSpy).toHaveBeenCalledWith({ loupist_id: owner }));
    await waitFor(() => expect(sendAfterRestart.mock.calls.map(([req]) => req.prompt)).toEqual([
      "Edited after restart",
    ]));
    await waitFor(() => expect(queuedSections()).toHaveLength(0));
    expect(within(log).getByText("Edited after restart")).toBeVisible();
    expect(within(log).queryByText("Remove after restart")).toBeNull();
  });

  it("renders every durable Bot hold reason clearly in EN and KO without leaking across Loupists", async () => {
    const bridge = createOwnedMockChatBridge();
    const loupistA = MOCK_LOUPISTS[0]!;
    const loupistB = MOCK_LOUPISTS[1]!;

    const holdCases: Array<{ reason: BotInboxHold; en: string; ko: string }> = [
      { reason: "reply_stopped", en: "Paused · reply stopped", ko: "일시 중지 · 이전 답변 중지됨" },
      { reason: "reply_failed", en: "Paused · reply failed", ko: "일시 중지 · 이전 답변 실패" },
      { reason: "offline", en: "Waiting for connection", ko: "연결을 기다리는 중" },
      { reason: "interrupted", en: "Paused · app restarted", ko: "일시 중지 · 앱이 다시 시작됨" },
      { reason: "setup_failed", en: "Paused · couldn't start", ko: "일시 중지 · 시작하지 못함" },
      { reason: "history_changed", en: "Paused · conversation changed", ko: "일시 중지 · 대화가 변경됨" },
    ];

    const heldItems: BotInboxItem[] = holdCases.map((entry, index) => ({
      client_uuid: `00000000-0000-4000-8000-00000000000${index + 1}`,
      seq: index + 1,
      revision: 1,
      state: "held",
      hold_reason: entry.reason,
      created_at_ms: 1_700_000_000_000 + index,
      run_id: null,
      user_message_id: null,
      answer_id: null,
      preview: {
        prompt: `Held prompt ${entry.reason}`,
        attachments: [{ filename: "filing.pdf", media_type: "application/pdf", size_bytes: 120 }],
        as_of: null,
        use_memory: true,
        update_memory: true,
        model_profile_id: "model-test",
        pins: [],
        selected_artifact: null,
      },
    }));

    const origSnapshot = bridge.botInboxSnapshot.bind(bridge);
    vi.spyOn(bridge, "botInboxSnapshot").mockImplementation(async (request) => {
      if (request.loupist_id === loupistA.id) return structuredClone(heldItems);
      return origSnapshot(request);
    });

    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    await screen.findByRole("textbox", { name: "Message Loupist" });
    const log = () => screen.getByRole("log");

    await waitFor(() => expect(log().querySelectorAll("[data-bot-queued]")).toHaveLength(holdCases.length));
    for (const entry of holdCases) {
      expect(within(log()).getByText(entry.en)).toBeVisible();
    }

    // Switch to Korean and verify all localized hold labels.
    setPreviewLanguage("ko");
    await i18n.changeLanguage("ko");
    for (const entry of holdCases) {
      await waitFor(() => expect(within(log()).getByText(entry.ko)).toBeVisible());
    }
    setPreviewLanguage("en");
    await i18n.changeLanguage("en");

    // Zero cross-Loupist leakage: Loupist B shows none of Loupist A's held items and stays free to run.
    await chooseLoupist(user, loupistB.name);
    await waitFor(() => expect(log().querySelectorAll("[data-bot-queued]")).toHaveLength(0));
    const composerB = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.type(composerB, "Independent Loupist B ask{Enter}");
    await waitFor(() => expect(within(log()).getByText("Independent Loupist B ask")).toBeVisible());
    await waitFor(() => expect(log().querySelectorAll("[data-bot-queued]")).toHaveLength(0));

    // Switching back to Loupist A still shows its held items intact.
    await chooseLoupist(user, loupistA.name);
    await waitFor(() => expect(log().querySelectorAll("[data-bot-queued]")).toHaveLength(holdCases.length));
  });

  it("deduplicates a held Keep-learning / pendingSend submit across Loupist A -> B -> A remounts", async () => {
    const bridge = createOwnedMockChatBridge();
    const loupistA = MOCK_LOUPISTS[0]!;
    const loupistB = MOCK_LOUPISTS[1]!;

    // Seed a saved deep-research session on Loupist A with a "Keep learning" action that triggers askBot -> pendingSend.
    const origSelect = bridge.loupistSelect.bind(bridge);
    const deepThreadId = "chat-deep-keep-learning";
    vi.spyOn(bridge, "loupistSelect").mockImplementation(async (id) => {
      const ws = await origSelect(id);
      if (id !== loupistA.id) return ws;
      return {
        ...ws,
        threads: [
          ...ws.threads,
          {
            id: deepThreadId,
            loupist_id: loupistA.id,
            title: "Deep NVDA check",
            updated_at: "2026-11-20T00:00:00.000Z",
            use_memory: true,
            update_memory: true,
            messages: [
              { id: "u-deep", role: "user", status: "complete", content: "Deep dive on NVIDIA", created_at: "2026-11-20T00:00:00.000Z" },
              {
                id: "a-deep",
                role: "assistant",
                status: "complete",
                content: "NVIDIA datacenter margins remain resilient.",
                created_at: "2026-11-20T00:01:00.000Z",
                deep: { limitMs: 900_000, outcome: "finished" as const },
              },
            ],
          },
        ],
      };
    });

    let resolveHeldSubmit!: (item: BotInboxItem) => void;
    const origSubmit = bridge.botSubmit.bind(bridge);
    const submitSpy = vi.spyOn(bridge, "botSubmit").mockImplementation((request) => {
      return new Promise<BotInboxItem>((resolve) => {
        resolveHeldSubmit = (item) => resolve(item);
        void origSubmit(request).then((receipt) => {
          // Hold resolution until after the A -> B -> A remount completes.
          const realResolve = resolveHeldSubmit;
          resolveHeldSubmit = () => realResolve(receipt);
        });
      });
    });

    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    await screen.findByRole("textbox", { name: "Message Loupist" });

    // Open the deep research session and click "Keep learning about this", which dispatches askBot -> pendingSend on Home A.
    await user.click(await screen.findByRole("button", { name: "Deep NVDA check" }));
    const keepLearningBtn = await screen.findByRole("button", { name: "Keep learning about this" });
    await user.click(keepLearningBtn);

    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));

    // Switch Loupist A -> B -> A while botSubmit receipt is STILL held!
    await chooseLoupist(user, loupistB.name);
    await waitFor(() => expect(screen.getByTestId("loupist-header-identity")).toHaveAttribute("data-loupist-id", loupistB.id));
    await chooseLoupist(user, loupistA.name);
    await waitFor(() => expect(screen.getByTestId("loupist-header-identity")).toHaveAttribute("data-loupist-id", loupistA.id));

    // Must NOT submit a second durable row with a new UUID on remount.
    expect(submitSpy).toHaveBeenCalledTimes(1);

    await act(async () => { resolveHeldSubmit(undefined as unknown as BotInboxItem); });
    await waitFor(async () => {
      expect(await bridge.botInboxSnapshot({ loupist_id: loupistA.id })).toHaveLength(1);
    });
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it("reconciles overlapping off-screen Bot finishes and terminal-first snapshots without dropping turns", async () => {
    const bridge = createOwnedMockChatBridge();
    const owner = MOCK_LOUPISTS[0]!.id;
    const origSelect = bridge.loupistSelect.bind(bridge);
    const extraMessages: ChatMessage[] = [];
    let holdNextSelect = false;
    let releaseFirstSelect!: () => void;
    let selectCount = 0;

    vi.spyOn(bridge, "loupistSelect").mockImplementation(async (id) => {
      const ws = await origSelect(id);
      if (id !== owner) return ws;
      selectCount += 1;
      const snapshotMessages = structuredClone(extraMessages);
      if (holdNextSelect) {
        holdNextSelect = false;
        await new Promise<void>((resolve) => { releaseFirstSelect = resolve; });
      }
      const home = ws.threads.find((thread) => thread.home)!;
      home.messages = [...home.messages, ...snapshotMessages];
      return ws;
    });

    const listeners = new Set<(event: BotInboxChanged) => void>();
    const origSubscribe = bridge.onBotInboxChanged.bind(bridge);
    vi.spyOn(bridge, "onBotInboxChanged").mockImplementation((handler, ready) => {
      listeners.add(handler);
      const unsub = origSubscribe(handler, ready);
      return () => {
        listeners.delete(handler);
        unsub();
      };
    });
    const emitInbox = (item: BotInboxItem) => {
      act(() => {
        for (const listener of listeners) listener({ loupist_id: owner, item });
      });
    };

    // Part A: Terminal-first snapshot on initial hydration triggers transcript reconciliation.
    const snapUuid = "12121212-1212-4121-8121-121212121212";
    let snapshotIncludesSnap = true;
    vi.spyOn(bridge, "botInboxSnapshot").mockImplementation(async ({ loupist_id }) => {
      if (loupist_id !== owner || !snapshotIncludesSnap) return [];
      snapshotIncludesSnap = false;
      // Add the message to host store AFTER initial loupistSelect already returned empty.
      extraMessages.push(
        { id: "u-snap", role: "user", status: "complete", content: "Snap user prompt", created_at: "2026-11-20T00:00:00.000Z" },
        { id: "a-snap", role: "assistant", status: "complete", content: "Snap assistant reply", created_at: "2026-11-20T00:00:05.000Z" },
      );
      return [{
        client_uuid: snapUuid,
        seq: 1,
        revision: 3,
        state: "completed",
        hold_reason: null,
        created_at_ms: 1_700_000_000_001,
        run_id: "bot-1",
        user_message_id: "u-snap",
        answer_id: "a-snap",
        preview: null,
      }];
    });

    render(<App bridge={bridge} />);
    await screen.findByRole("textbox", { name: "Message Loupist" });
    await waitFor(() => expect(screen.getByText("Snap assistant reply")).toBeVisible());

    // Part B: U2 finishes while U1's transcript loupistSelect is still in flight -> follow-up reconcile runs and loads BOTH.
    holdNextSelect = true;
    extraMessages.push(
      { id: "u-1", role: "user", status: "complete", content: "Overlap U1", created_at: "2026-11-20T00:01:00.000Z" },
      { id: "a-1", role: "assistant", status: "complete", content: "Overlap A1", created_at: "2026-11-20T00:01:05.000Z" },
    );
    const selectsBeforeU1 = selectCount;
    emitInbox({
      client_uuid: "23232323-2323-4232-8232-232323232323",
      seq: 2,
      revision: 3,
      state: "completed",
      hold_reason: null,
      created_at_ms: 1_700_000_000_002,
      run_id: "bot-2",
      user_message_id: "u-1",
      answer_id: "a-1",
      preview: null,
    });
    await waitFor(() => expect(selectCount).toBeGreaterThan(selectsBeforeU1));

    // U2 finishes while U1's loupistSelect is STILL pending!
    extraMessages.push(
      { id: "u-2", role: "user", status: "complete", content: "Overlap U2", created_at: "2026-11-20T00:02:00.000Z" },
      { id: "a-2", role: "assistant", status: "complete", content: "Overlap A2", created_at: "2026-11-20T00:02:05.000Z" },
    );
    emitInbox({
      client_uuid: "34343434-3434-4343-8343-343434343434",
      seq: 3,
      revision: 3,
      state: "completed",
      hold_reason: null,
      created_at_ms: 1_700_000_000_003,
      run_id: "bot-3",
      user_message_id: "u-2",
      answer_id: "a-2",
      preview: null,
    });

    // Release U1's read (which only contained U1). A second reconcile must automatically fetch U2!
    await act(async () => { releaseFirstSelect(); });
    await waitFor(() => expect(screen.getByText("Overlap A1")).toBeVisible());
    await waitFor(() => expect(screen.getByText("Overlap A2")).toBeVisible());
  });

  it("keeps the user bubble visible during a fast host turn while chatWatch and transcript refresh are held", async () => {
    const bridge = createOwnedMockChatBridge();
    const owner = MOCK_LOUPISTS[0]!.id;
    const origSelect = bridge.loupistSelect.bind(bridge);
    let holdSelect = false;
    let releaseSelect!: () => void;
    let holdWatch = false;
    let releaseWatch!: () => void;

    vi.spyOn(bridge, "loupistSelect").mockImplementation(async (id) => {
      if (holdSelect && id === owner) {
        await new Promise<void>((resolve) => { releaseSelect = resolve; });
      }
      return origSelect(id);
    });
    const origWatch = bridge.chatWatch.bind(bridge);
    vi.spyOn(bridge, "chatWatch").mockImplementation(async (request, observer) => {
      if (holdWatch && request.loupist_id === owner) {
        await new Promise<void>((resolve) => { releaseWatch = resolve; });
      }
      return origWatch(request, observer);
    });

    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    const composer = await screen.findByRole("textbox", { name: "Message Loupist" });
    const log = () => screen.getByRole("log", { name: "Conversation" });

    // Hold both chatWatch and transcript refresh before sending a fast turn.
    holdSelect = true;
    holdWatch = true;
    await user.type(composer, "Fast turn stays visible{Enter}");

    // Wait until the host inbox row has already reached completed while watch/select are still held.
    await waitFor(async () => {
      const items = await bridge.botInboxSnapshot({ loupist_id: owner });
      expect(items[0]?.state).toBe("completed");
    });

    // The user bubble MUST remain visible even though the inbox item is completed and transcript has not arrived yet!
    expect(within(log()).getByText("Fast turn stays visible")).toBeVisible();

    // Release watch + transcript refresh -> settles cleanly with no duplicate user bubble.
    holdSelect = false;
    holdWatch = false;
    await act(async () => {
      releaseWatch?.();
      releaseSelect?.();
    });
    await waitFor(() => expect(log().querySelector("[data-bot-queued]")).toBeNull());
    expect(within(log()).getAllByText("Fast turn stays visible")).toHaveLength(1);
  });

  it("does not remount or replay data-entering on a saved Home message when inbox hydration resolves late", async () => {
    const bridge = createOwnedMockChatBridge();
    const owner = MOCK_LOUPISTS[0]!.id;
    const savedUser: ChatMessage = {
      id: "saved-user-1",
      role: "user",
      status: "complete",
      content: "Already saved Home question",
      created_at: "2026-11-20T00:00:00.000Z",
    };
    const savedReply: ChatMessage = {
      id: "saved-reply-1",
      role: "assistant",
      status: "complete",
      content: "Already saved Home answer",
      created_at: "2026-11-20T00:00:05.000Z",
    };
    const origSelect = bridge.loupistSelect.bind(bridge);
    vi.spyOn(bridge, "loupistSelect").mockImplementation(async (id) => {
      const ws = await origSelect(id);
      if (id === owner) ws.threads.find((thread) => thread.home)!.messages = [savedUser, savedReply];
      return ws;
    });

    let resolveDelayedSnapshot!: (items: BotInboxItem[]) => void;
    vi.spyOn(bridge, "botInboxSnapshot").mockImplementation(({ loupist_id }) => {
      if (loupist_id !== owner) return Promise.resolve([]);
      return new Promise<BotInboxItem[]>((resolve) => { resolveDelayedSnapshot = resolve; });
    });

    render(<App bridge={bridge} />);
    const savedText = await screen.findByText("Already saved Home question");
    const savedArticleBefore = savedText.closest("article")!;
    expect(savedArticleBefore).not.toHaveAttribute("data-entering");

    // Delayed inbox hydration resolves mapping saved-user-1 -> client_uuid.
    await act(async () => {
      resolveDelayedSnapshot([{
        client_uuid: "45454545-4545-4454-8454-454545454545",
        seq: 1,
        revision: 3,
        state: "completed",
        hold_reason: null,
        created_at_ms: 1_700_000_000_000,
        run_id: "bot-1",
        user_message_id: "saved-user-1",
        answer_id: "saved-reply-1",
        preview: null,
      }]);
    });

    const savedArticleAfter = screen.getByText("Already saved Home question").closest("article")!;
    expect(savedArticleAfter).toBe(savedArticleBefore);
    expect(savedArticleAfter).not.toHaveAttribute("data-entering");
  });

  it("preserves newer inline edit keystrokes typed while Save is pending and surfaces Resume errors in EN and KO", async () => {
    const bridge = createOwnedMockChatBridge();
    const owner = MOCK_LOUPISTS[0]!.id;
    const heldUuid = "56565656-5656-4565-8565-565656565656";
    const heldItem: BotInboxItem = {
      client_uuid: heldUuid,
      seq: 1,
      revision: 1,
      state: "held",
      hold_reason: "reply_stopped",
      created_at_ms: 1_700_000_000_000,
      run_id: null,
      user_message_id: null,
      answer_id: null,
      preview: {
        prompt: "Original held text",
        attachments: [],
        as_of: null,
        use_memory: true,
        update_memory: true,
        model_profile_id: "model-test",
        pins: [],
        selected_artifact: null,
      },
    };
    const origSnapshot = bridge.botInboxSnapshot.bind(bridge);
    vi.spyOn(bridge, "botInboxSnapshot").mockImplementation(async (req) =>
      req.loupist_id === owner ? [structuredClone(heldItem)] : origSnapshot(req));

    let resolveEdit!: (item: BotInboxItem) => void;
    vi.spyOn(bridge, "botInboxEdit").mockImplementationOnce(
      ({ prompt, revision }) => new Promise<BotInboxItem>((resolve) => {
        resolveEdit = () => resolve({
          ...heldItem,
          revision: revision + 1,
          preview: { ...heldItem.preview!, prompt },
        });
      }),
    );

    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    await screen.findByRole("textbox", { name: "Message Loupist" });
    const log = () => screen.getByRole("log");

    const queuedTurn = await waitFor(() => {
      const el = log().querySelector<HTMLElement>("section.turn[data-bot-queued]");
      expect(el).toBeTruthy();
      return el!;
    });

    // Open inline edit, type first change, click Save (held in-flight), then type MORE text before Save resolves.
    await user.click(within(queuedTurn).getByRole("button", { name: "Edit queued message" }));
    const editor = within(queuedTurn).getByRole("textbox", { name: "Queued message text" });
    await user.clear(editor);
    await user.type(editor, "First save");
    await user.click(within(queuedTurn).getByRole("button", { name: "Save queued message" }));
    await user.type(editor, " plus more");

    // Earlier Save resolves: must NOT close editor or delete "First save plus more"!
    await act(async () => { resolveEdit(heldItem); });
    expect(within(queuedTurn).getByRole("textbox", { name: "Queued message text" })).toHaveValue("First save plus more");

    // Cancel edit to return to held actions, then reject botInboxResume and verify error feedback in EN & KO.
    await user.click(within(queuedTurn).getByRole("button", { name: "Cancel edit" }));
    vi.spyOn(bridge, "botInboxResume").mockRejectedValueOnce(new Error(""));
    await user.click(within(queuedTurn).getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText("Could not resume the queued messages.")).toBeVisible());

    // Switch to Korean and verify Korean fallback error feedback on resume failure.
    setPreviewLanguage("ko");
    await i18n.changeLanguage("ko");
    vi.spyOn(bridge, "botInboxResume").mockRejectedValueOnce(new Error(""));
    await user.click(within(queuedTurn).getByRole("button", { name: "지금 보내기" }));
    await waitFor(() => expect(screen.getByText("대기 중인 메시지를 다시 보내지 못했습니다.")).toBeVisible());
  });

  it("completes a Keep-learning handoff exactly once after Loupist A -> B -> A remount during held model lookup", async () => {
    const bridge = createOwnedMockChatBridge();
    const loupistA = MOCK_LOUPISTS[0]!;
    const loupistB = MOCK_LOUPISTS[1]!;

    const origSelect = bridge.loupistSelect.bind(bridge);
    const deepThreadId = "chat-deep-lookup-remount";
    vi.spyOn(bridge, "loupistSelect").mockImplementation(async (id) => {
      const ws = await origSelect(id);
      if (id !== loupistA.id) return ws;
      return {
        ...ws,
        threads: [
          ...ws.threads,
          {
            id: deepThreadId,
            loupist_id: loupistA.id,
            title: "Deep Lookup Check",
            updated_at: "2026-11-20T00:00:00.000Z",
            use_memory: true,
            update_memory: true,
            messages: [
              { id: "u-dl", role: "user", status: "complete", content: "Deep dive", created_at: "2026-11-20T00:00:00.000Z" },
              {
                id: "a-dl",
                role: "assistant",
                status: "complete",
                content: "Finished deep dive.",
                created_at: "2026-11-20T00:01:00.000Z",
                deep: { limitMs: 900_000, outcome: "finished" as const },
              },
            ],
          },
        ],
      };
    });

    const origConfigRead = bridge.configRead.bind(bridge);
    let holdNextConfigRead = false;
    let releaseConfigRead!: () => void;
    vi.spyOn(bridge, "configRead").mockImplementation(async (request) => {
      const result = await origConfigRead(request);
      if (holdNextConfigRead) {
        holdNextConfigRead = false;
        await new Promise<void>((resolve) => { releaseConfigRead = resolve; });
      }
      return result;
    });
    const submitSpy = vi.spyOn(bridge, "botSubmit");

    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    await screen.findByRole("textbox", { name: "Message Loupist" });
    await user.click(await screen.findByRole("button", { name: "Deep Lookup Check" }));
    const keepLearningBtn = await screen.findByRole("button", { name: "Keep learning about this" });

    // Hold model lookup (configRead) before clicking Keep learning, then remount A -> B -> A while lookup is pending!
    holdNextConfigRead = true;
    await user.click(keepLearningBtn);
    await waitFor(() => expect(releaseConfigRead).toBeTypeOf("function"));
    expect(submitSpy).not.toHaveBeenCalled();

    await chooseLoupist(user, loupistB.name);
    await waitFor(() => expect(screen.getByTestId("loupist-header-identity")).toHaveAttribute("data-loupist-id", loupistB.id));
    await chooseLoupist(user, loupistA.name);
    await waitFor(() => expect(screen.getByTestId("loupist-header-identity")).toHaveAttribute("data-loupist-id", loupistA.id));

    // Resolve the held model lookup from Visit 1: Visit 2 must wake up and submit EXACTLY ONCE!
    await act(async () => { releaseConfigRead(); });
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    await waitFor(async () => {
      expect(await bridge.botInboxSnapshot({ loupist_id: loupistA.id })).toHaveLength(1);
    });
  });

  it("never revives an archived edit-forked Home turn as a Starting queued row", async () => {
    const bridge = createOwnedMockChatBridge();
    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    const composer = await screen.findByRole("textbox", { name: "Message Loupist" });
    const log = () => screen.getByRole("log", { name: "Conversation" });

    // Complete an ordinary Home turn.
    await user.type(composer, "Original Home question{Enter}");
    await waitFor(() => expect(within(log()).getByText("Original Home question")).toBeVisible());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
    await waitFor(() => expect(log().querySelector("[data-bot-queued]")).toBeNull());

    // Edit-fork the completed Home question into a replacement version.
    const originalArticle = within(log()).getByText("Original Home question").closest("article")!;
    await user.click(within(originalArticle).getByRole("button", { name: "Edit message" }));
    const composerAfterEdit = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.clear(composerAfterEdit);
    await user.type(composerAfterEdit, "Replacement forked question{Enter}");

    await waitFor(() => expect(within(log()).getByText("Replacement forked question")).toBeVisible());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
    await waitFor(() => expect(log().querySelector("[data-bot-queued]")).toBeNull());

    // The archived original question MUST NOT reappear as a queued/Starting row.
    expect(within(log()).queryByText("Original Home question")).toBeNull();
    expect(within(log()).queryByText("Starting…")).toBeNull();
  });

  it("renders only one assistant article when chatWatch and transcript refresh release concurrently", async () => {
    const bridge = createOwnedMockChatBridge();
    const owner = MOCK_LOUPISTS[0]!.id;
    const releaseStream = bridge.pauseChatStreams();

    const origWatch = bridge.chatWatch.bind(bridge);
    let holdWatch = true;
    let releaseWatch!: () => void;
    vi.spyOn(bridge, "chatWatch").mockImplementation(async (request, observer) => {
      if (holdWatch && request.loupist_id === owner) {
        holdWatch = false;
        await new Promise<void>((resolve) => { releaseWatch = resolve; });
      }
      return origWatch(request, observer);
    });

    const inboxListeners = new Set<(event: { loupistId: string }) => void>();
    const origInboxChanged = bridge.onInboxChanged.bind(bridge);
    vi.spyOn(bridge, "onInboxChanged").mockImplementation((handler) => {
      inboxListeners.add(handler);
      const unsub = origInboxChanged(handler);
      return () => {
        inboxListeners.delete(handler);
        unsub();
      };
    });

    const origSelect = bridge.loupistSelect.bind(bridge);
    let holdSelect = false;
    let releaseSelect: (() => void) | undefined;
    vi.spyOn(bridge, "loupistSelect").mockImplementation(async (id) => {
      if (holdSelect && id === owner) {
        holdSelect = false;
        await new Promise<void>((resolve) => { releaseSelect = resolve; });
      }
      return origSelect(id);
    });

    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    const composer = await screen.findByRole("textbox", { name: "Message Loupist" });
    const log = () => screen.getByRole("log", { name: "Conversation" });

    await user.type(composer, "Concurrent watch and refresh check{Enter}");
    await waitFor(() => expect(releaseWatch).toBeTypeOf("function"));

    // Finish the host turn while chatWatch is held, trigger a concurrent transcript refresh, and release both together.
    holdSelect = true;
    releaseStream();
    await waitFor(async () => {
      const items = await bridge.botInboxSnapshot({ loupist_id: owner });
      expect(items[0]?.state).toBe("completed");
    });
    act(() => {
      for (const listener of inboxListeners) listener({ loupistId: owner });
    });

    holdSelect = false;
    await act(async () => {
      releaseWatch?.();
      releaseSelect?.();
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
    await waitFor(() => expect(log().querySelector("[data-bot-queued]")).toBeNull());

    const assistantArticles = [...log().querySelectorAll("article.message.assistant")];
    expect(assistantArticles).toHaveLength(1);
  });

  it("keeps the inline editor open on a double revision conflict for a still-held row", async () => {
    const bridge = createOwnedMockChatBridge();
    const owner = MOCK_LOUPISTS[0]!.id;
    const heldUuid = "67676767-6767-4676-8676-676767676767";
    const heldItem = (revision: number): BotInboxItem => ({
      client_uuid: heldUuid,
      seq: 1,
      revision,
      state: "held",
      hold_reason: "reply_stopped",
      created_at_ms: 1_700_000_000_000,
      run_id: null,
      user_message_id: null,
      answer_id: null,
      preview: {
        prompt: "Held before double conflict",
        attachments: [],
        as_of: null,
        use_memory: true,
        update_memory: true,
        model_profile_id: "model-test",
        pins: [],
        selected_artifact: null,
      },
    });
    const origSnapshot = bridge.botInboxSnapshot.bind(bridge);
    let snapshotRevision = 1;
    vi.spyOn(bridge, "botInboxSnapshot").mockImplementation(async (req) => {
      if (req.loupist_id !== owner) return origSnapshot(req);
      const item = heldItem(snapshotRevision);
      snapshotRevision += 1;
      return [item];
    });
    vi.spyOn(bridge, "botInboxEdit")
      .mockRejectedValueOnce(Object.assign(new Error("Revision changed"), { code: "conflict" }))
      .mockRejectedValueOnce(Object.assign(new Error("Revision changed again"), { code: "conflict" }));

    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    await screen.findByRole("textbox", { name: "Message Loupist" });
    const log = () => screen.getByRole("log");

    const queuedTurn = await waitFor(() => {
      const el = log().querySelector<HTMLElement>("section.turn[data-bot-queued]");
      expect(el).toBeTruthy();
      return el!;
    });

    await user.click(within(queuedTurn).getByRole("button", { name: "Edit queued message" }));
    const editor = within(queuedTurn).getByRole("textbox", { name: "Queued message text" });
    await user.clear(editor);
    await user.type(editor, "Preserve my edit after conflict");
    await user.click(within(queuedTurn).getByRole("button", { name: "Save queued message" }));

    await waitFor(() => expect(screen.getByText("Revision changed again")).toBeVisible());
    // Editor MUST stay open with the user's draft intact because the row is still held!
    expect(within(queuedTurn).getByRole("textbox", { name: "Queued message text" })).toHaveValue("Preserve my edit after conflict");
  });

  it("retires the queued projection immediately when delayed watch and transcript release before an edit-fork", async () => {
    const bridge = createOwnedMockChatBridge();
    const owner = MOCK_LOUPISTS[0]!.id;
    const releaseStream = bridge.pauseChatStreams();

    const origWatch = bridge.chatWatch.bind(bridge);
    let holdWatch = true;
    let releaseWatch!: () => void;
    vi.spyOn(bridge, "chatWatch").mockImplementation(async (request, observer) => {
      if (holdWatch && request.loupist_id === owner) {
        holdWatch = false;
        await new Promise<void>((resolve) => { releaseWatch = resolve; });
      }
      return origWatch(request, observer);
    });

    const origSelect = bridge.loupistSelect.bind(bridge);
    let holdSelect = false;
    let releaseSelect: (() => void) | undefined;
    vi.spyOn(bridge, "loupistSelect").mockImplementation(async (id) => {
      if (holdSelect && id === owner) {
        holdSelect = false;
        await new Promise<void>((resolve) => { releaseSelect = resolve; });
      }
      return origSelect(id);
    });

    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    const composer = await screen.findByRole("textbox", { name: "Message Loupist" });
    const log = () => screen.getByRole("log", { name: "Conversation" });

    // Send a Home turn while chatWatch and transcript refresh are held, letting it reach completed first.
    await user.type(composer, "Delayed watch turn before fork{Enter}");
    await waitFor(() => expect(releaseWatch).toBeTypeOf("function"));
    holdSelect = true;
    releaseStream();
    await waitFor(async () => {
      const items = await bridge.botInboxSnapshot({ loupist_id: owner });
      expect(items[0]?.state).toBe("completed");
    });

    // Release delayed watch + transcript read -> turn settles and retires from queue projection immediately.
    holdSelect = false;
    await act(async () => {
      releaseWatch?.();
      releaseSelect?.();
    });
    await waitFor(() => expect(log().querySelector("[data-bot-queued]")).toBeNull());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());

    // Now edit-fork the settled question: archived turn MUST NEVER reappear as Starting with Edit/Remove!
    const settledArticle = within(log()).getByText("Delayed watch turn before fork").closest("article")!;
    await user.click(within(settledArticle).getByRole("button", { name: "Edit message" }));
    const composerAfterEdit = screen.getByRole("textbox", { name: "Message Loupist" });
    await user.clear(composerAfterEdit);
    await user.type(composerAfterEdit, "Forked replacement after delayed watch{Enter}");

    await waitFor(() => expect(within(log()).getByText("Forked replacement after delayed watch")).toBeVisible());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
    await waitFor(() => expect(log().querySelector("[data-bot-queued]")).toBeNull());
    expect(within(log()).queryByText("Delayed watch turn before fork")).toBeNull();
    expect(within(log()).queryByText("Starting…")).toBeNull();
  });

  it("does not retry model persistence in a loop when Keep-learning persistence rejects on the same visit", async () => {
    const bridge = createOwnedMockChatBridge();
    const loupistA = MOCK_LOUPISTS[0]!;
    const origSelect = bridge.loupistSelect.bind(bridge);
    vi.spyOn(bridge, "loupistSelect").mockImplementation(async (id) => {
      const ws = await origSelect(id);
      if (id !== loupistA.id) return ws;
      return {
        ...ws,
        threads: [
          ...ws.threads,
          {
            id: "chat-deep-persist-fail",
            loupist_id: loupistA.id,
            title: "Deep Persist Failure",
            updated_at: "2026-11-20T00:00:00.000Z",
            use_memory: true,
            update_memory: true,
            messages: [
              { id: "u-pf", role: "user", status: "complete", content: "Deep dive", created_at: "2026-11-20T00:00:00.000Z" },
              {
                id: "a-pf",
                role: "assistant",
                status: "complete",
                content: "Finished deep dive.",
                created_at: "2026-11-20T00:01:00.000Z",
                deep: { limitMs: 900_000, outcome: "finished" as const },
              },
            ],
          },
        ],
      };
    });

    const writeSpy = vi.spyOn(bridge, "chatComposerModelWrite").mockRejectedValue(new Error("Disk full while saving model"));
    const submitSpy = vi.spyOn(bridge, "botSubmit");

    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    await screen.findByRole("textbox", { name: "Message Loupist" });
    await user.click(await screen.findByRole("button", { name: "Deep Persist Failure" }));
    await user.click(await screen.findByRole("button", { name: "Keep learning about this" }));

    await waitFor(() => expect(screen.getByText("Disk full while saving model")).toBeVisible());
    // Allow any microtasks/effects to settle and confirm ZERO retry loops!
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it("completes a Keep-learning handoff once after same-Loupist Bot -> Research -> Bot navigation during held model lookup", async () => {
    const bridge = createOwnedMockChatBridge();
    const loupistA = MOCK_LOUPISTS[0]!;
    const origSelect = bridge.loupistSelect.bind(bridge);
    vi.spyOn(bridge, "loupistSelect").mockImplementation(async (id) => {
      const ws = await origSelect(id);
      if (id !== loupistA.id) return ws;
      return {
        ...ws,
        threads: [
          ...ws.threads,
          {
            id: "chat-deep-same-loupist",
            loupist_id: loupistA.id,
            title: "Same Loupist Deep Check",
            updated_at: "2026-11-20T00:00:00.000Z",
            use_memory: true,
            update_memory: true,
            messages: [
              { id: "u-sl", role: "user", status: "complete", content: "Deep dive", created_at: "2026-11-20T00:00:00.000Z" },
              {
                id: "a-sl",
                role: "assistant",
                status: "complete",
                content: "Finished deep dive.",
                created_at: "2026-11-20T00:01:00.000Z",
                deep: { limitMs: 900_000, outcome: "finished" as const },
              },
            ],
          },
        ],
      };
    });

    const origConfigRead = bridge.configRead.bind(bridge);
    let holdNextConfigRead = false;
    let releaseConfigRead!: () => void;
    vi.spyOn(bridge, "configRead").mockImplementation(async (request) => {
      const result = await origConfigRead(request);
      if (holdNextConfigRead) {
        holdNextConfigRead = false;
        await new Promise<void>((resolve) => { releaseConfigRead = resolve; });
      }
      return result;
    });
    const submitSpy = vi.spyOn(bridge, "botSubmit");

    const user = userEvent.setup();
    render(<App bridge={bridge} />);
    await screen.findByRole("textbox", { name: "Message Loupist" });
    await user.click(await screen.findByRole("button", { name: "Same Loupist Deep Check" }));
    const keepLearningBtn = await screen.findByRole("button", { name: "Keep learning about this" });

    // Hold model lookup before clicking Keep learning, then navigate Bot -> Research -> Bot in the SAME Loupist!
    holdNextConfigRead = true;
    await user.click(keepLearningBtn);
    await waitFor(() => expect(releaseConfigRead).toBeTypeOf("function"));
    expect(submitSpy).not.toHaveBeenCalled();

    await user.click(await screen.findByRole("button", { name: "Same Loupist Deep Check" }));
    await waitFor(() => expect(screen.getByText("Finished deep dive.")).toBeVisible());
    await user.click(screen.getByRole("button", { name: "Bot" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Bot" })).toBeVisible());

    // Resolve held model lookup: the same mounted ChatView must clear sentRequest and submit EXACTLY ONCE!
    await act(async () => { releaseConfigRead(); });
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    await waitFor(async () => {
      expect(await bridge.botInboxSnapshot({ loupist_id: loupistA.id })).toMatchObject([
        { state: "completed" },
      ]);
    });
  });
});
