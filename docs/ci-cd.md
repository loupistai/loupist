# CI and releases

First-release target: macOS 13+ on Apple Silicon only. Windows, Intel Macs and Linux are not supported in this release. Repository identity is `loupistai/loupist`.

This page owns GitHub settings, CI and release gates. Version tags and the manual update qualification are in [Releases](release.md). Workflows and scripts in the repo are the source of truth for smoke details.

## GitHub

The official repository is `loupistai/loupist` under the Loupist AI organization.
Organization members require two-factor authentication. Base repository permissions
are `none`; grant access explicitly per repository or team. Organization owners
control repository visibility changes, deletion, transfer and GitHub App installation.

`main` is the integration and release base. Work arrives through short-lived
branches named `<tool>/<topic>` (for example `codex/`, `cursor/` or `claude/`) and
pull requests. Use squash merges, delete merged branches, require resolved
conversations, and apply the same `main` rules to administrators. A pull request
needs only the `Source and product contracts` check and does not have to be current
with `main`; the `main` push run verifies the merged result. Auto-merge is on, so
`gh pr merge --auto --squash` lands a PR when that check passes. The
single-maintainer setup requires zero approving reviews. CODEOWNERS routes
reviews; add a review-count requirement when another maintainer can provide it.

Before removing a required check, list pull requests with auto-merge armed
(`gh pr list --json number,autoMergeRequest`). Removing the check merges them at once.

