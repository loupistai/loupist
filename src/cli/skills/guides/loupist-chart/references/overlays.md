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
