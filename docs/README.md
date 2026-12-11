# Repository guide

`python3 scripts/guide.py <words>` returns at most twelve sections, heading matches first, then section text.
Open one result with `python3 scripts/guide.py 'path#heading'`. For an
implementation term, use `rg -n '<term>' docs apps/loupist/src apps/loupist/src-tauri/src`.

| Work | Start here |
| --- | --- |
| Sidebar, panels, composer, citations, map, schedule | [UI pages](ui/) |
| Tokens, primitives, and layout rules | [Style guide](STYLEGUIDE.md), [UX review](styleguide/ux-review-rubric.md) |
| Tests, platforms, and trust boundaries | [Agent references](agents-md-refs/) |
| Storage, turns, providers, scheduling, untrusted input | [Architecture](architecture.md), [Runtime](runtime/) |
| World storage, release soak, checkpoints and diagnostics | [World storage guide](index.md#world-storage) |
| Sources, World, Lens, Journal, sharing | [Knowledge and Memory](knowledge-model.md), [Knowledge](knowledge/) |
| Datasets, calculations, numbers, charts | [Financial analysis](analysis.md), [Analysis](analysis/) |
| Product agent prompts, tool contracts, Skills, MCP | [Agent](agent/), [Capabilities](capabilities/) |
| Development decisions, tool entry points, session handoff | [Repository guidance](dev/repository-guidance.md) |
| Checks, setup, diagnostics, visual review | [Development map](development.md), [Development](dev/), [native tools](../apps/loupist/e2e/README.md#which-tool), [evals](../apps/loupist/evals/README.md) |
| Distribution, support and product language | [CI and releases](ci-cd.md), [Release qualification](release.md), [installation](../installation.md), [positioning](positioning.md) |
