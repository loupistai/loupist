import assert from "node:assert/strict";
import englishChat from "../../src/i18n/locales/en/chat.json" with { type: "json" };
import koreanChat from "../../src/i18n/locales/ko/chat.json" with { type: "json" };
import { clickControl, pressControl } from "../native-shell.mjs";
import { CHAT_MODEL_PROFILE, readThreads, refreshConfig, scriptedChatEnv, setupScriptedChat, skipWithoutScriptedChat } from "./scripted-chat.mjs";
import { nativeProbe } from "../native-rendered-contracts.mjs";
import { assertLearningConnectorListed, readLearningTask, seedLearningConnector } from "../learning-scope-contract.mjs";

const CHAT = "#main-panel-chat";
const ACTIVE = '[data-testid="loupist-chat-button"][aria-current="page"]';
const QUESTION = "Lamppost capacity: which periods can we compare?";
const TITLE = "Lamppost capacity report";
const LIMIT_MS = 15 * 60_000;
const KOREAN_ANSWER = "두 기간의 가동률을 비교할 수 있습니다.";
const KOREAN_NOTE = "보고서를 저장하기 전에 검토하겠습니다.";
const copy = { en: englishChat.deep, ko: koreanChat.deep };

async function setLanguage({ browser, host, waitForHost }, language) {
  const scope = { kind: "global" };
  const config = await host("config_read", { scope });
  if (config.effective.appearance.language !== language) {
    await host("config_update", { scope, expectedRevision: config.revision, set: { appearance: { language } } });
    await refreshConfig(browser);
  }
  await waitForHost(() => browser.execute(() => document.documentElement.lang), (lang) => lang === language);
}

const answerRow = (id) => `${CHAT} article[data-message-id=${JSON.stringify(id)}]`;

async function checkKoreanAnswer({ browser, displayed, waitForText, waitForHost, waitForResponsive, capture }, id) {
  const row = answerRow(id);
  const answer = await displayed(`${row} .message-content[data-tone="answer"]`);
  await waitForText(answer, KOREAN_ANSWER);
  assert.equal((await answer.getText()).trim(), KOREAN_ANSWER);
  const toggle = await displayed(`${row} [data-testid="chat-progress-toggle"]`);
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  const notesToggle = await displayed(`${row} [data-trail-kind="notes"] > button[data-trail-group]`);
  if ((await notesToggle.getAttribute("aria-expanded")) !== "true") await notesToggle.click();
  const notesRegionId = await notesToggle.getAttribute("aria-controls");
  assert.ok(notesRegionId, "Notes disclosure is missing aria-controls");
  const notesRegion = await displayed(`${row} [id=${JSON.stringify(notesRegionId)}]:not([hidden])`);
  await waitForText(notesRegion, KOREAN_NOTE);
  await displayed(`${row} [id=${JSON.stringify(notesRegionId)}] .chat-progress-note-text`);
  await capture("korean-answer-and-timeline");

  await browser.execute(() => {
    // Inspect the actual payloads without changing the Mac's system clipboard.
    window.__caseCopy = { original: Object.getOwnPropertyDescriptor(navigator, "clipboard"), texts: [] };
    Object.defineProperty(navigator, "clipboard", { configurable: true,
      value: { writeText: async (text) => { window.__caseCopy.texts.push(text); } } });
  });
  try {
    const copy = `${row} button[aria-label="답변 복사"]`;
    await displayed(copy);
    await clickControl(browser, copy);
    const copied = await waitForHost(() => browser.execute(() => window.__caseCopy.texts[0]), Boolean);
    assert.equal(copied, KOREAN_ANSWER);
    await waitForResponsive();
    await pressControl(browser, `${row} [data-answer-menu]`);
    await displayed("[data-answer-markdown]");
    await clickControl(browser, "[data-answer-markdown]");
    const markdown = await waitForHost(() => browser.execute(() => window.__caseCopy.texts[1]), Boolean);
    assert.ok(markdown.startsWith(KOREAN_ANSWER));
    assert.ok(!markdown.includes(KOREAN_NOTE));
  } finally {
    await browser.execute(() => {
      if (window.__caseCopy.original) Object.defineProperty(navigator, "clipboard", window.__caseCopy.original);
      else delete navigator.clipboard;
      delete window.__caseCopy;
    });
  }
}

const sessionRow = threadId => `[data-testid="loupist-chat-button"][data-thread-id=${JSON.stringify(threadId)}]`;

async function verifyResearchTitle({ browser, displayed, waitForHost }, threadId, phrase) {
  const root = sessionRow(threadId);
  const title = `${root} [data-testid="loupist-chat-title"]`;
  const expanded = await browser.$(title).isDisplayed().catch(() => false);
  if (!expanded) await clickControl(browser, '[data-slot="sidebar-trigger"]');
  await displayed(title);
  if (phrase) await waitForHost(() => browser.$(title).getText(), text => text.includes(phrase));
  return nativeProbe(browser, { kind: "copy", root, title: true, includes: phrase, label: Boolean(phrase) });
}

