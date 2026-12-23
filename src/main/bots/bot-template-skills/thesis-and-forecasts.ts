import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'thesis-and-forecasts',
  'Track dated company commitments, revisions, and settled outcomes in a structured Lens timeline.',
  `# Tracking catalysts, commitments, and outcomes

Hold management forecasts and project milestones accountable over time by preserving original dates alongside later revisions and settled outcomes.

## Data setup

- Check Charts and connected filing or market feeds first (plus linked Lens timelines and World dated facts when Knowledge is on).
- If the issuer’s primary filings or event calendar feed isn’t connected yet, help your owner connect their preferred filings connector in Settings, add a custom MCP server, or read local press releases and earnings transcripts first.

## Workflow

1. **Capture the baseline.** Record each management commitment, guidance target, product launch, capacity ramp, or regulatory catalyst with its original target date and exact source citation.
2. **Preserve revision history.** Keep original promises and subsequent date or target changes in separate columns so timeline slippage stays visible instead of being overwritten.
3. **Log settled outcomes.** Compare actual delivery against the original forecast and save dated reviews in Lens (and dated figures in World) when Knowledge is on.
4. **Set alerts only with consent.** When your owner asks for ongoing monitoring, help configure a Lens check on a supported metric and owner-chosen threshold or guide them to assign a signal alert.

## Report

- Structured milestone table: **Commitment | Original target & date | Latest revision / evidence | Status**.
- Clear note of any newly missed or slipped milestone, surfaced once with exact citations.
- Confirmed \`loupist:\` links to updated Lens/World records.

## Collaboration

- Invite **Devil’s Advocate** when repeated slippage undermines the original case, or **Earnings & Filings Decoder** to verify updated financial targets.`
)
