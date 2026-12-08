import { useLayoutEffect, useRef, useState } from "react";

/**
 * The reveal governor (DIRECTION 8.2). Text arrives at the provider's pace, in
 * bursts and stalls; the reader sees it at an even pace about half a second
 * behind. Each frame the reveal rate eases toward the rate that drains the
 * backlog in half a second, and whole words are released from a budget, so a
 * stall shorter than the lag is invisible and a burst is spread out.
 */
const LAG_SECONDS = 0.5;
/** Once the host has finished, the rest drains faster, so the end never crawls. */
const FINAL_SECONDS = 0.35;
const MIN_RATE = 40;
const MAX_RATE = 900;
const SMOOTHING_MS = 250;
/** A long unit (a link, a number) costs at most this much budget. */
const UNIT_COST = 24;
/** The commit waits for the last words at most this long after the host finished. */
export const DRAIN_LIMIT_MS = 400;
/** Reduced motion: whole sentences or blocks, at most four updates a second. */
export const REDUCED_EVERY_MS = 250;
/**
 * No animation frame for this long means the display is not painting. A hitch
 * and a 30 Hz frame (about 33 ms) stay on animation frames. WKWebView can
 * report a visible, focused document while delivering no frames at all.
 * The reveal then keeps pace on a short timer and returns to animation
 * frames when one arrives.
 */
const FRAME_GAP_MS = 200;
/** How often the reveal moves while frames are absent. */
const TIMER_BEAT_MS = 32;

const words = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : undefined;
const motionQuery = "(prefers-reduced-motion: reduce)";
const reducedMotion = () => typeof window !== "undefined" && !!window.matchMedia?.(motionQuery).matches;

/**
 * Where the next reveal unit ends: one word (one eojeol in Korean) with the
 * spaces and punctuation before it. Null while the last word may still grow.
 */
export function nextUnitEnd(text: string, from: number, complete: boolean): number | null {
  if (from >= text.length) return null;
  const window = text.slice(from, from + 200);
  if (!words) {
    const match = /^\s*\S+/u.exec(window);
    const end = from + (match ? match[0].length : window.length);
    return end >= text.length && !complete ? null : end;
  }
  let end = from;
  for (const part of words.segment(window)) {
    end = from + part.index + part.segment.length;
    if (part.isWordLike) return end >= text.length && !complete ? null : end;
  }
  return end;
}

/** The last sentence or block end in `text` after `from`; reduced motion reveals up to it. */
export function lastSentenceEnd(text: string, from: number, settled = false): number {
  // The provider may pause after punctuation without sending a following space.
  // Give a split number like "3." + "5" the same grace period as a growing word.
  if (settled && from < text.length && /[.?!。)]$/u.test(text)) return text.length;
  let found = -1;
  for (const match of text.slice(from).matchAll(/[.?!。)](?=\s)|\n/gu)) found = from + match.index + match[0].length;
  return found;
}

type Options = {
  /** The host is still sending this text. */
  live: boolean;
  /** Stop or failure confirmed: everything received shows at once, with no fade. */
  halted?: boolean;
  /** A stop was requested: nothing more is revealed until the host confirms. */
  paused?: boolean;
  /** The segment mounted while the reader watched; one that mounts with text (a resumed run) shows it at once. */
  arrived?: boolean;
  /** Called once when the host has finished and every word received is shown. */
  onDrained?: () => void;
};

export type PacedText = {
  text: string;
  /** Words are still being revealed. Streaming holds stay up until this is false. */
  animating: boolean;
  /** Opacity word fade. Off when the display is not delivering frames, so the text stays visible. */
  fade: boolean;
};

