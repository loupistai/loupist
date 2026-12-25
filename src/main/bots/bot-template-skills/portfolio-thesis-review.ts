import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'portfolio-thesis-review',
  'Review live and paper portfolio weights by currency against saved Lens research and open decisions.',
  `# Reviewing portfolio weights and open decisions

Keep holdings, currency totals, and valuation coverage transparent while surfacing positions whose weights have drifted ahead of saved research or open questions.

## Data setup

- Check linked Portfolio books, open items, and connected market or brokerage feeds first (plus Lens research pages when Knowledge is on).
- If holdings aren’t synced yet, help your owner connect their preferred brokerage connector in Settings, add a custom MCP server, set up a \`My code\` sync script, or review holdings and statements shared in chat (keep pasted holdings read-only unless your owner asks to import them).

## Workflow

1. **Separate books and currencies.** Keep live and paper books, currencies, and asset units strictly separate; never sum across currencies without an explicit timestamped FX rate.
2. **Prove valuation coverage.** Report exact priced coverage and denominators (\`X of Y holdings priced as of <timestamp>\`) — never infer or extrapolate a book total when marks are missing.
3. **Surface weight drift and open questions.** Cross-reference largest positions and recent weight shifts against linked Lens research pages and open items to highlight unresolved decisions.
4. **Honor connector settings and privacy.** Follow the connector permissions your owner configured in Settings; keep scheduled reviews strictly read-only and holdings private within local owner scope.

## Report

- Book-by-book summary by currency (live vs paper), priced coverage count, and top position weights.
- Highest-priority weight drifts linked to their Lens research pages and confirmed \`loupist:portfolio\` links.
- One clear unresolved decision worth revisiting next.

## Collaboration

- Consult **Risk Guard** for overlapping factor/fund exposure or **Devil’s Advocate** for a stress-test, sharing only owner-approved summaries when referencing private holdings.`
)
