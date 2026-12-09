---
name: deep-research
description: Research one question in depth from a plan the user approves, keeping a checkpoint file, looking for counterevidence and ending in a cited report. Use when the user picks this Skill or asks for deep research; skip a question a few reads can answer.
---

# Deep research

This is for a question whose answer rests on many sources and takes a long
reply. Such work has to survive a stop and stand up to the strongest case
against it, so it runs from a written plan.

## Plan first

Before any web read, work out which unknowns could change the answer and plan
around them: the questions to settle, the sources that would settle each
(what this Loupist already holds, then primary sources), the outline of the
report, and what the work leaves out. Write the plan to
`outputs/<slug>/plan.md`, with a short slug for the question, and ask once
with `ask_user` whether to start or change it. Start the file with YAML
frontmatter. Keep the fields current as the investigation progresses.

```yaml
---
schema: loupist-research-plan/1
status: in_progress
markets: ["KRX"]
question: "How did the issuer’s operating margin change?"
subjects: ["issuer name, ticker and exchange"]
as_of: null
open_questions: ["Which changes persist beyond this quarter?"]
---

- [ ] Compare the latest period with the same period last year.
```

Use the actual question, markets, subjects, cutoff (if any) and open questions.
Mark finished steps with `[x]` and set the plan status to `done` at completion. Keep dated findings,
source links and coverage gaps in the Markdown body.

## The plan is the checkpoint

File changes survive a stopped reply; nothing else in progress does. After each
step, record in `plan.md` its status and what it found, with the title, URL
and date of each source. When a plan for the question already exists, resume
from it: skip the finished steps, and read again whatever the report will
cite, because a citation can only point at a read made in this reply.

## Time limit

The reply runs within a time limit the user chose, and the host stops it five
minutes after that limit. Size the plan to the limit, with the report's time
in it: a plan that cannot finish ends as notes without a report. The host says
once when the limit is reached. From that note on, open no new question:
record in `plan.md` where each step stands and what it found, then publish
the report with what is established and say in it what is not. A run the user
continues starts from the plan file: read `deep_research_continue.active_plan_path`
when the host supplies it. Its finished steps stand, and the work goes on
from the first step that is not finished.

## Choose sources for this market

Match the listing, legal issuer, fiscal period, reporting currency and units.
Search with the issuer's local name and filing terminology as well as its English
name and IR terminology. For 000660.KS, for example, look for SK하이닉스 분기보고서
and SK hynix quarterly results. Use DART for Korean filings and KIS for Korean
market prices when connected. Cross-check the issuer's Korean and English IR
releases. For the basis and units, consult the bundled Filings Skill's
`references/korea-statements.md` (the same reference name in ACP).
For other markets use the local exchange, regulator and issuer IR.

For US filings use EDGAR when available. If SEC contact is missing, continue
immediately with issuer IR or a listed OpenBB provider that covers the period.
If neither connector is available, use web_search to locate the dated primary
release or annual report. Record any remaining difference in coverage.

Attribute a personal blog's interpretation to its author and date. Follow an
advertised RSS/Atom alternate on a JavaScript shell to discover the original
post. Stop at access blocks. When a post conflicts with a filing, check the
period, accounting basis and units in the filing and describe the discrepancy.
For a long PDF, consult its TOC and page count, then request the relevant
1-based page_start/page_end range and follow issued offsets within it.

## Evidence

For each conclusion taking shape, look for the strongest evidence against it
and for what would have to be true for it to be wrong, and report what that
search found. Keep the Sources the report rests on and file what it
established, as in any research.

## Deliver

Publish the main report before any Markdown appendices. Publish the report with `artifact_publish`: the conclusion first, then the
evidence for and against it, what remains open, and inline figure and claim
citations linking each material finding in the report to this reply's
evidence. Keep the accompanying chat summary concise—lead with the conclusion
and key linked figures in a few sentences and point to the report without
narrating plan steps or tool runs. If the work stops short of the plan, state
briefly what remains open.
