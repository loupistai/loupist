# Loupist Architecture

Loupist extends Orca with local-first investment research, Knowledge (`World` and `Lens`), native charts, watchlists, portfolios, local scripts (`My code`), and investment connectors. Keep Loupist modules loosely coupled to Orca core through small, explicit interfaces.

## Module map

- `crates/loupist-knowledge/` — Embedded local SQLite Knowledge store holding World facts and figures, Lens evidence and revisions, identity and OpenFIGI reviews, structured CSV/JSON imports, schema migrations (`migrations/0001.sql`–`0007.sql`), `schema-manifest.mjs`, `issuer-hints.mjs`, and `issuer-pack.py`. Storage-only: keep RPC, CLI, renderer, network, and scheduling code out of this crate.
- `native/loupist-knowledge-node/` — Rust + C N-API bridge built to `knowledge.node` via `config/scripts/native-build/build-knowledge.cjs`, pinned by SHA-256 and loaded in isolated workers.
- `src/main/loupist/` — Main-process Loupist domain modules and workers:
  - `host.ts` registers workspace requests and retires rooms, programs and profile storage. `rpc.ts` defines the shared methods. `loupist-receipts-worker-entry.ts` owns execution receipts.
  - `storage/` — Profile SQLite databases and `loupist-worker-entry.ts`. The storage worker closes Knowledge, signals, assets and Lens before the profile database.
  - `curation/` — Signal queue, provenance and maintenance. `graph/` binds the desktop reader and World context.
  - `knowledge/` — Built-in processing, ingest, disclosure, and World exchange.
  - `world/` — World proposals, journals, refresh, and offline upgrades.
  - `lens-wiki/` — Lens pages, `## My Notes` guards, 0-LLM checks, comparisons, and forecasts.
  - `asset-cache/` — Issuer loading and lookup (`issuers.ts`), OpenFIGI metadata, and `asset-cache-worker-entry.ts`.
  - `portfolio/` — Portfolio books, ledger, summary, and history.
  - `processing/` — Background World extraction queue and model settings.
  - `context/` — Per-workspace/session Knowledge ON/OFF settings, access policy, terminal context, and bundled skill delivery.
  - `investment-apps/` — Profile-scoped connectors, read grants, audience enforcement, and order submission.
  - `upgrade/` — Offline transactional profile upgrades, sealed recovery snapshots, and downgrade guards.
  - `updates/` — Desktop GitHub and Store update channel policy, release parser, and handoff. Start at `updates/desktop.ts` and `updates/service.ts`.
  - Top-level domain modules — Charts and Chart Script (`chart-*.ts`), watchlists (`asset-*.ts`), bot event rules (`bot-*.ts`, `desktop-bot-rules.ts`), and `My code` (`program-*.ts`, `desktop-programs.ts`, `desktop-program-approval.ts`, `program-environment.ts`, `program-approval.ts`).
- `src/shared/loupist/` — Pure cross-process contracts, validators and evidence presentation (`research-recall-format.ts`, `recall-health.ts`, `lens-source-groups.ts`, `bridge.ts`, `decimal-check.ts`, `lens-sections.ts`, `lens-wiki.ts`, `investment-apps.ts`, `investment-profiles.ts`, `world-disclosure.ts`, `object-link.ts`, `updates.ts`, `upgrade/formats.json`, `upgrade/compatibility.ts`). Companion shared modules live in `src/shared/chart.ts`, `src/shared/chart-compute/`, `src/shared/chart-script/`, and `src/shared/bots/bot-template-catalog/loupist.ts` (12 investment bot templates).
- `src/cli/loupist/` — Local CLI commands (`workspace.ts`, `research-record.ts`, `research-recall.ts`, `lens.ts`, `chart.ts`, `chart-script.ts`, `portfolio.ts`, `execution.ts`, `stream-targets.ts`).
- `src/integration/loupist/` — Vitest-only native evidence journeys through the CLI and Main, typechecked by `config/tsconfig.tc.integration.json`.
- `src/cli/skills/guides/` and `src/cli/skills/stubs/` — Authoritative sources for bundled skills (`loupist-research.md`, `loupist-research/`, `loupist-assets.md`, `loupist-chart.md`, `loupist-portfolio.md`, `loupist-automation.md`, `loupist-execution.md`, `loupist-obsidian.md`, `rule-test.md`), projected via `config/scripts/skills/bundle-generation/loupist-guide-projection.mjs`.
- `src/renderer/src/components/investment/` — Renderer surfaces (`InvestmentPane.tsx`, `WorkspaceObjectTree.tsx`, `KnowledgeHub.tsx`, `world-canvas/`, `world-processor/`, `LensWikiWorkspace.tsx`, `ChartSurface.tsx`, `ChartScript*.tsx`, `chart-*.worker.ts`, `Watchlist.tsx`, `PortfolioSurface.tsx`, `programs/`, `bot-apps/`).

## Reuse Orca first

Default to Orca's native infrastructure for UI shell, projects, workspaces, bots, sessions, MCP settings and inheritance, permissions, automations, updater/quit lifecycle, storage, and recovery. Keep Loupist to thin domain adapters and explicit product requirements.

- **No parallel engines.** Never duplicate an Orca engine, state machine, queue, or permission wall inside Loupist. Before reusing an Orca helper, verify its assumptions against `src/shared/app-lifecycle/identity/loupist-product.json` (`strictLocalProfiles: true`, `nativeLaunchEnabled: true`, `globalCliEnabled: true`, `updateEngineEnabled: true`; while `orcaReleaseServicesEnabled`, `hostedServicesEnabled`, `upstreamTelemetryEnabled`, `mobileCompanionEnabled`, `desktopServeEnabled`, `providerHomeIntegrationEnabled`, and `persistentTerminalDaemonEnabled` stay `false`).
- **No excess finance-only permission locks.** Reuse Orca's auth and revocation checks. Add a guard only for a concrete gap Orca leaves uncovered. Never block direct local owner edits on their own charts, studies, templates, scripts, drawings, watchlists, portfolios, or settings behind retired editing locks (`config/scripts/static-analysis/ratchets/check-loupist-boundaries-ratchet.mjs` enforces this).
- **No silent failures.** Treat lost Orca capabilities, extra setup steps, silently skipped work, and catch-all error swallowing as regressions. Every user-facing refusal or failure needs a typed reason, diagnostic log, and accurate copy.
- **Profile and side-by-side isolation.** Keep app identity (`ai.loupist.desktop`), profile metadata (`loupist-runtime.json`, `loupist.lock`), credentials, sockets, launchers, and managed skills isolated from Orca and other Loupist installs.

## Adaptive existing-user upgrades

Whenever a change alters persisted schemas, defaults, identifiers, auth/MCP bindings, or runtime contracts, trace what existing users already carry from prior releases and handle only the affected surfaces:

- Prefer backward-compatible reads when semantics are unchanged.
- For structural changes, add an offline upgrade stage under `src/main/loupist/upgrade/` with a single sealed recovery snapshot, coalesced transforms, a corresponding `src/shared/loupist/upgrade/formats.json` update, and downgrade guards (`UpgradeError('newer_data')` in `src/shared/loupist/upgrade/compatibility.ts`).
- Preserve explicit user edits and delete obsolete runtime compatibility shims once converted.
- Keep compatibility conversions inside offline `src/main/loupist/upgrade/`; `check-loupist-boundaries-ratchet.mjs` rejects retired inline conversion shims outside `upgrade/`.
