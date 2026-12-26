# Loupist UI Guidelines

Supplements [`docs/STYLEGUIDE.md`](../STYLEGUIDE.md), which remains the canonical reference for Orca tokens, typography, spacing, and primitives. Keep `docs/STYLEGUIDE.md` unchanged unless syncing from upstream.

## Progressive `shadcn/ui` + Tailwind v4 and CSS ratchets

- Build new Loupist surfaces and progressively migrate existing ones (`src/renderer/src/components/investment/`, `src/renderer/src/components/automations/`, `src/renderer/src/components/bots/`) onto `src/renderer/src/components/ui/` primitives, semantic CSS variables in `src/renderer/src/assets/main.css`, and Tailwind v4 utilities.
- Do not introduce new legacy custom CSS files, raw color literals, restyled shadcn primitives, or broad `:has()` and universal sibling selectors.
- Three checks enforce these boundaries:
  - `pnpm check:changed --base=<verified-commit>` checks added lines against `config/oxlint-design-system.json` (`shadcn/no-restyle`, `shadcn/no-raw-colors`, `shadcn/require-static-classes`). Reserve `pnpm lint:design-system` for repository-wide audits that include existing warnings.
  - `pnpm check:dead-classes` (`config/oxlint-dead-classes.json`: `shadcn/no-unknown-classes` ratchet against unallowlisted legacy CSS classes).
  - `pnpm check:has-restyle-scope` (`config/scripts/static-analysis/renderer-styles/check-has-restyle-scope.mjs`).

## Loupist UI hygiene

- **No left fingernail accent bars.** Do not put colored vertical left-border stripes on cards, list rows, banners, or panels. Use Orca's quiet monochrome hairline grammar.
- **AI disclaimer only in the chat footer.** Do not scatter legal or AI-verification disclaimer banners across World, Lens, Charts, Watchlist, Portfolio, Automations, or card headers. Keep any in-app AI verification note strictly in the chat footer.
- **General `Schedules` and starter templates.** Keep scheduled agent work under the general `Schedules` flow (`src/renderer/src/components/automations/`), starter templates in `src/renderer/src/components/automations/authoring/automation-templates.ts`, and investment bot templates in `src/shared/bots/bot-template-catalog/loupist.ts` (template schedules start turned off). Keep `My code` distinct from `Schedules` and `Bots`.
- **Single `Needs you` surface.** Route approvals, sign-in recovery, escalations, and triggered alerts through Orca's unified `Needs you` surface (`src/renderer/src/components/activity/inbox/ActivityInbox.tsx` and bot `Needs you` items) rather than adding parallel alert panels or competing badges.
- **Copy and visual verification.** Describe actions and consequences in plain user language without protocol or contract jargon. Localize all visible strings and check Light and Dark themes via hidden CDP (`ORCA_BACKGROUND_LAUNCH=1`) or `ORCA_BACKGROUND_LAUNCH=1 pnpm fixtures:shot <id> --theme both`.
