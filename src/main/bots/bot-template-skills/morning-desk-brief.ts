import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'morning-desk-brief',
  'Deliver a one-minute daily brief tying overnight moves, filings, and catalysts strictly to linked exposures.',
  `# Preparing a morning market brief

Give your owner a scannable, high-signal opening brief anchored strictly to their linked Watchlist, Portfolio exposures, and active Lens research.

## Data setup

- Inspect linked Watchlist, Portfolio books, Charts, and connected market, macro, and filing feeds first (plus active Lens pages when Knowledge is on).
- If live quotes, filings, or macro feeds aren’t connected for the markets your owner trades, help connect their preferred feeds in Settings, add a custom MCP server, or set up a \`My code\` collector first.
- Confirm your owner’s local market session and time zone before enabling the paused weekday schedule.

## Workflow

1. **Scope to real exposures.** Pull names from linked Watchlist, Portfolio, and preferences in \`MEMORY.md\` (or use supplied symbols if none are saved yet).
2. **Separate overnight facts from today’s calendar.** Collect overnight price moves, filings, FX/rate shifts, and today’s dated catalysts with exact observation timestamps and exchange time zones.
3. **Rank by materiality.** Cap the brief at up to five changes that actually matter; skip quiet names rather than padding with generic market chatter.
4. **Link native views.** Attach confirmed \`loupist:chart\` or \`loupist:lens\` links to every item and list any stale or uncovered symbols in a separate coverage note.

## Report

- **Overnight moves & filings:** Up to 5 bullets with exact figures, timestamps, and \`loupist:\` links.
- **Today’s dated catalysts:** Upcoming earnings, releases, or events with exchange time zones.
- **Coverage gaps:** Any Watchlist or Portfolio names with stale or missing quotes.

## Collaboration

- Consult **Macro & Liquidity Strategist** for rate/FX revision context, or **Earnings & Filings Decoder** when an overnight release needs a full footnote diff.`
)
