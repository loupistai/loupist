# Tool catalog

Static tool names, routes and evidence rules live in the catalog and `SYSTEM.md`. Per-turn Memory and asset tools are in [Turn tools](turn-tools.md).

## Tool contracts and turn preparation

`agent/tool-catalog.json` owns static names, broker routes, Memory permission
classes, component membership, schemas and descriptions.

| Contract | Keep in step |
| --- | --- |
| Catalog progress wording | `progress` is Chat presentation, not model input. The English `toolProgress` string equals the catalog wording. |
| Both Chat locales | A tool that gains progress labels needs `toolProgress` in `en/chat.json` and `ko/chat.json`. |
| `world_changes` | The same Memory-read row as `world_read`. `toolProgress.world_changes` repeats the `world_read` strings in both locales. |
| Plugin labels | Host-composed labels (`Opened {connection}`, `Reading {host}`) stay as sent. A bundled plugin display name is sent as composed text and has no locale key. |

Each tool step in `ChatProgress` carries the host's `toolName`; the renderer recognizes steps by it (a `chart_publish` step reserves a chart card, a `grid_publish` step a table card). Rust derives the permitted surface;
service handlers independently validate arguments, ownership and evidence.
Bot Home has three core waiting-item tools. `attention_list` returns the owner's
open proposals, checks, handoffs, offers, questions and watch alerts without
saved readings or failure diagnostics. A count in the turn envelope points Bot
to the list. `attention_resolve` and `attention_dismiss` require a clean direct
user turn in that Home conversation. Approval requires a prior-turn item, the
current task revision and, for a check, the reviewed script version and hash.
Activating a briefing or learning replacement requires both Memory grants,
including when the replacement is stored as a custom proposal.
After a card click or newer revision wins, the tool directs Bot to relist the
items. `schedule_update` can narrow a learning proposal in place. The original
proposal remains subject to confirmation.
Host-handled `as_of` treats null as absent and rejects other non-string values;
non-null optional `world_read` revision, span and center-node IDs must be bounded
strings.
The runtime profile advertises a native finance tool only when its vendor's exact
capability is enabled; `defillama_read` requires `defillama.tvl`.
Each execution checks the Chat's live database binding without loading its
transcript. Dataset file/query work and Lens search run on blocking workers;
captured results reuse their measured byte size through reservation and delivery.
Native finance and bundled MCP reads share one dataset-retention writer, keeping
their existing provenance metadata and reuse rules.
An active tool with a stale source, wrong Chat or artifact kind, or missing host
context names the field and a repair, rather than suggesting a capability load.
Missing provider setup names that provider. Web refusals distinguish URL policy
from a scanned document with no text layer.
Before dispatch, the broker scans argument string values and object keys once
within its existing frame limit. It refuses C0 controls other than tab, LF and CR,
and DEL, naming the first field path without echoing its text. A bad object key
names its enclosing object (`$` for the root), so the key itself is not echoed.
The repair asks for plain UTF-8 text; Unicode letters, emoji and combining marks
stay valid. Python code has no exception; escaped characters in source remain
ordinary source text. This applies to model arguments, not fetched tool results
or already saved artifacts. Native file calls forward their complete `input`
through authorization for this same check; only the resolved `path` controls
file authority. Thus write/edit text and search patterns receive the check too.
Internal storage failures and free-form finance diagnostics return host-owned
repair messages rather than raw errors, URLs or private paths. Native finance
results refuse an echoed API key before capture or retention; bundled MCP also
refuses credentials, app-data paths and private scratch paths in results and tool
inventories. Ambiguous DART resolution errors list only validated corporate codes,
with names available through the lookup result. Schedule receipts
report that a run failed without copying its stored diagnostic. Third-party result
warnings, exported dataset column names and saved results quotes retain the
third-party-text boundary; receipt IDs and citation URLs remain host fields.
Warning receipts keep the producer's existing trust class, including trusted
workspace and reviewed numeric results. Artifact-list and conversation-search
titles inherit the saved reply's third-party-text marker, as their bodies do.
Journal saves and reviews share one per-turn reservation, released for an
undelivered call. Acknowledged web pages preserve all issued pagination offsets
even when deliveries finish out of order.
`schedule_set_status` accepts active or paused; only a conflicting task mutation
suggests rereading its saved revision.
What Rust decides per broker method is one row of
`apps/loupist/src-tauri/src/broker/tool_class.rs`: `ToolMethod::safety` (whether
the custom-connection and third-party-text tiers pause it, whether its result is
third-party text, its Don't-save and credential checks, unattended access, shared-pack
delimiting) and `ToolMethod::producer` (run-result runtime, provenance, saved-Source
author, dataset retention and `max_age`). Neither match has a wildcard, so a new
method does not compile until both rows are chosen, and `tool_class/tests.rs` pins
the reviewed classification and checks the columns against the catalog. The Pi
extension registers schemas/routes. Anchor every schema `pattern` at both ends: xAI
constrains Grok's arguments to a pattern as a whole-value match, so the open-ended
`^#evidence-` once let it emit only `#evidence-` and every cited calculation was refused.
A citation field's pattern is the exact host form, `^#evidence-ev_[0-9a-f]{32}$`. MCP tools are discovered dynamically; bundled
OpenBB cards (descriptions and per-run pruned schemas,
[Data services](../capabilities/data-services.md#agent-facing-data-services)) are host-generated in
`apps/loupist/src-tauri/src/commands/tool_executor/mcp_host/openbb.rs`,
not taken from upstream docstrings, so edit them there. The capability index
(`formatRuntimeIndex` in `agent/loupist-extension.mjs`) names each enabled
connection and on-demand tool pack with a purpose cut at a sentence or word, appends
the activation sentence only to the component Rust marks `bundled`, and replaces
the list of off connections with one sentence that gives each display name with
the first sentence of its purpose (at most 24) and, when `connection_setup` is in
the turn, points at it. Names are listed because a paid run showed the model naming
the wrong connection, or none, when it had only generic examples. Purposes were
added after the rc1 run: from the names alone the model could not tell that Korea
Investment serves quotes, and sent the user to a brokerage app (T-012).

Native `read`, `write`, `edit`, `ls`, `find`, and `grep` keep Pi's tool descriptions. [SYSTEM.md](../../apps/loupist/agent/SYSTEM.md) states the permission rule once, under "Authority and local work". File tools are restricted to admitted workspace, scratch and attachment paths. Private app data, credentials and git metadata are refused. `run_python` is the code execution tool and stays allowed after third-party text. [Native tool permissions](../runtime/permissions.md) owns the complete boundary. `registerWorkspaceTools` in `agent/workspace-tools.mjs` does not append that sentence to each tool. It still calls the Rust `authorize` hook before every execution, wraps untrusted text with the host boundary, and passes the workspace as the tool cwd while Pi's runtime directory stays private. The two-case form for an investment view is in that same file under "Investment judgment" and in the [Journal Skill](../../apps/loupist/agent/skills/journal/SKILL.md): two compact points, for and against, each a dated observation, then its next check (metric and timing), then what would strengthen or weaken it. The system's dated, linked per-principle checklist still applies. A proposed chart level's observed anchor is date, measure, and value; the [Visualize Skill](../../apps/loupist/agent/skills/visualize/SKILL.md) says "last day" or the chart's overall range does not date that value.

For analysis over retained rows, `run_python` can fetch admitted data through
`loupist` inside the worker and return only the computation. `script_save`
creates a version, `script_list` finds it, and `script_read` opens it.
[Saved Python scripts](../capabilities/scripts.md) owns that contract.

`web_search` follows the [routing setting](../capabilities/data-services.md#agent-facing-data-services)
in Rust. Model-native search runs as a Pi support command through
`agent/loupist-native-search.mjs` and the adapters in `agent/native-search/`:
`openai` (a ChatGPT sign-in or an OpenAI key) and the debug-only `openai-codex`
client share the Responses hosted-search request in `codex.mjs`; `anthropic.mjs`
and `xai.mjs` have their own. Rust offers a provider's search only when the
[provider manifest](../runtime/providers.md#provider-manifest) gives it
`native_search`, and a test keeps that list and the adapters the same. Every
adapter needs a resolvable credential before any request.

`calculate` (`calculations` pack) is the host arithmetic tool. Its contract is in
[Calculation](../analysis/calculation.md#calculation). For sourced figures,
`SYSTEM.md` uses `calculate` when it has the operation, otherwise `run_python`
once. `sum` supports addition; plain subtraction and multiplication use Python.
One-step arithmetic on numbers the user typed needs neither tool.

A `dcf_grid` or `reverse_dcf` result is a [sensitivity range](../analysis/calculation.md#sensitivity-ranges)
the answer explains and cites; a link to it is a citation, also when it stands alone in a
paragraph. The
`calculate` description owns what a `reverse_dcf` range is read against: the `cagr` of the
same measure as `cash_flow` over the last five fiscal years of growth, passed as
`reference_growth_pct` (cited in `input_sources`, its period in
`labels.reference_growth_pct`). It is stated there because a scheduled or delegated run
loads no Skill: in the wave 11 run GPT-6.2 Sol compared a scheduled range with a shorter
history or none. For what a price implies, the valuation Skill gives `reverse_dcf` the
dated price and shares with their sources and that reference, and compares the implied
range with it; it never presents one cell as the answer or as a target price.
`dividend-income` does the same with the dividend `cagr` as reference.
The bundled catalog in `agent_harness.rs` lists the four retail Skills
([list](../capabilities/skills.md#skills-management)) first among the optional
workflows, so the Skills group under `/` shows them right after the fixed procedures,
each with its `skillBlurb` line from the Chat locale files.

`SYSTEM.md` ("Evidence and citations") has the agent write each material number as a
link whose text is only the number with its unit or currency and whose target is the
exact `citation_url` it came from: a data result or passage for a figure read from a
source, a `calculate` result for a derived figure, with each sourced input named in
`input_sources`. Figures derived from sources use a tool; the first mention in a paragraph
and every material table cell are linked; years, dates, counts and the user's own
assumptions stay plain. Rust [checks those links](../analysis/number-checks.md#number-checks) when the
reply commits, and the [evaluation](../../apps/loupist/evals/README.md#agent-evals)
assertion `numbers_linked` measures them.
A market data read that returned no rows (an empty `results`, or OpenBB's empty
reply) reaches the model as it came but gets no `citation_url` and is not one of the
answer's Sources; a failed read never is (`mcp_call` in
`tool_executor/mcp_host.rs`).

For a local original, native `read` returns the file text; `workspace_capture`
returns the host's `citation_url` alongside that text, outside any third-party
delimiter. `source_save` stages that captured result and does not create another
citation. The [citation scenarios](../../apps/loupist/evals/agent/suites/citations-v1.json)
exercise both Chat attachments and workspace files through the headless runner;
their scripted counterparts check delivery, Source retention and the linked
answer's number check. A native journey must count both numbered citations and
checked number links as inline evidence, independently of the Source footer.

## Code

- Prompt / tools: `agent/SYSTEM.md`, `agent/tool-catalog.json`, `src-tauri/src/broker.rs`

A named or attached original used for answer facts is captured and retained with
`source_save` when saving is on, even after a native read; calculation-only inputs,
scripts, scratch output and files the user says not to keep are excluded. One-step
arithmetic on user-typed numbers needs no tool; sourced figures use `calculate`
when supported, otherwise `run_python` once. Before citing a web passage, check
that it names the sentence’s entity and period, as well as its number.
