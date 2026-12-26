# Loupist Knowledge store

Keep this crate storage-only. Preserve application ID `0x41494531`, v1 fingerprint domains,
exact decimal values, source bytes, as-of cutoffs, revocation, taint and disclosure.
A stored identifier never grants access. Keep host authorization and native path pinning intact.

## Migration checklist

1. Append the next consecutive `migrations/NNNN.sql` with the matching `user_version`. Preserve every released SQL file and digest.
2. Update `VERSION` and `MIGRATIONS` in `src/store.rs`. Review header, exact layout and `Store::capabilities` together.
3. From the repository root run `node crates/loupist-knowledge/schema-manifest.mjs --write`. Review the append-only diff and run `pnpm loupist:schema:check`.
4. Update `knowledge` and supported `knowledgeInputs` in `src/shared/loupist/upgrade/formats.json`. Review `src/main/loupist/knowledge-provision.ts`, `knowledge-upgrade.ts` and offline stages in `upgrade/`.
5. Rehearse supported old layouts, sealed recovery and interrupted publication. Refuse newer or altered data without rewriting it. Verify reopen, revocation and byte-exact private notes.
6. Update the README and layout fixtures. Run `pnpm loupist:rust:check`, rebuild the add-on and run `pnpm loupist:world-harness` on supported hosts. Match ABI and SHA-256 and require positive counts.

Use `TMPDIR=/private/tmp` on macOS. See [verification](../../docs/loupist/verification.md) for background and local signing settings.
