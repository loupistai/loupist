/**
 * The running reply's motion tokens for scripts: timers that must end with a CSS
 * animation, and the page's glide (docs/ui/chat-answer.md#quality-bar). The values
 * are `src/styles/tokens.css`'s; `motion.test.ts` holds the two equal. A component
 * takes a duration from here or from the CSS variable, never from a number of its own.
 */
export const MOTION = {
  /** `--gg-motion-fast`: a line or control leaving. */
  fast: 120,
  /** `--gg-motion-normal`: a line, row or control arriving. */
  normal: 180,
  /** `--gg-motion-word`: a released word or held block fading in. */
  word: 220,
  /** `--gg-motion-settle`: a glide of the page; a card filling. */
  settle: 240,
  /** `--gg-motion-stagger`: between the settled row's controls. */
  stagger: 30,
  /** `--gg-motion-tick-delay`: the new line waits for the old one to start leaving. */
  tickDelay: 60,
  /** `--gg-motion-dwell`: the least time a live label stays. */
  dwell: 600,
  /** `--gg-motion-hold`: a finished step's label before Thinking. */
  hold: 800,
  /** `--gg-motion-breath`: one breath of the live label. */
  breath: 2400,
} as const;

export type MotionToken = keyof typeof MOTION;

/** The CSS variable each token mirrors. */
export const MOTION_VARIABLES: Record<MotionToken, string> = {
  fast: "--gg-motion-fast",
  normal: "--gg-motion-normal",
  word: "--gg-motion-word",
  settle: "--gg-motion-settle",
  stagger: "--gg-motion-stagger",
  tickDelay: "--gg-motion-tick-delay",
  dwell: "--gg-motion-dwell",
  hold: "--gg-motion-hold",
  breath: "--gg-motion-breath",
};

const QUERY = "(prefers-reduced-motion: reduce)";

/** The reader asked for less motion: arrivals appear, lines swap, the page moves in whole steps. */
export const prefersReducedMotion = () => typeof window !== "undefined" && Boolean(window.matchMedia?.(QUERY).matches);

/** How long a script waits for a CSS animation of this token: nothing under reduced motion, where it does not run. */
export const motionMs = (token: MotionToken) => prefersReducedMotion() ? 0 : MOTION[token];
