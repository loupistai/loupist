---
name: visualize
description: Create or revise an in-app chart, Mermaid diagram, or image export when requested or useful to the answer.
---

# Visualizations in Loupist

## Output routes

| Need | App route |
| --- | --- |
| Prices, volume, indicators, or drawings | `chart_publish` with `view.kind: "candlestick"`; real OHLC columns, time, symbol, and interval are required. |
| Trends, categories, or numeric relationships | `chart_publish` with `line`, `area`, `bar`, or `scatter`. |
| A compact process or relationship diagram | A fenced Mermaid block in the reply. |
| Recompute assumptions | `run_python` writing the recomputed rows as JSON under `/workspace/outputs/`, `dataset_import` that file, then revise the chart with `chart_publish` `from_dataset`. |
| Unsupported forms or requested exports | `run_python` writing a file under `/workspace/outputs/`. |

App charts do not execute arbitrary HTML, JavaScript, Vega specifications or
custom slider controls. `chart_publish` is the in-app chart. A matplotlib figure
is a file: save it as PNG under `/workspace/outputs/`.
Matplotlib uses the bundled `Gothic A1` font for Korean (Hangul) and Latin
labels (pass `font="Gothic A1"` to `seaborn.set_theme()` or
`rc={"font.sans-serif": ["Gothic A1"]}` to `seaborn.set_style()`, and avoid
`fontstyle="italic"` on Korean text). Bundled
fonts do not cover Chinese, Japanese Kanji, or Hanja labels: use `chart_publish`
for those, or label the figure in Latin script and say so.
Files previews CSV/TSV as tables, and raster
formats and SVG as images; an SVG over 256 KiB and HTML open as source.

## Publish and revise

Several series on a bar chart are drawn side by side and on an area chart overlaid, so each can be read against the axis. Stack them (`stack: true`) only when they are parts of one total at each x, such as the segments of one company's revenue. When you describe a chart in the answer, describe the form you asked for: say bars are side by side or stacked according to that setting.

Follow the `chart_publish` contract for data binding and
revision arguments. Use `chart_query` when exact stored values are needed.
Include the period and units in the chart title or note. Inline rows must be
a small inspected table or an explicit hypothetical.

Label position, entry, stop, or target levels with their source or analytical basis.
For each proposed level, state its observed anchor in the answer as date,
measure, and value, then distinguish the proposed level. Date every anchor
explicitly; "last day" or the chart's overall range does not date that value.

Preserve studies, custom series, and drawings the user did not ask to change.
A successful publish confirms that the chart was stored, not that its inputs
are true.
