# Loupist

Loupist is a desktop fork of Orca. Keep upstream credit, license notices and compatibility identifiers intact. Treat `upstream` as read-only history.

Check the current worktree and base before editing. Read any applicable nested `AGENTS.md` files. For [upstream merges](docs/agents-md-refs/upstream-sync.md), start with `pnpm upstream:plan` after fetching.

# Loupist Product & Architecture Principles

- Keep Loupist features loosely coupled to Orca core through small, explicit interfaces.
- Use Loupist in every user-facing and agent-facing surface, including CLI output, prompts and recovery messages.
- Make World and Lens the defaults under Knowledge. Keep Obsidian and MCP optional and pluggable.
- Preserve support for every Orca agent provider.
- Leave financial methodology to the user. Keep generic investment advice and analysis recipes out of agent prompts.
- Describe actions and consequences in the UI. Keep developer contracts and protocol jargon out of the copy.
- Send no telemetry upstream and make no requests to Orca's hosted services.
- Keep Orca and Loupist safe to run side by side. Isolate app identities, profiles, credentials, sockets, launchers and managed skills.
- Reuse Orca first: do not build parallel engines, add excess finance-only permission locks, or swallow failures silently.
- Handle existing-user upgrades adaptively: trace persisted data, defaults, identifiers, and contracts affected by a change, and isolate migrations with recovery snapshots and downgrade guards in `src/main/loupist/upgrade/`.

See [`docs/loupist/README.md`](docs/loupist/README.md) for focused Loupist guides: [`architecture.md`](docs/loupist/architecture.md), [`invariants.md`](docs/loupist/invariants.md), [`ui-guidelines.md`](docs/loupist/ui-guidelines.md), and [`verification.md`](docs/loupist/verification.md).

# Never steal focus

- Run tests and agent-launched apps with `ORCA_BACKGROUND_LAUNCH=1`. Never show, focus or activate windows on the user's desktop; use CDP screenshots of hidden renderers.

# Checks

