/**
 * A Source whose World job left facts out because their figures did not match the
 * passage says so in World's Library and in its reader, with the examples the host
 * kept. The host seeds the Source (in Portuguese, amounts in BRL) and a finished
 * job that counted two facts with a figure off by a magnitude at launch, before
 * the window first reads World; the figure check itself is the extraction's,
 * covered by its Rust tests.
 */
import assert from "node:assert/strict";
import { clickControl, openMainTab, openMapLibrary } from "../native-shell.mjs";

const LINE = "2 facts were left out: their figures did not match the passage";

async function seed(context) {
  const { browser, displayed, childWithText, waitForText, waitForHost, fixture, step, capture } = context;
  const seeded = await step("the app opens with a Source whose World job left two facts out", async () => {
    await context.startShell({ fresh: true });
    const [loupist] = await browser.execute(() => window.__TAURI_INTERNALS__.invoke("loupist_list"));
    // Seeded at launch: World's Library reads its Sources when the window opens.
    const { launch } = await fixture({ loupistId: loupist.id });
    const scenario = launch.find(({ seed }) => seed === "dropped-figures");
    assert.ok(scenario, `The launch seeded no dropped figures: ${JSON.stringify(launch)}`);
    assert.equal(scenario.seeded.leftOut.length, 2);
    return scenario.seeded;
  });
  const row = await step("World's Library says on the Source's row that two facts were left out", async () => {
    await openMainTab(browser, "map");
    const library = await openMapLibrary(browser);
    const tab = await childWithText(library, '[role="tab"]', "Sources");
    if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click();
    await waitForHost(() => tab.getAttribute("aria-selected"), (selected) => selected === "true", { message: "The Sources tab did not open" });
    const rows = "[data-testid=map-library] button[data-testid=source-library-row]";
    const titles = () => browser.execute((selector) => [...document.querySelectorAll(selector)]
      .map((row) => row.querySelector("strong")?.textContent ?? ""), rows);
    await waitForHost(titles, (shown) => shown.includes(seeded.sourceTitle), { message: "The Library does not list the seeded Source" });
    const item = await (await childWithText(library, `${rows} strong`, seeded.sourceTitle)).$("./ancestor::li[1]");
    const dropped = await item.$("[data-dropped-figures]");
    await dropped.waitForDisplayed({ timeout: 15_000, timeoutMsg: "The Source's row has no facts-left-out line" });
    assert.equal(await dropped.getAttribute("data-dropped-figures"), "2");
    await waitForText(dropped, LINE);
    return item;
  });
  await step("the Source reader says so beside its passage and lists each fact with the figure it stated", async () => {
    await (await row.$("button[data-testid=source-library-row]")).click();
    const reader = await displayed('[data-testid=map-view] article[aria-label="Source reader"]');
    await waitForText(reader, seeded.passage);
    const dropped = await reader.$("details[data-dropped-figures]");
    await dropped.waitForDisplayed({ timeout: 15_000, timeoutMsg: "The reader has no facts-left-out line" });
    await waitForText(dropped, LINE);
    if ((await dropped.getAttribute("open")) === null) await clickControl(browser, '[data-testid=map-view] article[aria-label="Source reader"] details[data-dropped-figures] > summary');
    for (const { proposition, stated } of seeded.leftOut) {
      await waitForText(dropped, proposition);
      await waitForText(dropped, `Stated: ${stated}`);
    }
    await capture("facts-left-out");
  });
}

export const factsLeftOut = {
  env: { LOUPIST_E2E_KNOWLEDGE_SEED: "1", LOUPIST_E2E_SCENARIOS: "dropped-figures" },
  phases: { seed },
};
