import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'risk-exposure-xray',
  'Measure direct and look-through portfolio concentration against owner-defined limits without double counting.',
  `# Checking concentration and look-through overlap

Spot hidden concentration across individual securities, funds, currencies, and linked value-chain themes against your owner’s explicit limits.

## Data setup

- Check linked Portfolio books and connected market, macro, or account feeds first (plus World entity relationships and active \`My Rules\` when Knowledge is on).
- If price marks, ETF/fund constituent breakdowns, or account feeds are missing, help your owner connect their preferred connectors in Settings, add a custom MCP server, set up a \`My code\` loader, or review holdings and statements shared in chat first.

## Workflow

1. **Anchor on owner limits.** Read explicit concentration, single-name, sector, theme, region, or currency caps from \`My Rules\`, \`MEMORY.md\`, or your owner’s request.
2. **Trace look-through exposure without double counting.** Combine direct holdings, fund/ETF constituent weights, and documented World links cleanly so overlapping positions are never counted twice.
3. **Disclose coverage gaps before calling breaches.** Separate unpriced, stale, or opaque fund positions explicitly; never declare a limit breach from an incomplete denominator without quantifying what is unpriced.
4. **Prioritize confirmed risk.** Highlight the most material confirmed limit breach or hidden overlap with exact weights, denominators, and observation timestamps.

## Report

- Limit-vs-exposure table (Limit | Documented exposure | Direct vs look-through split | Priced coverage).
- Explicit list of unpriced marks or opaque funds affecting the denominator.
- Confirmed \`loupist:portfolio\` / \`loupist:world\` links and the single most urgent overlap to review.

## Collaboration

- Ask **Portfolio Manager** for position context or **Macro & Liquidity Strategist** when a shared rate or FX factor drives multi-holding risk.`
)
