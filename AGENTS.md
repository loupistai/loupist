# Developing Loupist

Loupist is a local-first financial research desktop app. It never trades.
Start with `git status --short`. Preserve other sessions' edits.
Find a section with `python3 scripts/guide.py <topic>`, then open its
`path#heading`. [Browse by area](docs/README.md).

# Never steal focus

Run builds, tests, and screenshots in the background. Capture the renderer
without raising the OS window. Never steal the desktop focus, the keyboard,
or the pointer.

# Checks

Iterate with the narrowest check that can fail: `tsc`, `eslint`,
`node apps/loupist/scripts/check-design-tokens.mjs --enforce`, and the test that owns
the behavior. Run `npm --prefix apps/loupist run check:changed` for the
[quick checks for the diff](docs/dev/checks.md#quick-checks-for-a-diff).
Run `scripts/verify.sh --affected` once on the final tree. Never pass `--no-verify`.

# Repo Rules

Update the owning guide when behavior changes. When replacing a path, remove
the obsolete implementation and its dedicated tests.
[When changing X, also check Y](docs/dev/repository-guidance.md#when-changing-x-also-check-y).

## Tests

Tests are the exception. Prove a change by running the app, the CLI, or a
hidden renderer screenshot. Commit a unit test only where a silent regression
is costly: parsers and codecs; security boundaries (taint, WASI, path
traversal, auth, crypto); persistence, migrations, and data loss; concurrency
and state-machine invariants; and cross-platform paths. Do not test UI
behavior, IPC glue, mock calls, copy, constants, CSS classes, or timing.
Critical flows belong in golden end-to-end tests under `apps/loupist/e2e`.
Delete a low-value test you touch instead of rewriting it.
[What not to test](docs/agents-md-refs/test-antipatterns.md).

# Design System

Follow the [style guide](docs/STYLEGUIDE.md). Existing legacy
`apps/loupist/src/styles/*.css` stay in the tree and are frozen by the ratchet
in `apps/loupist/scripts/check-design-tokens.mjs`. A ceilinged stylesheet may
shrink. A new non-exempt `.css` file, or growth past a ceiling, fails. New or
updated UI uses standard shadcn/ui (`apps/loupist/src/components/ui/`) and
Tailwind v4.

# Code Style

Match the file you are editing. Prefer an existing primitive over a new helper.

## Avoid Comments

Comment only a one-line why when the code cannot say it. Do not restate the
change, the ticket, or the control flow.

# First Class Citizens

1. **Cross-platform desktop** (macOS Apple Silicon, Windows x64 / Microsoft Store, Linux). Guard on the runtime OS. Use platform paths, shortcuts, and the WebView content-security policy. [Details](docs/agents-md-refs/cross-platform-support.md).
2. **Global markets and multilingual users.** The app works with zero connectors and any custom MCP server. Tickers and copy stay global. Do not hardcode one country or one script. CJK line wrapping is a requirement.
3. **Local-first security and evidence integrity.** Rust owns credentials, the database, grants, and Memory transactions. `run_python` runs in WASI with no shell, network, or host environment. Untrusted text stays tainted. [Details](docs/agents-md-refs/security-boundaries.md).

# Pull Requests & Footguns

Use short, descriptive kebab-case names for public branches, such as
`dev-harness-efficiency`. Omit agent, tool, and username prefixes.

Sign off with `git commit -s`. Never push to `main`
or create a release tag unless the task asks. A task that asks for a pull
request may push its own branch. Look up the owning section with
`python3 scripts/guide.py <topic>` before searching the tree.
