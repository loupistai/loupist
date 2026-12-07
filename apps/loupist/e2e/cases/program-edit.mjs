/**
 * A learning program's depth and time, edited in Schedule, persist across a
 * relaunch. Track daily on a followed asset saves the program (its first run uses
 * the scripted fixture model); the program editor changes the depth to Deep and
 * the time to another offered clock time and saves; after a relaunch Schedule
 * shows both, and the editor opens on them.
 */
import assert from "node:assert/strict";
import { clickControl, openMainTab, pressControl } from "../native-shell.mjs";

const LEARNING_MODEL = "openai/e2e-release-learning";
const ASSET = "Lamppost Test Works";
const FOLLOWING = "[data-testid=following-page]";

const task = (id) => `#main-panel-schedule li[data-schedule-task=${JSON.stringify(id)}]`;

async function openProgram({ browser, displayed }, id) {
  await openMainTab(browser, "schedule");
  const detail = '#main-panel-schedule article [data-program-edit]';
  if (!(await browser.$(detail).isDisplayed().catch(() => false))) await (await displayed(`${task(id)} button`)).click();
  return displayed("#main-panel-schedule article:has([data-program-edit])");
}

/** The program page's Depth and When values. */
async function fields({ browser }) {
  return browser.execute(() => Object.fromEntries([...document.querySelectorAll("#main-panel-schedule .schedule-learning-fields div")]
    .map((row) => [row.querySelector("dt")?.textContent?.trim() ?? "", row.querySelector("dd")?.textContent?.trim() ?? ""])));
}

async function openEditor(context, id) {
  const program = await openProgram(context, id);
  await clickControl(context.browser, "#main-panel-schedule [data-program-edit]");
  return { program, editor: await context.displayed("[data-program-editor]") };
}

async function seed(context) {
  const { browser, displayed, childWithText, waitForText, waitForHost, host, step, record, capture } = context;
  const loupistId = await step("fresh app data opens the fixture Loupist on the scripted model", async () => {
    await context.startShell({ fresh: true });
    const [loupist] = await browser.execute(() => window.__TAURI_INTERNALS__.invoke("loupist_list"));
    const scope = { kind: "project", loupistId: loupist.id };
    const config = await host("config_read", { scope });
    await host("config_update", { scope, expectedRevision: config.revision, set: { chat: { model_profile_id: LEARNING_MODEL } } });
    return loupist.id;
  });
  const program = await step("Track daily on a followed asset saves a learning program", async () => {
    const assets = await host("assets_list", { loupistId });
    const asset = assets.find(({ name }) => name === ASSET);
    assert.ok(asset, "The fixture asset was not followed");
    const saved = await host("scheduled_task_from_preset", {
      loupistId, preset: "asset-daily", subjects: [{ asset: asset.assetId }],
    });
    assert.equal(saved.kind, "learning", "The asset-daily preset did not save a learning program");
    assert.equal(saved.status, "active", "The asset-daily preset did not activate its learning program");
    await openMainTab(browser, "following");
    const view = await displayed(`${FOLLOWING} [role="radiogroup"][aria-label="Following"]`);
    const list = await childWithText(view, '[role="radio"]', "List");
    if ((await list.getAttribute("aria-checked")) !== "true") await list.click();
    await (await displayed(`${FOLLOWING} [role="combobox"]`)).setValue(ASSET);
    await (await displayed(`${FOLLOWING} [role="option"][data-kind="typed"][aria-label=${JSON.stringify(`Open ${ASSET}, already followed`)}]`)).click();
    const page = await displayed(`aside[data-testid="asset-brief-drawer"][aria-label=${JSON.stringify(`${ASSET} brief`)}]`);
    assert.equal((await page.$$('.asset-drawer-tracking [role="switch"]')).length, 0, "Agent Brief drawer must not render preset switches");
    const cardRow = await displayed(`[data-testid="asset-brief-drawer"] [data-asset-task=${JSON.stringify(saved.id)}]`);
    // Its first run starts at once; editing waits for it so the save is not refused as busy.
    await waitForHost(() => host("scheduled_task_runs", { loupist_id: loupistId, task_id: saved.id }),
      (runs) => runs.length && runs.every(({ status }) => status !== "running"),
      { timeout: 100_000, message: "The program's first run did not finish" });
    await (await cardRow.$("button.asset-drawer-job-summary")).click();
    await displayed("#main-panel-schedule article:has([data-program-edit])");
    return saved;
  });
  const chosen = await step("the program editor saves Deep and another time", async () => {
    const { editor } = await openEditor(context, program.id);
    await clickControl(browser, '[data-program-editor] [data-program-depth] [role="radio"][value="deep"]');
    await waitForHost(() => browser.$('[data-program-depth] [role="radio"][value="deep"]').getAttribute("data-state"), (state) => state === "checked",
      { message: "Deep was not selected" });
    const before = (await (await displayed("[data-program-time]")).getText()).trim();
    await pressControl(browser, "[data-program-editor] [data-program-time]");
    const options = await waitForHost(() => browser.execute(() => [...document.querySelectorAll('[role="option"]')]
      .filter((option) => option.getClientRects().length).map((option) => option.textContent?.trim() ?? "")),
    (texts) => texts.length > 1 && texts, { message: "The time list did not open" });
    const time = options.find((text) => text && text !== before);
    assert.ok(time, `No other time offered: ${JSON.stringify(options)}`);
    await (await childWithText(browser, '[role="option"]', time)).click();
    await waitForText(await displayed("[data-program-time]"), time);
    await clickControl(browser, "[data-program-editor] [data-program-save]");
    await waitForHost(() => host("scheduled_task_get", { loupist_id: loupistId, task_id: program.id }),
      (saved) => saved?.revision > program.revision && saved, { message: "The edit was not saved" });
    await editor.waitForDisplayed({ reverse: true, timeout: 15_000, timeoutMsg: "The program editor stayed open after saving" });
    const shown = await fields(context);
    await capture("program-edited");
    return { time, shown };
  });
  await record.write({ loupistId, taskId: program.id, time: chosen.time, shown: chosen.shown });
}

async function restart(context) {
  const { displayed, waitForText, step, record } = context;
  const kept = await record.read();
  await step("after a relaunch Schedule shows the program's depth and time", async () => {
    await context.startShell({ fresh: false });
    await openProgram(context, kept.taskId);
    assert.deepEqual(await fields(context), kept.shown);
  });
  await step("the editor opens on Deep and the saved time", async () => {
    await openEditor(context, kept.taskId);
    await displayed('[data-program-depth] [role="radio"][value="deep"][data-state="checked"]');
    await waitForText(await displayed("[data-program-time]"), kept.time);
  });
}

export const programEdit = {
  env: { LOUPIST_E2E_KNOWLEDGE_SEED: "1", LOUPIST_E2E_RELEASE_LEARNING: "1" },
  skip: () => (process.platform === "darwin" && process.arch === "arm64"
    ? ""
    : "the program's first run needs the macOS Apple Silicon scripted model"),
  phases: { seed, restart },
};
