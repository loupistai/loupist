---
name: loupist-assets
description: Add distinct listings to Watchlist, connect live prices and open the matching native Chart.
---

# Loupist Watchlist

Use the local owner’s project or folder workspace. Run `loupist watchlist list --json` there, or add `--workspace <id>` to each watchlist and chart call. Read `result.revision` and `result.entries` first. Each write takes the latest list revision and returns the updated list. On a conflict or lost reply, read again and reconcile the saved row IDs and qualifiers before retrying. Duplicate rows are allowed.

## Separate listings with the same symbol

Keep the display name separate from the string ticker, including leading zeros. Use `loupist watchlist add 삼성전자 --ticker 005930 --market KRX --currency KRW --expected-revision "$revision" --json`. To label a saved bare ticker in place, include `--update-id "$id"` with the same ticker, venue and currency. Keep the returned chart link.

Lookup is local by default. Only with permission, use `loupist asset search 005930 --workspace "$workspace" --lookup ticker --market KRX --currency KRW --json` or add `--lookup ticker` to a watchlist addition. Search also accepts `--lookup figi`, `--lookup isin` and `--lookup english-name` for known public issuers. Never pass notes, holdings, credentials or private labels. Check lookup status and class before using a result. Ambiguous, stale or offline results leave the addition manual.

```sh
loupist watchlist list --json
loupist watchlist add XYZ --market LOCAL --currency KRW --expected-revision "$revision" --json
loupist watchlist add XYZ --market GLOBAL --currency USD --expected-revision "$next_revision" --json
loupist watchlist list --json
```

Match `asset.ticker`, `asset.name`, `asset.market` and `asset.currency`, then keep that row’s `id` and `chartId`. If two rows still match, resolve the ambiguity with the user. Use `chartId` exactly as returned, including any `watch:` prefix. When several rows share a symbol, a stream to the bare ticker can update the chart but leaves an unqualified watch without a quote. Use separate qualified rows for both listings before connecting.

When Knowledge is enabled, an asset search match or Watchlist entry may include an `entityRef`. Reuse it in Lens only if the source and all listing qualifiers agree. Keep row IDs and chart IDs out of issuer and security fields.

## Connect an existing feed

Read `loupist skills get loupist-chart` for frame formats. Check the target chart’s feed and resolution before writing. A fresh chart defaults to daily buckets. The following example pipes one synthetic trade to the USD row only.

```sh
loupist chart read-selection --object "$usd_chart_id" --json
echo '{"type":"tick","atMs":1792416600200,"price":107.2,"size":10,"referenceClose":104,"basis":"prev_close"}' | loupist chart stream --object "$usd_chart_id" --stream-id xyz-usd --seq 1 --json
loupist watchlist list --json
```

Include `referenceClose` (with optional `basis` such as `prev_close` or `24h` and `session`) on `chart load`, inline on `tick`/`bar`, or in a `quote` frame so Watchlist shows the official headline change rather than a single-bar delta. Loading `1D` history plus intraday bars under the same `chartId` stitches live candles and supplies the prior-day baseline automatically.

Resume an existing stream with the same `streamId` at `feed.seq + 1`. Send a reconnect frame on disconnect, then replay missing batches in order. The producer handles reconnection and backfill. Register a persistent bridge as a stopped program with `loupist-automation`. A live portfolio stream can also supply a position’s `quote` with `assetId` set to that row’s exact `chartId` and matching market and currency.

Verify the intended row’s `quote.price`, `quote.changePercent`, `quote.basis`, `source`, `observedMs` and currency, and check the other listing stayed independent. Missing quotes and changes are unknown. Live display expires after 30 seconds without new input (Watchlist falls back visually muted to the linked chart's last headline close when available). Receipt time does not establish the age of a trade. A missing or changed cached reference needs review before reuse.

Check `hasChart` and `barCount` before linking chart history. Use the watch `link` when no `chartLink` is returned. A live quote alone does not establish history. To remove a row on request use `loupist watchlist remove "$row_id" --expected-revision "$revision" --json`. Removing a watch does not change holdings.
