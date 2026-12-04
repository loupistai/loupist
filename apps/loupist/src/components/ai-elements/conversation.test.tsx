import { act, fireEvent, render, screen } from "@testing-library/react";
import { memo, Suspense, useEffect, type ReactNode } from "react";
import { ChatStatusPill } from "../chat/ChatStatusPill";
import { anchorDelta, Conversation, ConversationContent, roomDelta, useConversationScroll } from "./conversation";

// Every connected observer hears a resize, in the order they were connected, as the browser delivers them.
const observers = new Set<() => void>();
const resize = () => { for (const callback of [...observers]) callback(); };
const frame = () => act(() => { vi.advanceTimersByTime(16); });
const deliverResize = () => {
  act(() => resize());
  frame();
  frame();
};

const view = { top: 0, bottom: 400, height: 400 };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance", "setTimeout", "clearTimeout"] });
  // Reduced motion makes every glide land in one step, so positions can be read at once.
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }));
  observers.clear();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly callback: () => void) {}
    observe() { observers.add(this.callback); }
    disconnect() { observers.delete(this.callback); }
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("where the page goes", () => {
  it("puts a sent question 16 px under the top, or a tall one's bottom at 40%", () => {
    expect(anchorDelta({ top: 300, bottom: 340, height: 40 }, view)).toBe(284);
    expect(anchorDelta({ top: 300, bottom: 600, height: 300 }, view)).toBe(440);
  });

  it("gives new prose the lower 60% of the viewport, shows a card whole with room for the live line, and never moves up", () => {
    expect(roomDelta("prose", { top: 300, bottom: 326, height: 26 }, view)).toBe(140);
    expect(roomDelta("prose", { top: 120, bottom: 146, height: 26 }, view)).toBe(0);
    expect(roomDelta("card", { top: 200, bottom: 440, height: 240 }, view)).toBe(96);
    expect(roomDelta("card", { top: 200, bottom: 700, height: 500 }, view)).toBe(184);
    expect(roomDelta("card", { top: 20, bottom: 60, height: 40 }, view)).toBe(0);
  });
});

function Blocks({ onReady }: { onReady: (append: (kind: "prose" | "card") => void, hold: () => void, jump: () => void) => void }) {
  const conversation = useConversationScroll();
  useEffect(() => {
    onReady((kind) => conversation?.blockAppended(document.getElementById("block")!, kind), () => conversation?.holdScrollPosition(), () => conversation?.jumpToLatest());
  });
  return null;
}

