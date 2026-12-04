import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeAppBundlePath, nativeAppPid, sessionEndpointIsOwned } from "./wait-session-lib.mjs";

const composer = "textarea[data-chat-composer]";
const source = fileURLToPath(new URL("./native-clipboard.swift", import.meta.url));

function run(command, args, { input, timeout = 8_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      // The save operation holds the user's pasteboard in memory. Keep stdout out of diagnostics.
      if (error) reject(new Error(`Native clipboard ${args[2] ?? "helper"}: ${stderr.trim() || error.code || error.signal}`));
      else resolve(stdout);
    });
    // An early exit (for example, an app losing focus) is reported by execFile.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export async function createNativeClipboard(session) {
  assert.equal(session.profile, "e2e", "Clipboard tests require an isolated E2E app");
  const scratch = await mkdtemp(join(tmpdir(), "loupist-e2e-clipboard-"));
  const dispose = () => rm(scratch, { recursive: true, force: true });
  const binary = join(scratch, "clipboard");
  try {
    await run("/usr/bin/swiftc", ["-o", binary, source], { timeout: 30_000 });
  } catch (error) {
    await dispose();
    throw error;
  }
  const send = (action, args = [], input) => {
    assert.ok(sessionEndpointIsOwned(session), "The native WebDriver owner changed");
    const pid = nativeAppPid(session.launcherPid);
    const bundle = pid && nativeAppBundlePath(pid);
    assert.ok(bundle, "The recorded launcher's development app is unavailable");
    return run(binary, [String(pid), bundle, action, ...args.map(String)], { input });
  };
  return {
    dispose,
    drag: (x1, y1, x2, y2) => send("drag", [x1, y1, x2, y2]),
    async copy(text, label, useClipboard) {
      const saved = await send("save");
      const { changeCount } = JSON.parse(saved);
      const [copiedCount, matched] = (await send("copy", [changeCount, text])).trim().split(" ");
      try {
        assert.equal(matched, "true", `${label}: Cmd+C did not copy the selected text`);
        await useClipboard(() => send("paste", [copiedCount]));
      } finally {
        await send("restore", [copiedCount], saved);
      }
    },
  };
}

async function selectField(browser, field) {
  assert.ok(await browser.execute((el) => {
    el.focus();
    el.select();
    return document.activeElement === el && el.value.length > 0
      && el.selectionStart === 0 && el.selectionEnd === el.value.length;
  }, field), "The native clipboard test field could not receive focus and select its value");
}

async function pasteInto(browser, field, paste, expected, label) {
  await field.setValue("Replace this text");
  await selectField(browser, field);
  await paste();
  await browser.waitUntil(async () => (await field.getValue()) === expected, {
    timeout: 3_000, interval: 50, timeoutMsg: `${label}: Cmd+V did not paste the copied text`,
  });
}

export async function assertFieldClipboard(browser, clipboard, selector, label) {
  const field = await browser.$(selector);
  await field.waitForDisplayed({ timeout: 10_000 });
  const original = await field.getValue();
  const expected = `Clipboard fixture ${randomUUID().slice(0, 8)}`;
  try {
    await field.setValue(expected);
    await selectField(browser, field);
    await clipboard.copy(expected, label, paste => pasteInto(browser, field, paste, expected, label));
  } finally {
    await field.setValue(original);
  }
}

export async function assertGridClipboard(browser, clipboard) {
  const region = 'section[aria-label^="Table: "]';
  const field = await browser.$(composer);
  await field.waitForDisplayed({ timeout: 10_000 });
  for (const [label, selector] of [
    ["Grid card heading", `${region} h3`],
    ["Grid table column heading", `${region} thead th[scope="col"]:first-child`],
  ]) {
    const target = await browser.$(selector);
    await target.waitForDisplayed({ timeout: 10_000 });
    await browser.execute(el => el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }), target);
    let hit;
    // The range measures the text. AppKit's pointer events create the selection.
    await browser.waitUntil(async () => {
      hit = await browser.execute(el => {
        if (document.fonts.status !== "loaded") return null;
        const range = document.createRange();
        range.selectNodeContents(el);
        const rects = [...range.getClientRects()].filter(rect => rect.width > 0);
        if (rects.length !== 1) return null;
        const { left, right, top, height } = rects[0];
        const y = top + height / 2;
        const from = left + 0.25;
        const to = right - 0.25;
        if (![from, to].every(x => el.contains(document.elementFromPoint(x, y)))) return null;
        return { from, to, y, text: el.textContent, width: innerWidth, height: innerHeight };
      }, target);
      return Boolean(hit);
    }, { timeout: 5_000, interval: 50, timeoutMsg: `${label} did not settle on one visible line` });
    const { x, y, width, height } = await browser.getWindowRect();
    // The Mac window's overlay title bar leaves the WKWebView flush with the native frame.
    assert.ok(Math.abs(width - hit.width) <= 1 && Math.abs(height - hit.height) <= 1,
      `${label}: the native window and its CSS viewport do not align`);
    await clipboard.drag(x + hit.from, y + hit.y, x + hit.to, y + hit.y);
    await browser.waitUntil(() => browser.execute((el, text) => {
      const selection = getSelection();
      return selection?.toString() === text && el.contains(selection.anchorNode) && el.contains(selection.focusNode);
    }, target, hit.text), { timeout: 3_000, interval: 50, timeoutMsg: `${label} did not select its text on a native pointer drag` });
    await clipboard.copy(hit.text, label, paste => pasteInto(browser, field, paste, hit.text, label));
    await field.setValue("");
  }
}
