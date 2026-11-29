/**
 * An answer reaches the print view. The answer's menu prints that one answer:
 * the app builds a paper sheet beside itself, prints only the sheet, names the
 * PDF, and removes the sheet when the print dialog closes. The case stands in
 * for the native print panel at `window.print`, the boundary the app hands to
 * the operating system, because a WebDriver run cannot close that panel. Saving
 * the PDF from the real panel stays in the release acceptance.
 */
import assert from "node:assert/strict";
import { clickControl, openMainTab, pressControl } from "../native-shell.mjs";

const CHAT = "Authoring chat";
const ANSWER = "The sealed note was read.";
const NOTICE = "AI can be wrong. Not a licensed financial adviser.";
const chatRow = `[data-testid=loupist-navigation] button[data-testid=loupist-chat-button][aria-label=${JSON.stringify(CHAT)}]`;

async function seed(context) {
  const { browser, displayed, waitForText, waitForHost, step, capture } = context;
  await step("fresh app data opens the knowledge fixture's saved Chat", async () => {
    await context.startShell({ fresh: true });
    await openMainTab(browser, "chat");
    await clickControl(browser, chatRow);
    await displayed(`${chatRow}[aria-current="page"]`);
    await waitForText(await displayed("#main-panel-chat"), ANSWER);
  });
  const printed = await step("the answer's menu prints that answer on its own sheet", async () => {
    const before = await browser.execute(() => {
      // The native print panel is the operating system's; record what reaches it.
      window.__loupistPrinted = [];
      window.print = () => {
        const sheet = document.querySelector(".print-sheet");
        window.__loupistPrinted.push({
          title: document.title,
          printing: document.documentElement.hasAttribute("data-printing"),
          text: sheet?.innerText ?? null,
          controls: sheet?.querySelectorAll("button, input, textarea, [data-answer-menu]").length ?? null,
          shown: sheet ? getComputedStyle(sheet).display : null,
        });
      };
      return document.title;
    });
    const menu = "#main-panel-chat article[data-message-id] [data-answer-menu]";
    // The Chat's first render settles before the menu opens: a re-render closes an open menu.
    await context.waitForResponsive();
    // A mouse opens this menu on pointerdown; two runs in six lost it to the click's
    // keyboard fallback, whose focus opens the trigger's tooltip beside it.
    await pressControl(browser, menu);
    const item = await displayed('[role="menu"] [role="menuitem"][data-answer-print]').catch(async (error) => {
      throw new Error(`The answer's menu closed before Print could be chosen (expanded: ${await browser.$(menu).getAttribute("aria-expanded")})`, { cause: error });
    });
    await item.click();
    const [sheet] = await waitForHost(() => browser.execute(() => window.__loupistPrinted), (calls) => calls?.length === 1 && calls,
      { message: "Print did not reach the print view" });
    assert.ok(sheet.printing, "The app did not switch to its print view before printing");
    assert.ok(sheet.text?.includes(ANSWER), `The print sheet lacks the answer: ${sheet.text}`);
    assert.ok(sheet.text.includes(NOTICE), "The print sheet lacks the AI notice");
    assert.equal(sheet.controls, 0, "The print sheet kept on-screen controls");
    assert.notEqual(sheet.title, before, "The PDF keeps the window's title instead of naming the answer");
    assert.match(sheet.title, / · /u, `The print title names neither the question nor the day: ${sheet.title}`);
    await capture("print-sheet");
    return { before };
  });
  await step("closing the print dialog removes the sheet and restores the window title", async () => {
    await browser.execute(() => window.dispatchEvent(new Event("afterprint")));
    await waitForHost(() => browser.execute(() => ({
      sheet: Boolean(document.querySelector(".print-sheet")),
      printing: document.documentElement.hasAttribute("data-printing"),
      title: document.title,
    })), (now) => !now.sheet && !now.printing && now.title === printed.before,
    { message: "The print view stayed after the print dialog closed" });
  });
}

export const answerPrint = {
  env: { LOUPIST_E2E_KNOWLEDGE_SEED: "1" },
  phases: { seed },
};
