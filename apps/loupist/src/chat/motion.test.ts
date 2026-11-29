import tokens from "../styles/tokens.css?raw";
import replyMotion from "../styles/reply-motion.css?raw";
import { MOTION, MOTION_VARIABLES, motionMs, type MotionToken } from "./motion";

const root = tokens.slice(tokens.indexOf(":root"), tokens.indexOf("@media (prefers-reduced-motion: reduce)"));
const reduced = tokens.slice(tokens.indexOf("@media (prefers-reduced-motion: reduce)"));
const value = (block: string, variable: string) => new RegExp(`${variable}:\\s*(\\d+)ms`, "u").exec(block)?.[1];

describe("the running reply's motion tokens", () => {
  it.each(Object.keys(MOTION) as MotionToken[])("%s is the stylesheet's value", (token) => {
    expect(Number(value(root, MOTION_VARIABLES[token]))).toBe(MOTION[token]);
  });

  it("stops every animated token under reduced motion and keeps the two that pace labels", () => {
    for (const token of Object.keys(MOTION) as MotionToken[]) {
      // Dwell and hold are how long a label is read, not how long anything moves.
      if (token === "dwell" || token === "hold") expect(value(reduced, MOTION_VARIABLES[token])).toBeUndefined();
      else expect(value(reduced, MOTION_VARIABLES[token])).toBe("0");
    }
  });

  it("waits for no animation when the reader asked for less motion", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce") }));
    expect(motionMs("fast")).toBe(0);
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    expect(motionMs("fast")).toBe(120);
    vi.unstubAllGlobals();
  });

  it("gives the running reply no duration of its own outside the tokens", () => {
    // Every time in the reply's motion stylesheet is a token.
    const own = replyMotion.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/var\(--[\w-]+\)/gu, "token");
    expect(own.match(/\b\d+(?:\.\d+)?m?s\b/gu) ?? []).toEqual([]);
    expect(own.match(/cubic-bezier|ease-in-out|\blinear\b(?!-)/gu) ?? []).toEqual([]);
  });

  it("animates only opacity and transform in the reply's motion stylesheet", () => {
    const own = replyMotion.replace(/\/\*[\s\S]*?\*\//gu, "");
    for (const [, body] of own.matchAll(/@keyframes [\w-]+\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/gu)) {
      for (const [, property] of body!.matchAll(/([\w-]+)\s*:/gu)) expect(["opacity", "transform"]).toContain(property);
    }
    for (const [, properties] of own.matchAll(/transition(?:-property)?\s*:\s*([^;}]+)/gu)) {
      for (const part of properties!.split(",")) expect(part.trim().split(/\s+/u)[0]).toMatch(/^(?:opacity|transform|none)$/u);
    }
  });
});