function thread({ running = false, wholePixels = false, readingAnchor = false, fractional = false, followBottomOnSend = false }: {
  running?: boolean;
  wholePixels?: boolean;
  readingAnchor?: boolean;
  fractional?: boolean;
  followBottomOnSend?: boolean;
} = {}) {
  const actions = { append: (_kind: "prose" | "card") => {}, hold: () => {}, jump: () => {} };
  // The app opens its lazy pages inside one Suspense boundary that also holds the thread.
  const content = (prompt: string, live = running, extra?: ReactNode) => <Suspense fallback={null}><Conversation aria-label="Conversation" scrollResetKey={prompt} running={live} followBottomOnSend={followBottomOnSend} footer={<ChatStatusPill />}>
    <ConversationContent>
      <section data-turn="" data-turn-latest=""><article className="message user">Question</article><div id="block" />{extra}</section>
      <Blocks onReady={(append, hold, jump) => Object.assign(actions, { append, hold, jump })} />
    </ConversationContent>
  </Conversation></Suspense>;
  let height = 1000;
  let viewport = 400;
  let top = 0;
  let maxScroll = Infinity;
  let width = 600.25;
  const layoutReads = vi.fn();
  const scrollWrites = vi.fn();
  // Where the scroller's top edge sits: context above the thread moves it.
  let edgeAt = 0;
  let questionAt = readingAnchor ? 100 : 900;
  let blockAt = 950;
  // A full-page view covers the thread (`display: none`): no box, every measure zero, writes ignored.
  let hidden = false;
  const define = (element: Element) => {
    Object.defineProperties(element, {
      scrollHeight: { configurable: true, get: () => hidden ? 0 : height },
      clientHeight: { configurable: true, get: () => hidden ? 0 : viewport },
      clientWidth: { configurable: true, get: () => fractional ? (width = 1201 - width) : 600 },
      scrollTop: { configurable: true, get: () => hidden ? 0 : top, // WKWebView keeps scrollTop in whole pixels: a smaller step is dropped.
      set: (value) => {
        scrollWrites(value);
        if (!hidden) top = Math.max(0, Math.min(wholePixels ? Math.floor(value) : value, height - viewport, maxScroll));
      } },
    });
  };
  // jsdom has no layout: give the scroller, the question and the appended block their geometry before the first layout effect.
  const original = HTMLElement.prototype.getBoundingClientRect;
  Object.defineProperty(HTMLElement.prototype, "offsetTop", { configurable: true, get() { return hidden ? 0 : (this as HTMLElement).id === "block" ? blockAt : (this as HTMLElement).classList.contains("user") ? questionAt : 0; } });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get() {
    if (hidden) return 0;
    const element = this as HTMLElement;
    if (readingAnchor && element.hasAttribute("data-turn")) return height;
    return element.id === "block" ? 26 : 40;
  } });
  HTMLElement.prototype.getBoundingClientRect = function () {
    if (hidden) return original.call(this);
    if ((this as HTMLElement).getAttribute("role") === "log") {
      layoutReads();
      return { top: edgeAt, bottom: edgeAt + viewport, height: viewport, left: 0, right: 600, width: 600, x: 0, y: 0, toJSON() {} } as DOMRect;
    }
    if ((this as HTMLElement).classList.contains("turn-footer")) return { top: height - top - 30, bottom: height - top, height: 30, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
    return original.call(this);
  };
  const result = render(content("first"));
  const element = screen.getByRole("log");
  define(element);
  return {
    element,
    actions,
    layoutReads,
    scrollWrites,
    clamp: (limit: number) => { maxScroll = limit; },
    sendPrompt: (prompt = "second", at = 1000, total = 1400) => { questionAt = at; height = total; result.rerender(content(prompt, true)); },
    rerender: (live: boolean, extra?: ReactNode, prompt = "second") => result.rerender(content(prompt, live, extra)),
    /** A full-page Map or Lens covers the thread, or uncovers it; WebKit may drop the position meanwhile. */
    hide: (on: boolean, scrollBeforeResize = false) => {
      hidden = on;
      if (!on) {
        top = 0;
        if (scrollBeforeResize) fireEvent.scroll(element);
      }
      deliverResize();
    },
    grow: (next: number) => { height = next; deliverResize(); },
    moveBlock: (next: number) => { blockAt = next; },
    /** Context above the thread takes `rows` px: the scroller's top edge moves down and its viewport shrinks by as much. */
    contextAbove: (rows: number) => { viewport += edgeAt - rows; edgeAt = rows; },
    restore: () => { HTMLElement.prototype.getBoundingClientRect = original; delete (HTMLElement.prototype as { offsetTop?: number }).offsetTop; delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight; },
  };
}

const jump = () => screen.queryByRole("button", { name: "Jump to latest" });

