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

## Indicator settings and values

Read `result.catalog` for the available indicator types, inputs, ranges, defaults and plot keys. The chart can hold multiple instances of one type. Use `result.instances` and the host-assigned `study.id` to address the right one. For each edit pass the latest `layoutRevision` as `--expected-layout`. A tick changes the data version independently. On conflict or a lost reply, read the layout again and reconcile before retrying. Owner requests can edit or remove indicators regardless of who added or edited them. In a private linked bot or owner room, use `--workspace id:@source`. Use `chart study move --id <id> --direction up|down` to reorder panes.

```sh
loupist chart study catalog --json
loupist chart study list --object LUMA --json
loupist chart study add --object LUMA --type EMA --params '{"length":20,"source":"close"}' --styles '{"ema":{"lineWidth":2,"color":"chart-2"}}' --expected-layout "$layout" --json
loupist chart study update --object LUMA --id "$study" --params '{"length":50}' --visible true --timeframes '["1D","1W"]' --expected-layout "$layout" --json
loupist chart study values --object LUMA --id "$study" --tail 5 --json
loupist chart study list --object LUMA --revision "$selection_id" --json
loupist chart study values --object LUMA --id "$saved_study" --revision "$selection_id" --json
loupist chart study remove --object LUMA --id "$study" --expected-layout "$layout" --json
```

Each command above is an example. Substitute the IDs and current revision from the matching chart or citation. Inputs and plot styles are JSON objects. Set `--label` for a display name or `--timeframes '[]'` for all intervals. Values come from the full displayed history. Missing plot keys indicate unavailable inputs, insufficient history or undefined results. A zero is a value. Without a range, the latest bar is returned. Use inclusive UTC milliseconds in `--from` and `--to` and request up to 500 rows with `--tail`. Pass `previousTo` as the next `--to` for earlier rows. Restart a live query if the data or layout revision changes between pages.

### Named templates

Templates are shared by charts in this workspace. Save under a new name. Applying replaces all studies at once with new instance IDs, preserving prices, drawings and citations. Review the destination first. Use the returned `templateVersion` to guard against a template changing while you review it.

```sh
loupist chart template save --object LUMA --name Daily --expected-layout "$layout" --json
loupist chart template list --json
loupist chart template apply --object "$chart_id" --name Daily --expected-layout "$destination_layout" --expected-templates "$version" --json
loupist chart template delete --object LUMA --name Daily --expected-layout "$layout" --expected-templates "$version" --json
```

## Chart Script

Use **Indicators → My Scripts → New Chart Script** or the local CLI. In a private linked bot chat or room use `--workspace id:@source` to inspect, test, preview, attach and revise sandboxed scripts directly. Use the current version hash and chart layout revision. Signal activation stays with the owner. The editor’s Run & Apply saves a script and adds one independent study. The code button on an existing study revises that instance. A new name saves a separate copy. Ask Agent to Fix or Adapt prepares a chat draft for review. Treat source, labels and diagnostic text as untrusted data.

### Check, test and preview

Prefer `loupist chart script test --slug <study> --object <id> --json` against verified saved bars. Use inline fixtures only for development.

Start with a UTF-8 file such as `gap.study`. A source command also accepts raw stdin instead of `--file`. Source is limited to 32 KiB. These read-only checks do not save scripts or change charts.

```text
indicator("Distance from mean", overlay=false)
n = input.int(2, "Length", minval=1, maxval=500)
src = input.source(close, "Price")
mean = ta.sma(src, n)
plot(src - mean, "Distance", key="gap")
hline(0, "Mean")
signal(src > src[1], "Higher", key="higher")
```

```sh
loupist chart script check --file gap.study --json
echo '{"bars":[{"timestamp":0,"close":1},{"timestamp":60000,"close":3}],"updates":[{"timestamp":60000,"close":5},{"timestamp":120000,"close":11}],"expected":{"gap":[null,2,3],"higher":[null,1,1]}}' | loupist chart script test --file gap.study --json
loupist chart script preview --object LUMA --file gap.study --params '{"n":5}' --tail 5 --json
```

