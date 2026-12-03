import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onTestFinished } from "vitest";
import { App } from "../../App";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { ChatApproval, ChatQuestion } from "../../types";

async function startBot(bridge: MockLoupistBridge) {
  render(<App bridge={bridge} />);
  const composer = await screen.findByRole("textbox", { name: "Message Loupist" });
  const user = userEvent.setup();
  await user.type(composer, "First request{Enter}");
  await screen.findByRole("button", { name: "Stop response" });
  const log = screen.getByRole("log", { name: "Conversation" });
  expect(log).toHaveAttribute("data-surface", "bot");
  return { composer, user, log };
}

it("offers Stop and Send while Bot is working and Enter sends a follow-up", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  onTestFinished(bridge.pauseChatStreams());
  const steer = vi.spyOn(bridge, "chatSteer");
  const { composer, user, log } = await startBot(bridge);
  await user.type(composer, "Second request");
  for (const name of ["Guide now", "Queue next"]) {
    expect.soft(screen.queryByRole("button", { name })).toBeNull();
  }
  expect.soft(document.querySelector(".composer-run-help")).toBeNull();
  expect.soft(screen.queryByRole("button", { name: "Send" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Stop response" })).toBeEnabled();
  await user.keyboard("{Enter}");
  expect(steer).not.toHaveBeenCalled();
  await waitFor(() => expect(log.querySelector("[data-bot-queued]")).toHaveTextContent("Second request"));
  expect(composer).toHaveValue("");
});

it("keeps queued Bot user bubbles at the tail in their own turns through settlement", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const release = bridge.pauseChatStreams();
  onTestFinished(release);
  const send = vi.spyOn(bridge, "chatSend");
  const { composer, user, log } = await startBot(bridge);
  const prompts = ["First request", "Next request", "Last request"];
  for (const prompt of prompts.slice(1)) {
    await user.type(composer, prompt);
    fireEvent.keyDown(composer, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(composer).toHaveValue(""));
  }
  const turns = () => [...log.querySelectorAll<HTMLElement>("section.turn")];
  expect(send).toHaveBeenCalledOnce();
  expect.soft(screen.queryByLabelText("Pending chat instructions")).toBeNull();
  expect(log.querySelectorAll("[data-bot-queued]")).toHaveLength(2);
  const queuedTurns = turns().slice(-2);
  for (const [index, turn] of queuedTurns.entries()) {
    const marked = within(turn).getByText(prompts[index + 1]!);
    expect(marked.closest("[data-bot-queued]")).toBeTruthy();
    expect(marked.closest(".message.user")).toBeVisible();
  }
  const firstTurn = within(log).getByText(prompts[0]!).closest("section.turn");
  expect(turns().at(-3)).toBe(firstTurn);
  release();
  await waitFor(() => expect(send.mock.calls.map(([request]) => request.prompt)).toEqual(prompts));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
  expect(log.querySelector("[data-bot-queued]")).toBeNull();
  // The same turn slots now contain the admitted messages and their replies.
  for (const [index, turn] of [firstTurn, ...queuedTurns].entries()) {
    expect(turns().slice(-3)[index]).toBe(turn);
    expect(turn!.querySelector(".message.user")).toHaveTextContent(prompts[index]!);
    expect(turn!.querySelector(".message.assistant")).toBeVisible();
    expect(within(log).getAllByText(prompts[index]!)).toHaveLength(1);
  }
});

it.each(["question", "approval"] as const)("keeps an ordinary Bot send separate from a waiting %s card", async kind => {
  const bridge = new MockLoupistBridge({ delay_ms: 0, customConnectionsAvailable: true });
  const answer = vi.spyOn(bridge, "chatQuestionAnswer");
  const decide = vi.spyOn(bridge, "chatApprovalDecide");
  const steer = vi.spyOn(bridge, "chatSteer");
  const send = vi.spyOn(bridge, "chatSend").mockImplementation(async (request, observe) => {
    const { run_id } = request;
    const at = Date.now();
    const card: ChatQuestion | ChatApproval = kind === "question"
      ? { requestId: "period", question: "Which period?", options: [{ label: "Q1" }, { label: "Q2" }], requestedAtMs: at, state: "waiting" }
      : { requestId: "filing", connectionId: "company", connectionName: "Company research", toolName: "read_filings", state: "waiting", requestedAtMs: at };
    bridge.setLiveAttention(request, card);
    observe({ type: "started", run_id });
    observe({ type: "progress", run_id, sequence: 1, progress: {
      startedAtMs: at, finishedAtMs: null, items: [],
      ...("question" in card ? { questions: [card] } : { approvals: [card] }),
    } });
    return { run_id };
  });
  const { composer, user, log } = await startBot(bridge);
  const card = await within(log).findByRole("region", { name: kind === "question" ? /Question: Which period/ : /Approval for Read filings/ });
  await user.type(composer, "Read the next report{Enter}");
  expect(answer).not.toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();
  expect(within(card).getByRole("button", { name: kind === "question" ? "Q2" : "Allow once" })).toBeEnabled();
  expect(send).toHaveBeenCalledOnce();
  expect(steer).not.toHaveBeenCalled();
  const bubble = log.querySelector("[data-bot-queued]");
  expect(bubble).toHaveTextContent("Read the next report");
  if (kind === "question") expect(bubble).toHaveTextContent(/answer|question/i);
});