describe("anchored reading", () => {
  it("puts the sent question at the top, then stays put while the reply grows", () => {
    const t = thread();
    try {
      t.sendPrompt();
      expect(t.element.scrollTop).toBe(1000 - 16);
      t.grow(1600);
      expect(t.element.scrollTop).toBe(984);
    } finally { t.restore(); }
  });

  it("makes room once when a block is appended, and not at all after the reader scrolls", () => {
    const t = thread();
    try {
      t.sendPrompt();
      t.grow(2000);
      t.moveBlock(984 + 300);
      act(() => t.actions.append("prose"));
      // The new prose starts no lower than 40% of the viewport.
      expect(t.element.scrollTop).toBe(984 + 300 - 160);
      fireEvent.wheel(t.element, { deltaY: 40 });
      t.moveBlock(1124 + 380);
      act(() => t.actions.append("card"));
      expect(t.element.scrollTop).toBe(1124);
    } finally { t.restore(); }
  });

  it("follows the end after Jump to latest and stops on upward input", () => {
    const t = thread();
    try {
      t.sendPrompt();
      t.grow(2400);
      fireEvent.scroll(t.element);
      fireEvent.click(jump()!);
      act(() => { vi.advanceTimersByTime(50); });
      expect(t.element.scrollTop).toBe(2000);
      expect(jump()).toBeNull();
      t.grow(2600);
      act(() => { vi.advanceTimersByTime(50); });
      expect(t.element.scrollTop).toBe(2200);
      fireEvent.wheel(t.element, { deltaY: -40 });
      t.grow(2800);
      act(() => { vi.advanceTimersByTime(50); });
      expect(t.element.scrollTop).toBe(2200);
    } finally { t.restore(); }
  });

  it("keeps following through a saving resize that WebKit scrolls before reporting", () => {
    const t = thread();
    try {
      t.sendPrompt();
      t.grow(2400);
      fireEvent.wheel(t.element, { deltaY: 200 });
      t.element.scrollTop = 2000;
      fireEvent.scroll(t.element);
      act(() => { vi.advanceTimersByTime(500); });
      // The scroll viewport shifts to an earlier position as the saving footer appears.
      t.element.scrollTop = 1972;
      t.grow(2500);
      fireEvent.scroll(t.element);
      expect(t.element.scrollTop).toBe(2100);
      t.rerender(false);
      t.grow(2800);
      expect(t.element.scrollTop).toBe(2400);
    } finally { t.restore(); }
  });

  it("pins an idle chat at the end again after the reader returns there", () => {
    const t = thread();
    try {
      deliverResize();
      fireEvent.wheel(t.element, { deltaY: -200 });
      t.element.scrollTop = 400;
      fireEvent.scroll(t.element);
      fireEvent.wheel(t.element, { deltaY: 200 });
      t.element.scrollTop = 600;
      fireEvent.scroll(t.element);
      t.grow(1300);
      expect(t.element.scrollTop).toBe(900);
    } finally { t.restore(); }
  });

  it("accepts a reader scroll back to the position of a superseded component write", () => {
    const t = thread();
    try {
      deliverResize();
      expect(t.element.scrollTop).toBe(600);
      // The scrollbar drag arrives before the event for the component's write.
      t.element.scrollTop = 400;
      fireEvent.scroll(t.element);
      t.element.scrollTop = 600;
      fireEvent.scroll(t.element);
      t.grow(1300);
      expect(t.element.scrollTop).toBe(900);
    } finally { t.restore(); }
  });

  it("holds the same reading block when earlier content rewraps and WebKit resets the scroll position", () => {
    const t = thread({ readingAnchor: true });
    try {
      t.moveBlock(700);
      t.grow(1800);
      fireEvent.wheel(t.element, { deltaY: -700 });
      t.element.scrollTop = 694;
      fireEvent.scroll(t.element);
      t.moveBlock(944);
      t.element.scrollTop = 0;
      t.grow(2044);
      fireEvent.scroll(t.element);
      expect(t.element.scrollTop).toBe(938);
    } finally { t.restore(); }
  });

  it("reaches the end while following when the scroller keeps whole pixels, as WKWebView does", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
    const t = thread({ wholePixels: true });
    try {
      t.sendPrompt();
      act(() => { vi.advanceTimersByTime(400); });
      t.grow(2400);
      fireEvent.scroll(t.element);
      fireEvent.click(jump()!);
      act(() => { vi.advanceTimersByTime(3_000); });
      expect(t.element.scrollTop).toBe(2000);
    } finally { t.restore(); }
  });

  it("bounds reconciliation when the composer resizes and geometry rounds to fractional pixels", () => {
    const t = thread({ fractional: true, wholePixels: true });
    try {
      t.sendPrompt();
      expect(jump()).toBeNull();
      t.layoutReads.mockClear();
      t.scrollWrites.mockClear();
      t.contextAbove(45.625);
      t.rerender(true);
      expect(t.element.scrollTop).toBe(1029);
      act(() => { for (let i = 0; i < 10; i++) resize(); });
      act(() => { vi.advanceTimersByTime(160); });
      // The status update must not replay the layout effect. All ten resize
      // notifications fit in one deferred pass, with no second scroll write.
      expect(t.layoutReads.mock.calls.length).toBeLessThanOrEqual(6);
      expect(t.scrollWrites).toHaveBeenCalledTimes(1);
      expect(jump()).toBeVisible();
      expect(vi.getTimerCount()).toBe(0);
    } finally { t.restore(); }
  });

  it("stops following when the browser clamps a write and resumes on a new layout", () => {
    const t = thread({ wholePixels: true });
    try {
      t.sendPrompt();
      t.grow(2400);
      t.clamp(1700);
      fireEvent.click(jump()!);
      act(() => { vi.advanceTimersByTime(64); });
      expect(t.element.scrollTop).toBe(1700);
      t.scrollWrites.mockClear();
      act(() => { vi.advanceTimersByTime(320); });
      expect(t.scrollWrites).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      t.clamp(Infinity);
      t.grow(2600);
      expect(t.element.scrollTop).toBe(2200);
    } finally { t.restore(); }
  });

  it("stays idle when a viewport resize leaves the thread shorter than the viewport", () => {
    const t = thread({ fractional: true });
    try {
      t.grow(100.5);
      t.scrollWrites.mockClear();
      t.contextAbove(30.25);
      deliverResize();
      deliverResize();
      expect(t.element.scrollTop).toBe(0);
      expect(t.scrollWrites).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { t.restore(); }
  });

  it("never scrolls when the reader opens something or when it grows; only a new block makes room", () => {
    const t = thread();
    try {
      t.sendPrompt();
      t.grow(2400);
      fireEvent.click(jump()!);
      act(() => t.actions.hold());
      act(() => { vi.advanceTimersByTime(50); });
      const held = t.element.scrollTop;
      t.grow(3000);
      act(() => { vi.advanceTimersByTime(50); });
      expect(t.element.scrollTop).toBe(held);
    } finally { t.restore(); }
  });

  it("keeps what the reader sees in place when context above the thread grows or goes, also when the browser clamps first", () => {
    const t = thread();
    try {
      t.sendPrompt();
      expect(t.element.scrollTop).toBe(984);
      // A 62 px row appears above the thread (the inline rail's "Needs your answer"): the page moves down with it.
      t.contextAbove(62);
      deliverResize();
      expect(t.element.scrollTop).toBe(984 + 62);
      // The row goes once the question is answered. WKWebView first clamps the position to the larger viewport's range
      // (1400 - 400) and reports a scroll; the page goes back to where the reader's content stays put, and that is not the reader's scroll.
      t.contextAbove(0);
      t.element.scrollTop = t.element.scrollTop;
      expect(t.element.scrollTop).toBe(1000);
      fireEvent.scroll(t.element);
      frame();
      expect(t.element.scrollTop).toBe(984);
      // Still the page's own position: a new block makes room as before.
      t.grow(2000);
      t.moveBlock(984 + 300);
      act(() => t.actions.append("prose"));
      expect(t.element.scrollTop).toBe(984 + 300 - 160);
    } finally { t.restore(); }
  });

  it("corrects in the commit that changes the context above the thread, before a resize is observed", () => {
    const t = thread();
    try {
      t.sendPrompt();
      t.contextAbove(45);
      t.rerender(true);
      expect(t.element.scrollTop).toBe(984 + 45);
      // The turn's room is sized for the smaller viewport in the same commit, so a later resize cannot clamp the position.
      expect(t.element.style.getPropertyValue("--turn-viewport")).toBe("355px");
    } finally { t.restore(); }
  });

  it("keeps the page still when context above it changes while a glide makes room, then finishes that glide", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
    const t = thread();
    try {
      t.sendPrompt();
      act(() => { vi.advanceTimersByTime(400); });
      expect(Math.abs(t.element.scrollTop - 984)).toBeLessThan(1);
      t.grow(2400);
      t.moveBlock(984 + 300);
      act(() => t.actions.append("prose"));
      // The question card's "Needs your answer" row arrives in the same moment: the page starts from where the content stays.
      t.contextAbove(45);
      t.rerender(true);
      expect(Math.abs(t.element.scrollTop - (984 + 45))).toBeLessThan(1);
      act(() => { vi.advanceTimersByTime(400); });
      expect(Math.abs(t.element.scrollTop - (984 + 300 - 160))).toBeLessThan(1);
    } finally { t.restore(); }
  });

  it("freezes scrollTop when a hold arrives during an active send glide", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
    const t = thread();
    try {
      t.grow(1400);
      t.sendPrompt("second", 1500, 2300);
      frame();
      const pos = t.element.scrollTop;
      act(() => t.actions.hold());
      act(() => { vi.advanceTimersByTime(500); });
      expect(t.element.scrollTop).toBe(pos);
    } finally { t.restore(); }
  });

  it("keeps a thread opened at its end at its end when context above it changes", () => {
    const t = thread();
    try {
      deliverResize();
      expect(t.element.scrollTop).toBe(600);
      t.contextAbove(45);
      deliverResize();
      expect(t.element.scrollTop).toBe(1000 - 355);
    } finally { t.restore(); }
  });

  /** A sent question at the top under a 56 px header, as the chat sits under its sub-header: the page is at 984. */
  const readUnderHeader = () => {
    const t = thread();
    t.contextAbove(56);
    deliverResize();
    t.sendPrompt();
    expect(t.element.scrollTop).toBe(984);
    return t;
  };

  it("keeps the reader's place and adds no room while a full-page World or Lens hides the thread", () => {
    const t = readUnderHeader();
    try {
      const turn = t.element.querySelector<HTMLElement>("[data-turn]")!;
      t.hide(true);
      // The reply commits while the Map is open.
      t.rerender(false);
      expect(turn.style.minHeight).toBe("");
      expect(t.element.style.getPropertyValue("--turn-viewport")).not.toBe("0px");
      t.hide(false, true);
      expect(t.element.scrollTop).toBe(984);
      expect(turn.style.minHeight).toBe("");
      // The next question still glides to 16 px under the top.
      t.sendPrompt("third", 1500, 2400);
      expect(t.element.scrollTop).toBe(1500 - 16);
    } finally { t.restore(); }
  });

  it("puts a question sent while the thread was hidden at the top once it shows", () => {
    const t = readUnderHeader();
    try {
      t.hide(true);
      t.sendPrompt("third", 1500, 2400);
      t.hide(false);
      expect(t.element.scrollTop).toBe(1500 - 16);
    } finally { t.restore(); }
  });

  it("does not reopen the thread at its end when a lazy page's Suspense fallback shows it again", async () => {
    const t = readUnderHeader();
    try {
      t.hide(true);
      // Opening the Map loads its page: the boundary shows its fallback, then the thread again, still hidden behind the Map.
      let loaded = false;
      let load!: () => void;
      const page = new Promise<void>((resolve) => { load = resolve; });
      function LazyPage() { if (!loaded) throw page; return null; }
      t.rerender(false, <LazyPage />);
      await act(async () => { loaded = true; load(); await page; });
      t.hide(false);
      expect(t.element.scrollTop).toBe(984);
    } finally { t.restore(); }
  });

  it("opens a settled thread at its end and keeps it there while late content arrives", () => {
    const t = thread();
    try {
      expect(t.element.scrollTop).toBe(0);
      deliverResize();
      expect(t.element.scrollTop).toBe(600);
      t.grow(1300);
      expect(t.element.scrollTop).toBe(900);
    } finally { t.restore(); }
  });
});

