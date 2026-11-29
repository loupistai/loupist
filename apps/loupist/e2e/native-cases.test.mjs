import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CASES } from "./cases/index.mjs";
import { createWebdriverHelpers } from "./webdriver-helpers.mjs";

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const run = (command, args) => spawnSync(command, args, { encoding: "utf8", env: { ...process.env, LOUPIST_GUI_LEASE_ENTRY: "" } });

test("the case runner lists every case and refuses a malformed call before it takes the display", () => {
  const listed = run(here("run-native-case.sh"), ["--list"]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.stdout.split("\n").filter(Boolean), Object.keys(CASES));
  for (const args of [[], ["--repeat", "3"], ["met-check", "--repeat"], ["met-check", "--repeat", "0"],
    ["met-check", "--repeat", "two"], ["met-check", "3"], ["no-such-case"], ["--all", "met-check"]]) {
    const refused = run(here("run-native-case.sh"), args);
    assert.equal(refused.status, 1, `${args.join(" ")} was accepted`);
    assert.match(refused.stderr, /usage: .*run-native-case\.sh <case> \[--repeat <n>\]/u, args.join(" "));
  }
});

const describe = (name) => Object.fromEntries(run("node", [here("native-cases.mjs"), "--describe", name]).stdout
  .trim().split("\n").map((line) => line.split(/=(.*)/su).slice(0, 2)));

test("each case describes its phases and the launch variables of the host fixture it needs", () => {
  for (const [name, entry] of Object.entries(CASES)) {
    const described = describe(name);
    assert.equal(described.phases, Object.keys(entry.phases).join(" "), name);
    assert.deepEqual(described.env.split(" ").filter(Boolean), Object.entries(entry.env ?? {}).map((pair) => pair.join("=")), name);
    assert.ok(Object.keys(entry.phases)[0] === "seed", `${name} starts on fresh app data`);
  }
});

test("the met check describes a relaunch and the scripted model, which only macOS Apple Silicon runs", () => {
  const met = describe("met-check");
  assert.equal(met.phases, "seed restart");
  assert.deepEqual(met.env.split(" ").sort(), ["LOUPIST_E2E_KNOWLEDGE_SEED=1", "LOUPIST_E2E_RELEASE_LEARNING=1"]);
  assert.equal(Boolean(met.skip), !(process.platform === "darwin" && process.arch === "arm64"));
});

/** A stand-in for WebdriverIO's waitUntil with a virtual clock: each poll advances 250 ms. */
function fakeBrowser() {
  return {
    async waitUntil(condition, { timeout }) {
      for (let elapsed = 0; elapsed <= timeout; elapsed += 250) if (await condition()) return true;
      throw new Error(`waitUntil condition timed out after ${timeout}ms`);
    },
  };
}

test("waitForHost returns the first host record it accepts, and a timeout says what the host last returned", async () => {
  const { waitForHost } = createWebdriverHelpers(fakeBrowser(), { defaultTimeout: 2_000 });
  let reads = 0;
  const runs = () => [{ status: reads++ < 3 ? "running" : "succeeded" }];
  assert.deepEqual(await waitForHost(runs, (rows) => rows[0].status === "succeeded"), [{ status: "succeeded" }]);
  assert.equal(reads, 4);
  assert.equal(await waitForHost(() => ({ run: { id: "run-1" } }), (task) => task.run?.id), "run-1");
  await assert.rejects(
    waitForHost(() => ({ status: "running" }), (row) => row.status === "succeeded", { timeout: 1_000, message: "The run did not finish" }),
    (error) => error.message === 'The run did not finish; the host last returned {"status":"running"}' && /timed out/u.test(error.cause.message),
  );
});

test("waitForResponsive waits for two prompt script runs in a row, and says how long the last took when the page stays busy", async () => {
  const delays = [60, 5, 60, 5, 5];
  let calls = 0;
  const browser = { execute: () => new Promise((resolve) => setTimeout(() => resolve(true), delays[calls++] ?? 60)) };
  const { waitForResponsive } = createWebdriverHelpers(browser);
  assert.ok(await waitForResponsive({ budget: 30, timeout: 2_000 }) <= 30);
  assert.equal(calls, 5, "one prompt run between busy ones is not enough");
  calls = 0;
  delays.fill(60);
  await assert.rejects(waitForResponsive({ budget: 30, timeout: 200 }), /stayed busy for 200 ms; its last script took \d+ ms/u);
});
