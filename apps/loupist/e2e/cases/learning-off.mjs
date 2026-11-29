/**
 * The daily learning allowance at 0 turns learning runs off, and stays off after a
 * relaunch. Loupist settings › Learning refuses an allowance below one learning
 * update, saves 0, and says learning runs are off; the relaunched app reads the
 * same 0 from the Loupist's settings and says so again.
 */
import assert from "node:assert/strict";
import { loupistSwitcherAction } from "../native-shell.mjs";

const FIELD = '[data-learning-limit="learning_daily_requests"]';
const OFF = "Learning runs are off.";

/** Loupist settings, Learning section, and the allowance field in it. */
async function openAllowance({ browser, displayed, clickButton }) {
  await loupistSwitcherAction(browser, "settings");
  const page = await displayed("[data-testid=loupist-settings-page]");
  await clickButton("Learning", await page.$("nav"));
  const field = await displayed(`[data-loupist-section="learning"] ${FIELD}`);
  // The field fills from the host's configuration; a disabled input is still loading.
  const input = await field.$("input");
  await input.waitForEnabled({ timeout: 15_000, timeoutMsg: "The learning allowance never loaded" });
  return { field, input };
}

async function allowance({ browser, host }) {
  const [loupist] = await browser.execute(() => window.__TAURI_INTERNALS__.invoke("loupist_list"));
  const config = await host("config_read", { scope: { kind: "project", loupistId: loupist.id } });
  return config.effective.learning_daily_requests;
}

/** Types `value` into the field and presses its Save. */
async function save({ browser, waitForHost }, { field, input }, value) {
  await input.setValue(value);
  await waitForHost(() => input.getValue(), (current) => current === value, { message: `The allowance field did not take ${value}` });
  const button = await field.$('button[aria-label^="Save "]');
  await button.waitForEnabled({ timeout: 5_000, timeoutMsg: `Save stayed disabled for ${value}` });
  await button.click();
}

async function seed(context) {
  const { step, waitForText, waitForHost, capture } = context;
  const opened = await step("Loupist settings › Learning shows the daily learning allowance", async () => {
    await context.startShell({ fresh: true });
    const before = await allowance(context);
    assert.ok(before > 0, `A new Loupist starts with learning on: ${before}`);
    const shown = await openAllowance(context);
    assert.equal(await shown.input.getValue(), String(before));
    return shown;
  });
  await step("an allowance below one learning update is refused and nothing is saved", async () => {
    const before = await allowance(context);
    await save(context, opened, "5");
    const refusal = await opened.field.$('[role="alert"]');
    await refusal.waitForDisplayed({ timeout: 15_000, timeoutMsg: "5 was not refused" });
    assert.match(await refusal.getText(), /^Enter 0 to turn learning runs off, or at least \d[\d,]* requests\.$/u);
    assert.equal(await allowance(context), before);
  });
  await step("0 is saved and the field says learning runs are off", async () => {
    await save(context, opened, "0");
    await waitForHost(() => allowance(context), (value) => value === 0, { message: "The host did not save 0" });
    await waitForText(opened.field, OFF);
    await capture("learning-off");
  });
}

async function restart(context) {
  const { step, waitForText } = context;
  await step("after a relaunch the allowance is still 0 and learning runs are off", async () => {
    await context.startShell({ fresh: false });
    assert.equal(await allowance(context), 0);
    const { field, input } = await openAllowance(context);
    assert.equal(await input.getValue(), "0");
    await waitForText(field, OFF);
  });
}

export const learningOff = {
  env: {},
  phases: { seed, restart },
};
