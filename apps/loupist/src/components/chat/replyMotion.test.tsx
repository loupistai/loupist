import { act, render, screen } from "@testing-library/react";
import { MOTION } from "../../chat/motion";
import { ReplyCount, ReplySwap, useReplyRow } from "./replyMotion";
import { TurnArrivalProvider } from "./turnMotion";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const cell = (container: HTMLElement, state: "in" | "out") => container.querySelector(`[data-${state}]`);

describe("a count replaced in place", () => {
  const steps = (count: number) => <ReplyCount value={count}>{count} steps</ReplyCount>;

  it("lets the old number leave as the new one arrives, in one cell", () => {
    const view = render(steps(1));
    expect(cell(view.container, "in")).toHaveTextContent("1 steps");
    expect(cell(view.container, "in")).not.toHaveAttribute("data-replaced");
    act(() => { vi.advanceTimersByTime(MOTION.dwell); });
    view.rerender(steps(2));
    expect(cell(view.container, "out")).toHaveTextContent("1 steps");
    expect(cell(view.container, "out")).toHaveAttribute("aria-hidden", "true");
    expect(cell(view.container, "in")).toHaveTextContent("2 steps");
    expect(cell(view.container, "in")).toHaveAttribute("data-replaced");
    act(() => { vi.advanceTimersByTime(MOTION.fast); });
    expect(cell(view.container, "out")).toBeNull();
  });

  it("shows a burst of ten steps as one change, and always ends on the latest", () => {
    const view = render(steps(1));
    const seen = new Set<string>();
    for (let count = 2; count <= 11; count += 1) {
      view.rerender(steps(count));
      act(() => { vi.advanceTimersByTime(30); });
      seen.add(cell(view.container, "in")!.textContent!);
    }
    expect([...seen]).toEqual(["1 steps"]);
    act(() => { vi.advanceTimersByTime(MOTION.dwell); });
    expect(cell(view.container, "in")).toHaveTextContent("11 steps");
    act(() => { vi.advanceTimersByTime(MOTION.fast); });
    expect(view.container.querySelectorAll(".reply-count > *")).toHaveLength(1);
  });

  it("swaps with no leaving copy to wait for under reduced motion", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce") }));
    const view = render(steps(1));
    act(() => { vi.advanceTimersByTime(MOTION.dwell); });
    view.rerender(steps(2));
    act(() => { vi.advanceTimersByTime(0); });
    expect(cell(view.container, "out")).toBeNull();
    expect(cell(view.container, "in")).toHaveTextContent("2 steps");
  });
});

it("cross-fades a step's glyph at once when the step finishes", () => {
  const glyph = (status: string) => <ReplySwap value={status}><i data-testid="glyph">{status}</i></ReplySwap>;
  const view = render(glyph("running"));
  view.rerender(glyph("succeeded"));
  expect(cell(view.container, "out")).toHaveTextContent("running");
  expect(cell(view.container, "in")).toHaveTextContent("succeeded");
  expect(view.container.querySelector(".reply-swap")).not.toBeNull();
});

it("gives a row its entrance only when it arrives while the reader watches", () => {
  function Row({ name }: { name: string }) { return <li {...useReplyRow()}>{name}</li>; }
  const Trail = ({ rows }: { rows: string[] }) => <TurnArrivalProvider><ul>{rows.map((name) => <Row key={name} name={name} />)}</ul></TurnArrivalProvider>;
  const view = render(<Trail rows={["Read saved notes"]} />);
  expect(screen.getByText("Read saved notes")).toHaveClass("reply-row");
  expect(screen.getByText("Read saved notes")).not.toHaveAttribute("data-enter");
  view.rerender(<Trail rows={["Read saved notes", "Searched the web"]} />);
  expect(screen.getByText("Searched the web")).toHaveAttribute("data-enter");
  expect(screen.getByText("Read saved notes")).not.toHaveAttribute("data-enter");
});