it("draws the jump control in the dock under the thread, and updates it without rerendering consumers of scroll actions", () => {
  const renders = vi.fn();
  const Actions = memo(function Actions() {
    renders();
    useConversationScroll();
    return null;
  });
  const t = thread();
  try {
    t.rerender(false, <Actions />);
    const count = renders.mock.calls.length;
    act(() => t.actions.hold());
    t.grow(1600);
    fireEvent.scroll(t.element);
    expect(jump()).toBeVisible();
    expect(jump()!.closest(".conversation-dock")).not.toBeNull();
    expect(renders).toHaveBeenCalledTimes(count);
  } finally { t.restore(); }
});

it("flags the thread as scrolled while anything sits under the chat sub-header", () => {
  const t = thread();
  try {
    deliverResize();
    expect(t.element).toHaveAttribute("data-scrolled");
    t.element.scrollTop = 0;
    fireEvent.scroll(t.element);
    expect(t.element).not.toHaveAttribute("data-scrolled");
  } finally { t.restore(); }
});

it("auto-scrolls Bot to the bottom on send even if previously scrolled up, clears stale turn reserve, and hides Jump to latest", () => {
  const t = thread({ followBottomOnSend: true });
  try {
    deliverResize();
    expect(t.element.scrollTop).toBe(600);
    // Simulate a reader scrolled up and a stale inline minHeight left on a turn.
    const turn = t.element.querySelector<HTMLElement>("[data-turn]")!;
    turn.style.minHeight = "920px";
    fireEvent.wheel(t.element, { deltaY: -300 });
    t.element.scrollTop = 250;
    fireEvent.scroll(t.element);
    frame();
    expect(jump()).toBeVisible();

    // User sends a follow-up in Bot ("이번 일회성으로 해"): Bot jumps to bottom, follows growth, and hides the jump pill.
    t.sendPrompt("follow-up", 1100, 1500);
    frame();
    expect(turn.style.minHeight).toBe("");
    expect(t.element.scrollTop).toBe(1100);
    expect(jump()).toBeNull();

    // Streaming growth keeps following the bottom with no stuck jump pill.
    t.grow(1900);
    frame();
    expect(t.element.scrollTop).toBe(1500);
    expect(jump()).toBeNull();
  } finally { t.restore(); }
});

