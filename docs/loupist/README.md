# Loupist Documentation

Focused guides for contributors and coding agents working on Loupist. Keep upstream Orca docs in `docs/agents-md-refs/` and `docs/STYLEGUIDE.md` unchanged unless syncing from upstream.

- [`architecture.md`](architecture.md) — Module map, reuse-Orca-first boundary, isolated topology, and adaptive existing-user upgrades.
- [`invariants.md`](invariants.md) — Core public product, Knowledge, Chart Script, `My code`, and connector safety invariants.
- [`ui-guidelines.md`](ui-guidelines.md) — Progressive `shadcn/ui` + Tailwind v4 adoption, CSS/design-system ratchets, and Loupist UI hygiene.
- [`verification.md`](verification.md) — Scoped checks, Cargo (`TMPDIR=/private/tmp`), native `knowledge.node` rebuilds, generators, and testing discipline.
- [`upstream-sync.md`](upstream-sync.md) — Repeatable read-only classification, two-layer overlays, seam budgets, and verification steps for upstream syncs.

## Where to start

Paths start at `src/main/loupist/` unless they begin with `src/` or `crates/`. Run the matching test with `ORCA_BACKGROUND_LAUNCH=1 pnpm test <path> --maxWorkers=2`.

| Symptom                              | First writer or decision                | Check the owner                        | Fixture or test                                        | Gate                                                      |
| ------------------------------------ | --------------------------------------- | -------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------- |
| Knowledge OFF still returns evidence | `context/chat-knowledge-settings.ts`    | Workspace, caller and active grant     | `context/knowledge-access-policy.test.ts`              | `pnpm loupist:boundaries`                                 |
| Recall drops a citation              | `src/cli/loupist/research-recall.ts`    | Authorized World cut and Lens revision | `src/integration/loupist/chat-evidence-round2.test.ts` | `pnpm loupist:world-harness`                              |
| Storage will not reopen              | `storage/loupist-worker-entry.ts`       | Profile directory and retired handles  | `storage/profile.test.ts`                              | `pnpm tc:node`                                            |
| Upgrade loses project history        | `upgrade/project-ownership.ts`          | Original project and sealed backup     | `upgrade/project-ownership.test.ts`                    | `pnpm typecheck`                                          |
| Schema rejected                      | `crates/loupist-knowledge/src/store.rs` | Header, manifest and signed add-on     | `knowledge-upgrade.test.ts`                            | `pnpm loupist:schema:check` and `pnpm loupist:rust:check` |

## Related references

- [`../../AGENTS.md`](../../AGENTS.md) — Top-level repository rules, testing policy, and Electron launch rules.
- [`../../crates/loupist-knowledge/README.md`](../../crates/loupist-knowledge/README.md) — Local SQLite Knowledge store contract, schema versions, and structured imports.
- [`../STYLEGUIDE.md`](../STYLEGUIDE.md) — Canonical Orca design system, token roles, and primitive selection.
- [`../agents-md-refs/upstream-sync.md`](../agents-md-refs/upstream-sync.md) — Sync workflow for merging read-only `upstream` history.
