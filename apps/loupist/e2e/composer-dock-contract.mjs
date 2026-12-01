const composer = "textarea[data-chat-composer]";
const dock = ".conversation-dock";
const slash = '.composer-assist[data-symbol="/"]';
const at = '.composer-assist[data-symbol="@"]';
const date = '.composer-asof-panel[role="group"]';

// Runs against the same renderer controls in the preview and the host-backed suite.
export async function exerciseComposerDock({ probe, click, wait, type, verifyText, js }, contextName) {
  const context = `${at} [role="option"][data-kind="context"][aria-label=${JSON.stringify(contextName)}]`;
  const skillChip = "[data-deep-research-chip]";
  const dateChip = '.composer-chip[data-kind="as_of"]';
  const reference = '[data-inline-reference="file"]';
  const overlap = root => probe({ kind: "overlap", root, dock });

  await type(composer, "/");
  const skills = `${slash} [data-kind="skill"]:not([aria-disabled="true"])`;
  await wait(skills);
  await overlap(slash);
  const selected = await js(selector => {
    for (const option of document.querySelectorAll(selector)) {
      const rect = option.getBoundingClientRect();
      const list = option.closest(".composer-assist-scroll").getBoundingClientRect();
      if (rect.top >= Math.max(0, list.top) && rect.bottom <= Math.min(innerHeight, list.bottom)) {
        return { selector: `#${CSS.escape(option.id)}`, label: option.getAttribute("aria-label"), deep: option.hasAttribute("data-deep-research-skill") };
      }
    }
    throw new Error("The slash menu has no fully exposed skill");
  }, skills);
  const chip = selected.deep ? skillChip : '.composer-chip[data-kind="skill"]';
  await click(selected.selector);
  await wait(chip);
  await verifyText(chip, selected.label);
  await click(`${chip} > button:last-child`);

  await type(composer, "@");
  await wait(context);
  await overlap(at);
  await click(context);
  await wait(reference);
  await verifyText(reference, contextName);
  await type(composer, "");
  await wait(reference, false);

  await type(composer, "/asof");
  const asOf = `${slash} [role="option"][aria-label="/asof"]`;
  await wait(asOf);
  await overlap(slash);
  await click(asOf);
  await wait(date);
  await overlap(date);
  await click(`${date} .composer-asof-quick > button:first-child`);
  const set = `${date} .composer-asof-actions > button:last-child:not(:disabled)`;
  await wait(set);
  await click(set);
  await wait(dateChip);
  await probe({ kind: "copy", root: dateChip });
  await click(`${dateChip} > button:last-child`);
  await wait(dateChip, false);
  await type(composer, "");
}

// Use the native setter so React sees an input event, even on an already focused field.
export function setComposerValue(selector, value) {
  const textarea = document.querySelector(selector);
  if (!textarea) throw new Error(`Missing composer: ${selector}`);
  textarea.focus();
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(textarea, value);
  textarea.setSelectionRange(value.length, value.length);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}
