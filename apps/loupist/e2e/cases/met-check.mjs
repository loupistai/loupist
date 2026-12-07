/**
 * A met check end to end. Fact changes on a followed asset is tested and turned
 * on through Schedule, and Run now records where the feed stands. The host then
 * publishes a Source that ends a fact about that asset (fixture clock), and Run
 * now meets the check: Bot posts the check's reading with its date and data, the
 * run it started explains it, Open shows that result, its citation opens the
 * Source at the cited passage, and the desktop notification is queued. After a
 * relaunch the post and the run are still there. Clicking the system
 * notification stays in the release acceptance: an e2e build never hands it to
 * the operating system.
 */
import assert from "node:assert/strict";
import { clickControl, openMainTab, PROPOSED_CHECK, testProposedCheck } from "../native-shell.mjs";

const LEARNING_MODEL = "openai/e2e-release-learning";
const ASSET = "Lamppost Test Works";
const FOLLOWING = "[data-testid=following-page]";
const BOT = "[data-testid=loupist-chat-row][data-home] [data-testid=loupist-chat-button]";
// The first live evaluation, the met one and the run each finish within the host's 90-second check limit.
const CHECK_LIMIT = 100_000;

const card = (runId) => `#main-panel-chat article[data-delivery-run=${JSON.stringify(runId)}]`;

async function openBot({ browser, displayed }) {
  await openMainTab(browser, "chat");
  if (await browser.$(BOT).getAttribute("aria-current") !== "page") await clickControl(browser, BOT);
  await displayed(`${BOT}[aria-current="page"]`);
}

async function openAsset({ browser, displayed, childWithText, waitForText }) {
  await openMainTab(browser, "following");
  const view = await displayed(`${FOLLOWING} [role="radiogroup"][aria-label="Following"]`);
  const list = await childWithText(view, '[role="radio"]', "List");
  if ((await list.getAttribute("aria-checked")) !== "true") await list.click();
  const search = await displayed(`${FOLLOWING} [role="combobox"]`);
  await search.setValue(ASSET);
  await (await displayed(`${FOLLOWING} [role="option"][data-kind="typed"][aria-label=${JSON.stringify(`Open ${ASSET}, already followed`)}]`)).click();
  const page = await displayed(`aside[data-testid="asset-brief-drawer"][aria-label=${JSON.stringify(`${ASSET} brief`)}]`);
  await waitForText(page, "LMPST");
  return page;
}

async function openTask(context, task) {
  const { browser, displayed } = context;
  await openMainTab(browser, "schedule");
  const detail = `#main-panel-schedule article[aria-label=${JSON.stringify(task.title)}]`;
  // Schedule keeps a task's page open across visits; the list shows when none is.
  if (!(await browser.$(detail).isDisplayed().catch(() => false))) {
    await (await displayed(`li[data-schedule-task=${JSON.stringify(task.id)}] button`)).click();
  }
  return displayed(detail);
}

/** Run now on the check's Schedule page, then the host's evaluation that `evaluated` accepts. */
async function runNow(context, task, evaluated) {
  const detail = await openTask(context, task);
  await (await detail.$("[data-schedule-run-now]")).click();
  return context.waitForHost(
    () => context.host("scheduled_task_get", { loupist_id: task.loupist_id, task_id: task.id }),
    evaluated, { timeout: CHECK_LIMIT, message: "Run now did not evaluate the check" });
}

