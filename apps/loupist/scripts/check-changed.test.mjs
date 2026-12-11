import test from "node:test";
import assert from "node:assert/strict";
import { selectChecks } from "./check-changed.mjs";

test("selectChecks runs only the fast checks a diff can affect", () => {
  const app = selectChecks(["apps/loupist/src/App.tsx"]);
  assert.deepEqual(app.checks, ["i18n", "tokens", "tsc", "vitest"]);
  assert.deepEqual(app.eslint, ["src/App.tsx"]);
  assert.deepEqual(
    selectChecks([
      "docs/STYLEGUIDE.md",
      "docs/styleguide/ux-review-rubric.md",
      "docs/agents-md-refs/test-antipatterns.md",
    ]).checks,
    ["repository"],
  );
  assert.deepEqual(selectChecks(["AGENTS.md", "README.md", "scripts/guide.py"]).checks, ["repository"]);
  const tokens = selectChecks(["apps/loupist/scripts/check-design-tokens.mjs"]);
  assert.ok(tokens.checks.includes("tokens"));
  assert.ok(tokens.checks.includes("repository"));
  assert.deepEqual(selectChecks(["apps/loupist/src/styles/tokens.css"]).checks, ["i18n", "tokens", "vitest"]);
  assert.deepEqual(selectChecks(["apps/loupist/scripts/check-changed.test.mjs"]).checks, ["repository"]);
  assert.deepEqual(
    selectChecks(["apps/loupist/scripts/check-design-tokens.test.mjs"]).checks,
    ["repository", "tokens"],
  );
  assert.deepEqual(selectChecks(["apps/loupist/README.md"]).checks, []);
});
