/**
 * Native cases: one journey each, on its own fresh app data, through the rules in
 * README "Writing a case". `run-native-case.sh` launches the app for every phase a
 * case names (a later phase is a relaunch on the same app data) and runs it here.
 *
 *   node native-cases.mjs --list
 *   node native-cases.mjs --describe <case>
 *   node native-cases.mjs <session.json> <case> <phase> <state folder>
 */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createWebdriverHelpers } from "./webdriver-helpers.mjs";
import { CASES } from "./cases/index.mjs";

const e2eRoot = dirname(fileURLToPath(import.meta.url));
const [first, ...rest] = process.argv.slice(2);

if (first === "--list") {
  console.log(Object.keys(CASES).join("\n"));
  process.exit(0);
}
if (first === "--describe") {
  const entry = CASES[rest[0]];
  if (!entry) {
    console.error(`Unknown case ${rest[0] ?? ""}; cases: ${Object.keys(CASES).join(", ")}`);
    process.exit(1);
  }
  const skip = entry.skip?.() ?? "";
  console.log([
    `phases=${Object.keys(entry.phases).join(" ")}`,
    `env=${Object.entries(entry.env ?? {}).map(([key, value]) => `${key}=${value}`).join(" ")}`,
    ...(skip ? [`skip=${skip}`] : []),
  ].join("\n"));
  process.exit(0);
}

const sessionPath = first;
const [name, phase, stateRoot] = rest;
const entry = CASES[name];
assert.ok(sessionPath && entry && entry.phases[phase] && stateRoot, "usage: node native-cases.mjs <session.json> <case> <phase> <state folder>");

const { remote } = await import("webdriverio");
const { focusNativeWindow, pressNativeReturn } = await import("./native-window-focus.mjs");
const { setWindowSize } = await import("./window-geometry.mjs");
const { acknowledgeLaunchNotice, preferEnglish, scrub, waitForShell } = await import("./native-shell.mjs");

const session = JSON.parse(await readFile(sessionPath, "utf8"));
const browser = await remote({
  ...session.webdriverConfig,
  capabilities: session.capabilities,
  connectionRetryTimeout: 15_000,
  connectionRetryCount: 0,
  logLevel: "error",
});
const helpers = createWebdriverHelpers(browser, { defaultTimeout: 20_000, bodyTextLimit: 24_000 });
const artifactRoot = resolve(e2eRoot, "artifacts", "cases", name);
await mkdir(artifactRoot, { recursive: true });
const recordPath = resolve(stateRoot, "case-record.json");

/** A host command as the renderer's bridge sends it. */
const host = (command, request) => browser.execute(
  (command, request) => window.__TAURI_INTERNALS__.invoke(command, { request }), command, request);

const notes = [];
const context = {
  browser,
  appDataDir: resolve(stateRoot, "app", "app-data"),
  ...helpers,
  host,
  /** The host's e2e seeding command (`e2e_fixture`): seeds a scenario at the fixture clock, or only reads. */
  fixture: (request) => host("e2e_fixture", request),
  capture: (label) => browser.saveScreenshot(resolve(artifactRoot, `${phase}-${label}.png`)),
  pressNativeReturn: (modifiers) => pressNativeReturn(session, modifiers),
  /** One step's line ends in a bare "passed" (what the suite summaries read); its time and notes follow indented. */
  async step(label, action) {
    process.stdout.write(`• ${name}: ${label} ... `);
    const started = Date.now();
    notes.length = 0;
    const value = await action();
    console.log("passed");
    console.log(`  ${[...notes, `${((Date.now() - started) / 1000).toFixed(1)}s`].join(" · ")}`);
    return value;
  },
  /** A fact about the current step, printed under it (a dry run's length). */
  note: (text) => notes.push(text),
  /** The launch notice, the English interface and a ready shell; fresh app data asks for the notice. */
  async startShell({ fresh }) {
    await focusNativeWindow(browser, session);
    await setWindowSize(browser);
    await waitForShell(browser, 60_000);
    const asked = await acknowledgeLaunchNotice(browser);
    assert.equal(asked, fresh, fresh ? "Fresh app data must ask for the launch notice" : "The launch notice acknowledgment was not kept");
    if (fresh) await preferEnglish(browser);
    else await helpers.waitForHost(() => browser.execute(() => document.documentElement.lang), (lang) => lang === "en", {
      message: "The saved interface language was not applied after the relaunch",
    });
  },
  /** What an earlier phase of this run kept for the later ones. */
  record: {
    read: async () => JSON.parse(await readFile(recordPath, "utf8")),
    write: (value) => writeFile(recordPath, `${JSON.stringify(value, null, 2)}\n`),
  },
};

try {
  await entry.phases[phase](context);
  console.log(`Loupist native case ${name} (${phase}) passed.`);
} catch (error) {
  const state = await browser.execute(() => ({
    panels: [...document.querySelectorAll('[id^="main-panel-"]')].filter((element) => !element.hidden).map((element) => element.id),
    dialogs: [...document.querySelectorAll('[role="dialog"]')].map((element) => element.getAttribute("aria-label") ?? element.textContent?.slice(0, 80)),
    body: document.body.innerText.slice(0, 6_000),
  })).catch(() => ({}));
  console.error(`\nNative failure state (${name}, ${phase}):`, scrub(JSON.stringify(state)));
  await browser.saveScreenshot(resolve(artifactRoot, `${phase}-failure.png`)).catch(() => {});
  throw error;
} finally {
  await browser.deleteSession().catch(() => {});
}
