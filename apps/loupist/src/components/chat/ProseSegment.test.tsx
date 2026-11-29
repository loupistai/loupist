import { act, render } from "@testing-library/react";
import { useEffect, useState } from "react";
import { TurnArrivalProvider } from "./turnMotion";

const renderer = vi.hoisted(() => ({
  warm: undefined as undefined | (() => void),
  props: undefined as undefined | { text?: string; isAnimating?: boolean; fade?: boolean },
}));

// The real renderer loads lazily: plain text first, Streamdown's table frame on a later commit.
vi.mock("./SafeMessageResponse", () => ({
  SafeMessageResponse: (props: { text?: string; isAnimating?: boolean; fade?: boolean }) => {
    renderer.props = props;
    const [ready, setReady] = useState(false);
    useEffect(() => { renderer.warm = () => setReady(true); }, []);
    if (!ready) return <p>Segment results</p>;
    return <div data-streamdown="table-wrapper"><div data-testid="frame"><table data-streamdown="table"><tbody><tr><td>1,204.5</td></tr></tbody></table></div></div>;
  },
}));

it("fades a table that mounts after the answer and scrolls inside Streamdown's own frame", async () => {
  const { ProseSegment } = await import("./ProseSegment");
  const view = render(<ProseSegment text="| a |" streaming={false} tone="answer" />);
  const scrollWidth = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) { return this.dataset.testid === "frame" ? 948 : 760; });
  const clientWidth = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(760);
  try {
    await act(async () => { renderer.warm?.(); });
    const wrapper = view.container.querySelector('[data-streamdown="table-wrapper"]');
    expect(wrapper).toHaveAttribute("data-overflows");
  } finally {
    scrollWidth.mockRestore();
    clientWidth.mockRestore();
  }
});

it("keeps streaming holds and shows the words when the display delivers no frames", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  try {
    const { ProseSegment } = await import("./ProseSegment");
    const text = "Fixture checkpoint approved.";
    const view = render(<TurnArrivalProvider><span /></TurnArrivalProvider>);
    await act(async () => {});
    view.rerender(<TurnArrivalProvider><ProseSegment text="" streaming tone="answer" /></TurnArrivalProvider>);
    view.rerender(<TurnArrivalProvider><ProseSegment text={text} streaming tone="answer" /></TurnArrivalProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    const content = view.container.querySelector(".message-content");
    expect(content).toHaveAttribute("data-streaming");
    expect(content).not.toHaveAttribute("data-fade");
    expect(view.container.querySelector(".message-table-pending")).toBeNull();
    expect(renderer.props).toMatchObject({ text, isAnimating: true, fade: false });
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
