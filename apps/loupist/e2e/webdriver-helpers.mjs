/**
 * Shared WebdriverIO helpers for the native E2E scripts. Each script creates
 * one helper set per browser session with its own timeout profile.
 */
export function createWebdriverHelpers(browser, options = {}) {
  const {
    defaultTimeout = 10_000,
    bodyTextLimit = 16_000,
    interval = 100,
  } = options;

  const bodyText = async () =>
    (await browser.$("body").getText()).slice(0, bodyTextLimit);

  async function waitWithDiagnostics(predicate, settings) {
    try {
      return await browser.waitUntil(predicate, settings);
    } catch (error) {
      const body = await bodyText().catch(() => null);
      if (body === null) throw error;
      throw new Error(`${error.message}\n${body}`, { cause: error });
    }
  }

  async function displayed(selector, timeout = defaultTimeout) {
    await waitWithDiagnostics(
      async () => {
        for (const element of await browser.$$(selector)) {
          if (await element.isDisplayed()) return true;
        }
        return false;
      },
      {
        timeout,
        interval,
        timeoutMsg: `Timed out waiting for visible ${selector}`,
      },
    );
    for (const element of await browser.$$(selector)) {
      if (await element.isDisplayed()) return element;
    }
    throw new Error(`Visible element disappeared: ${selector}`);
  }

  // Ghost add actions read "+ Add source"; the leading plus is decoration, not part of the name.
  const visibleLabel = async (element) => (await element.getText()).trim().replace(/^\+\s*/u, "");

  // React may replace a node between finding it and reading it; a detached node is
  // simply not a match this round.
  const detached = (error) => /no longer attached|stale element/i.test(String(error?.message ?? error));
  const matches = async (element, text) => {
    try {
      return (await element.isDisplayed()) && (await visibleLabel(element)) === text;
    } catch (error) {
      if (detached(error)) return false;
      throw error;
    }
  };

  async function childWithText(root, selector, text, timeout = defaultTimeout) {
    await waitWithDiagnostics(
      async () => {
        for (const element of await root.$$(selector)) {
          if (await matches(element, text)) return true;
        }
        return false;
      },
      {
        timeout,
        interval,
        timeoutMsg: `Timed out waiting for ${selector} with text “${text}”`,
      },
    );
    for (const element of await root.$$(selector)) {
      if (await matches(element, text)) return element;
    }
    throw new Error(`Element disappeared: ${selector} with text “${text}”`);
  }

  async function clickButton(text, root = browser) {
    // One retry when the button re-renders between lookup and click.
    for (let attempt = 0; ; attempt += 1) {
      const button = await childWithText(root, "button", text);
      try {
        await button.click();
        return button;
      } catch (error) {
        if (attempt > 0 || !detached(error)) throw error;
      }
    }
  }

  async function waitForText(root, text, timeout = defaultTimeout) {
    await waitWithDiagnostics(async () => (await root.getText()).includes(text), {
      timeout,
      interval,
      timeoutMsg: `Timed out waiting for text “${text}”`,
    });
  }

  async function waitForTextGone(root, text, timeout = defaultTimeout) {
    await waitWithDiagnostics(
      async () => !(await root.getText()).includes(text),
      {
        timeout,
        interval,
        timeoutMsg: `Timed out waiting for text to disappear: “${text}”`,
      },
    );
  }

  async function waitForAppReady(timeout = 90_000) {
    await waitWithDiagnostics(
      async () => !(await bodyText()).includes("Opening"),
      {
        timeout,
        interval,
        timeoutMsg: `Timed out waiting for Loupist to finish opening`,
      },
    );
  }

  /**
   * Waits for the host's own record of an event (a run that finished, a check that
   * was met) instead of a guessed delay or a transient screen state. `read` asks
   * the host; the wait returns the first value `accept` takes, and a timeout says
   * what the host last returned.
   */
  async function waitForHost(read, accept, { timeout = defaultTimeout, message = "The host did not reach the expected state" } = {}) {
    let last;
    let found;
    try {
      await browser.waitUntil(async () => {
        last = await read();
        found = accept(last);
        return Boolean(found);
      }, { timeout, interval: Math.max(interval, 250) });
    } catch (error) {
      throw new Error(`${message}; the host last returned ${JSON.stringify(last)?.slice(0, 2_000)}`, { cause: error });
    }
    return found === true ? last : found;
  }

  /**
   * Waits until the page runs a script within `budget` ms twice in a row. A renderer
   * still busy after a navigation (a new Chat's first render, its saved reads) can
   * apply input late or after a re-render, so a menu opened meanwhile can close again.
   * The probe is a timer, not a frame: an occluded window pauses frames.
   */
  async function waitForResponsive({ budget = 500, timeout = 60_000 } = {}) {
    const deadline = Date.now() + timeout;
    let quick = 0;
    let last = null;
    while (Date.now() < deadline) {
      const started = Date.now();
      await browser.execute(() => new Promise((resolve) => setTimeout(() => resolve(true), 0)));
      last = Date.now() - started;
      quick = last <= budget ? quick + 1 : 0;
      if (quick === 2) return last;
    }
    throw new Error(`The page stayed busy for ${timeout} ms; its last script took ${last} ms`);
  }

  return {
    bodyText,
    displayed,
    childWithText,
    clickButton,
    waitForText,
    waitForTextGone,
    waitForAppReady,
    waitForHost,
    waitForResponsive,
  };
}

const VIOLATIONS_KEY = "loupist.cspViolations";

/**
 * Collects the Content-Security-Policy violations the release renderer's recorder kept in the
 * window (release-renderer.mjs). A Vite dev server serves no policy and records nothing, so the
 * same suite fails on a violation only where the shipped policy is enforced.
 */
export function createPolicyWatch(browser) {
  const seen = new Map();
  return {
    async collect(step) {
      const entries = await browser.execute((key) => {
        try { return JSON.parse(sessionStorage.getItem(key) || "[]"); } catch { return []; }
      }, VIOLATIONS_KEY).catch(() => []);
      for (const entry of Array.isArray(entries) ? entries : []) {
        const key = JSON.stringify(entry);
        if (!seen.has(key)) seen.set(key, { ...entry, step });
      }
    },
    violations: () => [...seen.values()],
  };
}
