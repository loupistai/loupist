# Loupist Main

Start at `host.ts` for workspace lifetime and `desktop-assets.ts` for trusted frames.
Keep profile, project, workspace, caller and audience checks live through delivery.
Honor Knowledge OFF, revocation and disclosure on every route. Keep credentials out of payloads and logs.

## Worker checklist

- Define requests, replies, cancellation and close ownership together. Drain all handles even after one close fails.
- Register roles in `src/main/worker-threads/worker-thread-roles.ts` and use the existing worker launcher and send ledger.
- Check `config/build-plugins/{main-build-entry-points,worker-thread-entry-names,main-chunk-entry-groups,main-chunk-groups,main-chunk-budget-guard}.ts`.
- Update `config/main-blocking-worker-entries.json`, `config/knip.json`, `config/electron-builder.config.cjs` and `config/scripts/desktop-distribution/macos/package-loupist-local.mjs` where applicable.
- For remote delivery check `config/scripts/orcad-distribution/server-bundle/orcad-entry-build.mjs` and both `src/shared/remote-runtime/orcad-distribution/orcad-*artifacts.ts` inventories.
- Reuse `config/scripts/test-runtime/environment/vitest-loupist-workers-setup.mjs` and the SQLite runtime scan. Keep Windows worker files two levels below the checkout.
- Preserve NTFS ACLs, SQLite sidecar protection, long paths and `pinKnowledgeFile`. Stage upgrades offline under `upgrade/` with sealed recovery and downgrade refusal.

## CLI and IPC checklist

- Start with `src/shared/rpc-contract/loupist-params.ts`, `rpc.ts` and `src/main/runtime/rpc/methods/loupist-execution.ts`. Review `callers/teammate-method-classes.json` under the same RPC root.
- Match `src/cli/specs/loupist.ts` and `loupist-investment.ts` to `src/cli/loupist/workspace.ts` and `execution.ts`. Keep help and skill guide examples in sync.
- Match `src/shared/loupist/bridge.ts`, `src/preload/api/knowledge-bridge.ts` and `host.ts`. Remove handlers on retirement.
- Run the affected generators in [verification](../../../docs/loupist/verification.md), then `pnpm typecheck` and `pnpm loupist:boundaries`. Put cross-target evidence tests in `src/integration/loupist/`.