- Run `pnpm check:changed --base=<verified-commit>` once when done. It selects format, lint, typechecks and tests by path. [Verify the base first](.github/CONTRIBUTING.md#local-checks). Never `--no-verify`.
- While iterating, run only what you touched. Use `pnpm test <file.test.ts> --maxWorkers=2`, one of `pnpm tc:node`, `pnpm tc:web` or `pnpm tc:cli`, `pnpm exec oxlint <files>` or `pnpm exec oxfmt --write <files>`. Use the project typecheck commands instead of raw `tsc`. Leave transitive tests and the full suite to CI. See [scoped examples](.github/CONTRIBUTING.md#targeting-local-tests).
- Changes under `crates/loupist-knowledge/` select the [Cargo and schema checks](.github/CONTRIBUTING.md#rust-knowledge-store). Rebuild the native add-on separately for worker tests.
- Edit generator inputs and use the matching scripts in [package.json](package.json), e.g. `pnpm generate:rpc-params-catalog` followed by `pnpm verify:rpc-params-catalog`. Review the generated diff. Edit skill sources in `src/cli/skills/{guides,stubs}`, then run `pnpm generate:bundled-skill-guides` and `pnpm generate:skill-bundle-manifest`. Use `pnpm sync:localization-catalogs` to refresh desktop English, runtime and protected keys in one scan.
- See [`docs/loupist/verification.md`](docs/loupist/verification.md) for Loupist Cargo (`TMPDIR=/private/tmp`), native `knowledge.node` rebuilds, `check-loupist-boundaries-ratchet.mjs`, and generator verification.

# Repo Rules

- **Tests are the exception.** Prove a change by running it (app via CDP screenshot, CLI, script), not by committing a test. Commit one only for logic where a silent regression is costly: parsers/codecs/round-trips, security boundaries (escaping, path traversal, auth, crypto), persistence/migrations/data loss, concurrency or state-machine invariants, cross-platform paths. It must call real code with minimal mocks, hardcode its expectations, and fail if the fix is reverted; prefer one invariant over many examples. Never test UI behavior ("button does X"), wiring/IPC glue, mock calls, copy, constants, or timing. Critical user flows belong in the golden E2E journeys (`tests/e2e/golden-journeys`), not unit tests. Delete low-value tests you touch instead of updating them. Perf contracts: `*.performance.test.*` only ([rules](./docs/agents-md-refs/test-antipatterns.md#perf-contracts)); more in [anti-patterns](./docs/agents-md-refs/test-antipatterns.md).

# Renderer store

Use `useAppStoreKey`, `useAppStoreEntry` or `useAppStoreFields` from `@/store/use-app-store-keys` for reactive reads and `appStoreActions` for commands. See [store guidance](src/renderer/src/store/AGENTS.md) when editing a store reader or writer, including in components.

# Design System

All UI work — layout, color, typography, spacing, component selection, UX behavior — must follow [`docs/STYLEGUIDE.md`](./docs/STYLEGUIDE.md). Use the tokens defined in `src/renderer/src/assets/main.css` (the canonical source) and the shadcn primitives in `src/renderer/src/components/ui/`. Don't invent new color values, font sizes, or shadow tiers when a documented one already covers the role. For Loupist UI hygiene and progressive `shadcn/ui` + Tailwind v4 / CSS ratchets, also see [`docs/loupist/ui-guidelines.md`](docs/loupist/ui-guidelines.md).

# Electron UI Validation

- Always run tests and agent-launched apps in the background with `ORCA_BACKGROUND_LAUNCH=1`.
- Never steal monitor focus or reveal test windows: no `show()`, `showInactive()`, `bringToFront()`, `app.focus()`, or OS activation. Use CDP screenshots of hidden renderers.
- Keep native-focus and visible-window tests paused on the user's desktop; run them on an isolated display or CI.
- Rebuild modified launch-policy code before running an app (stale build wrappers are not safe).
- The [Loupist product configuration](src/shared/app-lifecycle/identity/loupist-product.json) enables local launch, CLI access, and Loupist's own desktop update engine (`updateEngineEnabled: true`). Orca release services, hosted services, upstream telemetry, persistent terminal daemon, provider-home integration, and the mobile companion stay disabled. Use `ORCA_BACKGROUND_LAUNCH=1 pnpm dev:fresh` for hidden CDP checks. Use disposable test profiles and synthetic data. Keep test sockets and credentials separate from personal profiles, Orca and other Loupist installs.
- Use the `$electron` skill and Playwright CDP for rendered Loupist UI checks. Do not use computer-use for UI validation.
- Rendered UI E2E checks need an explicit, reproducible viewport and state.
- Screenshot presentational components without Electron: `pnpm fixtures:shot <id>` ([fixtures](docs/agents-md-refs/component-fixtures.md)).
- Screenshots/GIFs: dev build with seeded data, fixtures or mockups only; never real data.

# Code Style

## Avoid Comments

- Only use when code does not describe
- BE CONCISE. 1 LINE if possible (why not how)

# First Class Citizens

Every change must consider these areas:

1. Cross-Platform Support (mac/linux/windows)
   - Guard platform-specific behavior at runtime; use platform-aware shortcuts, paths, and existing process wrappers. Before changing platform-specific code, processes, shells, shortcuts, paths, or native modules, read [`docs/agents-md-refs/cross-platform-support.md`](./docs/agents-md-refs/cross-platform-support.md).
2. Remote hosts
   - Features should work locally and on remote hosts
3. Mobile
4. Folder Workspaces
   - Don't assume every workspace is a git worktree.

# Footguns

## Git / GitHub

If changing code around `git`, `gh`, source-control, or review behavior read [`docs/agents-md-refs/git-workflow.md`](./docs/agents-md-refs/git-workflow.md).