const finishedActions = '[data-deep-research-after][data-outcome="finished"]';
const proposal = language => `[data-learning-proposal="awaiting"][aria-label$="Lamppost report watch ${language.toUpperCase()}"]`;

async function verifyProposalState(context, loupistId, { taskId, botReplyId, selectedId, revision }) {
  const task = await readLearningTask(context.host, loupistId, taskId, selectedId);
  assert.equal(task.awaiting_confirmation, true);
  assert.equal(task.status, "paused");
  assert.equal(task.proposed_in_message_id, botReplyId);
  assert.equal(task.model_profile_id, CHAT_MODEL_PROFILE);
  assert.equal(task.revision, revision);
}

async function finishResearch(context, loupistId, language, selectedId) {
  const { browser, displayed, waitForHost, waitForText, waitForResponsive, capture } = context;
  await setLanguage(context, language);
  await clickControl(browser, '[data-testid="navigation-new"]');
  await displayed(`${ACTIVE}[data-thread-id="__empty-chat__"]`);
  await waitForResponsive();
  await pressControl(browser, `${CHAT} button.composer-add-trigger`);
  await displayed("[data-deep-research-item]");
  await clickControl(browser, "[data-deep-research-item]");
  await displayed("[data-deep-research-chip]");
  await pressControl(browser, "[data-deep-research-minutes]");
  const minutes = await displayed('[data-deep-research-option="15"]');
  assert.ok(await browser.execute(() => {
    const menu = document.querySelector('[data-deep-research-option="15"]');
    const chip = document.querySelector("[data-deep-research-chip]");
    return menu.getBoundingClientRect().top < chip.getBoundingClientRect().top;
  }), "The time limit menu should open above the chip");
  await minutes.click();
  await (await displayed(`${CHAT} textarea[data-chat-composer]`)).setValue(QUESTION);
  await (await displayed(`${CHAT} button[type="submit"][data-state="send"]:enabled`)).click();

  const row = await displayed(`${ACTIVE}:not([data-thread-id="__empty-chat__"])`);
  const threadId = await row.getAttribute("data-thread-id");
  await verifyResearchTitle(context, threadId);
  const question = 'section[data-request-id][aria-label*="Start the Lamppost capacity plan?"]';
  await displayed(question);
  await displayed("[data-deep-research-header][data-paused] [data-deep-research-clock]");
  const planLink = '[data-deep-research-header] [data-deep-research-plan][title$="/plan.md"]';
  await displayed(planLink);
  await clickControl(browser, planLink);
  await waitForText(await displayed("#workspace-panel"), "Lamppost capacity plan");
  await capture(`plan-${language}`);
  await clickControl(browser, "#workspace-panel [data-workspace-close]");
  const start = await displayed(`${question} button[data-recommended]`);
  await waitForText(start, "Start");
  await start.click();
  await waitForText(await displayed(CHAT), "Fixture checkpoint approved.");
  const clock = await displayed("[data-deep-research-header]:not([data-paused]) [data-deep-research-clock]");
  const before = await clock.getText();
  await waitForHost(() => clock.getText(), (text) => text && text !== before, { message: "The approved research clock did not tick" });
  await clickControl(browser, "[data-deep-research-header] [data-deep-research-stop]");

  const next = await displayed('[data-deep-research-after][data-outcome="stopped"] [data-deep-research-continue]:enabled');
  await waitForText(next, copy[language].after.continue);
  await capture(`continue-${language}`);
  await verifyResearchTitle(context, threadId, "Lamppost capacity");
  const thread = async () => (await readThreads(browser, loupistId)).find(({ id }) => id === threadId);
  const stopped = await waitForHost(thread, (row) => row?.messages.some((message) => message.deep?.outcome === "stopped"));
  const stoppedReply = stopped.messages.find((message) => message.deep?.outcome === "stopped");
  assert.deepEqual(stoppedReply.deep, { limitMs: LIMIT_MS, outcome: "stopped" });
  assert.match(stoppedReply.progress?.activePlanPath ?? "", /^outputs\/[^/]+\/plan\.md$/u);
  await next.click();

  const finished = await waitForHost(thread, (row) => row?.messages.some((message) => message.deep?.outcome === "finished"));
  const resume = finished.messages.filter(({ role }) => role === "user").at(-1);
  assert.equal(resume.content, `$deep-research ${copy[language].continueMessage}`);
  const reply = finished.messages.find((message) => message.deep?.outcome === "finished");
  const reportRef = reply.artifact_refs.find(ref => ref.kind === "markdown" && ref.title === TITLE);
  assert.ok(reportRef, "The finished reply must reference its published report");
  assert.deepEqual(reply.deep, { limitMs: LIMIT_MS, outcome: "finished", primaryReportRef: reportRef });
  assert.equal(reply.progress?.activePlanPath, stoppedReply.progress.activePlanPath);
  const after = finishedActions;
  const { label: title } = await verifyResearchTitle(context, threadId, "Lamppost capacity");
  await waitForText(await displayed(`${after} [data-deep-research-report]`), TITLE);
  await nativeProbe(browser, {
    kind: "row", root: after, controls: "[data-deep-research-plan],[data-deep-research-keep-learning]", count: 2, maxDeltaPx: 1,
  });
  const finishedPlan = await displayed(`${after} [data-deep-research-plan]`);
  assert.equal(await finishedPlan.getAttribute("title"), reply.progress.activePlanPath);
  await waitForText(await displayed(CHAT), copy[language].continueMessage);
  await capture(`finished-${language}`);
  if (language === "ko") await checkKoreanAnswer(context, reply.id);
  await displayed(`${after} [data-deep-research-keep-learning]:enabled`);
  await clickControl(browser, `${after} [data-deep-research-keep-learning]`);
  await displayed(`${CHAT} [data-surface="bot"]`);
  const botReply = await waitForHost(async () => {
    const home = (await readThreads(browser, loupistId)).find(row => row.home);
    const messages = home?.messages ?? [];
    const request = messages.findLastIndex(({ role, content }) => role === "user" && content.startsWith(copy[language].keepLearningRequest.lead)
      && content.includes(QUESTION) && content.includes(TITLE));
    if (request < 0) return null;
    const reply = messages.slice(request + 1).find(({ role, schedule_receipts }) => role === "assistant"
      && schedule_receipts?.some(receipt => receipt.title === `Lamppost report watch ${language.toUpperCase()}`));
    return reply && { ...reply, homeId: home.id };
  }, Boolean, { message: `Bot did not save the ${language} Keep learning proposal` });
  const receipt = botReply.schedule_receipts.find(item => item.title === `Lamppost report watch ${language.toUpperCase()}`);
  assert.equal(receipt.revision, 1);
  const learning = { taskId: receipt.task_id, botReplyId: botReply.id, homeId: botReply.homeId, selectedId, revision: 1 };
  await verifyProposalState(context, loupistId, learning);
  await displayed(proposal(language));
  await capture(`bot-${language}`);
  return { threadId, replyId: reply.id, stoppedReplyId: stoppedReply.id, reportRef, title, language, learning };
}

