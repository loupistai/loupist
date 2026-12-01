import assert from "node:assert/strict";
import { clickControl } from "../native-shell.mjs";
import { readThreads, scriptedChatEnv, setupScriptedChat, skipWithoutScriptedChat } from "./scripted-chat.mjs";

const CHAT = "#main-panel-chat";
const FIELD = `${CHAT} textarea[data-chat-composer]`;
const LINES = Array.from({ length: 10 }, (_, index) => `Fixture line ${index + 1}`);

function controlsGeometry(field) {
  const textarea = document.querySelector(field);
  const group = textarea.closest('[data-slot="input-group"]');
  const row = group.querySelector(".composer-footer");
  const toolbar = row.querySelector(".composer-tools");
  const editor = textarea.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const controls = toolbar.getBoundingClientRect();
  return { editorHeight: editor.height, editorBottom: editor.bottom, rowTop: rowRect.top, rowBottom: rowRect.bottom,
    addBottom: row.querySelector(".composer-add-trigger").getBoundingClientRect().bottom,
    bottom: controls.bottom, viewportHeight: innerHeight };
}

async function seed(context) {
  const { browser, displayed, waitForHost, waitForText, capture } = context;
  await context.startShell({ fresh: true });
  const loupistId = await setupScriptedChat(context);
  await context.step("Shift+Enter adds a tenth line with the controls still at the bottom", async () => {
    await clickControl(browser, '[data-testid="navigation-new"]');
    await displayed('[data-testid="loupist-chat-button"][data-thread-id="__empty-chat__"][aria-current="page"]');
    const textarea = await displayed(FIELD);
    const before = await browser.execute(controlsGeometry, FIELD);
    const firstNine = LINES.slice(0, 9).join("\n");
    const inserted = await browser.execute((field, text) => {
      const textarea = document.querySelector(field);
      textarea.focus();
      return document.execCommand("insertText", false, text);
    }, FIELD, firstNine);
    assert.ok(inserted, "The composer did not take the initial nine lines");
    await context.pressNativeReturn({ shift: true });
    await waitForHost(() => textarea.getValue(), (value) => value === `${firstNine}\n`, {
      message: "Shift+Enter did not add a line break to the unsent draft",
    });
    assert.ok(!(await readThreads(browser, loupistId)).some(({ messages }) => messages.some(({ content }) => content === firstNine)));
    await textarea.addValue(LINES.at(-1));
    assert.equal(await textarea.getValue(), LINES.join("\n"));
    const layout = await browser.execute(controlsGeometry, FIELD);
    assert.ok(layout.editorHeight > before.editorHeight, `Ten lines did not grow the composer: ${JSON.stringify(layout)}`);
    assert.ok(layout.editorBottom <= layout.rowTop + 2, `Editor crossed into the bottom toolbar: ${JSON.stringify(layout)}`);
    assert.ok(Math.abs(layout.bottom - layout.rowBottom) <= 2 && Math.abs(layout.addBottom - layout.bottom) <= 2
      && layout.bottom <= layout.viewportHeight + 1,
      `Ten lines displaced the controls from the bottom: ${JSON.stringify(layout)}`);
    assert.ok(Math.abs(before.bottom - layout.bottom) <= 2, `The controls moved away from the bottom: ${JSON.stringify({ before, layout })}`);
    await capture("ten-lines");
  });

  await context.step("Enter sends those ten lines as one saved message", async () => {
    await context.pressNativeReturn();
    const expected = LINES.join("\n");
    await waitForHost(() => readThreads(browser, loupistId), (threads) => threads.some(({ messages }) =>
      messages.some(({ role, content }) => role === "user" && content === expected)), { message: "Enter did not send the ten-line draft" });
    await waitForText(await displayed(CHAT), "Fixture composer received the message.");
    assert.equal(await (await displayed(FIELD)).getValue(), "");
    await capture("enter-sent");
  });
}

export const composerKeyboard = {
  env: scriptedChatEnv,
  skip: () => skipWithoutScriptedChat() || (process.env.LOUPIST_E2E_ALLOW_UNFOCUSED === "1"
    ? "Enter and Shift+Enter need a focused macOS development window" : ""),
  phases: { seed },
};
