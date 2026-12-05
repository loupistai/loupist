import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM, ResourceLoader } from "jsdom";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const bootstrap = await readFile(new URL("../public/launch-bootstrap.js", import.meta.url));

async function boot(t, hash = "") {
  class LocalAssets extends ResourceLoader {
    fetch(url) {
      return url.endsWith("/launch-bootstrap.js") ? Promise.resolve(bootstrap) : null;
    }
  }
  const marks = [];
  const dom = new JSDOM(html, {
    url: `https://tauri.localhost/${hash}`, runScripts: "dangerously", resources: new LocalAssets(),
    beforeParse(window) {
      window.localStorage.setItem("loupist:theme:v1", "light");
      window.matchMedia = () => ({ matches: false });
      window.performance.mark = name => marks.push(name);
    },
  });
  t.after(() => dom.window.close());
  await new Promise(resolve => dom.window.addEventListener("load", resolve, { once: true }));
  return { window: dom.window, document: dom.window.document, marks };
}

test("the first document uses the host preference and yields immediately to an interactive commit", async t => {
  const { document, window, marks } = await boot(t, "#launch=dark,ko");
  assert.equal(document.documentElement.dataset.theme, "dark");
  assert.equal(document.documentElement.lang, "ko");
  assert.equal(window.location.hash, "");
  assert.equal(document.querySelector('#launch [role="status"]').textContent, "");
  assert.equal(document.activeElement, document.body);
  document.getElementById("root").innerHTML = '<main data-onboarding="1"><h1>Welcome</h1><input></main>';
  await Promise.resolve();
  assert.equal(document.getElementById("launch"), null);
  assert.deepEqual(marks, ["loupist-launch-end", "loupist-first-interactive"]);
});

test("a slow launch announces once, and a failed module exposes reload before React mounts", async t => {
  const { document, window, marks } = await boot(t);
  const status = document.querySelector('#launch [role="status"]');
  assert.equal(document.documentElement.dataset.theme, "light");
  await new Promise(resolve => new window.MutationObserver(resolve).observe(status, { childList: true }));
  assert.match(status.textContent, /Opening Loupist/);
  document.querySelector('script[type="module"]').dispatchEvent(new window.Event("error"));
  assert.equal(status.hidden, true);
  assert.equal(document.querySelector('#launch [role="alert"]').hidden, false);
  assert.equal(document.querySelector("#launch a").href, window.location.href);
  assert.deepEqual(marks, []);
});
