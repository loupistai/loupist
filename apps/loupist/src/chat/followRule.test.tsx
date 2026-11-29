import { act, fireEvent, render, screen } from "@testing-library/react";
import { Conversation, ConversationContent } from "@/components/ai-elements/conversation";
import { ChatStatusPill } from "@/components/chat/ChatStatusPill";
import { follow, followsEnd, keepsPlace, makesRoom, offersJump, onLayout, type FollowEvent, type FollowState } from "./followRule";

const scrolled = (up: boolean, atEnd: boolean, running = true): FollowEvent => ({ type: "scrolled", up, atEnd, running });

describe("the follow rule", () => {
  const rows: Array<{ name: string; from: FollowState; event: FollowEvent; to: FollowState }> = [
    { name: "a settled chat opens pinned to its end", from: "pinned", event: { type: "opened", running: false }, to: "pinned" },
    { name: "a chat opened while its reply runs is not followed", from: "pinned", event: { type: "opened", running: true }, to: "released" },
    { name: "a sent question puts the reader at the live edge", from: "released", event: { type: "sent" }, to: "edge" },
    { name: "Jump to latest follows", from: "released", event: { type: "jump" }, to: "following" },
    { name: "opening something releases a follower", from: "following", event: { type: "hold" }, to: "released" },
    { name: "opening something ends the room made after a send", from: "edge", event: { type: "hold" }, to: "released" },
    { name: "upward input releases before the scroll it causes", from: "following", event: { type: "input", upward: true }, to: "released" },
    { name: "upward input unpins a settled thread", from: "pinned", event: { type: "input", upward: true }, to: "released" },
    { name: "any input ends the room made after a send", from: "edge", event: { type: "input", upward: false }, to: "released" },
    { name: "downward input leaves a follower following", from: "following", event: { type: "input", upward: false }, to: "following" },
    { name: "scrolling up by any amount releases", from: "following", event: scrolled(true, false), to: "released" },
    { name: "scrolling up releases even at the very end of a short thread", from: "following", event: scrolled(true, true), to: "released" },
    { name: "returning to the very end of a running reply resumes", from: "released", event: scrolled(false, true), to: "following" },
    { name: "returning to the very end of a settled thread pins it", from: "released", event: scrolled(false, true, false), to: "pinned" },
    { name: "scrolling down short of the end stays released", from: "released", event: scrolled(false, false), to: "released" },
    { name: "leaving the end of a pinned thread unpins it", from: "pinned", event: scrolled(false, false, false), to: "released" },
    { name: "scrolling down while following keeps following", from: "following", event: scrolled(false, false), to: "following" },
  ];
  it.each(rows)("$name", ({ from, event, to }) => { expect(follow(from, event)).toBe(to); });

  it("moves the page by itself in exactly one way per state", () => {
    expect((["pinned", "edge", "following", "released"] as const).map((state) => [followsEnd(state), makesRoom(state), keepsPlace(state)])).toEqual([
      [false, false, false], [false, true, true], [true, false, false], [false, false, true],
    ]);
  });

  it("never moves a released reader for a new layout, whatever caused it", () => {
    for (const wasAtEnd of [true, false]) for (const resized of [true, false]) for (const running of [true, false]) {
      expect(onLayout("released", { wasAtEnd, displaced: false, resized, returned: false, running })).toBe("keep-place");
      expect(onLayout("edge", { wasAtEnd, displaced: false, resized, returned: false, running })).toBe("keep-place");
    }
    expect(onLayout("pinned", { wasAtEnd: false, displaced: false, resized: false, returned: false, running: false })).toBe("to-end");
    expect(onLayout("following", { wasAtEnd: false, displaced: false, resized: false, returned: false, running: true })).toBe("follow");
    expect(onLayout("following", { wasAtEnd: false, displaced: false, resized: false, returned: false, running: false })).toBe("to-end");
  });

  it("offers the jump only while the end is past the fold and the page is not following it", () => {
    expect(offersJump("released", 13, 12)).toBe(true);
    expect(offersJump("released", 12, 12)).toBe(false);
    expect(offersJump("following", 200, 12)).toBe(false);
    expect(offersJump("edge", 200, 12)).toBe(true);
  });
});

