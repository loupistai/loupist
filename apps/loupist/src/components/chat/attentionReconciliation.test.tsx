import { useChat } from "@ai-sdk/react";
import { Profiler } from "react";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { attentionKey, useAttention } from "../../app/useAttention";
import { useChatSessions } from "../../app/useChatSessions";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import { fromLoupistUIMessage } from "../../chat/ai-sdk";
import type { AttentionItem, AttentionSnapshot } from "../../contracts/attention";
import { renderWithOpen } from "../../test/open";
import { completedRun } from "../../test/streamFixtures";
import type { ChatMessage, ChatThread } from "../../types";
import { AttentionWorklist, NeedsAttention } from "../app/NeedsAttention";
import { SidebarProvider } from "../ui/sidebar";
import { TooltipProvider } from "../ui/tooltip";
import { ActivitySheet, OPEN_ACTIVITY_EVENT, useActivitySheet } from "./ActivitySheet";
import { attentionTransport, requestRow } from "../../test/attention";
import { MOCK_LOUPISTS } from "../../bridge/mock/fixtures";
import type { ChatQuestion } from "../../contracts/chat";
import { railData } from "../../chat/chatRail";
import { ChatConversation } from "./ChatConversation";
import { ChatExecutionProvider } from "./ChatExecutionContext";
import { ThreadCards } from "./ThreadCards";

const loupistId = "loupist-quality";
const homeId = `home-${loupistId}`;
const storedAt = "2026-11-24T09:00:00Z";

function AttentionViews({ bridge }: { bridge: MockLoupistBridge }) {
  const items = useAttention(bridge);
  return <SidebarProvider><NeedsAttention count={items.length} onOpen={vi.fn()} /></SidebarProvider>;
}

function conversation(bridge: MockLoupistBridge, home: boolean, message: ChatMessage) {
  const chatId = home ? homeId : "research";
  return <TooltipProvider><ChatExecutionProvider value={{ bridge, loupistId, threadId: chatId, surface: home ? "bot" : "session", theme: "light", active: true }}>
    <ChatConversation home={home} loupistId={loupistId} loupistName="Desk" chatId={chatId} bridge={bridge}
      messages={[message]} messageKeys={[message.id]} onSuggestion={vi.fn()} onReadAttachment={vi.fn()} />
  </ChatExecutionProvider></TooltipProvider>;
}

it.each(["declined", "proposed"] as const)("settles a %s learning handoff in both mounted conversations and the navigation count", async outcome => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const id = "bot-learning-" + "a".repeat(32);
  const question = "Shall I draft a learning program for this? Say how often it should run if you have a preference; nothing runs until you turn it on.";
  const research: ChatMessage = {
    id: "research-answer", role: "assistant", status: "complete", content: "Forwarded.", created_at: storedAt,
    schedule_receipts: [{ task_id: id, title: "Learning program request", question, question_kind: "learning" }],
  };
  const home: ChatMessage = {
    id, role: "assistant", status: "complete", host_composed: true, content: "Track margins.", created_at: storedAt,
    learning_question: { kind: "learning", source_chat_id: "research", source_message_id: research.id, handoff_id: id, request: "Track margins.", subjects: [] },
  };
  bridge.attentionItems = [{ kind: "handoffQuestion" as AttentionItem["kind"], recordId: id, chatId: homeId, loupistId, loupistName: "Desk", atMs: 1, title: "Track margins" }];
  bridge.setHandoffResolution(loupistId, { handoff_id: id, post_id: id, outcome: "pending" });
  renderWithOpen(<>
    <AttentionViews bridge={bridge} />
    <section aria-label="Research conversation">{conversation(bridge, false, research)}</section>
    <section aria-label="Bot conversation">{conversation(bridge, true, home)}</section>
  </>);
  const source = within(screen.getByRole("region", { name: "Research conversation" }));
  const post = within(screen.getByRole("region", { name: "Bot conversation" }));
  expect(await source.findByText("Answer in Bot")).toBeVisible();
  expect(post.getByText(question)).toBeVisible();
  expect(await screen.findByRole("button", { name: "Needs you · 1" })).toBeVisible();
  let draftId: string | undefined;
  await act(async () => {
    if (outcome === "proposed") {
      const draft = await bridge.proposeScheduledTask({
        loupist_id: loupistId, title: "Review margins weekly", prompt: "Track margins.",
        schedule: { kind: "weekly", days: [1], hour: 8, minute: 0, timezone: "UTC" },
        target: { kind: "new_chat" }, status: "active", model_profile_id: "model",
        thinking_level: "medium", run_options: {}, use_memory: true, update_memory: true,
      });
      bridge.installScheduledTask({
        ...draft, kind: "learning",
        program: { depth: "standard", scope: { connections: "all_enabled", web: false }, keeps: { sources: true, lens: true, asset_reads: false } },
      });
      draftId = draft.id;
    }
    bridge.setHandoffResolution(loupistId, { handoff_id: id, post_id: id, outcome, task_id: draftId });
  });
  expect(source.queryByText("Answer in Bot")).toBeNull();
  expect(source.getByText(outcome === "declined" ? "Not turned on" : "Waiting for your OK")).toBeVisible();
  expect(post.queryByText(question)).toBeNull();
  expect(post.getByText(outcome === "declined" ? "Not turned on" : "Proposed")).toBeVisible();
  expect((await bridge.attentionList()).items.some(row => row.recordId === id && row.loupistId === loupistId)).toBe(false);
  if (outcome === "declined") {
    expect(screen.getByRole("button", { name: "Needs you · 0" })).toBeVisible();
  } else {
    expect(screen.getByRole("button", { name: "Needs you · 1" })).toBeVisible();
    expect((await bridge.attentionList()).items).toContainEqual(expect.objectContaining({ kind: "proposal", recordId: draftId }));
  }
});