/** The check card's reading line: "From your check: {reading} · {as of} · {data read}". */
async function verifyCard(context, record) {
  const { displayed, waitForText } = context;
  const post = await displayed(`${card(record.runId)}[data-status="succeeded"]`, 30_000);
  const reading = await post.$("[data-trigger-reading]");
  for (const part of [record.statement, record.day, "world_changes"]) await waitForText(reading, part);
  // The run's explanation replaces the reading as the post's text once the run has finished;
  // its citation reads as its words, never as link markup.
  const explanation = await post.$("[data-delivery-explanation]");
  await waitForText(explanation, record.explanation);
  await waitForText(explanation, "has ended");
  assert.doesNotMatch(await post.getText(), /#evidence-|\]\(/u, "Bot's post shows a citation's link markup");
  return post;
}

/** Open on Bot's post shows the run's saved result in Schedule. */
async function openResult(context, record) {
  const { browser, displayed, clickButton, waitForText } = context;
  const post = await verifyCard(context, record);
  await clickButton("Open", post);
  const reader = await displayed("#main-panel-schedule article.briefings-reader", 15_000);
  const answer = await reader.$("article.message.assistant");
  await answer.waitForDisplayed({ timeout: 15_000, timeoutMsg: "The run reader did not show the run's answer" });
  await waitForText(answer, record.explanation);
  return { reader, answer };
}

async function seed(context) {
  const { browser, displayed, clickButton, host, fixture, step, waitForHost, capture, record } = context;
  const loupistId = await step("fresh app data opens the knowledge fixture's Loupist", async () => {
    await context.startShell({ fresh: true });
    const loupists = await browser.execute(() => window.__TAURI_INTERNALS__.invoke("loupist_list"));
    assert.equal(loupists.length, 1, `Expected the fixture's one Loupist: ${JSON.stringify(loupists)}`);
    return loupists[0].id;
  });
  await step("the Loupist's runs use the scripted fixture model", async () => {
    const scope = { kind: "project", loupistId };
    const config = await host("config_read", { scope });
    const saved = await host("config_update", { scope, expectedRevision: config.revision, set: { chat: { model_profile_id: LEARNING_MODEL } } });
    assert.equal(saved.modelSelection?.model?.id, LEARNING_MODEL, "The Loupist must use the offline fixture model");
  });
  const task = await step("Fact changes in the Agent Brief drawer is tested and turned on, and records where the feed stands", async () => {
    const page = await openAsset(context);
    assert.equal((await page.$$('.asset-drawer-tracking [role="switch"]')).length, 0, "Agent Brief drawer must not render preset switches");
    const delegate = await displayed("[data-testid='asset-schedule-draft']");
    await delegate.waitForEnabled();
    await delegate.click();
    const composer = await displayed("#main-panel-chat textarea[data-chat-composer]");
    await browser.waitUntil(async () => (await composer.getValue()).includes("Lamppost Test Works (LMPST"), {
      timeout: 10_000,
      timeoutMsg: "Delegate tracking did not prefill Bot's composer with the asset subject",
    });
    assert.equal(await browser.execute(() => document.activeElement?.matches("#main-panel-chat textarea[data-chat-composer]") ?? false), true, "Bot's composer was not focused");
    assert.ok(await browser.execute(() => {
      const field = document.activeElement;
      return field instanceof HTMLTextAreaElement && field.selectionStart === field.value.length && field.selectionEnd === field.value.length;
    }), "Bot draft caret must land after the asset request");
    await capture("asset-schedule-draft");
    assert.deepEqual(await host("scheduled_tasks_list", { loupist_id: loupistId }), [], "Delegation button must not auto-send or create a task");
    const assets = await host("assets_list", { loupistId });
    const asset = assets.find(({ name }) => name === ASSET);
    assert.ok(asset, "The fixture asset was not followed");
    const proposed = await host("scheduled_task_from_preset", {
      loupistId, preset: "fact-changes", subjects: [{ asset: asset.assetId }],
    });
    assert.equal(proposed.awaiting_confirmation, true, "The Fact changes preset did not propose a check");
    await openAsset(context);
    const cardRow = await displayed(`[data-testid="asset-brief-drawer"] [data-asset-task=${JSON.stringify(proposed.id)}][data-status="awaiting"]`);
    await clickButton("Review", cardRow);
    await displayed(PROPOSED_CHECK);
    const { ms } = await testProposedCheck(browser, { loupistId, task: proposed });
    context.note(`dry run ${(ms / 1000).toFixed(1)}s`);
    await clickButton("Turn on", await displayed(PROPOSED_CHECK));
    await displayed('#main-panel-schedule article [data-trigger-state="on"]');
    const approved = await host("scheduled_task_get", { loupist_id: loupistId, task_id: proposed.id });
    assert.equal(approved.status, "active");
    assert.equal(approved.model_profile_id, LEARNING_MODEL, "The check's run must use the offline fixture model");
    // Its first evaluation (here Run now; otherwise the next slot) is the starting point, not a change.
    const started = await runNow(context, approved, (task) => task?.trigger?.last && task);
    assert.notEqual(started.trigger.last.outcome, "met", "The first evaluation must only record where the feed stands");
    assert.deepEqual(await host("scheduled_task_runs", { loupist_id: loupistId, task_id: approved.id }), [], "The starting point started a run");
    return started;
  });
  const seeded = await step("the host publishes a Source dated today that ends a fact about the asset", async () => {
    const report = await fixture({ loupistId, seed: "ended-fact" });
    assert.equal(report.seeded.publishedOn, report.clock.today);
    return { ...report.seeded, day: report.clock.today };
  });
  const run = await step("Run now meets the check, starts one run and queues its notification", async () => {
    await runNow(context, task, (current) => current?.trigger?.last?.at_ms > task.trigger.last.at_ms && current);
    const finished = await waitForHost(
      () => host("scheduled_task_runs", { loupist_id: loupistId, task_id: task.id }),
      (runs) => runs.length && runs.every(({ status }) => status !== "running") && runs,
      { timeout: CHECK_LIMIT, message: "The met check did not start and finish its run" });
    assert.equal(finished.length, 1, `A met check starts one run: ${JSON.stringify(finished)}`);
    assert.equal(finished[0].status, "succeeded", finished[0].error ?? "The check's run failed");
    const met = (await host("scheduled_task_get", { loupist_id: loupistId, task_id: task.id })).trigger.last;
    assert.equal(met.outcome, "met");
    assert.ok(met.reading.includes(seeded.statement), `The check read: ${met.reading}`);
    assert.equal(String(met.as_of).slice(0, 10), seeded.day, "The check is dated from the Source's publication");
    // Read before Bot is shown: a focused window showing this Bot drops the Loupist's queued notifications.
    const { notifications } = await fixture({ loupistId });
    const queued = notifications.pending.filter(({ target }) => target.loupistId === loupistId);
    assert.ok(queued.some(({ task: title, lead }) => title === task.title && lead.includes(seeded.statement)),
      `The met check queued no notification: ${JSON.stringify(notifications)}`);
    return finished[0];
  });
  const kept = {
    loupistId, taskId: task.id, title: task.title, runId: run.run_id, statement: seeded.statement, day: seeded.day,
    source: seeded.sourceTitle, passage: seeded.passage, explanation: seeded.statement,
  };
  await step("Bot posts the check's reading, its date and the data it read, then the run's explanation", async () => {
    await openBot(context);
    await verifyCard(context, kept);
    await capture("bot-card");
  });
  await step("Open shows the run's result, and its citation opens the evidence it read", async () => {
    const { answer } = await openResult(context, kept);
    // The run opened the Source behind the change and cited it; the citation opens that
    // Source at the cited passage.
    const citation = await context.childWithText(answer, "button.loupist-citation[data-evidence-id]", "has ended");
    await citation.click();
    await context.waitForText(await displayed("[data-testid=knowledge-passage]", 15_000), kept.passage);
    await capture("evidence");
  });
  await record.write(kept);
}

async function restart(context) {
  const { host, step, waitForHost, record } = context;
  const kept = await record.read();
  await step("the relaunched app keeps the check's run", async () => {
    await context.startShell({ fresh: false });
    const runs = await host("scheduled_task_runs", { loupist_id: kept.loupistId, task_id: kept.taskId });
    assert.deepEqual(runs.map(({ run_id, status }) => ({ run_id, status })), [{ run_id: kept.runId, status: "succeeded" }]);
    await waitForHost(
      () => host("scheduled_task_get", { loupist_id: kept.loupistId, task_id: kept.taskId }),
      (task) => task?.trigger?.evaluations?.some(({ outcome }) => outcome === "met"),
      { message: "The met evaluation was not kept" });
  });
  await step("Bot keeps the post, and Open still shows the run's result", async () => {
    await openBot(context);
    await openResult(context, kept);
  });
}

export const metCheck = {
  env: { LOUPIST_E2E_KNOWLEDGE_SEED: "1", LOUPIST_E2E_RELEASE_LEARNING: "1" },
  skip: () => (process.platform === "darwin" && process.arch === "arm64"
    ? ""
    : "the scripted run needs a macOS Apple Silicon debug build"),
  phases: { seed, restart },
};
