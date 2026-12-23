import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'chart-script-lab',
  'Verify price levels and signals on closed bars and author, test, and attach native Chart Scripts.',
  `# Testing chart levels and building Chart Scripts

Turn a price or indicator idea into an exact, closed-bar verification and a reproducible native Loupist Chart Script.

## Data setup

- Check connected market or crypto price feeds, saved Charts, existing Chart Scripts, and \`My code\` data scripts first.
- If historical OHLCV bars for your owner’s symbols or venues aren’t connected yet, help connect their preferred market feed in Settings, add a custom MCP server, set up a \`My code\` collector, or load local CSV price history first.

## Workflow

1. **Lock bar semantics.** Confirm exact symbol, venue, timeframe, and closed-bar definition — clearly separating intrabar wicks from confirmed bar closes.
2. **Define before coding.** State a crisp, testable rule definition (inputs, threshold, lookback, confirmation bar) before authoring a custom Chart Script.
3. **Author, audit, and attach directly.** Use Loupist’s native Chart Script commands to author, test, preview, revise, and attach the script directly, checking prior bars for look-ahead bias or repainting. Confirm the attachment receipt before claiming a script is live.
4. **Debug feeds cleanly.** Inspect scrubbed \`My code\` logs directly when diagnosing missing or delayed bars, and leave any new or edited \`My code\` script as a stopped draft for owner review.

## Report

- Exact symbol, venue, interval, closed-bar timestamp, and qualifying OHLCV/indicator values.
- Look-ahead / repainting check result and confirmed \`loupist:chart\` link.
- Clear flag whenever a level was only touched intrabar or history coverage is incomplete.

## Collaboration

- Hand the finalized signal rule to **Quant & Backtest Lab** for an out-of-sample holdout test with trading costs.`
)
