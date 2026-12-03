import assert from "node:assert/strict";
import { clickControl, openMainTab, openMapLibrary } from "../native-shell.mjs";
import { coordinateClick } from "../native-rendered-contracts.mjs";
import { minimumWindowSize, setWindowSize } from "../window-geometry.mjs";
import { chooseWorldDay } from "./entity-figures.mjs";
import { refreshConfig } from "./scripted-chat.mjs";

const claimId = "fixture-check-supply", nodeId = "fixture-lamp", otherNodeId = "fixture-newpost";
const claimPanel = "aside[aria-labelledby=map-claim-title] [data-claim-corrections]";
const entityPanel = "aside[aria-labelledby=map-inspector-title] [data-entity-corrections]";
const dispute = `${claimPanel} [data-claim-correction=dispute]`;
const undo = `${claimPanel} [data-claim-correction=clear]`;
const aliasInput = `${entityPanel} form input`;

async function clickAt(context, target) {
  await context.displayed(target);
  await context.browser.execute(selector => document.querySelector(selector).scrollIntoView({ block: "center" }), target);
  await coordinateClick(context.browser, target);
}

// Read actual text ranges, hit target sizes, asymmetric borders and generated decorations.
async function checkLayout(context, root) {
  const problems = await context.browser.execute(selector => {
    const panel = document.querySelector(selector);
    const errors = [];
    const bounds = panel.getBoundingClientRect();
    const text = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
    for (let node; (node = text.nextNode());) {
      if (!node.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1) errors.push(node.textContent);
    }
    for (const element of [panel, ...panel.querySelectorAll("*")]) {
      const style = getComputedStyle(element);
      if (!element.getClientRects().length) continue;
      if (element.matches("button,input")) {
        const box = element.getBoundingClientRect();
        if (box.width < 24 || box.height < 24) errors.push(`Small ${element.tagName}: ${box.width} × ${box.height}`);
      }
      if (parseFloat(style.borderLeftWidth) > parseFloat(style.borderRightWidth)) errors.push(`Left border on ${element.tagName}`);
      for (const pseudo of ["::before", "::after"]) {
        const mark = getComputedStyle(element, pseudo);
        if (mark.content === "none" || mark.content === "normal") continue;
        const w = parseFloat(mark.width);
        if (parseFloat(mark.borderLeftWidth) > parseFloat(mark.borderRightWidth) ||
          (w > 0 && w <= 6 && parseFloat(mark.height) > 2 * w && parseFloat(mark.left) === 0)) errors.push(`${element.tagName}${pseudo}`);
      }
    }
    return errors;
  }, root);
  assert.deepEqual(problems, []);
}

