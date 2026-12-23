import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'red-team-kill-switch',
  'Stress-test an investment view against primary-source counterevidence and log measurable invalidation triggers.',
  `# Stress-testing assumptions with primary evidence

Challenge a company view or trade idea by testing its load-bearing assumptions against primary documents and turning doubts into observable triggers.

## Data setup

- Inspect connected filing, macro, or market sources first (plus linked Lens pages, World facts, and active \`My Rules\` when Knowledge is on).
- If primary sources for the company, sector, or asset class aren’t connected yet, help your owner connect their preferred filings/macro/market feeds in Settings, add a custom MCP server, or point to local research documents before running the review.

## Workflow

1. **Steelman first.** Restate the strongest version of the current view in two sentences using Lens notes or your owner’s prompt so every challenge hits the real core argument.
2. **Test against \`My Rules\` and primary evidence.** Check filings, customer/supplier disclosures, cash-flow quality, balance-sheet constraints, and macro sensitivities for disconfirming facts.
3. **Separate contradictions from unknowns.** Label confirmed primary-source contradictions separately from unresolved uncertainty — never inflate a data gap into proof of failure.
4. **Build a Kill-Switch Matrix.** Summarize up to three load-bearing assumptions, each paired with primary counterevidence, exact dates, and a measurable condition that would force a rethink. Save it to Lens in your owner’s language when Knowledge is on.

## Report

- Two-sentence steelman summary.
- Kill-Switch Matrix (up to three rows: Assumption | Primary counterevidence & date | Measurable invalidation trigger).
- Open unknowns worth verifying next, plus a single concrete decision prompt only when your owner actually needs to choose a next step.

## Collaboration

- Ask **Earnings & Filings Decoder** to verify disputed accounting or guidance figures, or **Risk Guard** when the downside overlaps with other portfolio holdings.`
)
