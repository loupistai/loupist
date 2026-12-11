# Checks and setup

The check runner compares the source tree before and after each run.
`scripts/verify.sh` also installs locked dependencies for selected product scopes.

## Quick checks for a diff

From the repository root on macOS or Linux, use the Node version in `.nvmrc`
and Python 3.12. For a guide-only change, the repository checks need no app
install. For product changes, follow [desktop setup](../../apps/loupist/README.md#development).

```sh
npm --prefix apps/loupist run check:changed -- --list
npm --prefix apps/loupist run check:changed
# Use a known integration revision when your remote tracking branch is stale.
npm --prefix apps/loupist run check:changed -- --base main
```

The runner compares the merge base with `origin/main` to the working tree,
including commits, staged edits, unstaged edits, untracked files and both
sides of renames. If that remote ref is absent, the quick check tries
`main`. An unresolved comparison fails with instructions to supply a base.
Use `--base HEAD` to check only local edits during iteration.

The runner prints the full CI scope selection for context. Quick runs include
the repository checks by default. `--only` narrows both the run and its receipt
to the named steps. Renderer changes select
token and localization checks, related Vitest tests, and the applicable
TypeScript and ESLint checks. Changed Node contracts and matching sibling
`.test.mjs` files in the web plan run directly. Different Unicode spellings
match only when they refer to the same file. If a required Node test group
is empty, the runner reports its pattern and stops. App Python edits select
Ruff and host Rust edits select formatting. Run the owning behavior tests separately. The quick
run skips installs, builds and native suites. Its receipt covers only the
listed steps. Run the affected gate on the final tree using the same base.

## Broader checks

`scripts/verify.sh --affected` is the macOS handoff gate and is also available on Linux for local diagnostics. It always runs the `repository`
scope (guide links, change-scope regressions, cloud setup syntax, credential
boundaries and toolchain pins: the checks CI's first job runs for every change),
then only the web, python and rust scopes that
`apps/loupist/scripts/ci_change_scope.py` selects. The comparison is the merge base
with `origin/main` (`--base <revision>` changes it) against the working tree, so
commits, staged and unstaged edits and untracked files all count. An unclassified
path or a failed comparison selects every scope, as in CI. A guide-only change runs
the repository scope alone. When Rust is selected, the gate also runs the locked
Node and OpenBB installs its host tests use. It prints when native interaction or
packaging is also in scope; those run outside this gate. Plain `scripts/verify.sh`
runs every scope whatever changed.

When the affected gate selects web, the repository scope checks guide links,
credential boundaries, cloud setup syntax and the Node pin once for both scopes.
Standalone web checks and explicit `--only` selections retain those checks.

From `apps/loupist/`, `npm run check:web`, `check:rust` and `check:python` run
one scope without reinstalling dependencies. Web and harness checks reject npm
inventories that differ from the checked-in locks. `check:harness` runs the
credential-free Pi/eval contracts also included in web. `npm run check` runs all
three scopes one after another (web → python → rust). Rust includes feature-gated
headless contracts without paid calls. The Rust check has separate all-target
build and test steps, `tests-build` and `tests`. The local and Linux test command
runs as one partition. macOS CI splits the heavy partition into three shards alongside the complement.
Each macOS partition's build receipt includes Cargo unit start and finish times
and a separate log sampled every 30 seconds. The samples record compiler and
linker processes, memory, swap and target-volume free space. The timing stream
and samples are written during the build and retained on a build timeout.
Default macOS `cargo test` includes the AppKit Edit menu contract in its own
main-thread test harness. Run it on its own with `cargo test --test macos_edit_menu`
from `apps/loupist/src-tauri/`.

For a World storage benchmark, run `LOUPIST_BENCH_COMMIT=$(git rev-parse HEAD)
cargo run --release --example world_bench -- --claims 10000 --nodes 1500` from
`apps/loupist/src-tauri/` with the release build inputs staged. The JSON includes
five-run medians, machine model and build commit. All-target Clippy checks the
standalone benchmark. The all-target test build gives it an empty harness so
the storage assertions run once in the desktop library. It reports the number of
distinct row texts embedded in each fresh World index and times the one-time
model load separately. The upgrade sample starts with a Knowledge 14
fixture and times the production ladder to the current schema, including the
first checkpoint and durable commit. The backup has a separate timing. Verification, round trip, and replay each have their own timing and
budget. The synthetic cutoff reads use two evidence bindings per claim, with
enough sources and spans at the reference sizes to exercise multiple batches.
Pass `--profile <folder copy>`
to add aggregate structure counts from a closed, read-only copy with
`loupist.sqlite3` at its root or inside `.loupist/`. Pass `--assert-budgets` to
return a failing exit status if a budget is exceeded or lacks a measurement.
Run this check manually on the reference Mac.

The web scope's `node-contracts` step includes root `scripts/*.test.mjs` contracts.
The `boundaries` step enforces renderer import boundaries with
`check-boundaries.mjs --enforce`: Tauri APIs stay in `src/bridge/`, components use
the typed bridge, preview and mock code stays out of production, and `src/chat`,
`src/knowledge` and `src/lib` do not import `src/components` (their tests may).
The `i18n-literals` step runs `check-i18n.mjs --enforce`; see
[Localization foundation](ui-qa.md#localization-foundation).
The `hooks-lint` step runs `npm run lint:hooks`: ESLint with only
`react-hooks/rules-of-hooks` (an error) and `react-hooks/exhaustive-deps`, with no
warnings allowed. A deliberate omission carries
`// eslint-disable-next-line react-hooks/exhaustive-deps -- <reason>`; a stale
disable fails the step. Prefer depending on a stable member (destructure it) over
disabling the rule.
The `market-calendar` step fails when `market-calendar.json` does not list the
current (UTC) year for every exchange, because an unpublished year counts every
weekday as a session. From December it prints a notice for a next year the
exchange has not published yet; the release workflow runs the same check.
The `unused-files` step rejects renderer files outside the current app, preview,
and external script import graph. See [Code cleanup](repository-guidance.md#code-cleanup).
The `release-policy` step (`npm run preview:policy`, about 25 seconds) builds the renderer, serves it
with the shipped Content-Security-Policy and opens a core set of preview scenarios in Chrome; any
violation fails it ([Release renderer](../../apps/loupist/e2e/README.md#release-renderer)). It runs in
the CI web job's layout leg beside `chat-layout`, and needs the same browser.

```sh
scripts/verify.sh --affected
scripts/verify.sh
# Existing dependencies; --list prints the planned steps without running them:
sh apps/loupist/scripts/check.sh all
sh apps/loupist/scripts/check.sh all --affected --list
sh apps/loupist/scripts/check.sh rust --list
```

Agent harness changes use the
[failure taxonomy and adoption guard](../../apps/loupist/evals/README.md#failure-taxonomy-and-adoption-guard).
Adoption requires the deterministic boundary suite, non-decreasing regression
metrics, and a measured input-token check. The opt-in
[meta-harness](../../apps/loupist/evals/README.md#meta-harness-optimization)
proposes bounded prompt, Skill and tool-description edits, scores them on
development scenarios, and writes a report. It does not change the checkout or
run held-out suites. Keep those commands in the eval guide.

The repository gate installs locked dependencies. Per-checkout scope locks reject
overlapping runs, and a live native session in the same checkout blocks installation
and Rust checks. Direct commands remain outside those locks.

Each command has a private temporary directory and a default 30-minute timeout,
overridable with `--timeout`, and runs with `CARGO_INCREMENTAL=0`: the gate rebuilds a
sealed tree, so incremental caches only grow `target/` by several GB per run without
speeding it up. Cancellation stops its process group; failed steps
are not retried. Receipts and logs live in `apps/loupist/output/checks/`; runs
older than seven days are deleted on the next run. A pass requires the same Git
source tree id before and after the run; on a mismatch, `git diff-tree -r <before> <after>`
shows what changed. A receipt does not qualify later edits. Keep credentials out of
logs and review artifacts before sharing.

### Development loop

Start with the observable result and affected surfaces. Reproduce the narrow case,
make an attributable correction and rerun it before broadening. Distinguish product,
fixture, environment and variable-model failures; preserve their evidence in reports.
Missing credentials/platforms and unapproved external costs are boundaries, not
passes. Never change a rubric merely to make a candidate pass.

Record the host and source revision or fingerprint with check results. A later
source change invalidates affected evidence; rerun those checks before handoff.
On macOS, add the affected native checks when the changed behavior reaches the
bridge, UI or persistence. Linux developers can reproduce host-specific issues under Xvfb. A renderer-only mock pass cannot
replace those checks.

### Work loops

Larger efforts run as bounded loops. Every loop has an iteration cap, a no-progress check, and a cost cap,
and it never edits its own stop condition or its graders.

| Loop | Trigger | Steps | Stop when | Escalate when |
| --- | --- | --- | --- | --- |
| Build | each work item | spec → implement → narrow tests → capture affected states → independent review → itemized fixes | acceptance checks pass and review has no P0/P1 findings | 3 fix rounds on one spec (re-scope it) or 5 rounds without progress |
| Design review | each screen or flow change, and phase end | capture the state matrix → review every cell against its design spec and the rubric → fix → update baselines | every cell passes | a trade-off would change a fixed product decision |
| Regression | before handoff and at phase end | `scripts/verify.sh --affected` (every scope at phase end) + credential-free eval tiers + regression suites | green | a failure appears outside the change |
| Capability | phase end, within the eval budget | capability suites → trace analysis → harness change | baseline recorded | the budget would be exceeded |
| Harness optimization | after regression, capability, and held-out suites exist | propose → train → validate → held-out once → adopt or reject | a candidate is adopted or the cap is reached | a held-out regression or a gaming signal |

Review is done by a separate pass that did not build the change. A check repeated by hand twice becomes a
script, test, or eval.

### Setup across development hosts

Codex's `.codex/environments/environment.toml` and Cursor's `.cursor/worktrees.json`
call `sh apps/loupist/scripts/setup.sh`; use the same command for any other
worktree host. Setup installs app/E2E npm and worker uv lockfiles and fetches Cargo
dependencies; it does not claim verification.

Cloud agent VMs start without the pinned toolchains. `scripts/cloud-setup.sh`
installs the Linux build libraries, Node from `.nvmrc`, the Rust and uv versions
pinned in `.github/actions/setup-toolchains/action.yml`, then runs `setup.sh`. It
skips work already done and links the tools into `/usr/local/bin`, because cloud
snapshots keep files but not exported variables.

| Cloud agent | Wiring |
| --- | --- |
| Cursor Cloud Agents | `.cursor/environment.json` runs it as `install` once per environment build |
| Claude Code on the web | `.claude/settings.json` runs it at session start when `CLAUDE_CODE_REMOTE` is `true` |
| Codex cloud | Set the environment's setup script to `sh scripts/cloud-setup.sh` |

The script does not install Chrome, so the web gate's `chat-layout` step needs a
browser (`CHROME_PATH`) in a cloud session. Without one, run the other web steps
with `check.sh web --only <steps>` and leave layout to PR CI.

Project guidance follows the checked-out revision. Setup only installs dependencies.

### Linux cloud development

Linux can run the React preview, Node/Python contracts and the same Rust source
gate as macOS. Rust tests use the real persistence, Memory and process ownership
code without opening a window. The crate still links Tauri, so install its native
development libraries even on a host without a display.

Treat macOS and Linux as development hosts for shared code. Keep both source
gates working when changing platform adapters or their callers. Select native
validation separately from the host used to edit the code:

| Surface | macOS | Linux |
| --- | --- | --- |
| Shared renderer, Node/Python and Rust source behavior | Normal source gate | Same source gate with native build libraries |
| Fixed-state React appearance and layout | Browser preview | Browser preview |
| Real app through the Tauri bridge: DOM, Rust commands, persistence | Native suites in WKWebView | Same native suites in WebKitGTK under Xvfb |
| WKWebView, Keychain, OS dialogs/input and release acceptance | Native macOS suites | Qualify these changes on macOS |

Use [Which tool](../../apps/loupist/e2e/README.md#which-tool) to choose the
observable surface. A preview uses fixtures; it cannot qualify real persistence
or the native bridge. Rust source tests exercise the real backend independently.

Use the Node LTS version pinned in root `.nvmrc`, Python 3.12 with `uv`, and
CI's Rust 1.97.1 with `clippy` and `rustfmt`. On Debian/Ubuntu, install the host
packages once, then use the normal locked setup and verification commands from
the repository root:

```sh
sudo apt-get update
sudo apt-get install -y --no-install-recommends \
  build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev \
  libayatana-appindicator3-dev librsvg2-dev libssl-dev libxdo-dev procps lsof xvfb
sh apps/loupist/scripts/setup.sh
scripts/verify.sh
```

If host package installation is unavailable and Docker is already available,
run these steps inside a disposable Debian/Ubuntu development container with
the pinned toolchains. Mount the checkout and install its locked npm and Python
environments inside the container; do not reuse a host `.venv` or mutable build
tree. Run build and check commands as the checkout's UID/GID (for example,
`docker run --user "$(id -u):$(id -g)" ...`); mixing root and host-owned build
commands can leave Tauri's generated files unwritable by the next check.
Keep the normal container procfs mount and PID namespace for process
ownership tests. In managed clouds, preserve the supplied network proxy and CA
trust when building and running the container.

The `rust` scope includes formatting, Clippy for normal and E2E builds, all-target
tests, the applicable `eval-harness` contracts and the Python sandbox tests, which
run as their own step in the `eval-harness` build ([why](../ci-cd.md#ci)). Narrow a development run with
`sh apps/loupist/scripts/check.sh rust`, or a filtered `cargo test` as described in
[Tests](tests.md#tests). Linux process leases require procfs access to verify the
boot, process start and executable identities; restricted or unverifiable owners
are refused. These checks make no paid model calls and need no Mac sidecar staging.

For interactive UI work, start Vite on the separate preview port:

```sh
npm --prefix apps/loupist run dev -- --port 1430
```

Open `http://localhost:1430/preview.html?scenario=chat-empty&theme=light&locale=ko`
in the cloud host's browser. The preview uses the real React app and deterministic
mock bridge data. For screenshot/layout checks, install Chrome or Chromium and
set `CHROME_PATH` to its executable before running `preview:capture` or the web
gate. See [UI review](ui-qa.md#desktop-design-system).

To drive the real app on Linux, run the native suites or `up.sh` from
[Run native suites on Linux](../../apps/loupist/e2e/README.md#run-native-suites-on-linux).
They need only the `xvfb` package above; the launchers start a private display.

Pull requests and `main` run affected web/Python checks on Ubuntu and Rust,
WKWebView interaction, persistence and unsigned packaging on macOS. For Linux
diagnostics, dispatch `ci.yml` with `linux_rust=true`, `linux_native=true`, or
both. The [CI guide](../ci-cd.md#ci) lists the commands. The Linux GTK dependency advisory remains
documented in [Dependency security review](dependencies.md#dependency-security-review).

### Generated storage

Development Rust profiles use `debug = "line-tables-only"`; full variable/type
debugging requires an explicit full-debug override. Share download caches, not mutable
Cargo targets, `node_modules` or worker `.venv` directories across active checkouts.
Check runs prune their own old receipts; other build caches are removed explicitly
after stopping their owners. Never sweep user workspaces or credentials as check output.

Keep screenshots, recordings, traces and machine-specific reports under the ignored
root `output/` or `apps/loupist/output/` directory. Review any artifact before moving
it into shared documentation. Build output, Python/Vite caches and Tauri's
`src-tauri/gen/` schemas are disposable; `tauri-build` regenerates the schemas during
the native build. App assets and golden fixtures are maintained inputs and remain
versioned. The embedding model is a pinned download, like the runtimes below. Eval baseline reports stay local and Git-ignored.
Delete known output paths
explicitly; a blanket ignored-file cleanup would also delete installed development
dependencies and staged runtimes.

## Runtime staging and package checks

The locked setup and `verify.sh` also stage the pinned offline content-search
binary and the pinned offline Python runtime
(`apps/loupist/scripts/stage_python_runtime.py --ensure`), so workspace grep
contracts and `python-runtime-verify` execute on macOS and Linux without a
package download during the check. The Rust check verifies the staged tree.
Setup builds the worker when the pin or the worker source changed. Both steps
run as the checkout user. On Linux CI that user is not root. The apt install
earlier in the job is the root step. The optional Linux Rust tests verify the
offline runtime. When `native-e2e-linux` is selected,
that job also runs `--ensure` as the runner user before the GUI suite.
`--verify` checks the signed worker bytes against the current worker source.
`apps/loupist/scripts/python-worker-crate-licenses.json` records each registry
crate's SPDX license because `Cargo.lock` v4 has no license field.

Staging copies the vendored Gothic A1 Regular font and its SIL OFL 1.1 license
and verifies both against `apps/loupist/python-worker/runtime.json`. A local
WASI archive passed with `--archive` supplies the only external staging input
for the Python files. The staged and packaged worker's `--smoke` check renders
a Korean chart and validates an embedded Korean PDF font inside WASI.

Runtime archive downloads retry HTTP 502/503/504 at most three times with one-
and two-second backoff. Both runtimes retry through GitHub's fixed release
asset API when its download edge fails. Every response still requires the pinned
checksum and normal staging verification; permission, missing-file, checksum and
validation failures are not retried.

Stage missing/stale runtimes before a requested native or packaging flow.
World extraction and search run in Rust; only their local embedding model needs
staging. `stage-embed-assets.py` downloads it from Hugging Face at the revision in
`src/knowledge/embed_assets/pin.json` (about 265 MB, once), checks every file's
sha256, derives the int8 table and checks that too. `--ensure` keeps assets that
already match the pins, `--verify` only checks them, and `--upstream DIR` uses
already-downloaded upstream files. The Rust tests need it staged. Pi staging verifies its pinned archive and executable regressions.
Keep the Pi package family on the same exact version and follow the pins in
`scripts/pi-security.json` when updating dependencies.
Dependency security floors and platform-specific findings are recorded in
[dependency review](dependencies.md#dependency-security-review). The native
dependency set requires Rust 1.97 or newer; use CI's pinned toolchain.

```sh
python3 apps/loupist/scripts/stage-embed-assets.py --ensure
python3 apps/loupist/scripts/stage_python_runtime.py --ensure
# Complete platform staging also includes embeddings and the Python runtime:
sh apps/loupist/scripts/stage-macos-arm64.sh
```

`stage-macos-arm64.sh` signs `loupist-python-worker` with the hardened runtime
and `apps/loupist/python-worker/Entitlements.plist`. The app bundle does not
receive that entitlement. `check-macos-app-bundle.sh` runs the signed worker
and checks the app binary.

The staged and mounted-bundle checks share the OpenBB discovery smoke. One boot
uses fake credentials and provider settings to require exact agreement with the
manifest's category and provider inventories. A second boot uses empty setup
with the host's grant for unconfigured providers. It checks that only providers
with keyless routes are available and that SEC-only tools are absent. Both boots
use local discovery, activation and schema reads exclusively.

For a runtime change, measure both the staged tree and the rebuilt app bundle,
and include the comparison and measurement method in the PR. Runtime file bytes,
Tauri's app-size report and a compressed installer are different measurements.
When a signing mode and `APPLE_SIGNING_IDENTITY` are set, `--ensure` reapplies that identity even when
the runtime was previously cached with an ad-hoc signature. Distribution checks
branch on `LOUPIST_MACOS_SIGNING_MODE`: unset preserves local/CI behavior,
`developer-id` requires the Apple anchor, expected team and secure timestamp, and `self-signed` requires the pinned leaf.

| Executable | Developer ID | Self-signed | Mode unset |
| --- | --- | --- | --- |
| App (Tauri) | Runtime, no entitlements, notarized | Runtime, no entitlements | Local linker signature |
| Python worker | Runtime, worker entitlement, timestamp | Runtime, worker entitlement, no timestamp | Ad-hoc runtime and worker entitlement |
| Pi | Runtime, Pi entitlements, timestamp | Certificate, no runtime or entitlements | Upstream signature |
| Other Pi Mach-O | Runtime, timestamp | Certificate, no runtime or entitlements | Untouched |
| OpenBB | Sign all materialized Mach-O files with runtime and timestamp, seal nested bundles, sign the launcher last | PyInstaller ad-hoc, then sign every Mach-O without runtime, main executable last | PyInstaller ad-hoc |
| DMG | Signed, notarized and stapled | Signed, no ticket | Unsigned |

Both release modes check for absolute non-system library loads and sign nested executable bundles inside out. Local staging with no mode keeps upstream Pi, ad-hoc OpenBB and an ad-hoc worker on a fresh stage. It skips the distribution dependency gate and nested-bundle signing even when an identity is present.

Without a Team ID, library validation prevents a hardened Pi/OpenBB process from
loading its own libraries. Self-signed staging therefore omits hardened runtime
for those processes; the app and Python worker retain it. A release app without a
Team ID admits only helpers with its own actual leaf
certificate hash. Ad-hoc apps have no certificate and cannot run bundled helpers,
so ad-hoc is not selectable in `release-profile.json`. Local unsigned staging
remains available. The signed bundle check also starts the app's headless
`--check-bundled-helpers` preflight, which uses its real Pi RPC, bundled MCP and
`run_python` launch paths before any Tauri/app-profile initialization. No signing experiment may touch another user's keychains or
trust settings. Release signing facts are checked by `macos_release_signing.py`
and recorded in the release metadata; see [signing modes](../release.md#signing-modes-and-rehearsal).

The release and package-smoke resource maps list the same production agent files
explicitly and exclude `*.test.mjs`. Tauri reads both overlays directly, so their
JSON maps are kept equal by `test_agent_resources.py`, which stages each map into a
disposable folder.
`check_agent_resources.py` verifies exact production bytes and rejects tests, extras,
missing files and symbolic links. The macOS app-bundle check uses the same verifier. The renderer has no notification
plugin capability or `asset:` image CSP source: notification permission and delivery
use Rust directly, and image previews use data URLs. Changes to these grants still
require the release macOS WKWebView and native notification checks.

After a bundle change use the bundle checks in [CI and releases](../ci-cd.md).
Do not commit staged binaries, build output, credentials, databases or attachments.

### Hardened helper startup before a tag

On an Apple Silicon Mac with staged resources and the release identity in the keychain, run
`apps/loupist/scripts/check-hardened-helpers.sh 'Developer ID Application: Name (TEAMID)'`.
Use `--no-timestamp` for an offline signing check. The script copies the resources,
signs them inside-out, verifies each signature and entitlement, then starts Pi RPC,
the OpenBB MCP server and the Python WASI snapshot. A failed probe prints its stderr
and makes the check fail. The inputs stay in place.

Pi uses Bun's JIT and unsigned executable memory entitlements. Its bundled native
add-on is signed with the same identity. The app and OpenBB need no entitlements.
PyInstaller's Python library and extension modules are signed with the bootloader's
identity so library validation can stay enabled. Only the standalone WASI worker
gets its worker-specific memory entitlement. The offline ad-hoc command
`apps/loupist/scripts/check-hardened-helpers.sh --no-timestamp -` exercises startup
and failure reporting. Pi and the worker started on the development Mac; OpenBB's
loader rejected the ad-hoc Python library. A Developer ID run must establish
the behavior of the libraries loaded during startup. All 297 OpenBB library
signatures are checked individually. Additional tools can load other modules later.
[Bun macOS signing](https://bun.com/guides/runtime/codesign-macos-executable) ·
[PyInstaller macOS signing](https://pyinstaller.org/en/stable/feature-notes.html#macos-binary-code-signing)

## Shared window

Before launching/inspecting the native app, read
[Which tool](../../apps/loupist/e2e/README.md#which-tool). It owns Vitest/headless
eval/WebDriver/computer-use selection and isolated app-data profiles. Mock-bridge
previews establish renderer appearance, not native behavior. Prompt/tool changes
also use [task verification](../agent/prompt.md#verify-the-users-completed-task).
