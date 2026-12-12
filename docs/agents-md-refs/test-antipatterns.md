# What not to test

The [testing policy](../../AGENTS.md#tests) is the rule. This page lists the tests that do not earn their keep.

## Prove it in the running app

A change to layout, copy, or a control is proven by running the app, the CLI, or a hidden renderer screenshot. A unit test that mounts a component, clicks a button, and expects a dialog is a description of the markup. Delete it when you touch the file. Do not rewrite it against a new class name.

## Do not commit

- `expect(true)`, `expect(1).toBe(1)`, or any assertion that cannot fail when the code changes.
- A test whose only expectation is that a mock was called, or that a mock fixture was passed through. Assert the observable result, or do not assert.
- A pixel, layout, or interaction claim from jsdom, static markup, or a Tailwind class string. jsdom does not apply the generated stylesheet.
- A test that a label, heading, translation, or error string equals a constant.
- A test that pins a constant, a default, or a count that the production code already names.
- A test that reads a CSS class, a stylesheet rule, `getComputedStyle`, or a keyframe name.
- A test of a third-party library's internals, including Radix and i18next.
- A `*ForTests()` hook, a test-only export, or a branch in production code that exists so a unit test can reach it.
- A test that a button opens a dialog, a menu lists its items, or a tab switches.
- A test that an IPC method was called with a fixture argument.
- A test that waits an arbitrary number of milliseconds.

## Performance

A performance contract lives in `*.performance.test.*`. Drive it with a fake clock and count operations. Do not assert wall-clock time.

## Do commit

Write a unit test when a silent failure loses data or crosses a trust boundary:

- Parsers and codecs, including JSON that must round-trip.
- Security boundaries: untrusted-text taint, the WASI sandbox, path traversal, authentication, and cryptography.
- Persistence, migrations, and anything that can drop or corrupt a saved record.
- Concurrency and state-machine invariants, including update admission and cancellation.
- Paths that differ on macOS, Windows, and Linux.

## End to end

A critical user flow belongs in the golden suites under `apps/loupist/e2e`, not in a jsdom test. Read [Which tool](../../apps/loupist/e2e/README.md#which-tool) before adding one. On macOS, a Linux or browser-preview pass does not establish WKWebView, Keychain, or OS input.

Keep shared tests working on macOS and Linux. Run the narrowest case while editing. `scripts/verify.sh --affected` is the handoff gate, not the edit loop.
