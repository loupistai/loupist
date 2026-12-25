# Loupist Documentation

Focused guides for contributors and coding agents working on Loupist. Keep upstream Orca docs in `docs/agents-md-refs/` and `docs/STYLEGUIDE.md` unchanged unless syncing from upstream.

- [`architecture.md`](architecture.md) — Module map, reuse-Orca-first boundary, isolated topology, and adaptive existing-user upgrades.
- [`invariants.md`](invariants.md) — Core public product, Knowledge, Chart Script, `My code`, and connector safety invariants.
- [`ui-guidelines.md`](ui-guidelines.md) — Progressive `shadcn/ui` + Tailwind v4 adoption, CSS/design-system ratchets, and Loupist UI hygiene.
- [`verification.md`](verification.md) — Scoped checks, Cargo (`TMPDIR=/private/tmp`), native `knowledge.node` rebuilds, generators, and testing discipline.

## Related references

- [`../../AGENTS.md`](../../AGENTS.md) — Top-level repository rules, testing policy, and Electron launch rules.
- [`../../crates/loupist-knowledge/README.md`](../../crates/loupist-knowledge/README.md) — Local SQLite Knowledge store contract, schema versions, and structured imports.
- [`../STYLEGUIDE.md`](../STYLEGUIDE.md) — Canonical Orca design system, token roles, and primitive selection.
- [`../agents-md-refs/upstream-sync.md`](../agents-md-refs/upstream-sync.md) — Sync workflow for merging read-only `upstream` history.