it("clears Jump to latest once the reader scrolls down to the real content end even under data-turn-reserve", () => {
  let contentBottom = 680;
  const original = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function () {
    const el = this as HTMLElement;
    if (el.getAttribute("role") === "log") {
      return { top: 0, bottom: 400, height: 400, left: 0, right: 600, width: 600, x: 0, y: 0, toJSON() {} } as DOMRect;
    }
    if (el.classList.contains("message")) {
      return { top: contentBottom - 160, bottom: contentBottom, height: 160, left: 0, right: 600, width: 600, x: 0, y: contentBottom - 160, toJSON() {} } as DOMRect;
    }
    return original.call(this);
  };
  try {
    render(
      <Conversation aria-label="Conversation" footer={<ChatStatusPill />}>
        <ConversationContent className="conversation-content">
          <section className="turn" data-turn="" data-turn-latest="true" data-turn-reserve="true">
            <article className="message assistant">Reply card</article>
          </section>
          <div className="thread-selection-end" />
        </ConversationContent>
      </Conversation>,
    );
    const element = screen.getByRole("log");
    let top = 100;
    Object.defineProperties(element, {
      scrollHeight: { configurable: true, get: () => 1400 },
      clientHeight: { configurable: true, get: () => 400 },
      scrollTop: { configurable: true, get: () => top, set: (v: number) => { top = Math.max(0, Math.min(1000, v)); } },
    });
    deliverResize();

    // Reader is scrolled above real content end: Jump to latest shows.
    fireEvent.wheel(element, { deltaY: -100 });
    element.scrollTop = 100;
    contentBottom = 680;
    fireEvent.scroll(element);
    frame();
    expect(jump()).toBeVisible();

    // Reader scrolls down until real content end is above the fold, even though artificial reserve leaves scrollHeight > scrollTop + clientHeight.
    fireEvent.wheel(element, { deltaY: 320 });
    element.scrollTop = 420;
    contentBottom = 360;
    fireEvent.scroll(element);
    frame();
    expect(jump()).toBeNull();
  } finally {
    HTMLElement.prototype.getBoundingClientRect = original;
  }
});