export function usePacedText(text: string, { live, halted = false, paused = false, arrived = false, onDrained }: Options): PacedText {
  const [revealed, setRevealed] = useState(() => (live && arrived ? 0 : text.length));
  // False after a long gap with no frame. The word fade starts at opacity zero
  // and would hide the answer on a display that is not painting.
  const [painting, setPainting] = useState(true);
  const state = useRef({
    text,
    revealed: live && arrived ? 0 : text.length,
    rate: 0,
    budget: 0,
    live,
    paused,
    endedAt: null as number | null,
    lastChunk: -Infinity,
    grewAt: performance.now(),
    frame: undefined as number | undefined,
    fallback: undefined as number | undefined,
    generation: 0,
    painting: true,
    last: 0,
  });
  const drained = useRef(onDrained);
  drained.current = onDrained;

  useLayoutEffect(() => {
    const current = state.current;
    const appended = text.startsWith(current.text.slice(0, current.revealed));
    if (text.length !== current.text.length) current.grewAt = performance.now();
    current.text = text;
    current.live = live;
    current.paused = paused;
    if (!live && current.endedAt === null) current.endedAt = performance.now();
    if (live) current.endedAt = null;
    const publish = (value: number) => {
      if (current.revealed === value) return;
      current.revealed = value;
      setRevealed(value);
    };
    const stop = () => {
      current.generation += 1;
      if (current.frame !== undefined) cancelAnimationFrame(current.frame);
      current.frame = undefined;
      if (current.fallback !== undefined) window.clearTimeout(current.fallback);
      current.fallback = undefined;
    };
    const tick = (now: number) => {
      const dt = Math.min(64, Math.max(0, now - current.last));
      current.last = now;
      const value = current.text;
      const final = !current.live;
      if (current.paused) return;
      const settled = final || now - current.grewAt >= LAG_SECONDS * 1_000;
      if (reducedMotion()) {
        if (now - current.lastChunk >= REDUCED_EVERY_MS) {
          const end = final ? value.length : lastSentenceEnd(value, current.revealed, settled);
          if (end > current.revealed) { current.lastChunk = now; publish(end); }
        }
      } else {
        const backlog = value.length - current.revealed;
        let goal = backlog <= 0 ? 0 : Math.min(MAX_RATE, Math.max(MIN_RATE, backlog / LAG_SECONDS));
        if (final && backlog > 0) goal = Math.max(goal, backlog / FINAL_SECONDS);
        current.rate += (goal - current.rate) * (1 - Math.exp(-dt / SMOOTHING_MS));
        current.budget += current.rate * dt / 1_000;
        let at = current.revealed;
        for (;;) {
          const end = nextUnitEnd(value, at, settled);
          if (end === null) { current.budget = Math.min(current.budget, value.length - at); break; }
          const cost = Math.min(end - at, UNIT_COST);
          if (current.budget < cost) break;
          current.budget -= cost;
          at = end;
        }
        publish(at);
      }
      if (current.revealed < current.text.length) schedule();
      else stop();
    };
    // One frame request stays outstanding. A frame cancels the timer and resumes
    // smooth pacing. The timer never cancels that request, so a 30 Hz display
    // and a display that starts painting again can win back.
    function armProbe() {
      if (current.frame !== undefined) return;
      const generation = current.generation;
      current.frame = requestAnimationFrame((now) => {
        if (generation !== current.generation) return;
        current.frame = undefined;
        if (current.fallback !== undefined) window.clearTimeout(current.fallback);
        current.fallback = undefined;
        current.generation += 1;
        if (!current.painting) {
          current.painting = true;
          setPainting(true);
        }
        tick(now);
      });
    }
    function schedule() {
      armProbe();
      const generation = current.generation;
      if (current.fallback !== undefined) window.clearTimeout(current.fallback);
      current.fallback = window.setTimeout(() => {
        if (generation !== current.generation) return;
        current.fallback = undefined;
        if (current.painting) {
          current.painting = false;
          setPainting(false);
        }
        tick(performance.now());
      }, current.painting ? FRAME_GAP_MS : TIMER_BEAT_MS);
    }
    if (halted || !appended || (typeof document !== "undefined" && document.hidden)) {
      stop();
      publish(text.length);
      return;
    }
    if (paused) { stop(); return; }
    if (current.revealed >= text.length) return;
    // A frame probe alone must not block the timer. Both handles mean a beat
    // is already coming and will see this text.
    if (current.frame === undefined || current.fallback === undefined) {
      current.last = performance.now();
      schedule();
    }
    if (current.endedAt === null) return;
    // The deadline belongs to the reveal. Flush the last words even when the
    // next pacing frame lands later, then release the parent after the prose commits.
    const deadline = window.setTimeout(() => {
      stop();
      publish(current.text.length);
    }, Math.max(0, DRAIN_LIMIT_MS - (performance.now() - current.endedAt)));
    return () => window.clearTimeout(deadline);
  }, [text, live, halted, paused]);

  useLayoutEffect(() => () => {
    const current = state.current;
    current.generation += 1;
    if (current.frame !== undefined) cancelAnimationFrame(current.frame);
    current.frame = undefined;
    if (current.fallback !== undefined) window.clearTimeout(current.fallback);
    current.fallback = undefined;
  }, []);

  const shown = halted ? text.length : Math.min(revealed, text.length);
  const done = !live && shown >= text.length;
  useLayoutEffect(() => { if (done) drained.current?.(); }, [done]);
  const animating = !halted && !done;
  // Skip only the opacity fade when the display is not painting. Streaming
  // holds follow `animating`, which stays on while the host is still sending.
  return { text: text.slice(0, shown), animating, fade: animating && painting };
}
