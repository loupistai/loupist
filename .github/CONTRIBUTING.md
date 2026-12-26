# Contributing to Loupist

Loupist is a desktop fork of [Orca](https://github.com/stablyai/orca). Preserve its [MIT license](../LICENSE) and attribution. The upstream remote supplies history only.

Keep vulnerabilities private. Confirm the reporting channel with the fork maintainer. [SECURITY.md](SECURITY.md) describes the upstream policy.

## Local Setup

Install Node 24, the pnpm version in `packageManager` in [`package.json`](../package.json), and the Bun version in [`config/.bun-version`](../config/.bun-version). `pnpm install` compiles native modules, so you also need a C++ toolchain and Python 3 (Xcode Command Line Tools on macOS, Visual Studio Build Tools on Windows, `build-essential` and Electron's libraries on Linux).

Use `pnpm install --frozen-lockfile` for a fresh setup. Only checks and builds that use the independent mobile workspace need `pnpm -C mobile install --frozen-lockfile`. See [development prerequisites and launch restrictions](../docs/development.md). Set `ORCA_BACKGROUND_LAUNCH=1` for tests and agent runs.

## Branch Naming

Use a clear, descriptive branch name that reflects the change, such as `fix/ctrl-backspace-delete-word`, `feat/shift-enter-newline`, or `chore/update-contributor-guide`. Avoid vague names like `test`, `misc`, or `changes`.

## Code Guidelines

- Keep changes scoped to a clear user-facing improvement, bug fix, or refactor.
- Loupist targets macOS, Linux, and Windows. Guard platform-specific code with runtime checks, use `CmdOrCtrl` in Electron menu accelerators, show `⌘`/`⇧` labels on macOS and `Ctrl+`/`Shift+` elsewhere, and build paths with `path.join`. See [cross-platform support](../docs/agents-md-refs/cross-platform-support.md).
- Loupist must work against local repositories, remote servers, and SSH worktrees. Do not assume a process, file, credential, shell, or network path exists only on the local machine.
- Keep generic behavior provider-neutral across CLI agents, integrations, and git providers; guard integration-specific logic behind explicit checks.
- Follow existing architecture, avoid unnecessary work in hot paths, clean up owned resources, and use concrete module names.
- For UI work, follow [`docs/STYLEGUIDE.md`](../docs/STYLEGUIDE.md) and verify behavior across platforms, light/dark mode, and SSH latency.

### Type Declarations: Prefer `.ts` Over `.d.ts`

Put project-owned types in `.ts` files. `.d.ts` is reserved for ambient shims (e.g., `env.d.ts`). `skipLibCheck: true` applies to our own `.d.ts` files too, so an unresolved type reference there silently becomes `any`. CI enforces this for `src/preload/` and `src/shared/`.

## Local Checks

Set `topic_base` to the branch or commit your work started from. For a stacked branch, use its parent branch. Compare the printed merge base to the expected commit before continuing.

```bash
base=$(git merge-base "${topic_base:?}" HEAD) && echo "$base"
```

If the commit matches, review the scope and run the gate once before handoff.

```bash
git diff --stat "$base" --
git status --short
pnpm check:changed --base="${base:?}"
```

The gate includes commits since the merge base, staged and unstaged changes and non-ignored untracked files. Check the reported base and file count. An empty or invalid `--base` stops the gate. If omitted, the gate uses `ORCA_CODE_QUALITY_BASE` and rejects an invalid value there too. Only when neither is set does it try `origin/main`, then `main`. Using `HEAD` misses committed work.

For iteration, choose `pnpm tc:node` (including shared tests), `pnpm tc:web` or `pnpm tc:cli`. [CI](workflows/ci.yml) runs `pnpm typecheck` including cross-target integration tests, the Loupist boundary, catalog, skill, Rust and schema checks, selected tests and a native macOS World run. Report any checks that could not run.

Tests are the exception: add one only for logic where a silent regression is costly (parsers, security boundaries, data integrity, concurrency invariants), never for UI behavior or wiring; see [test anti-patterns](../docs/agents-md-refs/test-antipatterns.md). If your change affects UI or interaction behavior, verify it on the platforms it could impact.

### Targeting Local Tests

Use `pnpm test` to keep the transform cache. The last example uses the verified [base](#local-checks) above.

```bash
pnpm test src/shared/automations/scheduling/automation-cron-input-validation.test.ts --maxWorkers=2
pnpm test:changed src/main/runtime --maxWorkers=2   # staged, unstaged, and untracked changes
pnpm test --changed="${base:?}" --maxWorkers=2     # also includes committed work
```

Affected tests follow Vitest's static import graph, so run suites explicitly for dynamic imports, fixtures, or subprocess inputs. Local affected tests do not replace CI. If a file passes alone but fails after others, add `// @orca-isolated-worker` to it.

### Rust Knowledge Store

`pnpm check:changed` selects `pnpm loupist:rust:check` and `pnpm loupist:schema:check` for changes under `crates/loupist-knowledge/`. [CI](workflows/ci.yml) runs both. The separate [native Rust scripts](../config/scripts/native-build/rust-clippy.mjs) cover only `native/*/Cargo.toml`. For add-on builds and native proof, follow [Loupist verification](../docs/loupist/verification.md).

Use a private temporary directory with no symlinks in its path. On macOS, a symlink in `TMPDIR` can cause `Storage` failures because SQLite opens the database with `SQLITE_OPEN_NOFOLLOW`. Set `TMPDIR` to the physical path for the test run.

```bash
cargo fmt --manifest-path crates/loupist-knowledge/Cargo.toml --check
cargo clippy --manifest-path crates/loupist-knowledge/Cargo.toml --locked --all-targets -- -D warnings
cargo test --manifest-path crates/loupist-knowledge/Cargo.toml --locked
```

## Pull Requests

Include the base, head, checks and outstanding gaps.

Fill in every section of [`.github/pull_request_template.md`](pull_request_template.md): an ELI5, what changed and why, a linked issue (required for outside contributors), a before and after (screenshots or videos) for any UI or behavior change (only if there is truly no visual or interaction change, write exactly `N/A` and briefly say why), how you tested it, the risk, its performance impact (one line such as `None, because …` is fine when nothing gets slower or heavier), and under Review a short summary from your AI coding agent covering cross-platform, SSH/remote, agent and integration compatibility, performance, UI quality, and security. Keep each PR small and focused on one topic.

Version bumps, tags, and releases are maintainer-managed. Do not include release version changes unless a maintainer asks.

### Community PRs

We genuinely appreciate every contribution and will always credit you (with co-authorship where appropriate and a link back to your PR)—even when we don't merge your PR directly. To keep AI-assisted shipping fast, maintainers often take your idea or fix and adapt or re-implement it in a fresh PR rather than going back and forth on the original PR first.

## Getting Help

Bring fork questions and bug reports to the fork maintainer. Keep private details out of upstream channels.