it("honors a manual scroll to bottom during a pending resize and clears away instead of jumping back (P2-2)", () => {
  const t = thread({ followBottomOnSend: true });
  try {
    t.grow(2000);
    expect(t.element.scrollTop).toBe(1600);

    // Reader scrolls up to 200; Jump to latest (away) is shown.
    fireEvent.wheel(t.element, { deltaY: -800 });
    t.element.scrollTop = 200;
    fireEvent.scroll(t.element);
    frame();
    expect(jump()).toBeVisible();

    // Advance past INPUT_WINDOW_MS so a scrollbar drag / programmatic scroll has no recent wheel input.
    act(() => { vi.advanceTimersByTime(500); });

    // A layout change happens (viewport shrinks slightly / content grows) and resize is pending,
    // while the reader manually scrolls down to the bottom (1600).
    t.contextAbove(20);
    t.element.scrollTop = 1620;
    fireEvent.scroll(t.element);
    deliverResize();

    expect(t.element.scrollTop).toBe(1620);
    expect(jump()).toBeNull();
  } finally {
    t.restore();
  }
});

it("keeps following when a resize clamps the bottom after a downward wheel", () => {
  const t = thread({ followBottomOnSend: true });
  try {
    t.sendPrompt();
    deliverResize();
    expect(t.element.scrollTop).toBe(1000);

    fireEvent.wheel(t.element, { deltaY: 120 });
    // A taller viewport clamps scrollTop before the resize observer runs.
    t.contextAbove(-80);
    t.element.scrollTop = 1000;
    expect(t.element.scrollTop).toBe(920);
    fireEvent.scroll(t.element);
    deliverResize();
    t.grow(1700);
    expect(t.element.scrollTop).toBe(1220);
    expect(jump()).toBeNull();

    fireEvent.wheel(t.element, { deltaY: -120 });
    t.element.scrollTop = 1100;
    fireEvent.scroll(t.element);
    t.grow(1900);
    expect(t.element.scrollTop).toBe(1100);
    expect(jump()).toBeVisible();

    fireEvent.wheel(t.element, { deltaY: 400 });
    t.element.scrollTop = 1420;
    fireEvent.scroll(t.element);
    t.grow(2100);
    expect(t.element.scrollTop).toBe(1620);
    expect(jump()).toBeNull();
  } finally { t.restore(); }
});
