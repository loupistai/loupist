# Loupist Development Environment

Setup details beyond [`CONTRIBUTING.md`](../.github/CONTRIBUTING.md).

## Prerequisites

Install Node 24, the pnpm version in `packageManager` in [`package.json`](../package.json), and the Bun version in [`config/.bun-version`](../config/.bun-version).

The server, its workers, and its packaged dependencies target Node 24. The compatibility launcher and CLI still target Node 18; the launcher hands off to bundled Node 24 before loading server code. WSL guest programs and host discovery retain their Node 18 minimum. Keep Node 24 APIs and server imports out of these host compatibility paths. Running an unpackaged server directly requires Node 24 or newer.

`corepack enable` needs Corepack 0.34.5 or newer (`npm install -g corepack@latest`). On Windows it fails with `EPERM` outside an elevated shell when Node is in `C:\Program Files\nodejs`; run `npm install -g pnpm@<that version>` instead.

`pnpm install` compiles native modules such as `node-pty`, so a fresh machine also needs:

- **macOS**: Xcode Command Line Tools (`xcode-select --install`).
- **Windows**: Python 3 and Visual Studio Build Tools with the "Desktop development with C++" workload.
- **Linux**: a C++ toolchain, Python 3, Electron's libraries, and `xvfb` (used by `*.electron.test.ts` when `DISPLAY` is unset). On Ubuntu 24.04+ and Debian 13+ (older releases name the last package `libasound2`):

  ```bash
  sudo apt-get update && sudo apt-get install -y build-essential python3 xvfb libgtk-3-0 libnss3 libgbm1 libasound2t64
  ```

  On openSUSE:

  ```bash
  sudo zypper install -y gcc gcc-c++ make python3 xorg-x11-server-Xvfb xvfb-run libgtk-3-0 mozilla-nss libgbm1 libasound2
  ```

  On openSUSE Leap 15 / SLES 15 (where default `gcc-c++` is GCC 7, too old for Node 24's C++20 requirement), also install `gcc13 gcc13-c++` (or newer) and export the matching compiler variables (for example `export CC=gcc-13 CXX=g++-13`) before running `pnpm install` and `pnpm test`.

For checks that need the mobile workspace, re-run `pnpm -C mobile install --frozen-lockfile` whenever `mobile/pnpm-lock.yaml` changes.

## Launch and Isolation

Run `pnpm dev` for the checkout's Loupist profile or `pnpm dev:fresh` for an empty profile removed on exit. Pass `--keep` to retain a fresh profile. Both use the `loupist` namespace and profile-local CLI wrappers. The first run builds the CLI if missing. Run `pnpm build:cli` after CLI changes.

For automated checks use `ORCA_BACKGROUND_LAUNCH=1 pnpm dev:fresh`. Read `cdpUrl` and `userData` from the printed `ORCA_DEV_INSTANCE` or `out/dev-instance.json`. Attach Playwright over CDP without activating the window. Use the profile's `cli/bin/loupist-dev` for the local RPC socket. Never import live profiles, sessions, credentials or endpoints. Follow the [background UI testing rules](../AGENTS.md#electron-ui-validation).

For local Knowledge development on macOS or Windows, run [`pnpm loupist:knowledge:build`](loupist/verification.md) on the target host. It writes `.cache/knowledge/<platform>-<arch>/knowledge.node`. Pass the independent build digest in `LOUPIST_DEV_KNOWLEDGE_SHA256`. Without that pin the desktop remains usable with native Knowledge disabled. The Finder bundle uses its embedded manifest pin.

The [product configuration](../src/shared/app-lifecycle/identity/loupist-product.json) enables Loupist’s desktop update engine (`updateEngineEnabled: true`). Orca release and hosted services, upstream telemetry and the mobile companion stay disabled.

## Installs and Builds

- Local installs use pnpm's global virtual store shared by all worktrees. Do not keep a `node_modules` in your home directory: it hides missing-dependency bugs. Set `ORCA_PNPM_GLOBAL_VIRTUAL_STORE=0` in your shell to opt out.
- Build desktop packages on the target architecture with Rust stable installed. Run `pnpm build:mac` for an ad-hoc DMG or `pnpm build:mac:release` for Developer ID signing and notarization. The release build uses team `FX2J28HNK6` by default and requires a Developer ID Application identity and either `APPLE_KEYCHAIN_PROFILE` or `APPLE_ID` and `APPLE_APP_SPECIFIC_PASSWORD`.
- On a clean Windows x64 Store install, open a new PowerShell session outside the checkout. Run `Get-Command loupist.exe` to verify that the WindowsApps alias resolves, then `loupist.exe --version` to confirm the packaged CLI. The MSIX alias targets `resources\bin\loupist.exe`. If missing, check **Settings → Apps → Advanced app settings → App execution aliases**. The Start menu and `loupist://` protocol launch the desktop.
- On Linux, `pnpm build`, `pnpm build:native`, and packaging need a running Docker daemon for the clipboard helper. See the [clipboard build guide](../native/wayland-clipboard/README.md#building-and-testing).

## Troubleshooting

- Main-process source maps are off in local builds and `pnpm dev` to save disk space and build time; set `ORCA_DEV_MAIN_SOURCEMAPS=1` (or `ORCA_MAIN_SOURCEMAPS=1` for `pnpm build`) when you need them.
- Renderer misbehaving in dev: set `ORCA_DEV_BUNDLED=0` to turn off bundled dev mode, and report it.
- Test passes alone but fails after others: add `// @orca-isolated-worker` to the file; `ORCA_VITEST_ISOLATE_EVERY_FILE=1` isolates every file to confirm a leak. Windows always isolates every file, because native addons kept across files corrupt the heap.
- Slow typechecks: where supported, `pnpm tc` keeps incremental caches in `.cache/typecheck/`; delete it to force a fresh check.
