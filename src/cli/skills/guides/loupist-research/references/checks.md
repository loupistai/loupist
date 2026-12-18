## Deterministic checks and comparisons

Use only the user’s stated conditions. For example, pipe this hypothetical check to `loupist lens check upsert entity/aster --stdin --json`.

```json
{
  "id": "aster-margin",
  "label": "Aster reported margin falls below 12.50%",
  "target": {
    "kind": "metric",
    "entity": { "key": "aster", "name": "Aster" },
    "dimension": {
      "metric": "gross_margin",
      "unit": "percent",
      "basis": "reported",
      "measurementScope": "group",
      "periodSelector": { "mode": "exact", "period": "2025-Q1" }
    }
  },
  "triggerWhen": { "op": "<", "decimal": "12.50" }
}
```

Run `loupist lens check evaluate --json` without a model. Preserve signed decimal strings. Match the World measurement’s metric, unit, currency, basis, measurement scope and share class exactly. Use `loupist lens compare --page <id> --json` for the page’s saved peers and checks. Add `--stdin` with `{"discover":true,"start":0}` to find available measurements for those peers. Advance `start` by the number of rows returned until you reach `total`. For `loupist lens compare --mode exact --stdin --json`, pass `peers` as entity objects and `dimensions` as an array of dimensions like the one above. Use `--mode latest` only when requested. A derived check with two `latest` operands needs a matching period. Use an `exact` baseline for an intentional comparison against a fixed period. Identify differing periods, stale data, conflicting readings, missing matches and offline snapshots. For a backtest or parameter search, read `loupist skills get rule-test`.

When the source provides identifiers, use them in the check’s `entity`. A listing can use `{"key":"jusung","name":"주성엔지니어링","identifiers":{"listing":{"mic":"XKOS","ticker":"036930"}}}`. An explicitly classified instrument can use `{"key":"sol","name":"SOL","identifiers":{"instrument":{"category":"crypto","symbol":"SOL","network":"Solana"}}}`. Match any contract and network exactly. Reuse a Watchlist or asset search `entityRef` only after checking the qualifiers. If identifiers conflict or multiple subjects match, report the gap. Never strip qualifiers to force a result.
