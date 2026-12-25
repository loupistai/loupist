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

When finished, run `pnpm check:changed --base="${base:?}"` once. It selects formatting, `oxlint`, typechecks, direct unit tests, catalog and skill verifiers, CSS checks, and `config/scripts/static-analysis/ratchets/check-loupist-boundaries-ratchet.mjs` when `src/` changes. When adding or renaming files or changing cross-target exports, also run full `pnpm typecheck` to catch composite project (`TS6307`/`TS4094`) errors.

## Rust Knowledge store (`crates/loupist-knowledge/`)

`pnpm check:changed` does not run Cargo checks, and `pnpm lint:rust` / `pnpm test:rust` only scan `native/*/Cargo.toml`. On macOS, set `TMPDIR=/private/tmp` (physical path without symlinks because SQLite opens stores with `SQLITE_OPEN_NOFOLLOW`):

```bash
TMPDIR=/private/tmp cargo fmt --manifest-path crates/loupist-knowledge/Cargo.toml --check
TMPDIR=/private/tmp cargo clippy --manifest-path crates/loupist-knowledge/Cargo.toml --locked --all-targets -- -D warnings
TMPDIR=/private/tmp cargo test --manifest-path crates/loupist-knowledge/Cargo.toml --locked
```

After a reviewed migration in `crates/loupist-knowledge/migrations/`, verify or regenerate the manifest:

```bash
node crates/loupist-knowledge/schema-manifest.mjs
node crates/loupist-knowledge/schema-manifest.mjs --write
```

## Native `knowledge.node` rebuild and World/Lens harness

Whenever `crates/loupist-knowledge/` or `native/loupist-knowledge-node/` changes, rebuild `.cache/knowledge/<platform>-<arch>/knowledge.node` via `config/scripts/native-build/build-knowledge.cjs`:

macOS (ad hoc local signing):

```bash
ORCA_BACKGROUND_LAUNCH=1 TMPDIR=/private/tmp node -e "require('./config/scripts/native-build/build-knowledge.cjs').buildKnowledge(process.platform,process.arch,file=>require('node:child_process').execFileSync('codesign',['--force','--sign','-',file])).then(console.log)"
```

Windows (`win32-x64`):

```powershell
node -e "require('./config/scripts/native-build/build-knowledge.cjs').buildKnowledge(process.platform, process.arch, async () => {}).then(console.log)"
```

Run the offline World and Lens regression harness (see `config/scripts/diagnostics/world-harness/README.md`):

```bash
ORCA_BACKGROUND_LAUNCH=1 TMPDIR=/private/tmp node config/scripts/diagnostics/world-harness/run.mjs
```

## Loupist boundaries and UI ratchets

```bash
node config/scripts/static-analysis/ratchets/check-loupist-boundaries-ratchet.mjs
pnpm lint:design-system
pnpm check:dead-classes
pnpm check:has-restyle-scope
```

`check-loupist-boundaries-ratchet.mjs` rejects retired editing locks, inline compatibility conversions outside `src/main/loupist/upgrade/`, focus-based routing inside domain code, blocking `Atomics.wait` in `src/main/loupist/`, and `ORCA_BACKGROUND_LAUNCH` feature gating.

## Generators

Edit generator inputs, run the matching script, and review the generated diff:

- **RPC params catalog:** `pnpm generate:rpc-params-catalog`, verify with `pnpm verify:rpc-params-catalog`.
- **Bundled skills (`src/cli/skills/guides/` and `src/cli/skills/stubs/`):** `pnpm generate:bundled-skill-guides` and `pnpm generate:skill-bundle-manifest`, verify with `pnpm verify:bundled-skill-guides` and `pnpm verify:skill-bundle-manifest`. For plugin-authoring skill references, run `pnpm generate:plugin-authoring-skill-references`.
- **Localization catalogs:** `pnpm sync:localization-catalogs`, verify with `pnpm verify:localization-catalogs` and `pnpm verify:localization-coverage`.

## Hidden UI checks and testing discipline

- Always run Electron and tests in the background with `ORCA_BACKGROUND_LAUNCH=1` (`ORCA_BACKGROUND_LAUNCH=1 pnpm dev:fresh` with disposable profiles and hidden Playwright CDP, or `ORCA_BACKGROUND_LAUNCH=1 pnpm fixtures:shot <id> --theme both` for presentational components). Never show, focus, or activate windows.
- **Tests are the exception.** Prove changes on real paths (CDP screenshot, CLI, script) instead of committing low-value tests. Add a test only where a silent regression is costly: parsers/codecs/round-trips, security or isolation boundaries, persistence/upgrades/data loss, concurrency or state-machine invariants, or cross-platform paths. Use real code with minimal mocks and never mock away real lifecycle, updater, or permission blockers to claim a fix.
