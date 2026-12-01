import { useMemo, useRef } from "react";

/**
 * Whether the page may move by itself (docs/ui/chat-answer.md#scroll). The thread
 * measures and writes; this decides. One state, changed only by `follow`:
 *
 * - `pinned`: a settled thread opened at its end stays at its end while late content arrives.
 * - `edge`: a question was just sent. The page stays where the send put it; each block
 *   appended to the reply may make room for itself once. Growth alone moves nothing.
 * - `following`: the reader is at the very end of a running reply (or pressed Jump to
 *   latest, or End): the end stays in view.
 * - `released`: the reader scrolled up, by any amount, or opened something. Nothing
 *   moves the page until they return to the very end or ask to jump.
 */
export type FollowState = "pinned" | "edge" | "following" | "released";

export type FollowEvent =
  /** The thread shows a chat for the first time: at its end when settled, at the latest question when a reply runs. */
  | { type: "opened"; running: boolean }
  /** The reader sent a question. When `followEnd` is true (bottom-origin Bot send), stay following the live end. */
  | { type: "sent"; followEnd?: boolean }
  /** Jump to latest, or End while a reply runs. */
  | { type: "jump" }
  /** The reader opened or pinned something in the thread. */
  | { type: "hold" }
  /** Wheel, touch, key or scrollbar input before the scroll it causes; `upward` when it asks to go up. */
  | { type: "input"; upward: boolean }
  /** A scroll the reader caused. `atEnd`: within the tolerance of the very end. */
  | { type: "scrolled"; up: boolean; atEnd: boolean; running: boolean };

export function follow(state: FollowState, event: FollowEvent): FollowState {
  switch (event.type) {
    case "opened": return event.running ? "released" : "pinned";
    case "sent": return event.followEnd ? "following" : "edge";
    case "jump": return "following";
    case "hold": return "released";
    case "input":
      // Any input ends the send's own room-making; upward input releases at once, before the scroll it causes.
      if (event.upward) return "released";
      return state === "edge" ? "released" : state;
    case "scrolled":
      if (event.up) return "released";
      if (event.atEnd) return event.running ? "following" : "pinned";
      // Leaving the end of a pinned thread, or moving at all after a send, is the reader's own place now.
      return state === "pinned" || state === "edge" ? "released" : state;
  }
}

/** The end of the reply stays in view as it grows. */
export const followsEnd = (state: FollowState) => state === "following";
/** The thread is held at its very end whatever changes. */
export const pinnedToEnd = (state: FollowState) => state === "pinned";
/** A block appended to the running reply may make room for itself, once. */
export const makesRoom = (state: FollowState) => state === "edge";
/** The reader's reading block is kept where it is through re-wraps and late content. */
export const keepsPlace = (state: FollowState) => state === "edge" || state === "released";
/** The jump control shows: the end is below the fold by more than `awayPx` and the page is not following it. */
export const offersJump = (state: FollowState, endBelowFold: number, awayPx: number) => endBelowFold > awayPx && !followsEnd(state);

/**
 * What a new layout does to the page, by the state: a pinned thread goes to its
 * end; a followed one too when it was at the end, was displaced, was resized, came
 * back from being hidden or stopped running, and otherwise glides after the end;
 * any other reader keeps their place.
 */
export function onLayout(state: FollowState, layout: { wasAtEnd: boolean; displaced: boolean; resized: boolean; returned: boolean; running: boolean }): "to-end" | "keep-place" | "follow" {
  if (pinnedToEnd(state)) return "to-end";
  if (!followsEnd(state)) return "keep-place";
  return layout.wasAtEnd || layout.displaced || layout.resized || layout.returned || !layout.running ? "to-end" : "follow";
}

export type FollowRule = {
  readonly state: FollowState;
  /** Applies an event; true when the state changed. */
  send: (event: FollowEvent) => boolean;
};

/** The thread's follow state, held outside React's render: scroll events must not re-render the thread. */
export function useFollowRule(initial: FollowState = "pinned"): FollowRule {
  const state = useRef(initial);
  return useMemo(() => ({
    get state() { return state.current; },
    send(event: FollowEvent) {
      const next = follow(state.current, event);
      const changed = next !== state.current;
      state.current = next;
      return changed;
    },
  }), []);
}