/** A thread with scripted geometry: jsdom has no layout, so the scroller's sizes and the blocks' offsets are given. */
function thread({ reducedMotion = true } = {}) {
  let height = 1000;
  let top = 0;
  const viewport = 400;
  const observers = new Set<() => void>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly callback: () => void) {}
    observe() { observers.add(this.callback); }
    disconnect() { observers.delete(this.callback); }
  });
  // Reduced motion lands every glide and follow step at once, so positions are read without waiting out an easing.
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: reducedMotion && query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }));
  const content = (prompt: string, running: boolean) => <Conversation aria-label="Conversation" scrollResetKey={prompt} running={running} footer={<ChatStatusPill />}>
    <ConversationContent>
      <section data-turn="" data-turn-latest=""><article className="message user">Question</article><div className="turn-footer" /></section>
    </ConversationContent>
  </Conversation>;
  const original = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function () {
    const element = this as HTMLElement;
    if (element.getAttribute("role") === "log") return { top: 0, bottom: viewport, height: viewport, left: 0, right: 600, width: 600, x: 0, y: 0, toJSON() {} } as DOMRect;
    if (element.classList.contains("turn-footer")) return { top: height - top - 30, bottom: height - top, height: 30, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
    return original.call(this);
  };
  const result = render(content("first", false));
  const element = screen.getByRole("log");
  const writes: number[] = [];
  Object.defineProperties(element, {
    scrollHeight: { configurable: true, get: () => height },
    clientHeight: { configurable: true, get: () => viewport },
    clientWidth: { configurable: true, get: () => 600 },
    scrollTop: { configurable: true, get: () => top, set: (value: number) => { writes.push(value); top = Math.max(0, Math.min(value, height - viewport)); } },
  });
  const frames = (count = 4) => act(() => { vi.advanceTimersByTime(16 * count); });
  const layout = () => { act(() => { for (const callback of [...observers]) callback(); }); frames(); };
  return {
    element, writes,
    get top() { return top; },
    get end() { return height - viewport; },
    /** The reply runs (or stops running) under the same question. */
    run: (running: boolean) => { result.rerender(content("first", running)); frames(); },
    /** The reply grew, or a block of this height arrived, below everything on screen. */
    grow: (by: number) => { height += by; layout(); },
    /** The reader scrolls to a position with the wheel. */
    wheel: (to: number) => {
      fireEvent.wheel(element, { deltaY: to < top ? -120 : 120 });
      top = Math.max(0, Math.min(to, height - viewport));
      fireEvent.scroll(element);
      frames();
    },
    jump: () => screen.queryByRole("button", { name: "Jump to latest" }),
    restore: () => { HTMLElement.prototype.getBoundingClientRect = original; },
  };
}

describe("the thread under the rule", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance", "setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("follows the stream while the reader is at the bottom", () => {
    const t = thread();
    try {
      t.run(true);
      t.wheel(t.end);
      t.grow(300);
      expect(t.top).toBe(t.end);
      t.grow(40);
      expect(t.top).toBe(t.end);
      expect(t.jump()).toBeNull();
    } finally { t.restore(); }
  });

  it("releases on any upward scroll and never pulls the reader down while the reply grows", () => {
    const t = thread();
    try {
      t.run(true);
      t.wheel(t.end);
      t.wheel(t.end - 1);
      const place = t.top;
      t.writes.length = 0;
      for (let burst = 0; burst < 20; burst += 1) t.grow(120);
      expect(t.top).toBe(place);
      expect(t.writes).toEqual([]);
      expect(t.jump()).toBeVisible();
    } finally { t.restore(); }
  });

  it("resumes when the reader returns to the very end, and not a pixel before", () => {
    const t = thread();
    try {
      t.run(true);
      t.wheel(t.end);
      t.wheel(200);
      t.grow(200);
      t.wheel(t.end - 40);
      t.grow(200);
      expect(t.top).toBe(t.end - 240);
      t.wheel(t.end);
      t.grow(200);
      expect(t.top).toBe(t.end);
      expect(t.jump()).toBeNull();
    } finally { t.restore(); }
  });

  it("does not move the page when the reply finishes while the reader is higher up", () => {
    const t = thread();
    try {
      t.run(true);
      t.wheel(t.end);
      t.wheel(150);
      t.grow(500);
      t.writes.length = 0;
      t.run(false);
      // The commit and the settled row change the turn's height once more.
      t.grow(44);
      expect(t.top).toBe(150);
      expect(t.writes).toEqual([]);
      expect(t.jump()).toBeVisible();
    } finally { t.restore(); }
  });

  it("keeps a released reader still when a tall table arrives, and takes a follower to its end", () => {
    const t = thread();
    try {
      t.run(true);
      t.wheel(t.end);
      t.wheel(300);
      t.writes.length = 0;
      t.grow(1_400);
      expect(t.top).toBe(300);
      expect(t.writes).toEqual([]);
      fireEvent.click(t.jump()!);
      act(() => { vi.advanceTimersByTime(64); });
      expect(t.top).toBe(t.end);
      t.grow(1_400);
      expect(t.top).toBe(t.end);
    } finally { t.restore(); }
  });

  it("writes the scroll position at most once per frame while it follows a burst of growth", () => {
    const t = thread({ reducedMotion: false });
    try {
      t.run(true);
      t.wheel(t.end);
      fireEvent.click(t.jump() ?? document.body);
      t.writes.length = 0;
      let frames = 0;
      // Ten bursts of growth, four frames apart, as a table or a run of rows lands.
      for (let burst = 0; burst < 10; burst += 1) {
        t.grow(180);
        frames += 4;
      }
      for (; t.top < t.end && frames < 400; frames += 1) act(() => { vi.advanceTimersByTime(16); });
      expect(t.top).toBe(t.end);
      expect(t.writes.length).toBeLessThanOrEqual(frames);
      // Each step goes toward the end and never past it.
      expect(t.writes.every((value, index) => index === 0 || value >= t.writes[index - 1]!)).toBe(true);
    } finally { t.restore(); }
  });
});
