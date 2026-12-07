import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { settleRendered } from "./rendered-invariants.mjs";

function settle({ framesRun, position }) {
  const timers = new Map();
  const frames = new Set();
  let next = 0;
  let reads = 0;
  let now = 0;
  const context = {
    document: { querySelectorAll: () => [{ getBoundingClientRect: () => ({ x: position(reads++), y: 0, width: 100, height: 40 }) }] },
    performance: { now: () => now },
    requestAnimationFrame(callback) {
      const id = ++next;
      frames.add(id);
      if (framesRun) queueMicrotask(() => {
        if (frames.delete(id)) callback(now += 16);
      });
      return id;
    },
    cancelAnimationFrame: id => frames.delete(id),
    setTimeout(callback, delay) {
      const id = ++next;
      timers.set(id, callback);
      queueMicrotask(() => {
        if (timers.delete(id)) { now += delay; callback(); }
      });
      return id;
    },
    clearTimeout: id => timers.delete(id),
  };
  const done = vm.runInNewContext(`(${settleRendered})(["[role=listbox]"])`, context);
  return { done, readCount: () => reads, elapsed: () => now, pending: () => timers.size + frames.size };
}

test("uses a frame and clears the timer when the webview can animate", { timeout: 1000 }, async () => {
  const result = settle({ framesRun: true, position: () => 0 });
  await result.done;
  assert.equal(result.readCount(), 2);
  assert.equal(result.elapsed(), 16);
  assert.equal(result.pending(), 0);
});

test("waits for matching geometry even when the webview suspends frames", { timeout: 1000 }, async () => {
  const result = settle({ framesRun: false, position: read => Math.min(read, 2) * 10 });
  await result.done;
  assert.equal(result.readCount(), 4);
  assert.equal(result.elapsed(), 225);
  assert.equal(result.pending(), 0);
});

test("rejects geometry that keeps changing with no frames", { timeout: 1000 }, async () => {
  const result = settle({ framesRun: false, position: read => read * 10 });
  await assert.rejects(result.done, /Rendered geometry did not settle: \[role=listbox\]/);
  assert.equal(result.elapsed(), 750);
  assert.equal(result.pending(), 0);
});
