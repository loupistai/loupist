import assert from "node:assert/strict";
import { clickControl, pressControl } from "../native-shell.mjs";
import { readThreads, refreshConfig, scriptedChatEnv, setupScriptedChat, skipWithoutScriptedChat } from "./scripted-chat.mjs";

const CHAT = "#main-panel-chat";
const ACTIVE = '[data-testid="loupist-chat-button"][aria-current="page"]';
const QUESTION = "Lamppost capacity: which periods can we compare?";
const TITLE = "Lamppost capacity report";
const LIMIT_MS = 15 * 60_000;
const KOREAN_ANSWER = "두 기간의 가동률을 비교할 수 있습니다.";
const KOREAN_NOTE = "보고서를 저장하기 전에 검토하겠습니다.";
const COPY = {
  en: { button: "Continue", prompt: "Continue this deep research from its plan file", learning: /^Propose a learning program/u },
  ko: { button: "계속하기", prompt: "계획 파일에 따라 이 심층 리서치를 계속하십시오", learning: /^이 심층 리서치를 최신으로 유지하는 학습 프로그램/u },
};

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

async function finishResearch(context, loupistId, language) {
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

  const clock = await displayed("[data-deep-research-header] [data-deep-research-clock]");
  const before = await clock.getText();
  await waitForHost(() => clock.getText(), (text) => text && text !== before, { message: "The research clock did not tick" });
  const question = 'section[data-request-id][aria-label*="Start the Lamppost capacity plan?"]';
  await displayed(question);
  const planLink = '[data-deep-research-plan][title$="/plan.md"]';
  await displayed(planLink);
  await clickControl(browser, planLink);
  await waitForText(await displayed("#workspace-panel"), "Lamppost capacity plan");
  await capture(`plan-${language}`);
  await clickControl(browser, "#workspace-panel [data-workspace-close]");
  const start = await displayed(`${question} button[data-recommended]`);
  await waitForText(start, "Start");
  await start.click();
  await waitForText(await displayed(CHAT), "Fixture checkpoint approved.");
  await clickControl(browser, "[data-deep-research-stop]");

  const next = await displayed('[data-deep-research-after][data-outcome="stopped"] [data-deep-research-continue]:enabled');
  await waitForText(next, COPY[language].button);
  await capture(`continue-${language}`);
  const threadId = await (await displayed(ACTIVE)).getAttribute("data-thread-id");
  assert.notEqual(threadId, "__empty-chat__");
  const thread = async () => (await readThreads(browser, loupistId)).find(({ id }) => id === threadId);
  const stopped = await waitForHost(thread, (row) => row?.messages.some((message) => message.deep?.outcome === "stopped"));
  const stoppedReply = stopped.messages.find((message) => message.deep?.outcome === "stopped");
  assert.deepEqual(stoppedReply.deep, { limitMs: LIMIT_MS, outcome: "stopped" });
  await next.click();

  const finished = await waitForHost(thread, (row) => row?.messages.some((message) => message.deep?.outcome === "finished"));
  const resume = finished.messages.filter(({ role }) => role === "user").at(-1);
  assert.ok(resume.content.startsWith(`$deep-research ${COPY[language].prompt}`), `Stored ${language} Continue: ${resume.content}`);
  const reply = finished.messages.find((message) => message.deep?.outcome === "finished");
  assert.deepEqual(reply.deep, { limitMs: LIMIT_MS, outcome: "finished" });
  const after = '[data-deep-research-after][data-outcome="finished"]';
  await waitForText(await displayed(`${after} [data-deep-research-report]`), TITLE);
  await waitForText(await displayed(CHAT), COPY[language].prompt);
  await capture(`finished-${language}`);
  if (language === "ko") await checkKoreanAnswer(context, reply.id);
  await displayed(`${after} [data-deep-research-keep-learning]:enabled`);
  await clickControl(browser, `${after} [data-deep-research-keep-learning]`);
  await displayed(`${CHAT} [data-surface="bot"]`);
  await waitForHost(() => readThreads(browser, loupistId), (rows) => {
    const messages = rows.find((row) => row.home)?.messages ?? [];
    const request = messages.findIndex(({ role, content }) => role === "user" && COPY[language].learning.test(content)
      && content.includes(QUESTION) && content.includes(TITLE));
    return request >= 0 && messages.slice(request + 1).some(({ role, content }) =>
      role === "assistant" && content === "Fixture Bot received the learning request.");
  }, { message: `Bot did not finish the ${language} Keep learning request` });
  await waitForText(await displayed(CHAT), "Fixture Bot received the learning request.");
  await capture(`bot-${language}`);
  return { threadId, replyId: reply.id, stoppedReplyId: stoppedReply.id, language };
}

async function seed(context) {
  await context.startShell({ fresh: true });
  const loupistId = await setupScriptedChat(context);
  const sessions = [];
  for (const language of Object.keys(COPY)) {
    sessions.push(await context.step(`${language} plan, Start, Stop, Continue and Bot handoff`, () => finishResearch(context, loupistId, language)));
  }
  await setLanguage(context, "en");
  await context.record.write({ loupistId, sessions });
}

async function restart(context) {
  await context.startShell({ fresh: false });
  const { loupistId, sessions } = await context.record.read();
  for (const { threadId, replyId, stoppedReplyId, language } of sessions) {
    await context.step(`${language} Continue text, report and finished outcome survive relaunch`, async () => {
      await setLanguage(context, language);
      const selector = `[data-testid="loupist-chat-button"][data-thread-id=${JSON.stringify(threadId)}]`;
      await context.displayed(selector);
      await clickControl(context.browser, selector);
      await context.waitForText(await context.displayed(CHAT), COPY[language].prompt);
      await context.waitForText(await context.displayed('[data-deep-research-after][data-outcome="finished"] [data-deep-research-report]'), TITLE);
      if (language === "ko") {
        const answer = await context.displayed(`${answerRow(replyId)} .message-content[data-tone="answer"]`);
        assert.equal((await answer.getText()).trim(), KOREAN_ANSWER);
      }
      const thread = (await readThreads(context.browser, loupistId)).find(({ id }) => id === threadId);
      assert.deepEqual(thread.messages.find(({ id }) => id === stoppedReplyId)?.deep, { limitMs: LIMIT_MS, outcome: "stopped" });
      assert.deepEqual(thread.messages.find(({ id }) => id === replyId)?.deep, { limitMs: LIMIT_MS, outcome: "finished" });
    });
  }
}

export const deepResearchContinue = { env: scriptedChatEnv, skip: skipWithoutScriptedChat, phases: { seed, restart } };