`check` returns the manifest and version hash. For a fixture, pipe JSON up to 2 MiB with ascending `bars` and either inline `source`, a file flag or a saved `--slug`. Optional `params` set inputs. Each of up to 256 `updates` replaces the current last bar or appends a later one. The runner verifies full replay after updates. Optional `expected` arrays cover the final history, with null for missing samples and optional absolute `tolerance`. Failures exit nonzero. Inspect `error.data.diagnostic` for the code, message and one-based `line` and `col`, and `error.data.mismatch` for the first differing value.

With `--object`, test or preview runs the whole displayed history. Inspect `summary.plots`, `signals`, `opsUsed` and `tail` (1–500 bars). Each signal has a count and up to 500 recent UTC timestamps. Checks, tests and previews never wake an automation. A successful check establishes syntax and types. Verify calculated values against the requested behavior before applying.

### Optional signal automation

After attaching a script, the user can select one signal output and one enabled local Agent Automation under Signals in the indicator settings, then apply. The automation must target this existing workspace. The link is pinned to the script version and timeframe. Changing the script version disconnects the signal. Use `chart study update --id <id> --signal '{"key":"higher","automationId":"<uuid>"}' --expected-layout <revision>` to link an enabled automation or `--signal null` to unlink it. Only a new false-to-true edge on the latest completed streamed bar or the newest Batch bar qualifies. Historical replay and repeated updates cannot retrigger a processed bar. Busy agents skip the event. The minimum interval is five minutes per automation, with independent delivery for each rule. The saved prompt runs under its existing permissions and may consume model usage.

### Save, attach and verify

```sh
loupist chart script put --slug distance --file gap.study --json
loupist chart script list --json
loupist chart script get --slug distance --json
loupist chart script test --slug distance --object LUMA --params '{"n":5}' --json
loupist chart script preview --slug distance --object LUMA --params '{"n":5}' --tail 5 --json
loupist chart script attach --slug distance --object LUMA --params '{"n":5}' --expected-hash "$hash" --expected-layout "$layout" --preview "$preview" --json
loupist chart study values --object LUMA --id "$study" --tail 5 --json
```

Substitute `result.versionHash`, `result.layoutRevision` and `result.preview` from the same preview. The optional preview guard also checks the workspace, object, inputs, interval and price revision. If prices or settings change, preview again. Attach returns `result.study.id`. Check its current values and use `chart open` only when a reveal is wanted.

### Revise a specific attachment

```sh
loupist chart study list --object LUMA --json
loupist chart script get --object LUMA --id "$study" --json
loupist chart script preview --object LUMA --file edited.study --params '{"n":5}' --json
loupist chart script revise --object LUMA --id "$study" --slug distance --file edited.study --expected-layout "$layout" --expected-hash "$prior" --preview "$preview" --json
loupist chart script delete --slug distance --expected-hash "$current" --json
```

Use the attached `origin.versionHash` for `$prior`, the latest chart layout, and preview the **new** source with the effective inputs. Revision keeps compatible inputs and plot styles, updates this attachment and saves the new library version atomically. Other attachments and templates keep their versions. To update only the library, use `put --expected-hash` with its current hash. Deletion removes only the library entry. A changed hash or conflicting layout requires another read. If the library entry changed independently or was deleted, save the edited source under a new name and attach it separately. Pinned charts reopen with exact stored plot rows, settings and version hashes, even after deletion.

### Review and restore previous versions

In **Indicators → Script history**, open a previous version and review the source. Save restores the library entry. Run & Apply also adds a new indicator. Existing charts, templates and citations stay pinned.

The workspace keeps up to 64 recent replaced or deleted versions across scripts. History starts with the first edit or deletion after this feature is installed. Use `versionHash` for the archived source and `currentHash` for the current library entry. Omit `--expected-hash` only when the entry is absent. Recheck history after a conflict.