async function seed(context) {
  await context.startShell({ fresh: true });
  const loupistId = await setupScriptedChat(context);
  const { selectedId, shape } = await seedLearningConnector(context.browser, loupistId, context.appDataDir);
  const sessions = [];
  for (const language of Object.keys(copy)) {
    sessions.push(await context.step(`${language} plan, Start, Stop, Continue and Bot proposal`, async () => {
      const session = await finishResearch(context, loupistId, language, selectedId);
      context.note(`saved ${shape} connector ${selectedId}`);
      return session;
    }));
  }
  await setLanguage(context, "en");
  await context.record.write({ loupistId, sessions });
}

async function restart(context) {
  await context.startShell({ fresh: false });
  const { loupistId, sessions } = await context.record.read();
  for (const { threadId, replyId, stoppedReplyId, reportRef, title, language, learning } of sessions) {
    await context.step(`${language} Continue text, report and finished outcome survive relaunch`, async () => {
      await setLanguage(context, language);
      assert.equal((await verifyResearchTitle(context, threadId, title)).label, title);
      await clickControl(context.browser, sessionRow(threadId));
      await context.waitForText(await context.displayed(CHAT), copy[language].continueMessage);
      await context.waitForText(await context.displayed('[data-deep-research-after][data-outcome="finished"] [data-deep-research-report]'), TITLE);
      if (language === "ko") {
        const answer = await context.displayed(`${answerRow(replyId)} .message-content[data-tone="answer"]`);
        assert.equal((await answer.getText()).trim(), KOREAN_ANSWER);
      }
      const thread = (await readThreads(context.browser, loupistId)).find(({ id }) => id === threadId);
      assert.deepEqual(thread.messages.find(({ id }) => id === stoppedReplyId)?.deep, { limitMs: LIMIT_MS, outcome: "stopped" });
      assert.deepEqual(thread.messages.find(({ id }) => id === replyId)?.deep, { limitMs: LIMIT_MS, outcome: "finished", primaryReportRef: reportRef });
      await assertLearningConnectorListed(context.browser, learning.selectedId);
      await verifyProposalState(context, loupistId, learning);
      await clickControl(context.browser, sessionRow(learning.homeId));
      await context.displayed(proposal(language));
    });
  }
}

export const deepResearchContinue = { env: scriptedChatEnv, skip: skipWithoutScriptedChat, phases: { seed, restart } };
