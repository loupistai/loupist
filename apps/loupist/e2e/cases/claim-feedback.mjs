import assert from "node:assert/strict";
import { clickControl, openMainTab } from "../native-shell.mjs";
import { readThreads } from "./scripted-chat.mjs";

const LENS = '[data-testid="memory-page"]';
const CLAIM_ID = "fixture-supply-ended";
const CLAIM = "Lamppost Test Works supplied the harbor.";
const INSPECTOR = 'aside[aria-labelledby="map-claim-title"]';
const COMPOSER = '#main-panel-chat textarea[data-chat-composer]';

async function seed(context) {
  const { browser, displayed, host, waitForHost, waitForText, capture } = context;
  await context.startShell({ fresh: true });
  const [loupist] = await browser.execute(() => window.__TAURI_INTERNALS__.invoke("loupist_list"));
  const loupistId = loupist.id;
  const readClaim = async () => {
    const { worlds } = await host("knowledge_catalog", { loupistId });
    const { recordId, revisionId } = worlds[0];
    const { revisionDigest, edges } = await host("knowledge_world_query", { loupistId, recordId, revisionId, centerClaimId: CLAIM_ID });
    const claim = edges.find(({ id }) => id === CLAIM_ID)?.claim;
    assert.equal(claim?.proposition, CLAIM);
    const history = await host("knowledge_world_claim_history", { loupistId, claimId: CLAIM_ID });
    return { revisionDigest, claim, history };
  };
  const savedMessageIds = async () => (await readThreads(browser, loupistId))
    .flatMap(({ messages }) => messages.map(({ id }) => id)).sort();

  await context.step("claim feedback opens a draft without sending or changing the saved claim", async () => {
    const messages = await savedMessageIds();
    const before = await readClaim();
    await openMainTab(browser, "lens");
    const lens = await displayed(LENS);
    if ((await lens.getAttribute("data-segment")) !== "pages") {
      await clickControl(browser, `${LENS} [role="tablist"] [role="tab"]:first-child`);
    }
    const page = `${LENS} button[data-testid="memory-row"][aria-label^="Fixture supply,"]`;
    await displayed(page);
    await clickControl(browser, page);
    const basis = `${LENS} [data-testid="memory-reader"] [data-section-key="supply"] [data-chip="claim"]`;
    await displayed(basis);
    await clickControl(browser, basis);
    await waitForText(await displayed(`${INSPECTOR} h2`), CLAIM);
    await displayed(`${INSPECTOR} [data-claim-correct]`);
    await capture("claim-inspector");
    await clickControl(browser, `${INSPECTOR} [data-claim-correct]`);
    const field = await displayed(COMPOSER);
    const draft = await waitForHost(() => field.getValue(), (text) => text.startsWith("About this fact in my World:"));
    assert.ok(draft.includes(`> ${CLAIM}\n`));
    assert.match(draft, /\n\nThis is wrong because\s*$/u);
    assert.deepEqual(await savedMessageIds(), messages, "Feedback sent or wrote a Chat message");
    assert.deepEqual(await readClaim(), before, "Feedback changed the retained claim or its World revision");
    await capture("unsent-feedback");
  });
}

export const claimFeedback = { env: { LOUPIST_E2E_KNOWLEDGE_SEED: "persistence" }, phases: { seed } };