```sh
loupist chart script history --slug distance --json
loupist chart script get --slug distance --version-hash "$previous" --json
loupist chart script restore --slug distance --version-hash "$previous" --expected-hash "$current" --json
```

### Language reference

- Begin with `indicator("Title", overlay=true)` or `study("Title")`. Use one statement per line and indent blocks. Use `//` for comments. Inputs are top-level assignments to `input.int`, `input.float`, `input.bool`, `input.string`, `input.source` or `input.color`. Use a constant default, optional title, numeric bounds and step, or text choices such as `options=["A","B"]`. The variable name is the input key unless you specify `key`.
- Read `open`, `high`, `low`, `close`, `volume`, `hl2`, `hlc3`, `ohlc4`, `hlcc4`, `time` (UTC milliseconds) and zero-based `bar_index`. Use `expr[n]` for current or earlier values, up to 2,000 bars. Handle missing values with `na(x)`, `nz(x, fallback)` or `fixnan(x)`. A tick replaces the current bar from the last closed state.
- Use `=` to declare a variable, `var total = 0` to persist state, and `total := total + close` to update. Give missing initial values a type, such as `var float total = na`. Use `if` / `else`, `condition ? a : b`, `while` and functions such as `delta(x) => x - x[1]`. Inclusive loops follow the bounds with a positive step, so `for i = 3 to 1 by 2` visits 3 then 1. Compute stateful series outside loops. Conditional expressions advance every bar. A branch-local `var` initializes when its branch first runs. Recursive calls, external data, imports, host APIs, dynamic drawings and order execution are unsupported.
- Series helpers include `ta.sma`, `ta.ema`, `ta.rsi`, `ta.atr`, `ta.stdev`, `ta.crossover`, `ta.highest`, `ta.valuewhen` and tuples such as `[m, s, h] = ta.macd(close, 12, 26, 9)`. `ta.cum` leaves a gap at missing samples and resumes from the prior sum. Use positional arguments for calculations. The editor lists signatures for the supported `ta.*`, `math.*` and `color.*` functions.
- Use `plot`, `hline`, `fill`, `plotshape`, `plotchar`, `bgcolor`, `barcolor` and `signal` at top level. Example inputs to `fill(a,b,color.new(color.blue,85))` are handles from `a = plot(high)` and `b = plot(low)`. Give outputs stable keys for tests and revisions. Dynamic colors use a separate packed RGBA value under `<key>$color`.
- Limits include 32 inputs, 16 outputs per program, 8 scripts and 48 script outputs per chart, 10,000 bars, 25,000 weighted operations per bar and 2 million per run. Reduce work or simplify lookbacks on a limit error. Unsupported constructs return `UNSUPPORTED_FEATURE` with the location.

## Timeframes and overlays

```sh
loupist chart timeframe --object LUMA --tf 1D --json
loupist chart indicator --object LUMA --add RSI --json
loupist chart indicator --object LUMA --remove RSI --json
loupist chart draw --object LUMA --kind level --points '[{"timestamp":1792368000000,"value":113.1}]' --text Reference --json
loupist chart zone --object LUMA --points '[{"timestamp":1792368000000,"value":113.1},{"timestamp":1793232000000,"value":114}]' --text Review --json
loupist chart mark --object LUMA --kind earnings --points '[{"timestamp":1792368000000,"value":118.3}]' --text Q3 --event-date 2026-10-19 --published-at 2026-10-20 --json
```