Keep the default workflow token read-only, disable workflow-created approvals,
and require full commit-SHA pins for third-party Actions. Approve workflows from
outside contributors before they run. Weekly grouped Dependabot PRs cover Actions,
npm, Cargo and uv; review them through the ordinary CI and PR process. The Actions
update entry also lists the shared toolchain action's directory, so one grouped PR
moves the pins in workflows and in both composite actions under `.github/actions/`. Dependabot
accepts only ruff patch updates, because `openbb-core` requires ruff below 0.16.
It skips `@earendil-works/*` version updates: a Pi upgrade moves the package
family, security pins and signed sidecar digests together by hand
([dependency review](dev/dependencies.md#dependabot-review-2026-11-04)). Private
vulnerability reporting, Dependabot alerts/updates, secret scanning and push
protection belong in the repository settings.

OpenBB and its extensions receive grouped minor/patch updates. Major upgrades are
coordinated runtime changes: migrate the base package, extensions, manifest and
sidecar contracts together rather than proposing incompatible individual majors.

CodeQL default setup analyzes Actions, JavaScript/TypeScript and Python on GitHub.
Rust is checked by the Rust CI job's formatting, Clippy and behavior/security tests.

The release and stable qualification workflows must be enabled by the
maintainer after signing setup and the read-only audit, before pushing the first tag. A disabled
workflow does not run when a tag is pushed. CI package smokes publish only
short-lived workflow evidence, not GitHub Releases or update manifests.

Require pull requests for `main`. Restrict `v*` tag creation, update and deletion.
Protect `release`, `release-qualification`, and `stable-release` with custom `v*`
deployment policies whose explicit type is `tag`; every environment requires a
non-empty required-reviewer rule. Branch-only policies and wait timers do not
substitute for approval. Signing secrets live only in `release`. The unprotected
`release-dry-run` environment must exist with no secrets, reviewers or deployment
restrictions so branch rehearsals work without real credentials.
`stable-release` requires a reviewer and disallows administrator bypass. While
exactly one collaborator has admin or maintain rights, it permits that maintainer
to approve their own promotion. This is self-review, with no second person; the
audit prints `WARN`. When another maintainer joins, restore
`prevent_self_review: true`; the audit rejects self-review with multiple maintainers.
Enable immutable GitHub Releases.

## Windows x64 QA

Pull requests that change the Tauri host, agent, scripts, or compatibility
workflow run the filtered Rust host regressions on `windows-latest`. The job
checks every filter against the Windows test binary, including database upgrades
and learning presets. It exercises clipboard image handling with a disposable
runner fixture and runs all-target Clippy with warnings treated as errors.
Pushes to `main` in the public repository run the same host checks.
The job reads the library test
executable from `cargo test --lib --no-run --message-format=json-render-diagnostics`
and does not require `deps` to contain only one `loupist_desktop-*.exe`, so a
warm workspace cache may keep an older hashed binary. Those main pushes are
the only runs that may save the Windows Cargo cache (`windows-host`). The
toolchain action also refuses a save unless the event is `push` and
`github.ref` is `refs/heads/main`, so a manual dispatch does not write it.
Pull requests restore that cache and do not write it. The installer smoke
keeps `save-cache: false`.

Pushes to `codex/windows-x64-qa` in the public repository run the Windows
compatibility workflow on a standard `windows-latest` runner. It builds a
current-user NSIS installer from that exact commit using the shared package
resource map, pinned Pi, OpenBB, ripgrep, the embedding model and Python WASI.
The job installs into a disposable path containing Korean characters, checks
the installed x64 executables and resource contents, runs offline helper
checks, opens and restarts the installed desktop against its QA catalog, and
uninstalls the app. The restart smoke uses an empty catalog on a disposable
runner.

The artifact contains the installer, its SHA-256 and the build identity.
Loupist Windows QA uses the source version, a separate profile and the debug
helper trust policy to make the unsigned build usable on a test PC. Use test
data for this build. Windows release signing and publication are outside this
workflow.

## Windows x64 distribution

The joint release calls `windows-distribution.yml` at the same commit as the
macOS build. Candidate branch pushes and pull requests that change the Tauri
host or configuration, agent, scripts, or distribution workflow also run
qualification on `windows-latest`. It builds the production identity with
`windows-distribution` and pins the bundled Pi, OpenBB, Python worker and
runtime manifests. The job verifies the unsigned NSIS installer and installed
PE import closure, checks the installed updater key and endpoints, records the installer SHA-256, and uploads
the tested bytes as a workflow artifact. For OpenBB Python extensions, the
checker follows imports through the owning wheel’s `<package>.libs` directory
or `pywin32_system32` for `win32`. Each executable has its own DLL search path. The joint release uses that artifact
for assembly. Tagged Windows builds use the protected release updater key.
Standalone Windows qualification generates a disposable key, signs the tested
installer and verifies its version-bound minisign signature. During a dry run,
macOS shares only the disposable public key with Windows. Windows returns the
tested installer to the same macOS runner for signing. Both handoffs use the
current run and attempt. A new rehearsal dispatch generates a fresh keypair.

The package check installs into a disposable directory, restarts the app with
its production profile, and runs the installed host against offline Pi, OpenBB,
Python, and workbook fixtures. It stops ChatGPT at the browser authorization
stage and exercises the packaged SuperGrok device-code flow with a synthetic
response. Neither probe signs into an account or requests inference.

Before every release tag and stable promotion, run the checked-in, read-only audit
from an authenticated GitHub CLI session:

```sh
python3 apps/loupist/scripts/check-github-release-setup.py
```

It verifies the public repository identity, immutable releases, `main`
pull-request protection, an active `v*` tag rule that restricts creation,
updates, and deletion, each required protected environment, and the **names** of every
secret required by the checked-in release profile. The updater secrets and the
six Developer ID secret names must be present in the `release` environment for Developer ID releases. The two self-signed secret names are required only for self-signed tags.
Repository-level secrets and all secrets in non-signing environments are refused,
including names unrelated to this signing mode. The other signing mode's names may be absent. The union of updater
and per-mode secret sets must match every secret reference in `release.yml`.
The audit also lists organization-secret names visible to this repository and
rejects any; no organization secret may bypass the environment approval. Missing
permissions or incomplete secret listings fail closed. It never prints or reads secret values and does not change GitHub
state. A nonzero result names every missing item. The workflow-reference drift guard prevents a new signing secret from silently
escaping the checklist.

The immutable-release endpoint requires repository administration read access;
listing repository-visible organization secrets requires repository Secrets read access.
Release workflows intentionally do not receive an administrative token, so the
maintainer's authenticated, read-only audit is the release gate for that setting
rather than adding a broader long-lived credential to every release job.

## Windows x64 Microsoft Store package

Build or extract the production Windows x64 payload for the intended release
version. Packaging reads the installed layout, with release resources either
beside the executable or together under `resources/`. For a matching Cargo
release output, add `--from-cargo` to read this checkout's staged resources
using the same Tauri release mapping as NSIS. Use the release build and resources
from the same revision so the bundled runtime hashes match.

Run from the repository root in a standard Windows user session with `uv` and
Microsoft MakeAppx. The script finds MakeAppx on PATH or in the installed Windows
SDK. You can also extract the complete `bin/<SDK version>/x64/` directory from
the [Microsoft.Windows.SDK.BuildTools NuGet package](https://www.nuget.org/packages/Microsoft.Windows.SDK.BuildTools)
into a user-owned folder and pass the executable with `--makeappx`. Keep the
adjacent DLLs and assembly manifests with it.

```powershell
uv run --no-project apps/loupist/scripts/package-windows-msix.py `
  --input-dir <built-directory> --version 0.2.2 --output-dir <output-directory> `
  --makeappx <absolute-path-to-makeappx.exe>
```

The package uses version `X.Y.Z.0` and identity `JunhoYoon.Loupist` for Store
product `9PNDL3CWJSB4` (PFN `JunhoYoon.Loupist_j07hk16nep1xe`). MakeAppx
validates the manifest and writes the OPC content types and SHA-256 block map.
The packer renders the four manifest logos from the Tauri icon, maps only release
files, normalizes MakeAppx's ZIP timestamps, and writes an unsigned
`Loupist-<version>-x64-store.msix`. Partner Center
accepts MSIX uploads and Microsoft signs the distributable package. Verify local
structure with `makeappx unpack /p <package> /d <fresh-directory>` and run Store
ingestion and launch checks on the matching release payload. The packer
requires the staged executable's PE file version to match the MSIX version.
Pass `--allow-version-mismatch` only for a format rehearsal with an older binary.
[MakeAppx](https://learn.microsoft.com/en-us/windows/msix/package/create-app-package-with-makeappx-tool) ·
[MSIX upload](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/upload-app-packages) ·
[App certification](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/app-certification-process)

The application runs as a standard desktop process with `runFullTrust`. On
Windows, Tauri resolves its resource directory beside the executable, so the Pi,
OpenBB, WASI Python, agent, and model paths retain the release layout under the
read-only WindowsApps directory. Runtime writes use per-user data. Tauri supplies
WebView2 with a Local AppData user-data directory, where Windows may virtualize
new data under the package family. Use a system with the Evergreen WebView2
Runtime, including for Windows 10 qualification. The production library and
instance lock are under the user's `.loupist` directory. The Antigravity adapter
continues to create a separate AppContainer token and job for the optional
installed client. Exercise that child launch and its grant and cleanup behavior
from a Store-installed build.
[Desktop Bridge runtime](https://learn.microsoft.com/en-us/windows/msix/desktop/desktop-to-uwp-behind-the-scenes) ·
[WebView2 distribution](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)

`GetCurrentPackageFullName` gates both the host updater and its Tauri plugin.
Package identity switches Settings → Updates to Microsoft Store and bypasses
external update checks and installation. A standalone NSIS process has no
package identity and continues to use the signed release feed. Check the packaged
Start-menu launch, WebView2 profile, helper processes, `loupist:` protocol and
Store update path on Windows before release.

## CI

Pull requests and pushes to `main` run the affected web and Python contracts on
Ubuntu. macOS Apple Silicon runs the affected Rust contracts, WKWebView interaction
and persistence suites, and unsigned DMG smoke. Every run starts on Ubuntu with
`check.sh repository` to check guide links, scope regressions, cloud setup syntax,
credential boundaries and Node pins. This job needs no npm, OpenBB or Rust install.
The [local source gate](dev/checks.md#broader-checks) uses the same path classifier.

| Changed surface | Selected checks beyond the always-on repository checks |
| --- | --- |
| README and ordinary guides | None |
| Renderer code or styles | Web and native interaction |
| Renderer/agent JavaScript unit tests | Web |
| Rust test modules or the headless harness | Rust |
| OpenBB tests or Python script tests | Python |
| Tauri renderer bridge and generated bridge contracts | Web, Rust and native interaction |
| Production Rust under `src-tauri/src/` | Web bridge contracts, Rust, native interaction and packaging |
| Renderer menu and translation files embedded in production Rust | Web, Rust, native interaction and packaging |
| English onboarding translations read by the Rust preset test | Web, Rust and native interaction |
| Runtime cache helper | Python, native interaction and packaging |
| Packaged agent-resource verifier | Python and packaging |
| OpenBB runtime | Python, Rust, native interaction and packaging |
| Agent instructions/Skills or Marketplace assets | Web, Rust, native interaction and packaging |
| App dependencies, toolchain files, CI/release workflows, staging scripts, or unknown paths | All release scopes |

Mixed changes take the union of their scopes. Shared renderer contract fixtures
also select Rust, and agent eval fixtures select Web and Rust. Inline Rust tests
in production files retain native/package checks. PRs use a merge-base diff;
`main` pushes diff from the last successful `main` push run. Deleted and renamed source paths
remain in scope. Missing history or classification errors select all checks.
A newer PR or main push cancels the older run. When a rerun cannot establish a
prior green ancestor, it checks every release scope.

`Source and product contracts` waits for the classifier, fast static checks and
all product jobs. A selected job must succeed and a deselected job must be
skipped. Fast static checks must succeed when any release scope is selected and
must be skipped when none are, including a docs-only change. A failed
classifier, unexpected skip, failure or cancellation prevents a passing
aggregate.
The manual `ci.yml` dispatch runs all five release scopes. The release workflow
requests all five through `workflow_call` for the same commit. Linux Rust and
WebKitGTK diagnostics each require an explicit manual dispatch input.

`Fast static checks` runs on Ubuntu when any release scope is selected. It
checks `cargo fmt` before `npm ci`, then design tokens, i18n parity, the hooks
lint, both TypeScript programs and Ruff. The macOS Rust, native and package
jobs start only after that job succeeds, so a formatting or token failure does
not spend a macOS runner. Web and Python still run the checks they already
owned, and the aggregate fails when this gate fails even if those Ubuntu jobs
passed. `sh apps/loupist/scripts/check.sh fast` runs the same static steps
locally when the toolchains and `node_modules` are already installed. It is
not part of `check.sh all`.

Rust, uv and Ubuntu package caches can be saved on `main`. The signed build shares
the package-smoke dependency cache.
Actions are pinned to commit SHAs. Toolchain pins:
Node 26.13.0 LTS (root `.nvmrc`), Rust 1.97.1, uv 0.11.2,
Syft 1.50.0. Node setup in CI and release validation/signature verification reads
the same pin. npm caching is explicit and disabled in signing/publication jobs.

Source jobs use the same bounded check runner as local development, with a
60-minute job limit and per-command timeouts. The Rust `tests` leg on Linux and
macOS has separate 60-minute command deadlines for the all-target build
and test execution. Each tests job has a 90-minute total limit. Native and package jobs also have
a 60-minute job limit. Their receipts and logs upload on
success or failure and expire after seven days. The web gate includes agent and
World evaluator regression tests; Rust also checks the `eval-harness` contracts.
The web job runs as three parallel legs. `check.sh web --shard 1/2` and
`--shard 2/2` split the Vitest files. The first leg also runs the Node, source
and harness checks. The second leg runs only its renderer-test shard. The
layout leg runs chat layout, the shipped content-security-policy check and the
renderer build, and does not pass `--shard`, so those steps no longer wait
behind Vitest. A contract test compares the legs with the complete check plan.
Duplication is limited to setup and the sharded renderer step. Raising
Vitest workers does not help on the 4-vCPU runner: with the same 1593 tests, four
workers took 482 s and two took 464 s.

Rust runs `lint` (formatting and both Clippy builds), all-target tests and
`eval` (headless eval contracts and Python sandbox tests) in parallel. On macOS
the former heavy partition is three shards. `oracle-a` and `oracle-b` each run
a disjoint subset of the 200-seed as-of property tests. `oracle-c` runs the
remaining as-of and save-order tests and the catalog check. `tests-complement`
runs the remaining targets, including the credential integration test. Each
macOS test shard has up to 80 minutes to compile locally and 60 minutes to run
its tests, with a 150-minute job limit for setup and execution. Each
retains its own receipt. CI compares actual
libtest lists by target and exact name, including ignored registrations, to check
nonempty, disjoint and exhaustive coverage after the sandbox exclusion. The eval leg first compiles the test binary with
`cargo test --no-run`. Compilation and the headless suite each get a separate
45-minute timeout (`--timeout 2700`) and log within the 60-minute job limit. The Python worker admits one run at a time, so its
tests form a serial chain of cold module compiles and deliberate timeouts that
outlasts every other test (about 135 s of a 176 s local run). `check_runner.py`
skips that chain in `tests` and runs it as `python-sandbox-tests` in the `eval`
leg's existing build, with one filter list for both sides, so each test runs once
and the two legs finish in similar time.
Tests that use the app's Python worker share a test lock so an unrelated test
cannot take the worker slot between rounds of a tool call.
Lint installs only Rust; the other legs install locked Node and OpenBB dependencies
for host integration tests. Every host keeps the complete default test coverage
and the separate eval and sandbox filters. `check.sh rust --only <steps>` runs the same parts locally. Rust
caches include the Python worker workspace when it exists, so its Wasmtime
dependencies are not rebuilt from scratch by each runtime consumer. Ubuntu installs
Tauri's GTK/WebKitGTK development libraries; the [Linux development
procedure](dev/checks.md#linux-cloud-development) uses the same source gate.
These gates make no paid model calls. See [broader checks](dev/checks.md#broader-checks).

Run `gh workflow run ci.yml --ref <branch>` for all shared and macOS checks.
Add `-f linux_rust=true` for the Linux Rust matrix or `-f linux_native=true` for
WebKitGTK interaction and persistence under Xvfb. Pass both flags to run both Linux
diagnostics. Developers can also run the [Linux suites locally](../apps/loupist/e2e/README.md#run-native-suites-on-linux)
when investigating host-specific behavior.

The macOS native job compiles the Tauri E2E host in a separate step with a
40-minute limit and a Cargo runner that exits without launching the app. The
full development-renderer and persistence suites reuse that build and keep
their usual five-minute startup deadline. The same renderer port is used for
the build and every suite. The final `test:native:release` smoke builds the
renderer and runs it in WKWebView under the shipped content security policy.
It has a 10-minute limit and uploads its own evidence.

Unsigned macOS native/package jobs reuse an exact-source runtime cache through
`.github/actions/stage-ci-runtimes`. The key covers staging scripts, runtime source
and pins, embedding assets and toolchain/host versions. Only successful main-push
staging can save it, and there are no fallback keys. Before running a restored
binary, a complete file/mode/digest inventory rejects missing, added, changed or
linked files. The current package-prerequisite checks run on every hit; a missing
or invalid cache rebuilds from pinned sources. Caches contain only staged resources,
never `.venv`, credentials or user data. Signed release jobs do not use this cache:
they stage afresh with their signing identity after full exact-commit CI.

The macOS Rust runtime legs restore the pinned embedding model from an exact cache
key covering the OS, model pin, notice, stager and verifier. Staging checks every
restored file and downloads the 265 MB model on a miss or mismatch. On main pushes
`oracle-c` saves the verified model. It also owns the shared Rust test and uv
cache writes on macOS. Lint keeps its own cache. Both savers set
`cache-workspace-crates`, so later runs restore this workspace's compiled crates
as well as third-party dependencies. `save-if` remains
`github.event_name == push` and `github.ref == refs/heads/main` combined with
the job's `save-cache` input, so a pull request or a manual dispatch never
writes those caches. Package smoke sets the same workspace-crate
flag on its own key. Test binaries embed `CARGO_MANIFEST_DIR`, and a debug `deps`
tree is larger than GitHub's 10 GB artifact limit, so CI does not upload `target/`
for another job to run elsewhere. Legs compile in parallel from the restored cache.
The native and package jobs carry the model in their runtime
cache. Signed release jobs and the optional Linux diagnostics stage from the pins.
[GitHub cache access rules](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching)
and the [Rust cache key contract](https://github.com/Swatinem/rust-cache#example-usage)
explain the trusted-main writes and cache selection. Tests and eval share the
`verify` cache because `eval-harness` adds no dependencies.

The macOS native job stages the same pinned sidecars used by the package smoke
and first selects a supported CI display mode of at least 1920x1080. The helper
only runs in GitHub Actions and changes the runner's login session; it fails if
the visible desktop cannot fit the required 1680x820 test window. Test geometry
and assertions remain the same as local runs. The job drives an isolated native
WebView through onboarding, Loupist management,
Connections, Knowledge, Chat lifecycle and accessibility. Its persistence suite
creates a Loupist, a Chat, Library items (Source, principle, Journal entry) and
settings, then checks them after a restart and after opening a copy of the Loupist
folder in a fresh app. It uses
no provider or connector credentials; the live release journeys
(`npm run test:live-journeys` in `apps/loupist/e2e/`) are a pre-release
acceptance step rather than CI input.

A release tag requires a successful protected `main` push run of `ci.yml` at
the exact commit. The aggregate emits `Certify full release coverage v2` when
a main push selects and passes Ubuntu web/Python and macOS Rust/native/package.
The validator accepts one successful certificate in the unique aggregate job of
that run attempt. Historical v1 certificates prove the same checks plus Linux Rust.
Without that proof, including on a green documentation-only
push, it calls the same-commit `ci.yml` with `full: true` before signing. The
call receives no signing or provider secrets. `run_full_ci=true` forces a new
full check on dispatch and signing then requires that call to succeed.
Dry runs skip the tag-only source gates and repeat full CI only on request;
[rehearsal and signing modes](release.md#signing-modes-and-rehearsal) owns that path.
Assembly has a read-only token and no environment: it verifies updater signatures
against the embedded public key in the separate signing report. Private signing
material is never exported to `GITHUB_ENV`: the app-specific password reaches only credential presence validation and the
post-build credential store. The latter sends it to notarytool through standard input.
App and disk image submissions use the saved profile in the temporary signing keychain,
which cleanup removes after deleting the temporary files. If keychain deletion fails,
the workflow emits a warning and the hosted runner is discarded. Disposable credentials cross steps in a private
0600 file. Import removes the certificate fields. The Developer ID updater signer
consumes the remaining handoff immediately before signing the final archive. The p12 import file
is deleted immediately after import. Imported private keys are non-extractable
(`security import -x`); their import ACL names only `/usr/bin/codesign`, and the
signing partition list is set explicitly. The Developer ID import validates the
configured common name, team and certificate chain before staging. The signed
build verifies the runtime, timestamps and entitlements throughout the bundle.
It validates notarization tickets on the DMG and on both the mounted and
updater-extracted app. Read-only qualification repeats the package and ticket
checks on the attested assembled artifact from the successful staging run. Its
macOS job retains the receipt for 90 days and shows the tested digest and
evidence before the final `stable-release` approval. Promotion downloads the
live draft afresh on Ubuntu, binds it to the same-attempt receipt and rechecks
the attestations, current predecessor and draft before publishing by release ID.
The stable publication queue is global. The separate `release-qualification`
environment supplies the approval for recovery after the producer artifact
expires. Publication is
skipped in dry runs; otherwise a second `release` approval gates the write token,
verification against the configured updater public key, attestations and release
creation. The signing report is an artifact because GitHub can suppress secret-like
job outputs (including the Developer ID team).
Release validation, assembly/promotion and signing jobs have 15, 30 and 240 minute limits
respectively; signed package preflight has a 60 minute limit.

Official installers and automatic-update manifests include only macOS Apple
Silicon. Asset and qualification verifiers require this exact platform set.

The only required status check on `main` is the GitHub Actions aggregate
`Source and product contracts`, with no bypass. The read-only release setup audit
checks both rulesets and legacy branch protection for additional required contexts.

### Wall clock after the 2026-12 split

These are structural estimates, not a measured Actions run. The v0.2.2 pull
request spent about 25 minutes in the second web leg because renderer tests and
chat layout ran one after the other, and about 35–45 minutes in each macOS Rust
test or eval leg. The layout leg now runs beside the two Vitest shards, so the
web gate is the slower of the renderer shard (about 11 minutes) and layout
(about 14 minutes). The as-of property tests are split across `oracle-a`,
`oracle-b` and `oracle-c`, so that leg is one compile plus about a third of the
200-seed work instead of the whole heavy suite. A warm main cache restores
workspace crates and drops the 744-crate rebuild to the crates the diff actually
changed. `Fast static checks` adds a short Ubuntu prefix and keeps a formatting
or token failure off the macOS runners. Package smoke stays a release build;
its cache now keeps workspace crates, and a cold miss still dominates a full
main run. `Source and product contracts` still certifies the same five release
scopes. The certificate name remains `Certify full release coverage v2`.

### Timing baseline (2026-11-09)

The five latest successful PR runs took 6m43s–9m58s (median 7m38s).
[PR #54's final run](https://github.com/loupistai/loupist/actions/runs/42555521674)
spent 193s on ordinary Rust tests and another 107s on eval contracts in one leg;
its first web shard also carried 75s of layout/build work. Linux native UI used
6m16s–6m56s per sampled run but was not the critical path. Moving it to an explicit
cloud check saves runner time; it does not by itself explain a wall-time reduction.

The [latest green main run](https://github.com/loupistai/loupist/actions/runs/42556292654)
took 19m35s: macOS Rust took 19m14s and packaging 18m14s. The Rust receipt included
236s of Clippy, 404s of tests and 333s of evals in sequence. Mac native/package
staging separately took 226s and 309s. Two earlier green main runs took 21m38s
and 25m33s. These timings motivate parallel Rust legs, balanced web work and
verified staging reuse; they are a baseline, not measurements of the new workflow.
Cache misses and runner queues still affect elapsed time. Record the new exact-head
CI timings before claiming a speedup. There were no release-workflow runs available
for a measured CD baseline; signing and publication gates remain intact.

### Model-provider authentication and live acceptance

Ordinary and full CI use scripted Pi responses, connection replays and isolated
native fixtures. They check runtime contracts, tool execution, permissions,
Memory persistence and evaluator behavior; they do not measure real model
answer quality, tool selection or live sign-in. No model-provider secrets are
required in GitHub Actions.

Real-model checks remain explicit owner-run commands in an authenticated local
environment: the [headless agent runner](../apps/loupist/evals/README.md#headless-agent-runner)
for prompt/Skill/Memory changes, and the
[live release journeys](../apps/loupist/e2e/README.md#explicit-live-suites) for
app acceptance. They consume model usage. Pass the existing signed-in Pi
directory in place using `--pi-agent-dir` or `LOUPIST_LIVE_PI_AGENT_DATA_DIR`;
do not copy credential files into the checkout, Actions secrets or artifacts.
An authentication failure is a failed live check, not permission to silently
substitute a mock or another model. Record the tested revision, model, suite and
result separately from credential-free CI. Stable qualification continues to
require the signed candidate's Chat/Memory acceptance confirmation and evidence.

## Local bundle inspection

After creating a macOS bundle, run:

```sh
sh apps/loupist/scripts/check-macos-app-bundle.sh "/path/to/Loupist.app"
```

The script checks Pi/OpenBB, the pinned Python runtime, the embedding inventory
and its pinned digests, safe links, architecture, launchers and signatures, then runs
the offline Pi/OpenBB sidecar checks and the signed Python worker. The worker
must carry the hardened runtime and its executable-memory entitlement. The
Loupist app binary must not. The script does not download missing resources.
Runtime staging is documented in
[Development](dev/checks.md#runtime-staging-and-package-checks).
