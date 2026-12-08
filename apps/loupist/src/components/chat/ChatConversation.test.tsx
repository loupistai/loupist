import { Chat } from "@ai-sdk/react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import { formatDateTime } from "@/i18n/format";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { mockAssetId } from "../../bridge/mock/assets";
import { TauriChatTransport, toLoupistUIMessage, type LoupistUIMessage } from "../../chat/ai-sdk";
import { useLoupistChat } from "../../chat/useLoupistChat";
import type { ChatMessage, ChatThread, ScheduledTaskListItem } from "../../types";
import { recordVisit } from "../../app/loupistVisit";
import { requestRow } from "../../test/attention";
import { destinations, renderWithOpen } from "../../test/open";
import { scheduledRunFixture } from "../../test/scheduledFixtures";
import { ChatConversation } from "./ChatConversation";
import { ChatExecutionProvider } from "./ChatExecutionContext";
import { SafeMessageResponse } from "./SafeMessageResponse";
import * as composerMentions from "../../chat/composerMentions";
import { REPLY_STOPPED } from "../../chat/draftSession";
import { botQueuedTurnKey, type ChatSubmission } from "../../chat/submission";
import type { BotQueuedItem } from "./BotQueuedTurn";

it("keeps the pending reply article mounted when its first host event arrives", () => {
  const prompt: ChatMessage = { id: "question", role: "user", content: "What changed?", created_at: "2026-12-02T08:00:00Z" };
  const reply: ChatMessage = { id: "answer", role: "assistant", content: "", status: "streaming", created_at: prompt.created_at };
  const props = { loupistId: "desk", loupistName: "Desk", chatId: "research", run: { running: true },
    onSuggestion: vi.fn(), onReadAttachment: vi.fn() };
  const view = render(<ChatConversation {...props} messages={[prompt]} messageKeys={[prompt.id]} />);
  const shell = view.container.querySelector("article.message.assistant");
  expect(shell).not.toBeNull();
  view.rerender(<ChatConversation {...props} messages={[prompt, reply]} messageKeys={[prompt.id, reply.id]} />);
  expect(view.container.querySelector("article.message.assistant")).toBe(shell);
  view.rerender(<ChatConversation {...props} run={{ running: false }}
    messages={[prompt, { ...reply, id: "saved-answer", status: "complete", content: "The filing changed." }]} messageKeys={[prompt.id, reply.id]} />);
  expect(view.container.querySelector("article.message.assistant")).toBe(shell);
});

it.each([4, 5])("keeps the latest Home result at second 4 until a distinct occurrence starts at second %i", (start) => {
  const owner = "loupist-quality";
  const second = (n: number) => new Date(n * 1000).toISOString();
  const connectionId = "link-ab";
  const post: ChatMessage = { id: "link", role: "assistant", status: "complete", content: "", created_at: second(1),
    link: { connectionId, seedName: "A", farName: "B", nodeIds: ["a", "b"], path: [{ name: "B", relation: "USES" }] } };
  const done: ChatMessage = { id: "result", role: "assistant", status: "complete", content: "Latest result", created_at: second(4),
    handoff: { connectionId, handoffId: "new", chatId: "child-new", title: "New research", status: "done" } };
  const child = (id: string, start: number): ChatThread => ({ id: "child-" + id, loupist_id: owner, title: id,
    updated_at: second(8), use_memory: false, update_memory: false, messages: [],
    research_handoff: { connectionId, handoffId: id, status: "running", createdAtMs: start * 1000 } });
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const conversation = (threads: ChatThread[]) => <ChatExecutionProvider
    value={{ bridge, loupistId: owner, threadId: "bot", surface: "bot", theme: "light", active: true }}>
    <ChatConversation loupistId={owner} loupistName="Research" home bridge={bridge} threads={threads} messages={[post, done]}
      messageKeys={[post.id, done.id]} onSuggestion={vi.fn()} onReadAttachment={vi.fn()} />
  </ChatExecutionProvider>;
  const stale = [child("old", 2), child("new", 4)];
  const view = renderWithOpen(conversation(stale));
  const link = within(document.querySelector(".thread-link")! as HTMLElement);
  expect(link.getByRole("status")).toHaveTextContent("Research complete.");
  view.rerender(conversation([child("again", start), ...stale]));
  expect(link.getByRole("status")).toHaveTextContent("Researching it.");
});

/** A followed asset known by its name alone, as `assets_list` returns it. */
const followedRow = (assetId: string, name: string) => ({ assetId, name, reference: null, followedAtMs: 0, createdAtMs: 0 });

vi.mock("./SafeMessageResponse", () => ({
  SafeMessageResponse: vi.fn(({ text }: { text: string }) => <p>{text}</p>),
}));

it("keeps the original proposal card and the later Bot reply's research link when that reply rereads the proposal", () => {
  const createdAt = "2026-11-13T00:00:00Z";
  const receipt = {
    task_id: "inventory-check", title: "Weekly inventory check", revision: 1, action: "created", status: "paused",
    awaiting_confirmation: true, schedule: { kind: "once", at_ms: Date.parse(createdAt) + 86_400_000 },
    target: { kind: "new_chat" }, next_run_at_ms: null, use_memory: true, update_memory: false,
  } as const;
  const child: ChatThread = { id: "inventory-research", title: "Inventory trends", loupist_id: "desk",
    updated_at: createdAt, use_memory: true, update_memory: false, messages: [] };
  const original: ChatMessage = { id: "proposal", role: "assistant", status: "complete", content: "Proposed a check.",
    created_at: createdAt, schedule_receipts: [receipt] };
  const handoff: ChatMessage = { ...original, id: "research-link", content: "Opened the research.",
    research_session_id: child.id, schedule_receipts: [{ ...receipt, action: "viewed" }] };

  const { open } = renderWithOpen(<ChatConversation home loupistId="desk" loupistName="Desk" chatId="home"
    messages={[original, handoff]} messageKeys={[original.id, handoff.id]} threads={[child]}
    onSuggestion={vi.fn()} onReadAttachment={vi.fn()} />);
  expect(screen.getByText(receipt.title).closest("[data-message-id]")).toHaveAttribute("data-message-id", original.id);
  const link = screen.getByRole("button", { name: child.title });
  expect(link.closest("[data-message-id]")).toHaveAttribute("data-message-id", handoff.id);
  fireEvent.click(link);
  expect(destinations(open)).toEqual([{ kind: "chat", threadId: child.id }]);
});

