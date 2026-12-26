# Loupist Verification & Generators

Fast checks, native rebuilds, and generators for Loupist changes. All scripts listed here match `package.json`.

## Scoped iteration and changed-file gate

Verify the merge base before running the gate:

```bash
base=$(git merge-base <base-ref> HEAD) && echo "$base"
```

While iterating, run only the affected targets:

- `pnpm tc:node`, `pnpm tc:web`, or `pnpm tc:cli` (use project typechecks rather than raw `tsc`).
- `pnpm test <file.test.ts> --maxWorkers=2`
- `pnpm exec oxlint <files>` and `pnpm exec oxfmt --write <files>`

When finished, run `pnpm check:changed --base="${base:?}"` once. It selects formatting, `oxlint`, typechecks, direct unit tests, catalog and skill verifiers, CSS checks, and `config/scripts/static-analysis/ratchets/check-loupist-boundaries-ratchet.mjs` when `src/` changes. When adding or renaming files or changing cross-target exports, run full `pnpm typecheck`. Use `pnpm typecheck --compiler=native --checkers=1` for composite project errors (`TS6307`/`TS4094`). The fast tsrs path turns off composite mode.

## Knowledge store and native proof

Changes under `crates/loupist-knowledge/` select Cargo fmt, locked clippy and tests, plus schema verification in the changed-file gate. The separate native Rust scripts scan `native/*/Cargo.toml`. Use Node 24. On macOS use a physical temporary directory because SQLite rejects symlinks, and sign local builds ad hoc.

```bash
export ORCA_BACKGROUND_LAUNCH=1
# macOS
export TMPDIR=/private/tmp ORCA_COMPUTER_MACOS_SIGN_IDENTITY=- CSC_NAME=-
pnpm loupist:rust:check
pnpm loupist:schema:check
```

The schema tool applies consecutive `migrations/NNNN.sql` files. After reviewing a migration, run `node crates/loupist-knowledge/schema-manifest.mjs --write` and inspect the new layout. Preserve every released digest.

On macOS and Windows rebuild after changing the store or `native/loupist-knowledge-node/`. On Windows set `$env:ORCA_BACKGROUND_LAUNCH='1'` in PowerShell first.

```bash
pnpm loupist:knowledge:build
pnpm loupist:world-harness
pnpm test src/main/loupist/cold-profile.test.ts src/integration/loupist/ --maxWorkers=2 --reporter=verbose
```

The build, desktop dev launcher, local Mac packaging, tests and [offline World harness](../../config/scripts/diagnostics/world-harness/README.md) use `.cache/knowledge/<platform>-<arch>/knowledge.node`. If only the old Mac cache exists, rebuild from source. No consumer searches the old directory. Pass the trusted build SHA-256 via `LOUPIST_DEV_KNOWLEDGE_SHA256` for dev or as the digest argument to `pnpm package:mac:local`. Only tests and the harness accept `LOUPIST_TEST_KNOWLEDGE_ADDON` for a trusted, matching absolute path. Require positive execution counts and compare platform, architecture, ABI and SHA-256 to the build. Linux runs the store checks without native desktop coverage.

Vitest builds shared workers once per run in `.tmp/loupist-test-workers/`. Keep profiles private to each test. The Windows security add-on resolves the repository two directories above the worker. Cross-target tests belong in `src/integration/`, separate from the composite application projects and CLI output.

## Paired startup and idle measurements

On each checkout build the matching native add-on where supported, then run `pnpm build:cli`, `pnpm build:electron-vite` and `pnpm ensure:electron-runtime`. Run the following on an idle host with the background and signing settings above. Omit the SHA options on Linux.

```bash
node config/scripts/diagnostics/loupist-paired-benchmark.mjs \
  --baseline "$BASE_DIR" --baseline-sha "$BASE_SHA" \
  --candidate "$CANDIDATE_DIR" --candidate-sha "$CANDIDATE_SHA" --pairs 5 > paired.json
```

Each pair alternates launch order. Every launch starts hidden in a new disposable home with an empty profile. The runner waits for renderer hydration, settles for 5 seconds and samples idle CPU for 10 seconds. Record both revisions. Compare median and range for launch-to-hydration milliseconds, CPU milliseconds per second and working set KiB. A same-build pair checks the runner only.

## Loupist boundaries and UI ratchets

```bash
pnpm loupist:boundaries
pnpm check:dead-classes
pnpm check:has-restyle-scope
```

The changed-file gate checks design rules on added lines. `check-loupist-boundaries-ratchet.mjs` rejects retired editing locks, inline compatibility conversions outside `src/main/loupist/upgrade/`, focus-based routing inside domain code, blocking `Atomics.wait` in `src/main/loupist/`, and `ORCA_BACKGROUND_LAUNCH` feature gating.

## Generators

Edit generator inputs, run the matching script, and review the generated diff:

- **RPC params catalog:** `pnpm generate:rpc-params-catalog`, verify with `pnpm verify:rpc-params-catalog`.
- **Bundled skills (`src/cli/skills/guides/` and `src/cli/skills/stubs/`):** `pnpm generate:bundled-skill-guides` and `pnpm generate:skill-bundle-manifest`, verify with `pnpm verify:bundled-skill-guides` and `pnpm verify:skill-bundle-manifest`. For plugin-authoring skill references, run `pnpm generate:plugin-authoring-skill-references` then `pnpm verify:plugin-authoring-skill-references`.
- **Localization catalogs:** `pnpm sync:localization-catalogs`, verify with `pnpm verify:localization-catalogs` and `pnpm verify:localization-coverage`.

## Hidden UI checks and testing discipline

- Always run Electron and tests in the background with `ORCA_BACKGROUND_LAUNCH=1` (`ORCA_BACKGROUND_LAUNCH=1 pnpm dev:fresh` with disposable profiles and hidden Playwright CDP, or `ORCA_BACKGROUND_LAUNCH=1 pnpm fixtures:shot <id> --theme both` for presentational components). Never show, focus, or activate windows.
- **Tests are the exception.** Prove changes on real paths (CDP screenshot, CLI, script) instead of committing low-value tests. Add a test only where a silent regression is costly: parsers/codecs/round-trips, security or isolation boundaries, persistence/upgrades/data loss, concurrency or state-machine invariants, or cross-platform paths. Use real code with minimal mocks and never mock away real lifecycle, updater, or permission blockers to claim a fix.
