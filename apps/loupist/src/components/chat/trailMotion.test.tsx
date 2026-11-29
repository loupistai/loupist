import { act, fireEvent, screen } from "@testing-library/react";
import { MOTION } from "../../chat/motion";
import { deriveTurnView } from "../../chat/turnView";
import { playScript, scriptBeats, SCRIPT_STARTED } from "../../test/replyScript";
import { renderWithOpen } from "../../test/open";
import type { ChatMessage } from "../../types";
import { TurnLedger } from "./TurnLedger";
import { TurnArrivalProvider } from "./turnMotion";

/** The trail's motion on the trail's own components, over a scripted reply (docs/ui/chat-answer.md#the-step-trail). */
const ledger = (message: ChatMessage) => {
  const view = deriveTurnView({ message, now: SCRIPT_STARTED + 12_000, lastActivityAt: SCRIPT_STARTED + 12_000, stopping: false, retry: { attempt: 1, offered: false } });
  return <TurnArrivalProvider><TurnLedger segment={view.segments.find((item) => item.kind === "ledger")!} /></TurnArrivalProvider>;
};
const finished = (message: ChatMessage) => (message.progress?.items ?? []).filter((item) => item.kind === "tool" && item.status === "succeeded" && item.toolName === "web_fetch").length;
const summary = () => screen.getByTestId("chat-progress-heading");
const rows = () => [...document.querySelectorAll<HTMLElement>("[data-testid=chat-progress-row]")];
const webGroup = () => [...document.querySelectorAll<HTMLElement>("[data-trail-group]")].find((fold) => fold.closest("[data-trail-kind=web]"))!;

let early: ChatMessage;
let later: ChatMessage;
beforeAll(async () => {
  const replies = await playScript(scriptBeats({ steps: 12, save: "none" }));
  early = replies.find((message) => finished(message) === 2)!;
  later = replies.find((message) => finished(message) === 5)!;
});
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("replaces the collapsed summary in place while it stays collapsed", () => {
  const view = renderWithOpen(ledger(early));
  const line = summary();
  const before = line.textContent;
  expect(line.querySelector(".reply-count [data-in]")).not.toHaveAttribute("data-replaced");
  view.rerender(ledger(later));
  // The same line: the old words leave as the new ones arrive, and the trail has not opened.
  expect(summary()).toBe(line);
  expect(line.querySelector(".reply-count [data-out]")).toHaveTextContent(before!);
  expect(line.querySelector(".reply-count [data-in]")).toHaveAttribute("data-replaced");
  expect(line.querySelector(".reply-count [data-in]")!.textContent).not.toBe(before);
  expect(screen.getByTestId("chat-progress-toggle")).toHaveAttribute("aria-expanded", "false");
  act(() => { vi.advanceTimersByTime(MOTION.fast); });
  expect(line.querySelector(".reply-count [data-out]")).toBeNull();
});

it("gives a row its entrance when it arrives while the reader watches, and none to the rows already there", () => {
  const view = renderWithOpen(ledger(early));
  fireEvent.click(screen.getByTestId("chat-progress-toggle"));
  fireEvent.click(webGroup());
  const before = new Set(rows());
  expect(before.size).toBeGreaterThan(0);
  for (const row of before) expect(row).toHaveClass("reply-row");
  view.rerender(ledger(later));
  const arrived = rows().filter((row) => !before.has(row));
  expect(arrived.length).toBeGreaterThan(0);
  for (const row of arrived) expect(row).toHaveAttribute("data-enter");
  // The rows that stay keep their order and are not drawn again.
  const kept = rows().filter((row) => before.has(row));
  expect(kept).toEqual([...before].filter((row) => kept.includes(row)));
  expect(kept.length).toBeGreaterThan(0);
});

it("changes a group's count in place: the same button, one name at a time, the new count rising in", () => {
  const view = renderWithOpen(ledger(early));
  fireEvent.click(screen.getByTestId("chat-progress-toggle"));
  const fold = webGroup();
  const name = fold.textContent;
  view.rerender(ledger(later));
  expect(webGroup()).toBe(fold);
  expect(fold.textContent).not.toBe(name);
  const label = fold.querySelector(".trail-fold-label.reply-count")!;
  expect(label.querySelectorAll("[data-in]")).toHaveLength(1);
  expect(label.querySelector("[data-in]")).toHaveAttribute("data-replaced");
  expect(label.querySelector("[data-out]")).toBeNull();
});

it("fades a counted group in where its single row was when a step repeats", () => {
  const view = renderWithOpen(ledger(early));
  fireEvent.click(screen.getByTestId("chat-progress-toggle"));
  const single = [...document.querySelectorAll<HTMLElement>(".trail-group[data-single]")].find((group) => group.textContent?.includes("Searched the web"))!;
  const kind = single.dataset.trailKind!;
  expect(single.querySelector("[data-trail-group]")).toBeNull();
  view.rerender(ledger(later));
  const group = document.querySelector<HTMLElement>(`.trail-group[data-trail-kind=${kind}]`)!;
  expect(group).not.toHaveAttribute("data-single");
  expect(group).toHaveClass("reply-fold");
  expect(group).toHaveAttribute("data-enter");
  expect(group.querySelector("[data-trail-group]")).not.toBeNull();
});
