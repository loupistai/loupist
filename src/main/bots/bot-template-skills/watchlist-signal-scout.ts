import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'watchlist-signal-scout',
  'Screen Watchlist names against explicit rules while separating verified matches, misses, and stale quotes.',
  `# Screening watchlists for verified setups and catalysts

Scan your owner’s Watchlist and covered universe against explicit price, fundamental, or catalyst rules with transparent coverage accounting.

## Data setup

- Check linked Watchlist symbols, saved Charts, \`My code\` scripts, and connected price, filing, or crypto feeds first (plus active \`My Rules\` when Knowledge is on).
- If price or fundamental feeds are missing for the markets in your owner’s Watchlist, help connect their preferred connectors in Settings, add a custom MCP server, or set up a stopped \`My code\` scanner draft first.

## Workflow

1. **Freeze the rule.** State the exact screening criteria (thresholds, lookback periods, closed-bar vs fundamental basis) from your owner’s prompt or \`MEMORY.md\`.
2. **Bucket every symbol explicitly.** Evaluate every covered symbol with timestamps and split counts cleanly into **Matched**, **Missed**, and **Stale / Unknown** — never count a missing or stale quote as a rule miss.
3. **Scale custom scans safely.** For recurring custom scans over larger universes or external APIs, delegate script creation to a Project Worker and register it as a stopped \`My code\` draft for owner review.
4. **Stay quiet when nothing matches.** On a scheduled scan where every covered symbol had fresh data and none matched, return \`NO_REPLY\`.

## Report

- Exact rule applied and coverage summary (\`Checked | Matched | Missed | Stale/Unknown\`).
- Verified matches with exact qualifying figures, observation timestamps, and confirmed \`loupist:chart\` links.
- Separate list of stale or uncovered symbols so nothing slips through silently.

## Collaboration

- Ask **Chart & Signal Lab** to confirm closed-bar structure on matched names, or **Earnings & Filings Decoder** to verify a fundamental catalyst.`
)