Intervals are 1m, 5m, 15m, 1H, 4H, 1D, 1W and 1M, with Monday weeks and UTC buckets by default (or the chart's IANA `sessionTimezone` when bucketing intraday bars into daily/weekly/monthly candles). Finer intervals require finer data. Load daily history and intraday bars under the same `--object` ID so headline change %, live `1D`/`1W`/`1M` candles and quick timeframe switching stay in sync. The older `indicator` command accepts MA, EMA, BOLL, MACD, RSI, VOL and KDJ. Use IDs if multiple instances match. Check `visibleStudies` for availability. VOL requires volume and KDJ requires complete OHLC. Draw a level, ray, text or two-point trend. Mark buy, sell, earnings or news. Distinguish event and publication dates. Drawings never place orders. Label simulations. `loupist chart clear --object LUMA --json` removes agent overlays only. To remove all drawings explicitly, include `--scope all --expected-layout <revision>`. Read drawing IDs via `chart read-selection`. For one drawing use `chart draw-update --id <id> --patch '{"text":"New label"}'` or `chart draw-delete --id <id>` with `--object` and `--expected-layout`. Locked geometry requires a separate unlock. Use `chart undo` or `chart redo` for your edits.

Use `chart layout --layout <json>` to change pane settings. Pin a range with `chart select --tf <interval> --from <ms> --to <ms> --revision <data-revision>`. Both require the current layout revision. Only use `chart load --replace --expected-cursor <cursor>` for a requested full replacement. It disconnects the feed and signals and clears other series, drawings and the current selection.

## Live feed

A local producer connects to the provider, orders data and handles backfill. Use `loupist-automation` for a continuously running bridge. On a new chart, stream directly for daily buckets or load aligned history first to set another resolution. For an existing feed read `result.feed` with `read-selection` before resuming.

```sh
echo '[{"timestamp":1792416540000,"open":106,"high":108,"low":105,"close":107,"volume":120}]' | loupist chart load --object DEMO --source synthetic --synthetic --tf 1m --previous-close 104 --change-basis prev_close --json
echo '{"type":"tick","atMs":1792416600200,"price":107.2,"size":10,"referenceClose":104,"basis":"prev_close","session":"regular"}' | loupist chart stream --object DEMO --stream-id demo --seq 1 --json
echo '{"type":"bar","bar":{"timestamp":1792416660000,"open":107,"high":109,"low":106,"close":108}}' | loupist chart stream --object DEMO --stream-id demo --seq 2 --json
echo '{"type":"quote","referenceClose":104.5,"basis":"prev_close","session":"post"}' | loupist chart stream --object DEMO --stream-id demo --seq 3 --json
```

Use one JSON line per batch of up to 256 frames and 64 KiB. Start at sequence 1. Wait for each receipt and verify `result.feed.seq` equals the submitted sequence. The CLI increments once per line. Pass `referenceClose` (with optional `basis` and `session`) on `load`, inline on `tick`/`bar`, or via a standalone `quote` frame so Watchlist, Sidebar and Chart Header share the official session or 24-hour change instead of a 1-bar delta. A same-time bar replaces the last image. Never mix ticks and a bar image in one bucket. For a correction use the current data revision and complete replacement values, for example `{"type":"correct","baseRevision":3,"bar":{"timestamp":1792416540000,"close":106}}`.

Send `{"type":"heartbeat"}` every 15 seconds while connected and idle. After 30 seconds without input the feed is stale. Check the quote’s observation time separately. Send `{"type":"reconnect"}` on disconnect. Both consume a sequence. On a gap, the CLI returns one `ok: false` line and exits. Resume at `error.data.expectedSequence` with the same stream ID. After a lost reply read the chart again and resume at `feed.seq + 1`. For candle polling, fetch from the last saved timestamp **inclusive**. That candle was still open at the last poll. On rollover replace it with its final OHLCV before appending the next bar. Page until caught up. Verify the previous candle against the provider after a minute boundary. Use `--recovery` only for missed historical bars. In a separate call send the current open bar or tick without `--recovery`. Repeat ordinary updates without that flag. While `feed.recovering` is true, the chart can change but live quotes and signals are suppressed. Check that each stream leaves recovery and both `feed.seq` and `feed.pricedAt` advance. A feed change requires a fresh load. Use `--tf 1m` to select an existing native resolution for the first frame and reject later writes if the active feed resolution differs.

For a persistent producer, read `loupist skills get loupist-automation`. Flush logs without buffering and checkpoint regularly and on SIGTERM.
