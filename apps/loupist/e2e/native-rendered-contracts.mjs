import { exerciseComposerDock, setComposerValue } from "./composer-dock-contract.mjs";
import { inspectRendered, settleRendered } from "./rendered-invariants.mjs";

export async function nativeProbe(browser, request) {
  await browser.execute(settleRendered, [request.root, request.dock].filter(Boolean));
  try {
    return await browser.execute(inspectRendered, request);
  } catch (cause) {
    const surface = await browser.execute(() => ({
      locale: document.documentElement.lang,
      theme: document.documentElement.dataset.theme,
      viewport: [innerWidth, innerHeight],
      scale: devicePixelRatio,
    })).catch(() => null);
    throw new Error(`Rendered invariant failed ${JSON.stringify({ ...surface, request })}: ${cause.message}`, { cause });
  }
}

export async function coordinateClick(browser, root, probe = request => nativeProbe(browser, request)) {
  const { x, y } = await probe({ kind: "hit", root });
  try {
    await browser.performActions([{
      type: "pointer",
      id: "loupist-probe-mouse",
      parameters: { pointerType: "mouse" },
      actions: [
        { type: "pointerMove", origin: "viewport", x, y, duration: 0 },
        { type: "pointerDown", button: 0 },
        { type: "pointerUp", button: 0 },
      ],
    }]);
  } finally {
    await browser.releaseActions();
  }
}

export async function verifyNativeComposerDock(browser, contextName, probes) {
  const probe = async request => {
    const observed = await nativeProbe(browser, request);
    probes.push({ request, observed });
    return observed;
  };
  await exerciseComposerDock({
    probe,
    click: root => coordinateClick(browser, root, probe),
    wait: (root, present = true) => browser.waitUntil(async () =>
      (await browser.execute(selector => [...document.querySelectorAll(selector)].some(el =>
        el.getClientRects().length && getComputedStyle(el).visibility === "visible"), root)) === present,
    { timeout: 5_000, interval: 50, timeoutMsg: `Expected ${root} to be ${present ? "rendered" : "absent"}` }),
    type: (selector, value) => browser.execute(setComposerValue, selector, value),
    verifyText: (root, includes) => probe({ kind: "copy", root, includes }),
    js: (fn, ...args) => browser.execute(fn, ...args),
  }, contextName);
}
