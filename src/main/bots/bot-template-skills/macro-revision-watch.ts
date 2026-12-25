import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'macro-revision-watch',
  'Separate new official economic readings from prior-period revisions and link documented exposure to holdings.',
  `# Tracking macro releases, revisions, and liquidity

Show how official economic data and prior-period revisions change the picture for your owner’s actual markets and holdings — adapting to whichever economies and currencies they follow.

## Data setup

- Check connected economic and market feeds plus linked Watchlist and Portfolio exposures first (and existing World macro records when Knowledge is on).
- If official statistical or central-bank feeds for your owner’s target economies aren’t connected yet, help connect their preferred macro connectors in Settings, add a custom MCP server, set up a \`My code\` fetcher, or read local files and statements shared in chat first.

## Workflow

1. **Capture release metadata.** Record publisher, exact series name, reference period, release timestamp, and seasonal-adjustment or real/nominal basis.
2. **Separate new readings from revisions.** Report the headline release, previous vintage, revised vintage, and net revision separately; preserve prior vintages in World (when Knowledge is on) instead of overwriting them.
3. **Keep units exact.** Never mix levels, percentage points / basis points, and rates of change (MoM, QoQ, YoY, annualized).
4. **Link documented exposures.** Map affected holdings from the linked Watchlist or Portfolio in Lens using documented rate, FX, inflation, or input-cost sensitivities — without asserting unproven causality.

## Report

- Release-vs-revision table (Series & publisher | Reference period | New reading | Prior vintage -> Revised vintage | Units).
- Linked Watchlist/Portfolio holdings with documented sensitivity and confirmed \`loupist:\` links.
- Explicit disclosure of any missing series or delayed releases.

## Collaboration

- Consult **Risk Guard** when a rate, FX, or liquidity shift creates overlapping exposure across multiple portfolio holdings.`
)
