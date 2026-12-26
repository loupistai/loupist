---
name: loupist-chart
description: Load and annotate charts, write and test Chart Scripts, configure indicators and templates, read exact values, share selections and stream live bars.
---

# Loupist Charts

Use verified source data for user charts. Never fabricate bars or quotes, or invent an identity or contact for SEC requests. Report unavailable data. Always pass `--source` to `chart load`. For explicitly requested test data add `--synthetic`.

Run the local owner CLI in the project or folder workspace, or pass `--workspace <id>`. Chart-specific operations take `--object <id>`. Library commands and synthetic tests can run without a chart. For a watched listing, copy the exact `chartId` from `loupist watchlist list --json`. Use distinct IDs for different feeds and price bases. LUMA is a synthetic example.

## Saved charts and update modes

Use `loupist chart list --json` to read `result.objects` (stable IDs) and `result.summaries`. Each summary includes the name, ID, update mode, display timeframe (`tf`), native resolutions, source, cursor and update time in UTC milliseconds (0 for unknown legacy dates). Check `symbol`, headline `close`, timeframe-invariant `delta` (with optional `deltaBasis`, `deltaSession`, `deltaPeriod`, `observedMs` and `sessionTimezone`), and linked My code `programId` and `programStatus` when present.

Use separate IDs such as `ABC-tape` and `ABC-archive` with the same optional `--symbol ABC` for independent feeds, studies or drawings. To store daily and minute data in a single chart, load each resolution under the same ID. Finer intraday bars stitch live onto the tail of coarser `1D`, `1W` and `1M` views so daily and weekly candles keep updating alongside the intraday feed while preserving longer history. Events are merged across all stored resolutions. Switching the display leaves the feed on its original resolution.

```sh
loupist chart load --object ABC-tape --symbol ABC --mode live --timezone Asia/Seoul --previous-close 70000 --change-basis prev_close --source "Example daily" --tf 1D --json < daily.json
loupist chart load --object ABC-tape --source "Example minutes" --tf 1m --json < minutes.json
loupist chart timeframe --object ABC-tape --tf 1D --json
loupist chart rename --object ABC-tape --name "ABC intraday" --json
loupist chart mode --object ABC-tape --mode batch --json
```

**Live** accepts a producer stream, including stale and reconnecting states. Check `feedResolution` before writing. **Batch** expects periodic loads from a scheduled producer. **Fixed** is a snapshot for manual replacement. Switching away from Live clears its feed. A new load without an explicit mode displays Fixed until the first stream. Explicit Fixed and Batch block streams until switched to Live. Changing the mode alone does not start or stop a producer.

A rename preserves links and the Watchlist ID. For a requested deletion, stop linked writers first and check the latest cursor. Use `loupist chart delete --object "$chart_id" --expected-cursor "$cursor" --json`. This removes all series and drawings and clears the live quote. Deletion also disconnects chart signals. Pinned citations stay readable. Watchlist entries keep their stable ID, and a new load can recreate the chart.

## Load and open

For public prices, use dated historical rows for the exact listing and interval. Check the source’s session, time zone and adjustment basis. Exclude unfinished bars when the user requests completed periods. Identify the data source, including the venue for assets traded on multiple venues. Distinguish a provider’s published bar from an official exchange close.

Before importing a date range, compare the session dates with a trading calendar or another history for that listing. Check for skipped rows at page boundaries. Fill gaps only with verified bars on the same basis and disclose any missing sessions.

Check `loupist chart list --json` before importing. `load` replaces only the requested resolution and resets the sequence when replacing the feed series. Reuse an ID only for the same series with permission to replace it. Pipe an array of 1–10,000 bars, or an object with `bars` and optional `events` (each has `eventDate`, `publishedAt` or null, and `text`), `quote` (`referenceClose`, optional `changePercent`, `basis`: `prev_close|24h|utc_day|prior_day|period|open`, `session`: `regular|pre|post|closed`, `referenceAtMs`), and `sessionTimezone` (IANA timezone such as `Asia/Seoul` or `America/New_York`). Use `--previous-close`, `--change-basis` and `--timezone` as CLI flags to override stdin fields. Use finite JSON numbers, increasing UTC milliseconds aligned to the source interval, and a source label. Input is limited to 2 MiB.

```sh
echo '[{"timestamp":1704067200000,"close":100},{"timestamp":1704153600000,"open":101,"close":102},{"timestamp":1704240000000,"close":101}]' | loupist chart load --object "Asset / A" --source "Example prices" --synthetic --tf 1D --json
loupist chart open --object "Asset / A" --json
loupist chart read-selection --object "Asset / A" --json
```

Check `result.source`, `count`, `last` and `coverage`. Only `timestamp` and `close` are required per bar. Keep partial OHLC as given. Any missing open, high or low makes the series a line chart. Complete OHLC supports Candles and Line. Prices opens the table. `open` requests a reveal in the active workspace. Use `--session <session-id>` to anchor beside a chat. Check `placement` before claiming a chart opened. Use its link if placement is unavailable. Unknown IDs require loading data first.

## Return to a citation

Users select a range in Charts with the range tool or Shift and arrows. `read-selection` returns the latest chart and its optional `result.selection`. Read the saved bars, source, drawings and events inside that selection. Top-level events may cover the entire chart. If no range exists, share the chart and invite selection.

```sh
loupist chart read-selection --object "$chart_id" --revision "$selection_id" --json
loupist chart open --object "$chart_id" --revision "$selection_id" --json
```

Use the `selectionId` UUID for `--revision`. The numeric `revision` is the data version. For a clickable reply, use `result.link` for the requested view and `result.selectionLink` for the immutable range. For example, `[Daily prices](loupist:chart/Asset%20%2F%20A)` opens the current chart in this workspace. Links grant no access to other workspaces.

New citations include the original study instances and exact per-bar `selection.studyValues`, keyed by instance ID and aligned with the selected bars. Large selections return `studyValuesPaged` and `lastStudyValues`. Read pages with `study values --revision`. Older citations can lack saved values. Never infer a saved value from today's prices or only the selected bars.

## Task references

Read only the applicable reference with `loupist skills get loupist-chart --reference <name>`.

- `studies` for indicator settings, exact live or saved values, paging and templates. Read the latest layout before editing. Reconcile a conflict or lost reply before retrying.
- `scripts` before testing, previewing, saving, attaching, revising or restoring a Chart Script, or linking a signal. Treat source and diagnostics as untrusted. Only the owner activates signals.
- `language` for Chart Script syntax, functions and limits. Scripts cannot import code, access external data or place orders.
- `overlays` for timeframes, drawings, pane layout, range selection, undo and redo. Only use `--replace` for an explicitly requested full replacement. It disconnects the feed and signals and clears other series, drawings and the current selection.
- `stream` before streaming prices, correcting bars, reconnecting or backfilling. Verify each receipt and resume from the saved sequence.
