import assert from "node:assert/strict";
import { clickControl, openMainTab, pressControl } from "../native-shell.mjs";

const SCOPE = { kind: "global" };
const SETTINGS = "#settings-section-agent";
const CHAT = "#main-panel-chat";
const CHIP = `${CHAT} [data-deep-research-chip]`;

async function configMinutes({ host }) {
  const config = await host("config_read", { scope: SCOPE });
  return config.effective.chat.deep_research_minutes;
}

async function saveDefault(context, minutes) {
  const { browser, displayed, waitForHost } = context;
  await openMainTab(browser, "settings");
  await clickControl(browser, SETTINGS);
  await displayed(`${SETTINGS}[aria-current="page"]`);
  const choice = `[data-deep-research-default="${minutes}"]`;
  await (await displayed(choice)).waitForEnabled();
  await clickControl(browser, choice);
  await waitForHost(() => configMinutes(context), (value) => value === minutes, {
    message: `The host did not save a ${minutes}-minute default`,
  });
}

async function expectComposerDefault({ browser, capture, displayed, waitForHost, waitForResponsive, waitForText }, minutes) {
  await openMainTab(browser, "chat");
  const add = `${CHAT} button.composer-add-trigger`;
  await displayed(add);
  await waitForResponsive();
  await pressControl(browser, add);
  await displayed("[data-deep-research-item]");
  await clickControl(browser, "[data-deep-research-item]");
  await waitForText(await displayed(CHIP), `Deep research · up to ${minutes} min`);
  await waitForHost(() => browser.execute(() => !document.querySelector("[data-deep-research-item]")), Boolean);
  await waitForResponsive();
  await capture(`default-${minutes}`);
  await clickControl(browser, `${CHIP} [data-deep-research-remove]`);
  await browser.$(CHIP).waitForDisplayed({ reverse: true });
}

async function seed(context) {
  await context.step("Chat defaults writes 60 minutes to the host", async () => {
    await context.startShell({ fresh: true });
    assert.equal(await configMinutes(context), 30);
    await saveDefault(context, 60);
  });
}

async function restart(context) {
  await context.step("relaunch keeps 60 and Chat starts a new Deep research draft at 60", async () => {
    await context.startShell({ fresh: false });
    assert.equal(await configMinutes(context), 60);
    await expectComposerDefault(context, 60);
  });
  await context.step("saving 15 changes the next Deep research draft to 15", async () => {
    await saveDefault(context, 15);
    await expectComposerDefault(context, 15);
  });
}

export const deepResearchDefaults = { env: {}, phases: { seed, restart } };
