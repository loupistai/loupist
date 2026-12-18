---
name: loupist-assets
description: Add distinct listings to Watchlist, connect live prices and open the matching native Chart.
---

# Loupist Watchlist

Use the local owner’s project or folder workspace. Run `loupist watchlist list --json` there, or add `--workspace <id>` to each watchlist and chart call. Read `result.revision` and `result.entries` first. Each write takes the latest list revision and returns the updated list. On a conflict or lost reply, read again and reconcile the saved row IDs and qualifiers before retrying. Duplicate rows are allowed.

## Separate listings with the same symbol

If you know the FIGI, run `loupist asset search "$figi" --json` to check the private cache. The bundled catalog is empty and a ticker alone does not search the private cache. Add the exact FIGI alone for a cached match. For manual entries, include the venue and currency from the feed. Explicit qualifiers create a separate manual listing even if its name looks like a FIGI.

```sh
loupist watchlist list --json
loupist watchlist add XYZ --market LOCAL --currency KRW --expected-revision "$revision" --json
loupist watchlist add XYZ --market GLOBAL --currency USD --expected-revision "$next_revision" --json
loupist watchlist list --json
```

Match `asset.name`, `asset.market` and `asset.currency`, then keep that row’s `id` and `chartId`. If two rows still match, resolve the ambiguity with the user. Use `chartId` exactly as returned, including any `watch:` prefix. When several rows share a symbol, a stream to the bare ticker can update the chart but leaves an unqualified watch without a quote. Use separate qualified rows for both listings before connecting.

When Knowledge is enabled, an asset search match or Watchlist entry may include an `entityRef`. Reuse it in Lens only if the source and all listing qualifiers agree. Keep row IDs and chart IDs out of issuer and security fields.

## Connect an existing feed

Read `loupist skills get loupist-chart` for frame formats. Check the target chart’s feed and resolution before writing. A fresh chart defaults to daily buckets. The following example pipes one synthetic trade to the USD row only.

```sh
loupist chart read-selection --object "$usd_chart_id" --json
echo '{"type":"tick","atMs":1792416600200,"price":107.2,"size":10}' | loupist chart stream --object "$usd_chart_id" --stream-id xyz-usd --seq 1 --json
loupist watchlist list --json
```

Resume an existing stream with the same `streamId` at `feed.seq + 1`. Send a reconnect frame on disconnect, then replay missing batches in order. The producer handles reconnection and backfill. Register a persistent bridge as a stopped program with `loupist-automation`. A live portfolio stream can also supply a position’s `quote` with `assetId` set to that row’s exact `chartId` and matching market and currency.

Verify the intended row’s `quote.price`, `source`, `observedMs` and currency, and check the other listing stayed independent. Missing quotes and changes are unknown. Live display expires after 30 seconds without new input. Receipt time does not establish the age of a trade. A missing or changed cached reference needs review before reuse.

Check `hasChart` and `barCount` before linking chart history. Use the watch `link` when no `chartLink` is returned. A live quote alone does not establish history. To remove a row on request use `loupist watchlist remove "$row_id" --expected-revision "$revision" --json`. Removing a watch does not change holdings.
