import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { attentionTransport, requestRow } from "../../test/attention";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { ChatQuestion } from "../../contracts/chat";
import { QuestionCards } from "./QuestionCard";

const requestedAtMs = Date.now() - 12_000;
const waiting = (extra: Partial<ChatQuestion> = {}): ChatQuestion => ({
  requestId: "q-1", question: "Compare on which period?", state: "waiting", requestedAtMs, recommended: 0,
  options: [{ label: "Last 4 quarters", description: "Trailing twelve months" }, { label: "Last 3 years" }], ...extra,
});

const setup = async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const host = attentionTransport([requestRow("loupist-one", "chat", "answer", waiting())]);
  Object.assign(bridge, host.transport);
  const answer = vi.spyOn(bridge, "chatQuestionAnswer").mockResolvedValue();
  const view = (question: ChatQuestion) => <QuestionCards questions={[question]} bridge={bridge} loupistId="loupist-one" />;
  const attached = render(view(waiting()));
  await screen.findByRole("group", {name: "Options"});
  const rerender = (node: React.ReactNode) => {
    act(() => host.publish({items: []}));
    attached.rerender(node);
  };
  return { ...attached, answer, view, rerender, host };
};

it("answers with an option, marks the recommended one and shows the wait", async () => {
  const user = userEvent.setup();
  const { answer } = await setup();
  const card = screen.getByRole("region", { name: "Question: Compare on which period?" });
  expect(within(card).getByText("Compare on which period?")).toBeVisible();
  expect(within(card).getByText(/^waiting 0:1\d$/)).toBeVisible();
  const options = within(within(card).getByRole("group", { name: "Options" })).getAllByRole("button");
  expect(options.map((option) => option.textContent)).toEqual(["Last 4 quartersRecommendedTrailing twelve months", "Last 3 years"]);
  expect(options[0]).toHaveAttribute("data-recommended");
  expect(options[0]).toHaveAttribute("data-variant", "outline");
  expect(options[1]).toHaveAttribute("data-variant", "outline");
  await user.click(options[1]);
  expect(answer).toHaveBeenCalledWith(expect.objectContaining({ loupist_id: "loupist-one", request_id: "q-1", choice: 1 }));
  expect(answer.mock.calls[0][0]).not.toHaveProperty("text");
});

it("answers in the user's own words with Enter or Send and never sends an empty answer", async () => {
  const user = userEvent.setup();
  const { answer } = await setup();
  const send = screen.getByRole("button", { name: "Send" });
  const field = screen.getByRole("textbox", { name: "Or answer in your own words" });
  expect(send).toBeDisabled();
  await user.type(field, "   ");
  expect(send).toBeDisabled();
  await user.type(field, "Since the 2023 listing{Enter}");
  expect(answer).toHaveBeenCalledWith(expect.objectContaining({ loupist_id: "loupist-one", request_id: "q-1", text: "Since the 2023 listing" }));
  expect(answer.mock.calls[0][0]).not.toHaveProperty("choice");
});

it("hands focus to the settled line when the card that held it goes away", async () => {
  const user = userEvent.setup();
  const { host } = await setup();
  await user.type(screen.getByRole("textbox", { name: "Or answer in your own words" }), "Since the listing{Enter}");
  const item = requestRow("loupist-one", "chat", "answer", waiting({ state: "answered", answer: { text: "Since the listing" } }));
  act(() => host.publish({ items: [], resolved: [{ item, atMs: 42, disposition: "answered" }] }));
  const settled = document.querySelector<HTMLElement>('.question-line[data-request-id="q-1"]')!;
  expect(settled).toHaveFocus();
  expect(settled).toHaveTextContent("Answered");
  expect(settled).toHaveTextContent("Since the listing");
});

it("settles into a framed confirmation row once the host answers or the wait ends", async () => {
  const { view, rerender } = await setup();
  rerender(view(waiting({ state: "answered", answer: { choice: 1 } })));
  expect(screen.queryByRole("region")).not.toBeInTheDocument();
  const answered = document.querySelector<HTMLElement>('.question-line[data-state="answered"]')!;
  expect(answered).toBeVisible();
  expect(answered).toHaveTextContent("Answered");
  expect(answered).toHaveTextContent("Last 3 years");
  expect(answered).toHaveTextContent("Compare on which period?");
  rerender(view(waiting({ state: "answered", answer: { text: "Since the 2023 listing" } })));
  expect(document.querySelector(".question-line-answer")).toHaveTextContent("Since the 2023 listing");
  rerender(view(waiting({ state: "expired" })));
  const expired = document.querySelector<HTMLElement>('.question-line[data-state="expired"]')!;
  expect(expired).toBeVisible();
  expect(expired).toHaveTextContent("No answer");
  expect(expired).toHaveTextContent("Continued with Last 4 quarters");
  rerender(view(waiting({ state: "expired", recommended: undefined })));
  expect(document.querySelector(".question-line")).toHaveTextContent("Continued with its own assumption");
});

