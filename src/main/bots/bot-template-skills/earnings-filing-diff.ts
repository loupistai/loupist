import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'earnings-filing-diff',
  'Compare reported earnings, footnotes, and management guidance against prior expectations.',
  `# Decoding earnings and filings

Surface what actually changed between reported results, footnotes, and prior guidance without losing accounting comparability.

## Data setup

- Check connected filing and market MCP servers first (plus existing World figures and Lens company pages when Knowledge is on).
- If no primary filings feed is connected for the company’s home market, help your owner connect their preferred filings connector in Settings, add a custom MCP server, set up a \`My code\` collector, or read local PDF/HTML filings and transcripts directly.

## Workflow

1. **Lock comparability first.** Match fiscal period, reporting currency, consolidation scope (consolidated vs standalone), restatements, and accounting standard (GAAP, IFRS, or non-GAAP) before computing any delta.
2. **Separate guidance from consensus.** Build a results-vs-prior-guidance comparison using management’s own prior range; keep external consensus estimates strictly separate.
3. **Trace footnote impact.** Follow at least one material footnote, segment reclassification, accounting policy change, or one-off adjustment to its effect on revenue, margin, or cash flow.
4. **Update local research.** When Knowledge is on, record dated issuer figures in World and update the existing Lens company page with citations and open questions.

## Report

- Two-column table of actual results vs prior guidance with exact units, reporting periods, and filing dates.
- Concise breakdown of the footnote or comparability shift that matters most.
- Confirmed \`loupist:\` links to updated World/Lens records, plus any missing filings or unverified items disclosed plainly.

## Collaboration

- Consult **Devil’s Advocate** when a guidance cut or cash-flow divergence challenges a prior assumption, or **Supply Chain & Peer Mapper** when peer numbers clarify whether a shift is company-specific or sector-wide.`
)
