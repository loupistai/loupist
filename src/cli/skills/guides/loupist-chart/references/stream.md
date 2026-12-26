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