it("says when the question is no longer waiting and lets the user try again", async () => {
  const user = userEvent.setup();
  const { answer } = await setup();
  answer.mockRejectedValueOnce(new Error("This question is no longer waiting"));
  await user.click(await screen.findByRole("button", { name: /^Last 3 years/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("This question is no longer waiting.");
  expect(screen.getByRole("button", { name: /^Last 3 years/ })).toBeEnabled();
});

it("leaves focus in the composer when a waiting request arrives", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  render(<><textarea aria-label="Composer"/><QuestionCards questions={[waiting()]} bridge={bridge} loupistId="loupist-one" /></>);
  screen.getByRole("textbox", { name: "Composer" }).focus();
  act(() => { bridge.attentionItems = [requestRow("loupist-one", "chat", "answer", waiting())]; });
  expect(await screen.findByRole("button", {name: /Last 4 quarters/})).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Composer" })).toHaveFocus();
});

it("keeps the turn's height when the card is answered, so the collapsing card cannot pull the page up", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const answer = vi.spyOn(bridge, "chatQuestionAnswer").mockRejectedValueOnce(new Error("offline")).mockResolvedValue();
  bridge.attentionItems = [requestRow("loupist-one", "chat", "answer", waiting())];
  const view = (question: ChatQuestion) => <section className="turn" data-turn-reserve=""><QuestionCards questions={[question]} bridge={bridge} loupistId="loupist-one" /></section>;
  const { container, rerender } = render(view(waiting()));
  const turn = container.querySelector<HTMLElement>(".turn")!;
  vi.spyOn(turn, "getBoundingClientRect").mockReturnValue({ height: 612.4 } as DOMRect);
  // An answer that did not go through releases the hold; the card stays.
  await user.click(await screen.findByRole("button", { name: /^Last 3 years/ }));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(turn.style.getPropertyValue("--turn-hold")).toBe("");
  await user.click(await screen.findByRole("button", { name: /^Last 3 years/ }));
  expect(answer).toHaveBeenCalledTimes(2);
  expect(turn.style.getPropertyValue("--turn-hold")).toBe("613px");
  act(() => {bridge.attentionItems = [];});
  // The card settles into its framed row in place; the turn keeps its height while the reply runs on.
  rerender(view(waiting({ state: "answered", answer: { choice: 1 } })));
  const settled = document.querySelector<HTMLElement>('.question-line[data-request-id="q-1"]')!;
  expect(settled).toHaveClass("question-line");
  expect(settled).toHaveTextContent("Last 3 years");
  expect(turn.style.getPropertyValue("--turn-hold")).toBe("613px");
});

it("keeps the old resolution when a later occurrence has the same request id", async () => {
  const bridge = new MockLoupistBridge({delay_ms: 0});
  const old = waiting({state: "answered", answer: {choice: 0}});
  const later = waiting({requestedAtMs: old.requestedAtMs + 1});
  const host = attentionTransport([requestRow("loupist-one", "new-thread", "new-message", later)]);
  Object.assign(bridge, host.transport);
  render(<div><QuestionCards questions={[old]} bridge={bridge} loupistId="loupist-one" />
    <QuestionCards questions={[later]} bridge={bridge} loupistId="loupist-one" /></div>);
  await screen.findByRole("button", {name: /^Last 3 years/});
  expect(document.querySelectorAll(".question-card")).toHaveLength(1);
  expect(document.querySelector('.question-line[data-state="answered"]')).toHaveTextContent("Last 4 quarters");
});

it("restores focus in the surface where the user answered the shared request", async () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const question = waiting();
  const row = requestRow("owner", "chat", "message", question);
  const host = attentionTransport([row]);
  Object.assign(bridge, host.transport);
  vi.spyOn(bridge, "chatQuestionAnswer").mockResolvedValue();
  const card = <QuestionCards questions={[question]} bridge={bridge} loupistId="owner" />;
  render(<><section aria-label="Conversation">{card}</section><section aria-label="Worklist">{card}</section></>);
  const worklist = screen.getByRole("region", { name: "Worklist" });
  await userEvent.setup().click(await within(worklist).findByRole("button", { name: /^Last 3 years/ }));
  act(() => host.publish({ items: [], resolved: [{ item: { ...row, question: { ...question, state: "answered", answer: { choice: 1 } } },
    disposition: "answered", atMs: 5 }] }));
  expect(worklist.querySelector(".question-line")).toHaveFocus();
  expect(screen.getByRole("region", { name: "Conversation" }).querySelector(".question-line")).not.toHaveFocus();
});
