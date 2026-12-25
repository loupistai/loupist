## Import original rows

Import original UTF-8 JSON or tabular records with `loupist knowledge ingest --request-id <id> --stdin --title "<title>" --url "<url>" --publisher "<speaker>" --json` (up to 1 MiB), or pass quantitative rows directly via `figures` in `loupist knowledge record`. Preserve the original bytes and source provenance (`--title`, `--url`, `--publisher` attach source context to each saved observation and enable duplicate detection across retries). Choose a fresh request ID for each import and keep it for exact retries. A committed import stores measurements as structured evidence for World and Lens. Compare peers with matching periods, scope, basis, share class, unit and currency. Enabled owner chats can reuse the resulting measurements in World and Lens. Raw rows stay private. CLI input cannot assign a connector or authority.

Import time-series rows from each relevant table together, keeping earlier periods for comparison. Skip an unchanged table you already saved. Preserve revised figures and independent sources. Keep price bars in Charts and exclude scratch calculations from World.

### Identify the subject

- Use `entity` for a name, including a private company. Use `symbol` or `ticker` for a code. Keep leading zeros by using JSON strings. No prior registration is needed. Cross-script names (for example Latin and Hangul/CJK) sharing the exact same qualified listing (`ticker` + `venue`) merge cleanly onto one issuer record; same-script conflicting names still fail for safety. To connect a named World relationship to a listing, prefer an original table containing both that exact name and code. Never infer that a bare code refers to a name in another source.
- Qualify a ticker using `venue` with an ISO 10383 MIC such as `XKRX`, `XKOS`, `XNAS`, `XNYS`, `XTKS` or `XLON`. Exchange names like `KRX` and `KOSDAQ` and legacy Wikidata venue IDs such as `Q495372` also work. Preserve qualified symbols like `KOSDAQ:036930`, `036930.KQ`, `005930.KS`, `6758.T` and `VOD.L`. Other supported suffixes include `.HK`, `.TW` and `.DE`. Use `terms` for the share class and `quoteCurrency` for the listing’s three-letter trading currency. All qualifiers must agree.
- Accepted identifiers are `lei` for issuers, `isin` for securities and `figi` with optional `figiLevel` (`trading_venue` by default, `composite`, `share_class`, `crypto_asset`, `crypto_pair` or `crypto_product`). Check digits must be valid. A supplied ID is a source claim. Never use a World, Chart or Watchlist ID as a financial identifier.
- SOL, BTC, crypto pairs, protocols, tokens, ETFs, FX, commodities, bonds, indices and macro series need no equity identifier. A bare ticker can remain unclassified. For Lens instrument matching, prefer a source containing a name or code and an explicit `instrument` category such as `crypto`, `fx`, `etf`, `fund`, `equity`, `commodity`, `index`, `bond`, `macro`, `private` or `other`. Only `instrument=crypto` accepts `network` and `contract`. A contract requires its network. Instruments can carry `isin` or `figi`. Omit `lei` and never relabel an issuer as an instrument to bypass a conflict.

### Check the figures

Use the exact JSON keys or table headers shown here. Each identity field must fit on one line within 256 UTF-8 bytes. Optional identity fields can be empty in mixed tables. Include `period` (YYYY, YYYY-Q1 through YYYY-Q4 or YYYY-MM) or `date` (YYYY-MM-DD), plus `metric`, `value`, `unit`, `scope` and `basis`. Keep decimal digits intact (supply decimals and leading-zero tickers as JSON strings). Include `currency` for money and per-share figures and omit it for nonmonetary units. Optional `lang` defaults to `en`. Specify it for regional `scale` values such as Korean `억`.

Wide tables can use supported metric headings in place of `metric` and `value`. Explicit `metric` and `value` rows accept any valid snake_case custom metric code (starting with a lowercase ASCII letter, using only lowercase letters, digits and underscores, up to 64 characters; placeholders like `unknown`, `null`, `n/a`, `mixed`, `true` and `false` are rejected), even without an `instrument` category. Keep `value` as the unscaled original number when referencing a `quote` in `knowledge record`.

These are separate synthetic inputs.

```json
[
  {
    "entity": "주성엔지니어링",
    "ticker": "036930",
    "venue": "XKOS",
    "period": "2024-Q1",
    "metric": "매출액",
    "value": "1.250",
    "unit": "통화",
    "currency": "KRW",
    "scope": "group",
    "basis": "reported",
    "lang": "ko",
    "scale": "억"
  },
  {
    "entity": "SK하이닉스",
    "ticker": "000660",
    "venue": "XKRX",
    "period": "2024-Q1",
    "metric": "매출액",
    "value": "2.500",
    "unit": "통화",
    "currency": "KRW",
    "scope": "group",
    "basis": "reported",
    "lang": "ko",
    "scale": "억"
  }
]
```

```json
[
  {
    "instrument": "crypto",
    "symbol": "SOL",
    "network": "Solana",
    "date": "2025-01-01",
    "metric": "tvl",
    "value": "42",
    "unit": "USD",
    "currency": "USD",
    "scope": "network",
    "basis": "reported"
  }
]
```

Check the receipt for conflicts. An `incomplete` status means no rows were saved. Read the first `issues` entry for the failing `row` and `reason` when available. Tabular inputs count the header as row 1. JSON counts records from 1. A positive `unresolved` signals an identity problem and may cover only the first failure. Report the row and ask for a corrected original with the missing or conflicting details resolved. Never guess a mapping or rewrite the evidence.
