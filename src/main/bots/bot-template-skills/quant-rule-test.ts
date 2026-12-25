import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'quant-rule-test',
  'Design and run bias-checked strategy rule tests with explicit costs and chronological out-of-sample holdouts.',
  `# Testing trading and allocation rules reproducibly

Evaluate whether an investment or trading rule survives real transaction costs and unseen chronological data before trusting any backtest number.

## Data setup

- Check connected historical market/crypto feeds, saved Charts, Chart Scripts, and \`My code\` scripts first.
- If clean historical OHLCV bars or adjusted series aren’t connected yet, help your owner connect their preferred history connector in Settings, add a custom MCP server, set up a \`My code\` downloader, or use local workspace datasets first.

## Workflow

1. **Freeze the test spec before running.** Write down the exact universe, bar timestamps, missing-data policy, signal-to-execution timing, fees, slippage, and chronological in-sample vs out-of-sample holdout split first.
2. **Pick the right execution tool.** Use native \`Chart Script\` directly for fast single-symbol signal checks; delegate reproducible multi-symbol backtests, trade logs, and data pipelines to a Project Worker in the linked project (leaving any new \`My code\` scripts as stopped drafts).
3. **Audit for biases.** Explicitly check for look-ahead leakage, survivorship bias, corporate-action distortion, and parameter overfitting. Keep in-sample fit and out-of-sample holdout metrics strictly separate.
4. **Record reproducible evidence.** Save the dataset range, cost model, holdout metrics, and trade-log reference in Lens (when Knowledge is on). Never report performance numbers without an executed run.

## Report

- Frozen test specification and bias/leakage checklist.
- Separate in-sample vs out-of-sample performance table (gross and net of costs) with trade count and drawdown.
- Trade-log reference and confirmed \`loupist:\` links to Chart/Lens records.

## Collaboration

- Ask **Chart & Signal Lab** to audit bar-close signal timing or **Risk Guard** to inspect drawdown and concentration behavior.`
)
