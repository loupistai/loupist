# Loupist investment surfaces

Read [the style guide](../../../../../docs/STYLEGUIDE.md) and [Loupist UI guidelines](../../../../../docs/loupist/ui-guidelines.md).
Use the existing UI primitives, semantic tokens and translated copy. Describe user actions and consequences.
Use the [store read and command helpers](../../store/AGENTS.md). Route by workspace and object identity even in hidden tabs, remote hosts and folder workspaces.

## IPC and state checklist

- Trace the surface from `InvestmentPane.tsx` or `KnowledgeHub.tsx` to `src/shared/loupist/bridge.ts`, `src/preload/api/knowledge-bridge.ts` and `src/main/loupist/host.ts`.
- Keep authorization in Main. Preserve trusted frames, `SecuritySurface`, native `isTrusted` gestures, account and audience checks. Never retry an order automatically.
- Clear pending work and subscriptions on owner changes. Keep chart bars and provenance tied to the same pane and source.
- Respect Knowledge OFF, taint and disclosure. Preserve `## My Notes`, descendants and user-owned blocks byte for byte. Keep private text out of agent views.
- Put pure shared formatting in `src/shared/loupist/`. Avoid CLI imports in renderer code and tests.

Run `pnpm tc:web` and `pnpm sync:localization-catalogs` for copy changes. Review generated diffs.
Verify both themes with synthetic data in hidden CDP or `ORCA_BACKGROUND_LAUNCH=1 pnpm fixtures:shot <id> --theme both`.