it("renders a host-composed Memory answer and its retained outputs alongside an offer", () => {
  const created_at = "2026-12-02T08:00:00Z";
  const offer = { id: "follow-up", preset: "filings-and-results", assetId: "solsup", assetName: "Solsup Foods",
    reason: "Upcoming filings", createdAtMs: Date.parse(created_at), expiresAtMs: Date.parse(created_at) + 60_000 } as const;
  const fallback: ChatMessage = {
    id: "memory-answer", role: "assistant", status: "complete", content: "Saved the comparison to Memory.", created_at,
    host_composed: true, offers: [offer], artifact_refs: [
      { artifact_id: "margin-report", title: "Margin report", kind: "markdown", revision: 1, digest: "a".repeat(64) },
    ],
  };
  const standalone: ChatMessage = {
    id: `bot-card-${"a".repeat(32)}`, role: "assistant", status: "complete", content: "Upcoming earnings", created_at,
    host_composed: true, offers: [{ ...offer, id: "scheduled-offer", reason: "Upcoming earnings" }],
  };
  const { open } = renderWithOpen(<ChatConversation home loupistId="desk" loupistName="Desk" chatId="home"
    messages={[fallback, standalone]} messageKeys={[fallback.id, standalone.id]} onSuggestion={vi.fn()} onReadAttachment={vi.fn()} />);
  const prose = screen.getByText(fallback.content);
  const output = screen.getByRole("button", { name: "Open document Margin report" });
  const attachedOffer = screen.getByText(offer.reason);
  expect(prose.compareDocumentPosition(output) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(output.compareDocumentPosition(attachedOffer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(output);
  expect(destinations(open)).toContainEqual({ kind: "artifact", artifact: fallback.artifact_refs![0], threadId: "home", pinned: true });
  expect(screen.getAllByText(standalone.content)).toHaveLength(1);
  expect(screen.getByText(standalone.content).closest("[data-turn-message]")).toBeNull();
});

it.each([
  ["en", "The AI service couldn't complete this run.", "The AI service received too many requests.", "This run couldn't finish.", "Next run", "Run now"],
  ["ko", "AI 서비스가 이번 실행을 완료하지 못했습니다.", "AI 서비스에 너무 많은 요청이 전달되었습니다.", "이번 실행을 끝내지 못했습니다.", "다음 실행", "지금 실행"],
])("shows each scheduled card's own recorded failure and the next scheduled time in %s", async (language, providerError, rateLimited, generic, nextLabel, runNowLabel) => {
  await i18n.changeLanguage(language);
  try {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const loupistId = "loupist-quality";
    const taskId = "inventory-task";
    const threadId = "continuing-run-chat";
    const title = "Inventory check";
    const nextAt = Date.parse("2026-12-07T00:00:00Z");
    const rawError = "401 unauthorized sk-fixture-private";
    const schedule = { kind: "weekly", days: [1], hour: 9, minute: 0, timezone: "Asia/Seoul" } as const;
    const finishedAt = (day: number) => Date.UTC(2026, 10, day, 0, 1);
    const task: ScheduledTaskListItem = {
      id: taskId, loupist_id: loupistId, title, kind: "custom", revision: 3, status: "active",
      created_at_ms: 0, updated_at_ms: 0, last_run_at_ms: finishedAt(24), last_error: rawError,
      session_thread_id: null, next_run_at_ms: nextAt, awaiting_confirmation: false, prompt: "Check inventory.",
      schedule: { ...schedule, days: [...schedule.days] }, target: { kind: "existing_chat", thread_id: threadId },
      model_profile_id: "", thinking_level: "", run_options: {}, use_memory: true, update_memory: false,
      latest_run: scheduledRunFixture({ task_id: taskId, run_id: "newer", status: "failed", error: rawError }),
    };
    bridge.installScheduledTask(task, [task.latest_run!]);
    const retry = vi.spyOn(bridge, "scheduledTaskRunNow").mockResolvedValue(task.latest_run!);
    const select = vi.spyOn(bridge, "loupistSelect");
    const history = vi.spyOn(bridge, "scheduledTaskRuns");
    const card = (run: string, day: number, source = threadId, id = taskId): ChatMessage => ({
      id: `card-${run}`, role: "assistant", status: "complete", content: rawError, host_composed: true,
      created_at: new Date(finishedAt(day)).toISOString(),
      delivery: {
        run_id: run, task_id: id, task_title: title, task_kind: "custom", status: "failed",
        schedule: task.schedule, run_thread_id: source, finished_at_ms: finishedAt(day),
      },
    });
    const turn = (run: string, day: number, failure_kind?: ChatMessage["failure_kind"], id = taskId): ChatMessage[] => [{
      id: `question-${run}`, role: "user", status: "complete", content: "Check inventory.",
      created_at: new Date(finishedAt(day) - 2000).toISOString(),
      scheduled: { run_id: run, task_id: id, task_title: title, task_kind: "custom" },
    }, {
      id: `answer-${run}`, role: "assistant", status: "error", content: rawError, failure_kind,
      created_at: new Date(finishedAt(day) - 1000).toISOString(),
    }];
    const threads: ChatThread[] = [{
      id: threadId, loupist_id: loupistId, title, home: false, updated_at: new Date(finishedAt(25)).toISOString(),
      use_memory: true, update_memory: false,
      messages: [
        ...turn("older", 23, "provider_error"),
        ...turn("newer", 24, "rate_limited"),
        ...turn("legacy", 25, "other"),
        ...turn("wrong-task", 25, "provider_error", "other-task"),
        ...turn("later-answer", 26, "provider_error"),
      ],
    }];
    const messages = [
      card("older", 23), card("newer", 24), card("legacy", 25), card("removed", 25, "removed-thread"),
      card("wrong-task", 25), card("later-answer", 25), card("deleted-task", 25, "removed-thread", "deleted-task"),
    ];
    const conversation = (threads: ChatThread[]) => (
      <ChatExecutionProvider value={{ bridge, loupistId, threadId: "bot", surface: "bot", theme: "light", active: true }}>
        <ChatConversation loupistId={loupistId} loupistName="Research" bridge={bridge} home threads={threads}
          messages={messages} messageKeys={messages.map(message => message.id)} onSuggestion={vi.fn()} onReadAttachment={vi.fn()} />
      </ChatExecutionProvider>
    );
    const { rerender, open } = renderWithOpen(conversation(threads));
    const post = (run: string) => within(document.querySelector<HTMLElement>(`[data-delivery-run="${run}"]`)!);
    expect(post("older").getByText(providerError)).toBeVisible();
    expect(post("newer").getByText(rateLimited)).toBeVisible();
    for (const run of ["legacy", "removed", "wrong-task", "later-answer", "deleted-task"]) {
      expect(post(run).getByText(generic)).toBeVisible();
    }
    expect(await post("older").findByText(`${nextLabel} ${formatDateTime(nextAt)}`)).toBeVisible();
    expect(post("newer").getByText(`${nextLabel} ${formatDateTime(nextAt)}`)).toBeVisible();
    expect(post("deleted-task").queryByText(new RegExp(nextLabel))).toBeNull();
    expect(screen.queryByText(rawError)).toBeNull();

    expect(history).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    await userEvent.setup().click(post("older").getByRole("button", { name: runNowLabel }));
    expect(retry).toHaveBeenCalledExactlyOnceWith({ loupist_id: loupistId, task_id: taskId });

    retry.mockClear().mockRejectedValueOnce({ code: "conflict", detail: { action: "ask_first", hold: { reason: "allowance" } } });
    await userEvent.click(post("newer").getByRole("button", { name: runNowLabel }));
    expect(await post("newer").findByRole("alert")).toHaveTextContent(language === "ko" ? "내일 허용량을 기다리는 중입니다" : "Waiting for tomorrow's allowance");
    expect(retry).toHaveBeenCalledExactlyOnceWith({ loupist_id: loupistId, task_id: taskId });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(post("older").getByText(providerError)).toBeVisible();
    expect(post("newer").getByText(rateLimited)).toBeVisible();
    expect(post("newer").getByText(`${nextLabel} ${formatDateTime(nextAt)}`)).toBeVisible();

    rerender(conversation(threads.map(thread => ({ ...thread, loupist_id: "other-loupist" }))));
    expect(post("older").getByText(generic)).toBeVisible();
    expect(post("newer").getByText(generic)).toBeVisible();
    expect(open).not.toHaveBeenCalled();
  } finally {
    await i18n.changeLanguage("en");
  }
});

it("updates the live reply without rendering saved answers again, and can edit any sent message (X18)", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const message = (id: string, role: ChatMessage["role"], content: string): ChatMessage => ({
    id, role, content, status: "complete", created_at: "2026-10-24T00:00:00Z",
  });
  const chat = new Chat<LoupistUIMessage>({
    transport: new TauriChatTransport(bridge),
    messages: [
      message("user-1", "user", "Previous question"),
      message("answer-1", "assistant", "Saved answer"),
      message("user-2", "user", "Current question"),
      { ...message("answer-2", "assistant", "Working"), status: "streaming" as const },
    ].map(toLoupistUIMessage),
  });
  const props = {
    loupistId: "loupist-a", loupistName: "Loupist", onSuggestion: vi.fn(), onEditUser: vi.fn(),
    onOpenMemory: vi.fn(), onOpenMemoryPage: vi.fn(), onOpenArtifact: vi.fn(),
    onOpenLink: vi.fn(), onReadAttachment: vi.fn(),
  };
  const setThreads = vi.fn();
  function Conversation() {
    const { messages, messageKeys } = useLoupistChat({ bridge, chat, loupistId: props.loupistId, activeThread: undefined, setThreads });
    return <ChatConversation {...props} messages={messages} messageKeys={messageKeys} />;
  }
  render(<Conversation />);
  expect(screen.getByText("Saved answer")).toBeVisible();
  const mentions = vi.spyOn(composerMentions, "knownComposerMentions");
  vi.mocked(SafeMessageResponse).mockClear();

  for (const text of ["Working with sources", "Finished answer"]) {
    act(() => {
      chat.messages = chat.messages.map((item) => item.id === "answer-2"
        ? toLoupistUIMessage({ ...message("answer-2", "assistant", text), status: text === "Finished answer" ? "complete" : "streaming" }) : item);
    });
    await waitFor(() => expect(screen.getByText(text)).toBeVisible());
  }
  expect(vi.mocked(SafeMessageResponse).mock.calls.filter(([props]) => props.text === "Saved answer")).toHaveLength(0);
  expect(mentions).not.toHaveBeenCalled();
  const edits = screen.getAllByRole("button", { name: "Edit message" });
  expect(edits).toHaveLength(2);
  await userEvent.setup().click(edits[1]!);
  expect(props.onEditUser).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: "Current question" }), 2);

  act(() => {
    chat.messages = chat.messages.map((item) => item.id === "answer-1"
      ? toLoupistUIMessage(message("answer-1", "assistant", "Refreshed saved answer")) : item);
  });
  await waitFor(() => expect(screen.getByText("Refreshed saved answer")).toBeVisible());
  expect(screen.queryByText("Saved answer")).not.toBeInTheDocument();
});

