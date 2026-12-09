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
with `ask_user` whether to start or change it.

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
