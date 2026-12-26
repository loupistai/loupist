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