it("settles an ordinary forwarded scheduling question on its original Bot Home post", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const id = "bot-handoff-" + "b".repeat(32);
  const home: ChatMessage = {
    id, role: "assistant", status: "complete", host_composed: true, content: "Follow inventory.\n\nWhich day?", created_at: storedAt,
  };
  bridge.setHandoffResolution(loupistId, { handoff_id: id, post_id: id, outcome: "pending" });
  renderWithOpen(conversation(bridge, true, home));
  await act(async () => {
    bridge.setHandoffResolution(loupistId, { handoff_id: id, post_id: id, outcome: "declined" });
  });
  expect(screen.getByText("Not turned on")).toBeVisible();
});

it.each(["answer", "dismiss"] as const)("applies an earlier ask %s and offer approval while the Bot reply continues streaming", async action => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const sessions = renderHook(() => useChatSessions(bridge));
  const bounds = { createdAtMs: Date.now() - 1000, expiresAtMs: Date.now() + 86_400_000 };
  const message: ChatMessage = {
    id: "earlier-post", role: "assistant", status: "complete", host_composed: true, created_at: storedAt, content: "",
    offers: [{ id: "offer", preset: "thesis-lines", assetId: "asset", assetName: "Fund", reason: "Monitor margins", ...bounds }],
    ask: { id: "ask", question: "Which benchmark?", options: [{ label: "Fund A" }, { label: "Fund B" }], recommended: 0, ...bounds },
  };
  const home: ChatThread = { id: homeId, home: true, loupist_id: loupistId, title: "Bot", use_memory: true, update_memory: true, updated_at: storedAt, messages: [message] };
  let chat!: ReturnType<typeof sessions.result.current.chatRegistry.ensure>;
  act(() => {
    sessions.result.current.setThreadsForLoupist(loupistId, [home]);
    chat = sessions.result.current.chatRegistry.ensure(home);
  });
  function LiveCards() {
    const { messages } = useChat({ chat });
    return <ThreadCards message={fromLoupistUIMessage(messages[0]!)} bridge={bridge} loupistId={loupistId} loupistName="Desk" />;
  }
  bridge.attentionItems = [
    { loupistId, loupistName: "Desk", kind: "offer", recordId: "offer", offer: message.offers![0], title: "Fund", atMs: bounds.createdAtMs },
    { loupistId, loupistName: "Desk", kind: "ask", recordId: "ask", ask: message.ask, title: "Which benchmark?", atMs: bounds.createdAtMs },
  ];
  render(<LiveCards />);
  expect(await screen.findByRole("button", { name: "Turn on" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Fund B" })).toBeEnabled();
  let finish!: () => void;
  vi.spyOn(bridge, "chatSend").mockImplementation(async ({ run_id }, emit) => {
    emit({ type: "started", run_id });
    emit({ type: "delta", run_id, text: "Working." });
    finish = () => emit({
      type: "completed", ...completedRun, run_id, message_id: "final-reply", created_at: new Date().toISOString(), final_text: "Finished.",
      execution_model: { profile_id: "model", name: "Model", provider: "test", model: "model", thinking_level: "medium", run_options: {} },
      agent_harness: { schema: "loupist-harness/1", mode: "chat", skill_ids: [], capability_ids: [], digest: "a".repeat(64) },
    });
    return { run_id };
  });
  let sending!: Promise<void>;
  await act(async () => {
    sending = chat.sendMessage({ text: action === "dismiss" ? "Turn it on and skip the question." : "Turn it on and use Fund B." }, {
      body: { loupist_id: loupistId, thread_id: homeId, privateChat: true, model_profile_id: "model", thinking_level: "medium", run_options: {} },
    });
    await vi.waitFor(() => expect(chat.status).toBe("streaming"));
  });
  const running = chat.lastMessage;
  const settledAsk = { ...message.ask!, ...(action === "dismiss" ? { dismissed: true } : { choice: 1 }) };
  const settled = { ...message, offers: [{ ...message.offers![0]!, taskId: "enabled-task" }], ask: settledAsk };
  try {
    await act(async () => {
      bridge.attentionItems = [];
      bridge.emitChatSave({ loupist_id: loupistId, thread_id: homeId, message_id: message.id, run_id: "", message: settled });
    });
    expect(chat.status).toBe("streaming");
    expect(chat.lastMessage).toBe(running);
    expect(screen.getByText("Active")).toBeVisible();
    if (action === "dismiss") {
      expect(screen.getByText("Not turned on")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Fund B" })).toBeNull();
    } else {
      expect(screen.getByText("You chose Fund B")).toBeVisible();
      expect(screen.getByRole("button", { name: "Fund B" })).toBeDisabled();
    }
  } finally {
    await act(async () => { finish(); await sending; });
  }
  const finished = [settled, { role: "user" }, { id: "final-reply", content: "Finished." }];
  expect(chat.messages.map(fromLoupistUIMessage)).toMatchObject(finished);
  expect(sessions.result.current.threadsByLoupist[loupistId][0].messages).toMatchObject(finished);
});

it.each([
  ["notification first", "reply first"], ["stream first", "reply first"],
  ["notification first", "event first"], ["stream first", "event first"],
])("keeps worklist, badge, Activity and inline controls on one revision with %s and %s", async (order, settlement) => {
  const owner = MOCK_LOUPISTS[0]!;
  const threadId = "research-a";
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const host = attentionTransport();
  Object.assign(bridge, host.transport);
  const request: ChatQuestion = { requestId: "question-a", question: "Which period?", options: [{label: "Quarter"}, {label: "Year"}], state: "waiting", requestedAtMs: 1 };
  const row = { ...requestRow(owner.id, threadId, "user-source", request), runId: "run-a" };
  const sibling = requestRow("another-owner", "research-b", "reply-b", { ...request, requestId: "question-b" });
  const execution = { bridge, loupistId: owner.id, threadId, surface: "session" as const, theme: "light" as const, active: true };
  const commits: string[] = [];
  function capture() {
    const list = document.querySelector(".attention-worklist-rows");
    const sheet = document.querySelector(".activity-sheet [data-activity-section=connections]");
    if (!list || !sheet) return;
    const waiting = !!list.querySelector('[data-worklist-key]');
    const worklist = [...list.children].find(el => el.getAttribute("data-worklist-key") === attentionKey(row))?.querySelector("button");
    const matching = Boolean(worklist);
    const inline = document.querySelector<HTMLButtonElement>('.question-card[data-request-id="question-a"] .question-card-option');
    const activity = document.querySelector<HTMLButtonElement>('[data-activity-request="question-a"]');
    if (inline?.disabled !== worklist?.disabled || activity?.disabled !== worklist?.disabled) commits.push("mixed submitting state");
    if (document.querySelector(".attention-count")?.textContent !== String(list.childElementCount)
      || !!document.querySelector('.question-card[data-request-id="question-a"]') !== matching
      || !!document.querySelector('[data-activity-request="question-a"]') !== matching
      || (document.querySelector(".activity-sheet-status")?.textContent === "Waiting for you") !== matching
      || document.querySelector('[data-activity-request="question-b"]')) commits.push("mixed revision");
    if (waiting && !matching && list.childElementCount !== 1) commits.push("wrong owner");
  }
  function Surfaces({ streamed }: { streamed: boolean }) {
    const items = useAttention(bridge);
    const sheet = useActivitySheet(true);
    const message: ChatMessage = { id: "reply-a", liveRunId: "run-a", role: "assistant", content: "", created_at: storedAt, status: "streaming",
      progress: { startedAtMs: 1, items: [], finishedAtMs: null, questions: streamed ? [request] : [] } };
    return <Profiler id="surfaces" onRender={capture}><TooltipProvider><ChatExecutionProvider value={execution}>
      <SidebarProvider><NeedsAttention count={items.length} onOpen={vi.fn()} /></SidebarProvider>
      <AttentionWorklist bridge={bridge} open onNavigate={vi.fn()} onOpenChange={vi.fn()} />
      <ChatConversation chatId={threadId} loupistId={owner.id} loupistName={owner.name} bridge={bridge} messages={[message]}
        messageKeys={[message.id]} onSuggestion={vi.fn()} onReadAttachment={vi.fn()} />
      <ActivitySheet sheet={sheet} loupist={owner} execution={execution} bridge={bridge} messages={[message]} running
        rail={railData({messages:[message], chatId:threadId, language:"en"})} onOpenFile={vi.fn()} onOpenUsing={vi.fn()} />
    </ChatExecutionProvider></TooltipProvider></Profiler>;
  }
  const view = render(<Surfaces streamed={order === "stream first"} />);
  act(() => { window.dispatchEvent(new CustomEvent(OPEN_ACTIVITY_EVENT, { detail: { tab: "connections", messageId: "reply-a" } })); });
  await waitFor(() => expect(document.querySelector("[data-activity-section=connections]")).toBeInTheDocument());
  expect(document.querySelector(".question-card")).toBeNull();
  const emptySnapshot = await bridge.attentionList();
  act(() => host.publish({items: [row, sibling]}));
  await waitFor(() => expect(document.querySelector('.question-card[data-request-id="question-a"]')).toBeInTheDocument());
  expect(document.querySelectorAll(".needs-attention-item")).toHaveLength(2);
  const waitingSnapshot = await bridge.attentionList();
  act(() => host.notify(emptySnapshot));
  expect(document.querySelectorAll(".needs-attention-item")).toHaveLength(2);
  if (order === "notification first") view.rerender(<Surfaces streamed />);
  const patch: Partial<AttentionSnapshot> = { items: [sibling], resolved: [{
    item: { ...row, question: { ...request, state: "answered", answer: {choice: 1} } }, disposition: "answered", atMs: 2,
  }] };
  let reply!: () => void;
  const answer = vi.spyOn(bridge, "chatQuestionAnswer").mockImplementation(() => new Promise(resolve => { reply = resolve; }));
  const option = document.querySelectorAll<HTMLButtonElement>('.question-card[data-request-id="question-a"] .question-card-option')[1]!;
  fireEvent.click(option);
  expect(answer).toHaveBeenCalledExactlyOnceWith({ loupist_id: owner.id, request_id: request.requestId, choice: 1, snapshot_epoch: "test-host", snapshot_revision: 2 });
  expect(option).toBeDisabled();
  expect(document.querySelector('[data-activity-request="question-a"]')).toBeDisabled();
  const worklist = [...document.querySelectorAll(".needs-attention-item")];
  expect(worklist.find(el => el.getAttribute("data-worklist-key") === attentionKey(row))!.querySelector("button")).toBeDisabled();
  expect(worklist.find(el => el.getAttribute("data-worklist-key") === attentionKey(sibling))!.querySelector("button")).toBeEnabled();

  host.commit(patch);
  if (settlement === "event first") {
    act(() => host.notify());
    expect(document.querySelector('.question-line[data-request-id="question-a"]')).toHaveTextContent("Year");
    await act(async () => { reply(); });
  } else {
    await act(async () => { reply(); });
    expect(document.querySelector('.question-line[data-request-id="question-a"]')).toHaveTextContent("Year");
    act(() => host.notify());
  }
  expect(document.querySelector('.question-line[data-request-id="question-a"]')).toHaveTextContent("Year");
  await act(async () => { host.publish({ epoch: "reboot", revision: 1, items: [], resolved: [] }); });
  expect(document.querySelector(".attention-count")).toHaveTextContent("0");
  act(() => host.notify(waitingSnapshot));
  expect(document.querySelector(".question-card")).toBeNull();
  expect(document.querySelector(".attention-count")).toHaveTextContent("0");
  expect(commits).toEqual([]);
});
