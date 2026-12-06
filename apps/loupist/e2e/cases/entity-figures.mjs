import assert from "node:assert/strict";
import { clickControl, openMainTab, pressControl } from "../native-shell.mjs";
import { setWindowSize } from "../window-geometry.mjs";
import { refreshConfig } from "./scripted-chat.mjs";

const WORLD = '[data-testid="map-view"]';
const INSPECTOR = 'aside[aria-labelledby="map-inspector-title"]';
const FIGURES = `${INSPECTOR} section[aria-label="Figures"]`;
const TABLE = `${FIGURES} [role="region"][aria-label="Figures by period"]`;
const NOTES = `${INSPECTOR} section[aria-label="Notes"]`;
const THESIS = `${INSPECTOR} section[aria-label="Current read"]`;
const LEARN = `${INSPECTOR} [data-learn-request="world"]`;

async function openEntity({ browser, displayed }) {
  await openMainTab(browser, "map");
  const search = await displayed(`${WORLD} [role="combobox"][aria-label="Search World"]`);
  await search.click();
  await search.setValue("Lamppost Test Works");
  const match = await displayed(`${WORLD} [role="listbox"] [role="option"]`);
  assert.match(await match.getText(), /^Lamppost Test Works/u);
  await match.click();
  await displayed(TABLE);
}

async function checkColumns({ browser, displayed, waitForHost }, cells) {
  await displayed(TABLE);
  const labels = await waitForHost(() => browser.execute((table) =>
    [...document.querySelectorAll(`${table} th[scope="col"]`)].map((header) => ({
      label: header.querySelector("span")?.textContent ?? header.textContent,
      kind: header.querySelector("small")?.textContent ?? null,
    })), TABLE), (columns) => columns.length === cells.length + 1);
  assert.deepEqual(labels, [{ label: "Metric", kind: null },
    ...cells.map(({ period }) => ({ label: period.replaceAll("-", "."), kind: "Point in time" }))]);
  const buttons = await browser.execute((table) => [...document.querySelectorAll(`${table} td button`)]
    .map((button) => ({ name: button.getAttribute("aria-label"), value: button.textContent })), TABLE);
  assert.deepEqual(buttons, cells.map(({ period, value }) => ({ name: `Utilization, ${period}: ${value}%. Open the passage`, value: `${value}%` })));
  await displayed(`${TABLE} [data-figure-check="not_found"]`);
}

async function checkSticky({ browser, capture }, label) {
  const geometry = await browser.execute((selector) => {
    const table = document.querySelector(selector);
    table.scrollIntoView({ block: "center" });
    const metric = table.querySelector('th[scope="row"]');
    const corner = table.querySelector('th[scope="col"]');
    table.scrollLeft = 0;
    const start = metric.getBoundingClientRect().left;
    table.scrollLeft = table.scrollWidth;
    return {
      start, end: metric.getBoundingClientRect().left, scrolled: table.scrollLeft,
      position: getComputedStyle(metric).position, background: getComputedStyle(corner).backgroundColor,
    };
  }, TABLE);
  assert.ok(geometry.scrolled > 100 && Math.abs(geometry.end - geometry.start) < 2, JSON.stringify(geometry));
  assert.equal(geometry.position, "sticky");
  assert.doesNotMatch(geometry.background, /^(transparent|rgba\(.*[,/]\s*0\s*\))$/u);
  await capture(label);
}

export async function chooseWorldDay(context, day) {
  const { browser, displayed, childWithText, waitForResponsive } = context;
  const [year, month, dayOfMonth] = day.split("-");
  const shortMonth = new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" })
    .format(new Date(Date.UTC(Number(year), Number(month) - 1, Number(dayOfMonth))));
  await displayed(`${WORLD} [data-map-as-of]`);
  await clickControl(browser, `${WORLD} [data-map-as-of]`);
  for (const [label, value] of [["Year", year], ["Month", shortMonth], ["Day", String(Number(dayOfMonth))]]) {
    const select = `[role="group"][aria-label="As-of date"] [role="combobox"][aria-label="${label}"]`;
    await displayed(select);
    await waitForResponsive();
    await pressControl(browser, select);
    await (await childWithText(browser, '[role="option"]', value)).click();
  }
  await displayed(`${WORLD} [data-map-as-of-banner]`);
  const trigger = await displayed(`${WORLD} [data-map-as-of]`);
  if ((await trigger.getAttribute("aria-expanded")) === "true") await trigger.click();
}

