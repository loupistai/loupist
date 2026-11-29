import assert from "node:assert/strict";
import { clickControl, openMainTab } from "../native-shell.mjs";

const LENS = "[data-testid=memory-page]";
const SECTION = `${LENS} [data-testid=memory-reader] [data-section-key="steps"]`;
const EDITOR = `${SECTION} [data-section-editor="steps"]`;
const ORIGINAL = "Match scope and units before comparing. Separate observations from assumptions.";
const EDITED = "Compare like-for-like reporting periods.";

async function openMethod({ browser, displayed, waitForHost }) {
  await openMainTab(browser, "lens");
  const page = await displayed(LENS);
  if ((await page.getAttribute("data-segment")) !== "pages") {
    await clickControl(browser, `${LENS} [role="tablist"] [role="tab"]:first-child`);
    await waitForHost(() => page.getAttribute("data-segment"), (segment) => segment === "pages");
  }
  const method = `${LENS} button[data-testid="memory-row"][aria-label^="Desk method,"]`;
  if ((await (await displayed(method)).getAttribute("aria-current")) !== "true") {
    await clickControl(browser, method);
  }
  return displayed(SECTION);
}

async function expectEdit(context) {
  await context.waitForText(await context.displayed(SECTION), EDITED);
  const mark = await context.displayed(`${SECTION} [data-chip="user-edited"]`);
  await context.waitForText(mark, "Edited by you");
}

async function seed(context) {
  const { browser, displayed, waitForHost, waitForText } = context;
  await context.step("a Lens section shows its saved text before editing", async () => {
    await context.startShell({ fresh: true });
    await waitForText(await openMethod(context), ORIGINAL);
  });
  await context.step("saving an edit shows its new text and user authorship", async () => {
    await clickControl(browser, `${SECTION} [data-section-edit]`);
    const editor = await displayed(`${EDITOR} textarea`);
    assert.equal(await editor.getValue(), ORIGINAL);
    await editor.setValue(EDITED);
    await waitForHost(() => editor.getValue(), (value) => value === EDITED);
    await clickControl(browser, `${EDITOR} button[type="submit"]`);
    await expectEdit(context);
  });
}

async function restart(context) {
  await context.step("relaunch keeps the Lens section edit and its user authorship", async () => {
    await context.startShell({ fresh: false });
    await openMethod(context);
    await expectEdit(context);
    await context.capture("persisted-user-edit");
  });
  await context.step("Undo restores the preceding text and its author", async () => {
    const { browser, displayed, waitForText } = context;
    const undo = `${LENS} [data-testid="page-history"] li:first-child [data-history-undo]`;
    await displayed(undo);
    await clickControl(browser, undo);
    await waitForText(await displayed(SECTION), ORIGINAL);
    await browser.$(`${SECTION} [data-chip="user-edited"]`).waitForDisplayed({ reverse: true });
  });
}

export const lensSectionEdit = {
  env: { LOUPIST_E2E_KNOWLEDGE_SEED: "persistence" },
  phases: { seed, restart },
};
