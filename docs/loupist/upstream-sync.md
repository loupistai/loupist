# Upstream Sync Procedure

Loupist keeps `upstream` (`stablyai/orca`) fetch-only with its push URL disabled. Never push to `upstream` and never merge `upstream/main` into `main` without explicit approval.

## 1. Classify Read-Only Before Merging

```sh
git fetch upstream
pnpm upstream:plan --classify
```

Add `--json` for machine-readable output. The classifier inspects `git diff` and `git merge-tree --write-tree --messages` without modifying your branch or working tree, grouping files according to [`config/loupist-upstream-manifest.json`](../../config/loupist-upstream-manifest.json):

- `PROTECTED_FORK_OWNED`: product identity, icons, licenses, workflows, build overlays, and sync manifest.
- `INTENTIONAL_DELETION`: upstream workflows, casks, icons, or skills intentionally removed from Loupist.
- `GENERATED_ARTIFACT`: catalogs and manifests regenerated after resolving sources.
- `DISABLED_SUBSYSTEM`: permanently disabled features (`mobile/`, `daemon/`, `connector-cloud/`, `composio/`, `webhooks/`, `telemetry/`).
- `BRAND_ONLY_CANDIDATE`: triage hint only. **Never auto-revert**; inspect for env vars, protocol schemes, CLI commands, bundle IDs, storage namespaces, URLs, and copy not covered by `brandCatalog()`/`productCopy()`.
- `THIN_SEAM_OVERLAP`: upstream files holding 1–5 line extension hooks into Loupist modules.
- `FUNCTIONAL_OVERLAP`: real behavioral overlaps needing manual review.
- `NEW_HIGH_RISK_UPSTREAM`: new non-test upstream files under `native/`, `resources/`, `config/`, `src/main/{startup,daemon,updater,telemetry,browser,orca-profiles,host,managed-server,window,proxy}/`, IPC registration, RPC methods, or app lifecycle.

It also reports seam line-budget usage and runs the upstream leak scan against Loupist-owned code.

## 2. Two-Layer Overlays

Keep Loupist customizations outside upstream files whenever possible:

- **Locales**: upstream `src/renderer/src/i18n/locales/*.json` and `en-runtime-required.json` stay clean; Loupist keys and overrides live in `src/renderer/src/i18n/loupist-locales/*.json` and `loupist-en-runtime-required.json` (plus `mobile/src/i18n/loupist-*` and `src/shared/plugins/languages/loupist-protected-copy-keys.json`).
- **Build & Packaging**: `config/loupist-electron-builder.overlay.cjs` and `config/loupist-vite-overlay.ts`.
- **Onboarding**: upstream `components/onboarding/*` files remain intact; `LoupistOnboardingFlow.tsx` wraps `LoupistWelcomeFlow`.
- **Behavioral Seams**: `src/main/loupist/seams/`, `src/preload/loupist-preload-extension.ts`, `src/cli/specs/loupist-spec-overlay.ts`, `src/renderer/src/components/investment/InvestmentPaneSlots.tsx`, `src/renderer/src/app-shell/updates/loupist-update-shell-adapters.tsx`, and companion seam adapters.

## 3. Merge, Regenerate & Verify

1. Save the `--base` and `--upstream` commits from `pnpm upstream:plan --classify`.
2. Merge in a clean branch with `git merge --no-ff --no-commit <upstream>`.
3. Review every `NEW_HIGH_RISK_UPSTREAM` and `FUNCTIONAL_OVERLAP` file, resolve thin seams cleanly, and regenerate derived outputs:
   ```sh
   pnpm generate:rpc-params-catalog
   pnpm generate:plugin-authoring-skill-references
   pnpm generate:skill-bundle-manifest
   pnpm sync:localization-catalogs
   pnpm sync:mobile-localization
   ```
4. Verify protected files, append-only `resources/skills/released-digests.json`, `package.json` identity, `electron-builder.config.cjs` (including `loupist/global_issuers.v2.sqlite` and `publish: null`), seam budgets, and leak scans:
   ```sh
   pnpm upstream:plan --verify --base=<base> --upstream=<upstream>
   ```
5. Run the scoped checks (`pnpm check:changed --base=<base>`, `pnpm verify:localization-catalogs`, `pnpm verify:localization-coverage`, `pnpm build:cli`, `pnpm build:electron-vite`), verify zero `"Orca"` user-visible brand leaks, and run a hidden CDP smoke (`ORCA_BACKGROUND_LAUNCH=1`, disposable profile).
6. Commit locally with `git commit -s`.
