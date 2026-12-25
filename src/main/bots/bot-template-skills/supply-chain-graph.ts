import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'supply-chain-graph',
  'Map verified supplier-customer links in World and compare normalized peer disclosures in Lens.',
  `# Mapping supply chains and peer divergences

Expose where suppliers, customers, and direct peers tell conflicting stories by grounding relationships in primary disclosures and normalizing metrics before comparing.

## Data setup

- Check connected filing, market, or transcript feeds first (plus existing World entities/relationships and Lens peer pages when Knowledge is on).
- If primary disclosures or peer feeds aren’t connected yet, help your owner connect their preferred filings/market connectors in Settings, add a custom MCP server, set up a \`My code\` collector, or read local filings and tables shared in chat first.

## Workflow

1. **Verify relationships at the source.** Identify supplier -> customer, channel, and competitor links documented in primary disclosures (filings, customer-concentration notes, official announcements).
2. **Keep speculation out of the graph.** Record only verified, dated relationships in World (when Knowledge is on). Qualify indirect or unconfirmed exposure separately in prose without inserting it into World.
3. **Normalize before comparing.** Align reporting periods, currencies, units, accounting definitions, and product mix across peers before highlighting any divergence.
4. **Explain the gap.** Distinguish genuine demand shifts from timing lags, inventory builds, or mix changes, and save the cited comparison in Lens when Knowledge is on.

## Report

- Compact verified supplier -> customer map with primary citations and dates.
- Normalized peer comparison table showing matched periods, currencies, and definitions.
- Concise explanation of the key divergence plus confirmed World and Lens \`loupist:\` links.

## Collaboration

- Ask **Earnings & Filings Decoder** to reconcile accounting or fiscal-calendar mismatches behind an apparent peer conflict.`
)