async function setAsOf(context, day) {
  const { displayed, waitForText } = context;
  await chooseWorldDay(context, day);
  const fullDate = new Intl.DateTimeFormat("en", { dateStyle: "long", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));
  for (const marker of [`${FIGURES} [data-figures-as-of]`, `${NOTES} [data-inspector-as-of]`, `${THESIS} [data-inspector-as-of]`]) {
    await waitForText(await displayed(marker), fullDate);
  }
}

async function seed(context) {
  const { browser, host, fixture, displayed, waitForHost, waitForText, capture } = context;
  await context.startShell({ fresh: true });
  const [loupist] = await browser.execute(() => window.__TAURI_INTERNALS__.invoke("loupist_list"));
  const { launch } = await fixture({ loupistId: loupist.id });
  const { seeded, clock } = launch.find(({ seed }) => seed === "entity-figures");
  const { cells, earlier, nodeId, assetId } = seeded;
  const newest = cells.at(-1);
  assert.equal(newest.period, clock.today);
  assert.equal(cells.at(-2).period, earlier);
  assert.equal(cells.length, 12);

  const assertSaved = async (expected, asOf) => {
    const request = { loupistId: loupist.id, ...(asOf ? { asOf } : {}) };
    const view = await host("knowledge_entity_figures", { ...request, nodeId });
    assert.deepEqual(await host("knowledge_entity_figures", { ...request, assetId }), view);
    assert.equal(view.asOf, asOf ?? null);
    assert.deepEqual(view.rows.map(({ metric }) => metric), ["Utilization"]);
    assert.deepEqual(view.rows[0].cells.map(({ claimId, period, value, passage }) => ({
      claimId, period, value, recordId: passage?.recordId, sourceId: passage?.sourceId, spanId: passage?.spanId,
    })), expected.map(({ passage: _text, ...cell }) => cell));
  };

  await context.step("Figures holds its metric column and opens the latest cell's exact passage", async () => {
    await openEntity(context);
    await assertSaved(cells);
    await waitForText(await displayed(NOTES), "Twelve periods filed.");
    await displayed(THESIS);
    await displayed(LEARN);
    assert.equal(await browser.execute((selector) => !!document.querySelector(selector), `${INSPECTOR} [data-inspector-as-of]`), false);
    await checkColumns(context, cells);
    await checkSticky(context, "figures-wide");
    const cell = `${TABLE} button[aria-label^=${JSON.stringify(`Utilization, ${newest.period}:`)}]`;
    await displayed(cell);
    await clickControl(browser, cell);
    const passage = await displayed(`[data-quote-source=${JSON.stringify(`source:${newest.sourceId}:${newest.spanId}`)}]`);
    await waitForText(passage, newest.passage);
    await capture("cell-passage");
    await clickControl(browser, '[data-testid="map-reader-actions"] button[aria-label="Close inspector"]');
    await openEntity(context);
  });

  await context.step("the narrower dark inspector keeps the metric and the as-of table excludes today's cell at both widths", async () => {
    const scope = { kind: "global" };
    const config = await host("config_read", { scope });
    await host("config_update", { scope, expectedRevision: config.revision, set: { appearance: { theme: "dark" } } });
    await refreshConfig(browser);
    await waitForHost(() => browser.execute(() => document.documentElement.dataset.theme), (theme) => theme === "dark");
    await setWindowSize(browser, { width: 900, height: 820 });
    await checkColumns(context, cells);
    await checkSticky(context, "figures-narrow-dark");
    await setAsOf(context, earlier);
    await waitForText(await displayed(NOTES), "Eleven periods filed.");
    assert.equal(await browser.execute((selector) => !!document.querySelector(selector), LEARN), false);
    const previous = cells.slice(0, -1);
    await assertSaved(previous, earlier);
    await checkColumns(context, previous);
    await checkSticky(context, "as-of-narrow");
    await setWindowSize(browser);
    await checkColumns(context, previous);
    await checkSticky(context, "as-of-wide");
  });
}

export const entityFigures = {
  env: { LOUPIST_E2E_KNOWLEDGE_SEED: "1", LOUPIST_E2E_SCENARIOS: "entity-figures" },
  phases: { seed },
};