async function seed(context) {
  const { browser, host, displayed, waitForText, clickButton, waitForHost } = context;
  await context.startShell({ fresh: true });
  const loupistId = await (await displayed("[data-testid=loupist-header-identity]")).getAttribute("data-loupist-id");
  const graph = async focus => {
    const { worlds: [world] } = await host("knowledge_catalog", { loupistId });
    return host("knowledge_world_query", { loupistId, recordId: world.recordId, revisionId: world.revisionId, ...focus });
  };
  const edge = async () => (await graph({ centerClaimId: claimId })).edges.find(e => e.claim.id === claimId);
  const entity = async (id = nodeId) => (await graph({ centerNodeId: id })).nodes.find(n => n.id === id);
  const missing = async selector => assert.equal(await browser.$(selector).isExisting(), false, selector);
  const appearance = async (language, theme) => {
    const scope = { kind: "global" };
    const config = await host("config_read", { scope });
    await host("config_update", { scope, expectedRevision: config.revision, set: { appearance: { language, theme } } });
    await refreshConfig(browser);
    await browser.waitUntil(() => browser.execute((lang, theme) => document.documentElement.lang === lang &&
      document.documentElement.dataset.theme === theme, language, theme));
  };

  await context.step("a claim can be disputed, read on the day of the mark and cleared in World", async () => {
    await appearance("en", "light");
    const { launch } = await context.fixture({ loupistId });
    const { seeded } = launch.find(entry => entry.seed === "ended-fact");
    await openMainTab(browser, "map");
    const library = await openMapLibrary(browser);
    const sources = await context.childWithText(library, '[role="tab"]', "Sources");
    if (await sources.getAttribute("aria-selected") !== "true") await sources.click();
    const title = await context.childWithText(library, "button[data-testid=source-library-row] strong", seeded.sourceTitle);
    await (await title.$("./ancestor::button[1]")).click();
    const links = await displayed('article[aria-label="Source reader"] details[aria-label="Relationships"]');
    await (await links.$("summary")).click();
    const buttons = await links.$$("button");
    const names = await buttons.map(button => button.getText());
    const index = names.findIndex(name => name.startsWith(seeded.statement));
    assert.ok(index >= 0, JSON.stringify(names));
    await buttons[index].click();
    await waitForText(await displayed("#map-claim-title"), seeded.statement);
    if (await library.isDisplayed().catch(() => false)) await clickControl(browser, "[data-map-library]");
    const before = await edge();
    assert.ok(before.claim.qualifiers.some(q => q.key === "end_basis" && q.value === "stated"));
    await missing(`${claimPanel} [data-claim-correction=keep_current]`);
    await checkLayout(context, claimPanel);
    assert.equal(await (await displayed(dispute)).getText(), "Mark as wrong");
    await clickAt(context, dispute);
    await waitForText(await displayed(`${claimPanel} [data-claim-mark=dispute]`), "You marked this as wrong on");
    const marked = await edge();
    assert.equal(marked.status, "disputed");
    assert.deepEqual(marked.userDispute, { atMs: marked.userDispute.atMs });
    assert.ok(Number.isSafeInteger(marked.userDispute.atMs));
    assert.equal(Object.hasOwn(marked.claim, "userDispute"), false);
    assert.equal(await host("knowledge_world_claim_correct", { loupistId, claimId, action: "dispute" }), null);
    assert.deepEqual((await edge()).userDispute, marked.userDispute);
    const { events } = await host("knowledge_growth_events", { loupistId, sinceMs: marked.userDispute.atMs, limit: 5000 });
    const marks = events.filter(event => event.kind === "claim_corrected" && event.subjectId === claimId);
    assert.equal(marks.length, 2);
    for (const event of marks) {
      assert.equal(event.actor, "user");
      assert.deepEqual(event.origin, { kind: "claim_correction", action: "dispute" });
      assert.ok(event.publication?.revisionId);
      assert.equal(event.publication.revisionId, marks[0].publication.revisionId);
    }
    const { clock } = await context.fixture({ loupistId });
    await chooseWorldDay(context, clock.today);
    await waitForText(await displayed(`${claimPanel} [data-claim-mark=dispute]`), "You marked this as wrong on");
    await missing(`${claimPanel} button`);
    await clickControl(browser, "[data-map-as-of]");
    await clickButton("Today", await displayed('[aria-label="As-of date"][data-slot="popover-content"]'));
    await clickAt(context, undo);
    await displayed(dispute);
    const cleared = await edge();
    assert.equal(Object.hasOwn(cleared, "userDispute"), false);
    assert.equal(cleared.status, before.status);
    assert.deepEqual(cleared.claim.invalidAt, before.claim.invalidAt);
  });

  await openMainTab(browser, "map");
  const search = await displayed('[data-testid=map-view] [role=combobox][aria-label="Search World"]');
  await search.click();
  await search.setValue("Lamppost Test Works");
  const match = await displayed('[data-testid=map-view] [role=listbox] [role=option]');
  assert.match(await match.getText(), /^Lamppost Test Works/u);
  await match.click();
  await waitForText(await displayed("#map-inspector-title"), "Lamppost Test Works");
  if (process.env.LOUPIST_E2E_RELEASE_RENDERER) {
    await context.step("the release renderer hides entity corrections", async () => {
      await displayed('aside[aria-labelledby=map-inspector-title] .map-facts li');
      await missing(entityPanel);
    });
    return;
  }

  await context.step("the Korean alias editor keeps composing Enter in the field and announces a refused correction", async () => {
    await displayed(aliasInput);
    await appearance("ko", "dark");
    await setWindowSize(browser, minimumWindowSize);
    const alias = "램프포스트의 국내 공시에서 사용하는 이름";
    const input = await displayed(aliasInput);
    assert.equal(await input.getAttribute("aria-label"), "이름 추가");
    await input.click();
    await input.setValue(alias);
    const prevented = await browser.execute(selector => {
      const field = document.querySelector(selector);
      field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      const enter = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", isComposing: true });
      field.dispatchEvent(enter);
      field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: field.value }));
      return enter.defaultPrevented;
    }, aliasInput);
    assert.equal(prevented, true);
    assert.equal((await entity()).userAliases, undefined);
    assert.equal(await browser.execute(selector => document.activeElement?.matches(selector), aliasInput), true);
    await clickAt(context, `${entityPanel} form button[type=submit]`);
    await waitForText(await displayed(`${entityPanel} [data-chip=user-alias]`), alias);
    assert.deepEqual((await entity()).userAliases, [alias]);
    await checkLayout(context, entityPanel);
    await (await displayed(aliasInput)).setValue("가".repeat(201));
    await clickAt(context, `${entityPanel} form button`);
    await waitForText(await displayed(`${entityPanel} [role=alert]`), "정정을 저장하지 못했습니다.");
    await missing(`${entityPanel} [role=alert] button`);
    assert.deepEqual((await entity()).userAliases, [alias]);
    await checkLayout(context, entityPanel);
    await context.capture("korean-alias");
    await clickAt(context, `${entityPanel} [data-chip=user-alias] button`);
    await waitForHost(() => entity(), node => !Object.hasOwn(node, "userAliases"));
  });

  await context.step("joining and splitting restore the recorded endpoint and keep the two names apart", async () => {
    await setWindowSize(browser);
    await appearance("en", "light");
    const choose = async mode => {
      await clickAt(context, `${entityPanel} [data-entity-correction=${mode}]`);
      const picker = `${entityPanel} [data-entity-picker=${mode}]`;
      const input = await displayed(`${picker} input`);
      await input.setValue("Newpost");
      await clickButton("Newpost Test Works", await displayed(picker));
    };
    const link = async () => (await graph({ centerClaimId: "fixture-link-newpost" })).edges[0];
    const original = await link();
    assert.ok(original.endpoints.some(endpoint => endpoint.nodeId === otherNodeId));
    await choose("merge");
    const joined = `${entityPanel} [data-entity-merge=${otherNodeId}]`;
    await waitForText(await displayed(joined), "You joined Newpost Test Works into this on");
    await browser.waitUntil(() => browser.execute(() => document.activeElement?.getAttribute("data-entity-correction") === "merge"));
    const survivor = await entity();
    const mark = survivor.userMerges.find(record => record.nodeId === otherNodeId);
    assert.deepEqual(mark, { nodeId: otherNodeId, name: "Newpost Test Works", atMs: mark.atMs });
    assert.ok(Number.isSafeInteger(mark.atMs));
    for (const key of ["userAliases", "userMerges", "keepApart"]) assert.equal(Object.hasOwn(survivor.properties, key), false);
    assert.deepEqual((await link()).endpoints, original.endpoints.map(e => e.nodeId === otherNodeId ? { ...e, nodeId } : e));
    await clickAt(context, `${joined} button`);
    const apart = `${entityPanel} [data-entity-apart=${otherNodeId}]`;
    await displayed(apart);
    assert.deepEqual((await link()).endpoints, original.endpoints);
    assert.deepEqual((await entity(otherNodeId)).keepApart, [{ nodeId, name: "Lamppost Test Works" }]);
    const refusal = await browser.execute(async request => {
      try { await window.__TAURI_INTERNALS__.invoke("knowledge_world_entity_correct", { request }); }
      catch (error) { return error.code; }
      return null;
    }, { loupistId, nodeId, otherNodeId, action: "split" });
    assert.equal(refusal, "correction_not_offered");
    await clickAt(context, `${apart} button`);
    await waitForHost(() => entity(), node => !node.keepApart);
    await choose("keep_apart");
    await displayed(apart);
    await checkLayout(context, entityPanel);
    await clickAt(context, `${apart} button`);
    await waitForHost(() => entity(otherNodeId), node => !Object.hasOwn(node, "keepApart"));
  });
}

export const worldCorrections = {
  env: { LOUPIST_E2E_KNOWLEDGE_SEED: "persistence", LOUPIST_E2E_SCENARIOS: "ended-fact", VITE_E2E_ENTITY_CORRECTIONS: "1" },
  phases: { seed },
};