describe("New since you left (X5)", () => {
  const message = (id: string, role: ChatMessage["role"], at: string): ChatMessage => ({ id, role, content: id, status: "complete", created_at: at });
  const props = {
    loupistId: "loupist-a", chatId: "chat-away", loupistName: "Loupist", onSuggestion: vi.fn(),
    onOpenMemory: vi.fn(), onOpenMemoryPage: vi.fn(), onOpenArtifact: vi.fn(), onOpenLink: vi.fn(), onReadAttachment: vi.fn(),
  };
  const first = [message("q1", "user", "2026-10-28T08:59:00Z"), message("a1", "assistant", "2026-10-28T09:00:00Z")];
  const later = [...first, message("q2", "user", "2026-10-28T09:01:50Z"), message("a2", "assistant", "2026-10-28T09:05:00Z")];
  const divider = () => screen.queryByRole("separator", { name: "New since you left" });
  const setVisibility = (state: DocumentVisibilityState) => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  };
  beforeEach(() => {
    window.localStorage.clear();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-10-28T09:01:00Z"));
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("does not mark an answer that finished while the window was visible but unfocused", () => {
    const view = render(<ChatConversation {...props} messages={first} messageKeys={first.map((item) => item.id)} />);
    // The user switches to another app; the window stays visible with the chat on screen.
    vi.setSystemTime(Date.parse("2026-10-28T09:02:00Z"));
    act(() => { window.dispatchEvent(new Event("blur")); });
    expect(document.visibilityState).toBe("visible");
    view.rerender(<ChatConversation {...props} messages={later} messageKeys={later.map((item) => item.id)} />);
    vi.setSystemTime(Date.parse("2026-10-28T09:06:00Z"));
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(divider()).toBeNull();
  });

  it("marks an answer that finished while the window was hidden", () => {
    const view = render(<ChatConversation {...props} messages={first} messageKeys={first.map((item) => item.id)} />);
    vi.setSystemTime(Date.parse("2026-10-28T09:02:00Z"));
    setVisibility("hidden");
    view.rerender(<ChatConversation {...props} messages={later} messageKeys={later.map((item) => item.id)} />);
    expect(divider()).toBeNull();
    vi.setSystemTime(Date.parse("2026-10-28T09:06:00Z"));
    setVisibility("visible");
    expect(divider()?.nextElementSibling).toHaveAttribute("data-message-id", "a2");
  });

  it("marks an answer that finished while another conversation was showing", () => {
    const view = render(<ChatConversation {...props} messages={first} messageKeys={first.map((item) => item.id)} />);
    vi.setSystemTime(Date.parse("2026-10-28T09:02:00Z"));
    view.rerender(<ChatConversation {...props} active={false} messages={first} messageKeys={first.map((item) => item.id)} />);
    view.rerender(<ChatConversation {...props} active={false} messages={later} messageKeys={later.map((item) => item.id)} />);
    vi.setSystemTime(Date.parse("2026-10-28T09:06:00Z"));
    view.rerender(<ChatConversation {...props} active messages={later} messageKeys={later.map((item) => item.id)} />);
    expect(divider()?.nextElementSibling).toHaveAttribute("data-message-id", "a2");
  });
});

describe("Bot greeting", () => {
  const post: ChatMessage = { id: "host-1", role: "assistant", content: "Your World now also tracks suppliers.", status: "complete", created_at: "2026-10-24T00:00:00Z" };
  const render_ = (messages: ChatMessage[]) => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const chat = new Chat<LoupistUIMessage>({ transport: new TauriChatTransport(bridge), messages: messages.map(toLoupistUIMessage) });
    function Conversation() {
      const { messages: list, messageKeys } = useLoupistChat({ bridge, chat, loupistId: "loupist-quality", activeThread: undefined, setThreads: vi.fn() });
      return <ChatConversation loupistId="loupist-quality" loupistName="Loupist" bridge={bridge} home messages={list} messageKeys={messageKeys} onSuggestion={vi.fn()} onEditUser={vi.fn()} onReadAttachment={vi.fn()} />;
    }
    return render(<Conversation />);
  };
  const setupBridge = () => {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    let followed: Awaited<ReturnType<MockLoupistBridge["assetsList"]>> = [];
    vi.spyOn(bridge, "assetsList").mockImplementation(async () => followed);
    vi.spyOn(bridge, "principleList").mockResolvedValue([]);
    return { bridge, follow: (next: typeof followed) => { followed = next; } };
  };

  it("does not append a tail greeting beneath a host post, and greets only when empty", async () => {
    const view = render_([post]);
    expect(screen.getByText("Your World now also tracks suppliers.")).toBeVisible();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByRole("region", { name: "Start here" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Loupist greets you" })).toBeNull();
    view.unmount();
    render_([]);
    expect(await screen.findByRole("region", { name: "Start here" })).toBeVisible();
  });

  it("is gone once the user has written, and leaves no setup steps under the conversation", async () => {
    const { bridge } = setupBridge();
    const sent: ChatMessage[] = [{ ...post, id: "user-1", role: "user", content: "Follow a few companies for me." }];
    render(<ChatConversation loupistId="loupist-quality" loupistName="Loupist" bridge={bridge} home messages={sent} messageKeys={["user-1"]} onSuggestion={vi.fn()} onReadAttachment={vi.fn()} />);
    expect(screen.getByText("Follow a few companies for me.")).toBeVisible();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByRole("region", { name: "Loupist greets you" })).toBeNull();
    expect(document.querySelector("[data-morning-setup], [data-ask]")).toBeNull();
  });

  it("offers first moves to a new user, fills the composer, and drops Follow once an asset is followed elsewhere", async () => {
    const { bridge, follow } = setupBridge();
    const onSuggestion = vi.fn();
    const props = { loupistId: "loupist-quality", loupistName: "Loupist", bridge, home: true, messages: [], messageKeys: [], onSuggestion, onOpenFollowing: vi.fn(), onReadAttachment: vi.fn() };
    const view = render(<ChatConversation {...props} />);
    const greeting = await screen.findByRole("region", { name: "Loupist greets you" });
    await waitFor(() => expect(greeting).toHaveAttribute("aria-busy", "false"));
    expect(greeting.querySelector('[data-ask="follow"]')).toHaveTextContent("Add assets to follow");
    // Following carries no ownership, so no first move imports holdings.
    expect(greeting.querySelector('[data-ask="holdings"]')).toBeNull();
    expect(greeting).not.toHaveTextContent(/holdings/i);
    expect(screen.getByRole("region", { name: "Start here" })).toBeVisible();
    // The greeting names the date; the page header already names the Loupist.
    expect(greeting.querySelector(".bot-greeting-top small")).not.toHaveTextContent("Loupist");
    // The card is named as a topic; the composer gets the user's own request.
    await userEvent.click(greeting.querySelector<HTMLButtonElement>('[data-ask="markets"]')!);
    expect(onSuggestion).toHaveBeenCalledWith("What matters in markets this week? List the dates and figures to watch.");
    // The user follows Apple on Following, then comes back to Bot.
    view.rerender(<ChatConversation {...props} active={false} />);
    follow([followedRow(mockAssetId("Apple"), "Apple")]);
    view.rerender(<ChatConversation {...props} active />);
    await waitFor(() => expect(document.querySelector('[data-ask="status"]')).toHaveTextContent("Where Apple stands"));
    expect(document.querySelector('[data-ask="follow"]')).toBeNull();
    expect(screen.getByRole("region", { name: "Suggested questions" })).toBeVisible();
    await userEvent.click(document.querySelector<HTMLButtonElement>('[data-ask="status"]')!);
    expect(onSuggestion).toHaveBeenLastCalledWith("Where does Apple stand? Give me the price, results and news in brief.");
  });

  it("shows each followed asset's stored price as its replay stated it, with its date and provider, and no move it was not given", async () => {
    const { bridge, follow } = setupBridge();
    const nvidia = mockAssetId("NVIDIA"), apple = mockAssetId("Apple"), harbor = mockAssetId("Harbor Fund");
    follow([followedRow(nvidia, "NVIDIA"), followedRow(apple, "Apple"), followedRow(harbor, "Harbor Fund")]);
    vi.spyOn(bridge, "watchlistQuotes").mockResolvedValue([
      { assetId: nvidia, price: { value: 162.85, date: "2026-11-13", currency: "USD", currencySource: "result", provider: "yfinance", sourceUrl: null, dataset: { dataset_id: "a", revision: 1, digest: "test" } } },
      // A time as the provider stated it, and no currency: the price prints without one and says so.
      { assetId: apple, price: { value: 268.47, date: "2026-11-14T14:30:00Z", currency: null, currencySource: "none", provider: "fmp", sourceUrl: null, dataset: { dataset_id: "b", revision: 1, digest: "test" } } },
    ]);
    render(<ChatConversation loupistId="loupist-quality" loupistName="Loupist" bridge={bridge} home messages={[]} messageKeys={[]} onSuggestion={vi.fn()} onReadAttachment={vi.fn()} />);
    const greeting = await screen.findByRole("region", { name: "Loupist greets you" });
    await waitFor(() => expect(greeting.querySelectorAll(".bot-tile")).toHaveLength(2));
    const tiles = [...greeting.querySelectorAll(".bot-tile")];
    expect(tiles[0]).toHaveTextContent("NVIDIA");
    expect(tiles[0]!.querySelector(".bot-tile-foot")).toHaveTextContent("As of Nov 13 · Yahoo Finance");
    expect(tiles[1]!.querySelector(".bot-tile-foot")).toHaveTextContent(/^As of Nov 14 \d{1,2}:\d{2} [AP]M · Financial Modeling Prep$/u);
    expect(tiles[1]!.querySelector(".bot-tile-price")).not.toHaveTextContent("$");
    expect(tiles[1]!.querySelector("[data-price-currency=unknown]")).toHaveTextContent("Currency unknown");
    // No close or session wording, no change it was not given, and no news bubble built from prices.
    expect(greeting).not.toHaveTextContent(/close|fell|rose|%/iu);
    expect(greeting.querySelector(".bot-bubble")).toBeNull();
    expect(screen.getByRole("region", { name: "Following" })).toBeVisible();
  });

  it("reads the list and its prices again when the host says assets changed", async () => {
    const { bridge, follow } = setupBridge();
    const nvidia = mockAssetId("NVIDIA");
    follow([followedRow(nvidia, "NVIDIA")]);
    const quotes = vi.spyOn(bridge, "watchlistQuotes").mockResolvedValue([]);
    render(<ChatConversation loupistId="loupist-quality" loupistName="Loupist" bridge={bridge} home messages={[]} messageKeys={[]} onSuggestion={vi.fn()} onReadAttachment={vi.fn()} />);
    const greeting = await screen.findByRole("region", { name: "Loupist greets you" });
    await waitFor(() => expect(greeting).toHaveAttribute("aria-busy", "false"));
    expect(greeting.querySelectorAll(".bot-tile")).toHaveLength(0);
    quotes.mockResolvedValue([{ assetId: nvidia, price: { value: 162.85, date: "2026-11-13", currency: "USD", currencySource: "result", provider: "yfinance", sourceUrl: null, dataset: { dataset_id: "a", revision: 1, digest: "test" } } }]);
    act(() => bridge.assets.changed());
    await waitFor(() => expect(greeting.querySelectorAll(".bot-tile")).toHaveLength(1));
  });

  it("joins each follow to its own stored price by assetId", async () => {
    const { bridge, follow } = setupBridge();
    const first = `ast_${"1".repeat(16)}`, second = `ast_${"2".repeat(16)}`;
    follow([followedRow(first, "Hanul Precision"), followedRow(second, "Hanul Works")]);
    // The prices arrive in the other order.
    const price = (value: number) => ({ value, date: "2026-11-13", currency: "USD", currencySource: "result" as const, provider: "krx", sourceUrl: null, dataset: { dataset_id: "x", revision: 1, digest: "test" } });
    vi.spyOn(bridge, "watchlistQuotes").mockResolvedValue([{ assetId: second, price: price(222.25) }, { assetId: first, price: price(111.5) }]);
    render(<ChatConversation loupistId="loupist-quality" loupistName="Loupist" bridge={bridge} home messages={[]} messageKeys={[]} onSuggestion={vi.fn()} onReadAttachment={vi.fn()} />);
    const greeting = await screen.findByRole("region", { name: "Loupist greets you" });
    await waitFor(() => expect(greeting.querySelectorAll(".bot-tile")).toHaveLength(2));
    expect([...greeting.querySelectorAll(".bot-tile")].map((tile) => [tile.querySelector(".bot-tile-name")?.textContent, tile.querySelector(".bot-tile-price")?.textContent]))
      .toEqual([["Hanul Precision", expect.stringContaining("111.50")], ["Hanul Works", expect.stringContaining("222.25")]]);
  });
});

describe("Bot thread", () => {
  const evidence = { id: `ev_${"c".repeat(32)}`, title: "NVIDIA daily closes", kind: "original", url: "https://example.com/nvda", provider: "yfinance", tool_name: "equity_price_historical",
    retrieved_at: "2026-11-13T00:00:00Z", published_at: "2026-11-13", excerpt: "Close 162.85", excerpt_truncated: false, content_sha256: "c".repeat(64), warnings: [] } as NonNullable<ChatMessage["evidence_refs"]>[number];
  const step = (status: "running" | "succeeded" | "failed") => ({ id: "step-1", kind: "tool" as const, toolName: "mcp__openbb__equity_price_historical", category: "finance" as const, operation: "read" as const,
    action: "Read price history", target: "NVDA", status, href: null, startedAtMs: Date.parse("2026-11-13T00:00:01Z"), finishedAtMs: status === "running" ? null : Date.parse("2026-11-13T00:00:03Z"), resultIds: [evidence.id] });
  const question: ChatMessage = { id: "q-1", role: "user", content: "Where NVIDIA stands", status: "complete", created_at: "2026-11-13T00:00:00Z" };
  const answer = (extra: Partial<ChatMessage>): ChatMessage => ({ id: "a-1", role: "assistant", content: "", status: "complete", created_at: "2026-11-13T00:00:00Z", ...extra });
  const show = (messages: ChatMessage[], home = true) => render(<ChatConversation loupistId="loupist-quality" loupistName="Lumi" home={home} messages={messages}
    messageKeys={messages.map((message) => message.id)} onSuggestion={vi.fn()} onReadAttachment={vi.fn()} run={{ running: messages.at(-1)?.status === "streaming" }} />);
  const opened = () => {
    const events: CustomEvent[] = [];
    const listen = (event: Event) => events.push(event as CustomEvent);
    window.addEventListener("loupist:open-activity", listen);
    return { events, stop: () => window.removeEventListener("loupist:open-activity", listen) };
  };
  afterEach(() => vi.restoreAllMocks());

  it("works as one quiet line by the face that opens the activity, with no steps, chips or notes in the thread", async () => {
    const listener = opened();
    show([question, answer({ status: "streaming", progress: { startedAtMs: Date.parse("2026-11-13T00:00:00Z"), finishedAtMs: null, items: [
      { id: "note-1", kind: "commentary", text: "I will check the price first." }, step("running"),
    ] } })]);
    const line = screen.getByTestId("turn-live");
    expect(line.tagName).toBe("BUTTON");
    expect(line).toHaveTextContent("NVDA");
    // The clock ticks on screen but stays out of the name, which holds still while focused.
    const clock = line.querySelector(".bot-working-clock")!;
    expect(clock).toHaveTextContent(/\d/);
    expect(line).toHaveAccessibleName(/NVDA\. Open activity$/);
    expect(line.getAttribute("aria-label")).not.toContain(clock.textContent!);
    expect(document.querySelector('[data-testid="chat-progress"], .turn-ledger-chips')).toBeNull();
    expect(screen.queryByText("I will check the price first.")).toBeNull();
    expect(screen.getByRole("button", { name: "Chat details" }).querySelector('[data-busy="true"]')).not.toBeNull();
    await userEvent.click(line);
    expect(listener.events.at(-1)?.detail).toEqual({ messageId: "a-1" });
    listener.stop();
  });

  it("settles into the figures checked and sources, which open the sheet at the sources; a failed step never shows", async () => {
    const listener = opened();
    show([question, answer({ content: `NVIDIA closed at [$162.85](#evidence-${evidence.id}).`, evidence_refs: [evidence],
      number_checks: [{ link_index: 0, text: "$162.85", evidence_id: evidence.id, kind: "passage", status: "matched" }],
      progress: { startedAtMs: 0, finishedAtMs: 1, items: [step("succeeded"), { ...step("failed"), id: "step-2", resultIds: [] }] } })]);
    const trace = await screen.findByRole("group", { name: "Sources and checked figures for this answer" });
    expect(trace).toHaveTextContent("1 figure checked · 1 source");
    expect(document.querySelector(".chat-receipt, [data-testid='chat-progress']")).toBeNull();
    expect(screen.queryByText(/failed/i)).toBeNull();
    await userEvent.click(trace.querySelector("button")!);
    expect(listener.events.at(-1)?.detail).toEqual({ messageId: "a-1", tab: "sources" });
    listener.stop();
  });

  it("keeps a research session's step ledger and document layout", () => {
    show([question, answer({ content: "NVIDIA closed lower.", progress: { startedAtMs: 0, finishedAtMs: 1, items: [step("succeeded")] } })], false);
    expect(screen.getByTestId("chat-progress")).toBeVisible();
    expect(document.querySelector("[data-bot-message], [data-surface='bot']")).toBeNull();
  });
});

it("ends the thread with a selectable point, so a drag below the last message stops there and not in the composer", () => {
  const message = (id: string, role: ChatMessage["role"]): ChatMessage => ({ id, role, content: id, status: "complete", created_at: "2026-10-28T09:00:00Z" });
  const messages = [message("q1", "user"), message("a1", "assistant")];
  render(<>
    <ChatConversation loupistId="loupist-a" loupistName="Loupist" onSuggestion={vi.fn()} onReadAttachment={vi.fn()} messages={messages} messageKeys={messages.map((item) => item.id)} />
    <textarea data-chat-composer="" aria-label="Message" />
  </>);
  const end = document.querySelector(".thread-selection-end")!;
  expect(end).toHaveAttribute("aria-hidden", "true");
  expect(end).toBeEmptyDOMElement();
  expect(screen.getByRole("log")).toContainElement(end as HTMLElement);
  // After every message in document order, and before the composer.
  const answer = document.querySelector('[data-message-id="a1"]')!;
  expect(answer.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(end.compareDocumentPosition(screen.getByRole("textbox", { name: "Message" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(end.nextElementSibling).toBeNull();
});

describe("Bot queued trailing bubbles", () => {
  afterEach(async () => { await i18n.changeLanguage("en"); });

  const queuedItem = (id: string, text: string): ChatSubmission => ({
    id,
    text,
    createdAt: "2026-11-13T00:01:00Z",
    privateChat: false,
    modelProfileId: "model-1",
    thinkingLevel: "medium",
    runOptions: {},
    files: [],
    pins: [],
  });

  it("supports inline edit (Esc cancels without propagating), remove, and resume when held", async () => {
    const user = userEvent.setup();
    const onEdit = vi.fn();
    const onRemove = vi.fn();
    const onSendNow = vi.fn();
    const parentEsc = vi.fn();
    const messages: ChatMessage[] = [
      { id: "u-1", role: "user", content: "First ask", status: "complete", created_at: "2026-11-13T00:00:00Z" },
      { id: "a-1", role: "assistant", content: "", status: "aborted", created_at: "2026-11-13T00:00:05Z" },
    ];
    render(
      <div onKeyDown={(event) => { if (event.key === "Escape") parentEsc(); }}>
        <ChatConversation
          home
          loupistId="loupist-a"
          loupistName="Loupist"
          onSuggestion={vi.fn()}
          onReadAttachment={vi.fn()}
          messages={messages}
          messageKeys={messages.map((item) => item.id)}
          botQueue={{
            items: [queuedItem("q-1", "Second ask"), queuedItem("q-2", "Third ask")],
            models: [{ id: "model-1", provider: "test", model: "model", name: "Model", input: ["text"], reasoning: true, context_window: 10000, max_tokens: 1000, thinking_levels: ["medium"], thinking_level_map: {}, run_controls: [], credential_source: "saved" }],
            holdReason: REPLY_STOPPED,
            offline: false,
            canSendNow: true,
            onEdit,
            onRemove,
            onSendNow,
          }}
        />
      </div>,
    );

    const queuedSections = [...document.querySelectorAll<HTMLElement>("section.turn[data-bot-queued]")];
    expect(queuedSections).toHaveLength(2);
    // Resume appears only on the first held bubble.
    const first = within(queuedSections[0]!);
    const second = within(queuedSections[1]!);
    expect(first.getByText("Paused · reply stopped")).toBeVisible();
    expect(first.getByRole("button", { name: "Send now" })).toBeEnabled();
    expect(second.queryByRole("button", { name: "Send now" })).toBeNull();

    await user.click(first.getByRole("button", { name: "Send now" }));
    expect(onSendNow).toHaveBeenCalledExactlyOnceWith("q-1");

    // Inline edit: Escape cancels without bubbling to parent.
    await user.click(first.getByRole("button", { name: "Edit queued message" }));
    const editor = first.getByRole("textbox", { name: "Queued message text" });
    await user.type(editor, " draft{Escape}");
    expect(parentEsc).not.toHaveBeenCalled();
    expect(onEdit).not.toHaveBeenCalled();

    // Inline edit: Enter commits updated text.
    await user.click(first.getByRole("button", { name: "Edit queued message" }));
    const editor2 = first.getByRole("textbox", { name: "Queued message text" });
    await user.clear(editor2);
    await user.type(editor2, "Updated second ask{Enter}");
    expect(onEdit).toHaveBeenCalledExactlyOnceWith("q-1", "Updated second ask");

    await user.click(second.getByRole("button", { name: "Remove queued message" }));
    expect(onRemove).toHaveBeenCalledExactlyOnceWith("q-2");
  });

  it("renders Korean localized status and actions for queued Bot bubbles", async () => {
    await i18n.changeLanguage("ko");
    const messages: ChatMessage[] = [
      { id: "u-1", role: "user", content: "첫 질문", status: "complete", created_at: "2026-11-13T00:00:00Z" },
      {
        id: "a-1", role: "assistant", content: "", status: "streaming", created_at: "2026-11-13T00:00:05Z",
        progress: {
          startedAtMs: 1, finishedAtMs: null, items: [],
          questions: [{ requestId: "q1", question: "어느 분기인가요?", options: [{ label: "1분기" }], requestedAtMs: 1, state: "waiting" }],
        },
      },
    ];
    const bridge = new MockLoupistBridge({delay_ms: 0});
    bridge.attentionItems = [requestRow("loupist-a", "home", "a-1", messages[1]!.progress!.questions![0]!)];
    render(
      <ChatConversation
        home bridge={bridge} chatId="home"
        run={{ running: true, stopping: false }}
        loupistId="loupist-a"
        loupistName="Loupist"
        onSuggestion={vi.fn()}
        onReadAttachment={vi.fn()}
        messages={messages}
        messageKeys={messages.map((item) => item.id)}
        botQueue={{
          items: [queuedItem("q-ko", "다음 질문")],
          models: [],
          offline: false,
          canSendNow: false,
          onEdit: vi.fn(),
          onRemove: vi.fn(),
          onSendNow: vi.fn(),
        }}
      />,
    );
    const queued = document.querySelector<HTMLElement>("section.turn[data-bot-queued]")!;
    expect(await within(queued).findByText("위 질문의 답변을 기다리는 중")).toBeVisible();
    expect(within(queued).getByRole("button", { name: "대기 중인 메시지 편집" })).toBeVisible();
    expect(within(queued).getByRole("button", { name: "대기 중인 메시지 제거" })).toBeVisible();
  });

  it("suppresses data-entering when a queued Bot bubble settles into its admitted user turn", () => {
    const initialMessages: ChatMessage[] = [
      { id: "u-1", role: "user", content: "First ask", status: "complete", created_at: "2026-11-13T00:00:00Z" },
      { id: "a-1", role: "assistant", content: "Working", status: "streaming", created_at: "2026-11-13T00:00:01Z" },
    ];
    const q2 = queuedItem("q-settle", "Queued follow-up");
    const q2Key = botQueuedTurnKey(q2.id);

    const view = render(
      <ChatConversation
        home
        run={{ running: true, stopping: false }}
        loupistId="loupist-a"
        loupistName="Loupist"
        onSuggestion={vi.fn()}
        onReadAttachment={vi.fn()}
        messages={initialMessages}
        messageKeys={initialMessages.map((item) => item.id)}
        botQueue={{
          items: [q2],
          models: [],
          offline: false,
          canSendNow: false,
          onEdit: vi.fn(),
          onRemove: vi.fn(),
          onSendNow: vi.fn(),
        }}
      />,
    );

    const queuedSection = document.querySelector<HTMLElement>("section.turn[data-bot-queued]")!;
    expect(queuedSection).toBeTruthy();

    // Admit q2 under the same client key alongside a brand-new unqueued user message q3.
    const settledMessages: ChatMessage[] = [
      initialMessages[0]!,
      { ...initialMessages[1]!, status: "complete", content: "Done." },
      { id: "u-2", role: "user", content: q2.text, status: "complete", created_at: "2026-11-13T00:01:00Z" },
      { id: "a-2", role: "assistant", content: "Follow-up answer.", status: "complete", created_at: "2026-11-13T00:01:02Z" },
      { id: "u-3", role: "user", content: "Fresh unqueued ask", status: "complete", created_at: "2026-11-13T00:02:00Z" },
    ];
    view.rerender(
      <ChatConversation
        home
        run={{ running: false, stopping: false }}
        loupistId="loupist-a"
        loupistName="Loupist"
        onSuggestion={vi.fn()}
        onReadAttachment={vi.fn()}
        messages={settledMessages}
        messageKeys={["u-1", "a-1", q2Key, "a-2", "user-fresh-3"]}
        botQueue={{
          items: [],
          models: [],
          offline: false,
          canSendNow: true,
          onEdit: vi.fn(),
          onRemove: vi.fn(),
          onSendNow: vi.fn(),
        }}
      />,
    );

    expect(document.querySelector("section.turn[data-bot-queued]")).toBeNull();
    const settledTurns = [...document.querySelectorAll<HTMLElement>("section.turn")];
    expect(settledTurns[1]).toBe(queuedSection);
    // Settled queued bubble must NOT replay data-entering; fresh unqueued user bubble still gets data-entering.
    const admittedQueuedArticle = settledTurns[1]!.querySelector<HTMLElement>(".message.user")!;
    expect(admittedQueuedArticle).not.toHaveAttribute("data-entering");
    const freshUserArticle = settledTurns[2]!.querySelector<HTMLElement>(".message.user")!;
    expect(freshUserArticle).toHaveAttribute("data-entering", "true");
  });

  it("does not treat queued-item hydration or removal as a send scroll, and scrolls on explicit sendScrollToken (P2-3)", () => {
    const messages: ChatMessage[] = [
      { id: "u-1", role: "user", content: "First question", status: "complete", created_at: "2026-11-13T00:00:00Z" },
      { id: "a-1", role: "assistant", content: "First answer.", status: "complete", created_at: "2026-11-13T00:00:02Z" },
    ];
    const q1: BotQueuedItem = {
      id: "hydrated-uuid-1",
      text: "Hydrated queued question",
      createdAt: "2026-11-13T00:00:05Z",
      privateChat: false,
      modelProfileId: "",
      thinkingLevel: "",
      runOptions: {},
      files: [],
      pins: [],
      inboxState: "queued",
    };
    const renderBot = (queued: BotQueuedItem[], sendScrollToken: number) => (
      <ChatConversation
        home
        chatId="home-loupist-a"
        run={{ running: false, stopping: false }}
        loupistId="loupist-a"
        loupistName="Loupist"
        onSuggestion={vi.fn()}
        onReadAttachment={vi.fn()}
        messages={messages}
        messageKeys={["u-1", "a-1"]}
        sendScrollToken={sendScrollToken}
        botQueue={{
          items: queued,
          models: [],
          offline: false,
          canSendNow: true,
          onEdit: vi.fn(),
          onRemove: vi.fn(),
          onSendNow: vi.fn(),
        }}
      />
    );
    const view = render(renderBot([], 0));
    const log = screen.getByRole("log");
    let scrollTop = 1600;
    Object.defineProperties(log, {
      scrollHeight: { configurable: true, get: () => 2000 },
      clientHeight: { configurable: true, get: () => 400 },
      scrollTop: { configurable: true, get: () => scrollTop, set: (v: number) => { scrollTop = Math.max(0, Math.min(1600, v)); } },
    });
    // Simulate a reader who scrolled up to read older messages (releasing pinned-to-end).
    fireEvent.wheel(log, { deltaY: -800 });
    scrollTop = 200;
    fireEvent.scroll(log);

    // Hydrating a queued item must NOT yank scrollTop to the bottom.
    view.rerender(renderBot([q1], 0));
    expect(scrollTop).toBe(200);

    // Removing that queued item must NOT yank scrollTop to the bottom.
    view.rerender(renderBot([], 0));
    expect(scrollTop).toBe(200);

    // Explicit local send token increment scrolls to bottom.
    view.rerender(renderBot([q1], 1));
    expect(scrollTop).toBe(1600);
  });
});

function recentDeliveries(now: number): ChatMessage[] {
  return [1, 2, 3].map(number => ({
    id: `delivery-${number}`, role: "assistant", status: "complete", host_composed: true, content: "No material changes.",
    created_at: new Date(now - number * 60_000).toISOString(),
    delivery: { run_id: `run-${number}`, task_id: `task-${number}`, task_title: "Review", task_kind: "custom", run_thread_id: null,
      status: "succeeded", schedule: { kind: "once", at_ms: now - number * 60_000 }, finished_at_ms: now - number * 60_000 },
  }));
}

it("keeps the exact ask attached to a scheduled delivery outside the collapsed away results", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const owner = "loupist-quality";
  const now = Date.now();
  recordVisit(owner, now - 10 * 3_600_000, now - 9 * 3_600_000);
  const messages = recentDeliveries(now);
  const ask = { id: "choose-benchmark", question: "Which benchmark?", options: [{ label: "Large caps" }, { label: "Small caps" }],
    recommended: 0, createdAtMs: now - 60_000, expiresAtMs: now + 60_000 };
  messages[0]!.ask = ask;
  bridge.attentionItems = [{ kind: "ask", loupistId: owner, loupistName: "Desk", recordId: ask.id, ask, title: ask.question,
    chatId: "bot", messageId: messages[0]!.id, atMs: ask.createdAtMs }];
  const { container } = renderWithOpen(<ChatConversation loupistId={owner} loupistName="Desk" chatId="bot" home bridge={bridge}
    messages={messages} messageKeys={messages.map(message => message.id)} onSuggestion={vi.fn()} onReadAttachment={vi.fn()} />);
  expect(container.querySelector(".bot-away-block")).not.toHaveAttribute("open");
  expect(container.querySelectorAll(".bot-away-block [data-delivery-run]")).toHaveLength(2);
  const button = await screen.findByRole("button", { name: "Small caps" });
  expect(button.closest("[data-ask]")).toHaveAttribute("data-ask", ask.id);
  expect(button.closest("[data-ask]")).toHaveAttribute("data-attention-key");
  expect(button.closest("details")).toBeNull();
});

describe("Bot delivery read acknowledgments", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
  function openDeliveries() {
    const bridge = new MockLoupistBridge({ delay_ms: 0 });
    const mark = vi.spyOn(bridge, "inboxMarkRead").mockResolvedValue();
    const messages = recentDeliveries(Date.now());
    const view = renderWithOpen(<ChatConversation loupistId="reading" loupistName="Desk" chatId="bot" home bridge={bridge}
      messages={messages} messageKeys={messages.map(m => m.id)} onSuggestion={vi.fn()} onReadAttachment={vi.fn()} />);
    return { mark, view };
  }

  it("leaves unobserved runs unread when viewport intersection is unavailable", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IntersectionObserver", undefined);
    const { mark, view } = openDeliveries();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(mark).not.toHaveBeenCalled();
    view.unmount();
  });

  it("retries a failed visible run, cancels retries when it leaves, and stops observing only after commit", async () => {
    vi.useFakeTimers();
    const observed = new Map<Element, (visible: boolean) => void>();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private readonly callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {}
      observe(target: Element) { observed.set(target, visible => this.callback([{ target, isIntersecting: visible, intersectionRatio: visible ? 1 : 0 }])); }
      unobserve(target: Element) { observed.delete(target); }
      disconnect() {}
    });
    const { mark, view } = openDeliveries();
    mark.mockRejectedValueOnce(new Error("profile offline")).mockRejectedValueOnce(new Error("retry"));
    const card = view.container.querySelector('[data-delivery-run="run-2"]')!;
    const setVisible = observed.get(card)!;
    setVisible(true);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(mark).toHaveBeenCalledTimes(1);
    expect(observed.has(card)).toBe(true);
    setVisible(false);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(mark).toHaveBeenCalledTimes(1);
    setVisible(true);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(mark.mock.calls.map(([request]) => request)).toEqual(Array(3).fill({ loupistId: "reading", runIds: ["run-2"] }));
    expect(observed.has(card)).toBe(false);
    view.unmount();
  });
});

it("keeps the queued steer node through delivery and renders the same Korean split after reopen", async () => {
  const first = "한울정밀 영업이익률 📈";
  const last = "재고일수 비교 🧮";
  const text = first + last;
  const bytes = (value: string) => new TextEncoder().encode(value).length;
  const at = "2026-12-02T00:00:00Z";
  const pending = { clientId: "client", runId: "run", text: "새 라인을 비교해 줘.", createdAt: at };
  const steering = { clientId: pending.clientId, runId: pending.runId, answerId: "answer", answerByteOffset: bytes(first), deliveryState: "delivered" as const };
  const receipt = { message_id: "steer", prompt: pending.text, mode: "steer" as const, created_at: at, steering };
  const question: ChatMessage = { id: "question", role: "user", content: "Compare margins", created_at: at };
  const live: ChatMessage = { id: "stream", role: "assistant", content: first, created_at: at, run_id: pending.runId, status: "streaming" };
  const saved: ChatMessage = { ...live, id: steering.answerId, run_id: undefined, content: text, status: "complete" };
  const savedSteer: ChatMessage = { id: receipt.message_id, role: "user", content: receipt.prompt, created_at: at, steer: true, steering };
  const timeline: ChatThread["timeline"] = [
    { kind: "message", message_id: question.id },
    { kind: "answer", message_id: saved.id, start_byte: 0, end_byte: bytes(first) },
    { kind: "message", message_id: savedSteer.id },
    { kind: "answer", message_id: saved.id, start_byte: bytes(first), end_byte: bytes(text) },
  ];
  const show = (messages: ChatMessage[], messageKeys: string[], options: Partial<React.ComponentProps<typeof ChatConversation>> = {}) =>
    <ChatConversation messages={messages} messageKeys={messageKeys} loupistId="loupist" loupistName="Lumi"
      onSuggestion={vi.fn()} onEditUser={vi.fn()} onReadAttachment={vi.fn()} {...options} />;
  const view = render(show([question, live], ["question", "live"], { pendingSteers: [pending], run: { running: true, stopping: false } }));
  const bubble = screen.getByText(pending.text).closest("article")!;
  expect(bubble).toHaveAttribute("data-steer-state", "queued");
  expect(within(bubble).getByText("Queued · applies next step")).toBeVisible();

  const assertOrder = () => {
    const pre = view.container.querySelector('[data-answer-segment="prefix"]')!;
    const post = view.container.querySelector('[data-answer-segment="final"]')!;
    expect(pre).toHaveTextContent(first);
    expect(pre).not.toHaveTextContent(last);
    expect(post).toHaveTextContent(last);
    expect(post).not.toHaveTextContent(first);
    expect(pre.nextElementSibling).toBe(bubble);
    expect(bubble.nextElementSibling).toBe(post);
    expect(bubble).toHaveAttribute("data-steer-state", "delivered");
    expect(bubble).not.toHaveAttribute("data-entering");
    expect(within(bubble).queryByRole("button", { name: "Edit message" })).toBeNull();
    expect(view.container.querySelectorAll(".turn-footer")).toHaveLength(1);
    expect(pre.querySelector(".turn-footer, .message-meta")).toBeNull();
    expect(post.querySelector(".turn-footer")).toBeTruthy();
    expect(view.container).not.toHaveTextContent("\uFFFD");
  };
  view.rerender(show([question, { ...live, content: text, delivered_instructions: [receipt] }], ["question", "live"], { run: { running: true, stopping: false } }));
  await waitFor(assertOrder);
  view.rerender(show([question, savedSteer, saved], ["question", "native-steer", "live"], { timeline }));
  await waitFor(assertOrder);

  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await user.click(await screen.findByRole("button", { name: "Copy answer" }));
  expect(copy).toHaveBeenCalledExactlyOnceWith(text);
});
