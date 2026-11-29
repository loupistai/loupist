import { act, render, screen } from "@testing-library/react";
import type { ChatThread } from "../../types";
import { ReplySaveSlot, ReplySaving } from "./ReplySaving";
import { TurnArrivalProvider } from "./turnMotion";

const blocker = { id: "chat-b", loupist_id: "loupist-a", title: "Freight rates in the second half", home: false, messages: [] } as unknown as ChatThread;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("replaces the saving line's text in place when the save starts and stops waiting on another conversation", () => {
  const onSkip = vi.fn();
  const view = render(<ReplySaving phase="saving" onSkip={onSkip} />);
  const line = screen.getByRole("status");
  const skip = screen.getByRole("button", { name: "Skip saving" });
  expect(line).toHaveTextContent("Saving to Memory…");
  view.rerender(<ReplySaving phase="saving_blocked" blockingChat={blocker} onSkip={onSkip} />);
  // The same line and the same button: only the text is replaced, the old one leaving as the new one arrives.
  expect(screen.getByRole("status")).toBe(line);
  expect(screen.getByRole("button", { name: "Skip saving" })).toBe(skip);
  expect(line.querySelector(".turn-tick-out")).toHaveTextContent("Saving to Memory…");
  expect(line.querySelector(".turn-tick-in")).toHaveTextContent("Saving to Memory · waiting for “Freight rates in the second half” to finish");
  act(() => { vi.advanceTimersByTime(120); });
  expect(line.querySelector(".turn-tick-out")).toBeNull();
  view.rerender(<ReplySaving phase="saving" onSkip={onSkip} />);
  expect(screen.getByRole("status")).toBe(line);
  expect(line.querySelector(".turn-tick-in")).toHaveTextContent("Saving to Memory…");
});

it("names no conversation when the host named none", () => {
  render(<ReplySaving phase="saving_blocked" />);
  expect(screen.getByRole("status")).toHaveTextContent("Saving to Memory · waiting for other conversations in this Loupist");
  expect(screen.queryByRole("button", { name: "Skip saving" })).toBeNull();
});

it("gives the receipt the saving line's place, and keeps that place when the receipt says nothing", () => {
  const saving = <ReplySaving phase="saving" />;
  const view = render(<ReplySaveSlot saving={saving}><p>Learned 2 things</p></ReplySaveSlot>);
  const slot = view.container.querySelector(".reply-save-slot")!;
  expect(slot).toHaveAttribute("data-held");
  expect(slot).toHaveAttribute("data-saving");
  expect(screen.queryByText("Learned 2 things")).toBeNull();
  view.rerender(<ReplySaveSlot saving={null}><p>Learned 2 things</p></ReplySaveSlot>);
  expect(view.container.querySelector(".reply-save-slot")).toBe(slot);
  expect(slot).not.toHaveAttribute("data-saving");
  expect(screen.getByText("Learned 2 things")).toBeVisible();
  // Nothing learned: the slot still stands, so the controls after it stay where they were.
  view.rerender(<ReplySaveSlot saving={null}>{null}</ReplySaveSlot>);
  expect(view.container.querySelector(".reply-save-slot")).toHaveAttribute("data-held");
});

it("takes no room in a reply that was never seen saving", () => {
  const view = render(<ReplySaveSlot saving={null}><p>Learned 2 things</p></ReplySaveSlot>);
  expect(view.container.querySelector(".reply-save-slot")).not.toHaveAttribute("data-held");
});

it("fades in only when it arrives while the reader watches", () => {
  const Late = ({ show }: { show: boolean }) => <TurnArrivalProvider>{show ? <ReplySaving phase="saving" /> : null}</TurnArrivalProvider>;
  const watched = render(<Late show={false} />);
  watched.rerender(<Late show />);
  expect(screen.getByRole("status")).toHaveAttribute("data-enter");
  watched.unmount();
  render(<TurnArrivalProvider><ReplySaving phase="saving" /></TurnArrivalProvider>);
  expect(screen.getByRole("status")).not.toHaveAttribute("data-enter");
});
