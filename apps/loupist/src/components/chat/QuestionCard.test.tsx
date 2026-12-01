import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MockLoupistBridge } from "../../bridge/mockBridge";
import type { ChatQuestion } from "../../contracts/chat";
import { QuestionCards } from "./QuestionCard";

const waiting = (extra: Partial<ChatQuestion> = {}): ChatQuestion => ({
  requestId: "q-1", question: "Compare on which period?", state: "waiting", requestedAtMs: Date.now() - 12_000, recommended: 0,
  options: [{ label: "Last 4 quarters", description: "Trailing twelve months" }, { label: "Last 3 years" }], ...extra,
});

const setup = () => {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const answer = vi.spyOn(bridge, "chatQuestionAnswer").mockResolvedValue();
  const view = (question: ChatQuestion) => <QuestionCards questions={[question]} bridge={bridge} loupistId="loupist-one" />;
  return { answer, view, ...render(view(waiting())) };
};

it("answers with an option, marks the recommended one and shows the wait", async () => {
  const user = userEvent.setup();
  const { answer } = setup();
  const card = screen.getByRole("region", { name: "Question: Compare on which period?" });
  expect(within(card).getByText("Compare on which period?")).toBeVisible();
  expect(within(card).getByText(/^waiting 0:1\d$/)).toBeVisible();
  const options = within(within(card).getByRole("group", { name: "Options" })).getAllByRole("button");
  expect(options.map((option) => option.textContent)).toEqual(["Last 4 quartersRecommendedTrailing twelve months", "Last 3 years"]);
  expect(options[0]).toHaveAttribute("data-recommended");
  expect(options[0]).toHaveAttribute("data-variant", "outline");
  expect(options[1]).toHaveAttribute("data-variant", "outline");
  await user.click(options[1]);
  expect(answer).toHaveBeenCalledWith({ loupist_id: "loupist-one", request_id: "q-1", choice: 1 });
  expect(answer.mock.calls[0][0]).not.toHaveProperty("text");
});

it("answers in the user's own words with Enter or Send and never sends an empty answer", async () => {
  const user = userEvent.setup();
  const { answer } = setup();
  const send = screen.getByRole("button", { name: "Send" });
  const field = screen.getByRole("textbox", { name: "Or answer in your own words" });
  expect(send).toBeDisabled();
  await user.type(field, "   ");
  expect(send).toBeDisabled();
  await user.type(field, "Since the 2023 listing{Enter}");
  expect(answer).toHaveBeenCalledWith({ loupist_id: "loupist-one", request_id: "q-1", text: "Since the 2023 listing" });
  expect(answer.mock.calls[0][0]).not.toHaveProperty("choice");
});

it("hands focus to the settled line when the card that held it goes away", async () => {
  const user = userEvent.setup();
  const { view, rerender } = setup();
  await user.type(screen.getByRole("textbox", { name: "Or answer in your own words" }), "Since the listing{Enter}");
  rerender(view(waiting({ state: "answered", answer: { text: "Since the listing" } })));
  const settled = document.querySelector<HTMLElement>('.question-line[data-request-id="q-1"]')!;
  expect(settled).toHaveFocus();
  expect(settled).toHaveTextContent("Answered");
  expect(settled).toHaveTextContent("Since the listing");
});

it("settles into a framed confirmation row once the host answers or the wait ends", () => {
  const { view, rerender } = setup();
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
  const { answer } = setup();
  answer.mockRejectedValueOnce(new Error("This question is no longer waiting"));
  await user.click(screen.getByRole("button", { name: /^Last 3 years/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("This question is no longer waiting.");
  expect(screen.getByRole("button", { name: /^Last 3 years/ })).toBeEnabled();
});

it("focuses the recommended answer when the card arrives after streaming, and leaves focus alone while streaming", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const answer = vi.spyOn(bridge, "chatQuestionAnswer").mockResolvedValue();
  const streaming = render(<QuestionCards questions={[waiting()]} bridge={bridge} loupistId="loupist-one" streaming />);
  expect(document.body).toHaveFocus();
  streaming.unmount();
  render(<QuestionCards questions={[waiting()]} bridge={bridge} loupistId="loupist-one" />);
  expect(screen.getByRole("button", { name: /Last 4 quarters/ })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(answer).toHaveBeenCalledWith(expect.objectContaining({ choice: 0 }));
});

it("keeps the turn's height when the card is answered, so the collapsing card cannot pull the page up", async () => {
  const user = userEvent.setup();
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  const answer = vi.spyOn(bridge, "chatQuestionAnswer").mockRejectedValueOnce(new Error("offline")).mockResolvedValue();
  const view = (question: ChatQuestion) => <section className="turn" data-turn-reserve=""><QuestionCards questions={[question]} bridge={bridge} loupistId="loupist-one" /></section>;
  const { container, rerender } = render(view(waiting()));
  const turn = container.querySelector<HTMLElement>(".turn")!;
  vi.spyOn(turn, "getBoundingClientRect").mockReturnValue({ height: 612.4 } as DOMRect);
  // An answer that did not go through releases the hold; the card stays.
  await user.click(screen.getByRole("button", { name: /^Last 3 years/ }));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(turn.style.getPropertyValue("--turn-hold")).toBe("");
  await user.click(screen.getByRole("button", { name: /^Last 3 years/ }));
  expect(answer).toHaveBeenCalledTimes(2);
  expect(turn.style.getPropertyValue("--turn-hold")).toBe("613px");
  // The card settles into its framed row in place; the turn keeps its height while the reply runs on.
  rerender(view(waiting({ state: "answered", answer: { choice: 1 } })));
  const settled = document.querySelector<HTMLElement>('.question-line[data-request-id="q-1"]')!;
  expect(settled).toHaveClass("question-line");
  expect(settled).toHaveTextContent("Last 3 years");
  expect(turn.style.getPropertyValue("--turn-hold")).toBe("613px");
});
