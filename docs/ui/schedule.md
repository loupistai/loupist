# Schedule

Schedule groups active and saved work into Checks, Scheduled research and Learning. An empty Schedule offers two cards at the Bot greeting's reading width. They stack below 900 px. **Add daily schedule** creates an active **Morning overnight summary** task from the host's `morning-summary` preset. It summarizes overnight changes for followed assets at 8:00 AM in the local time zone. Each Loupist gets one task from repeated clicks on the same preset. **Ask Bot** opens the home composer with an editable example about learning semiconductor supply chains and leaves it unsent.

Saved Morning and Evening Briefing tasks appear as Scheduled research. Their host-supplied titles are localized and user-edited titles are shown as saved. Both editions use the same cadence, delivery, editing, pause, resume, Run now and delete controls as other research. Historical results still show their saved World changes, followed assets, Journal checks and full answer.

Bot’s More menu opens Schedule and focuses its location heading. Active and All, task details, run readers, linked evidence and notifications use the same saved task and run IDs. A run's answer uses the Chat card and its own execution scope, so citations, links and workspace files open beside that run's session. Focusing controls below the fold scrolls them into the reader. A conflict card can open World.

Schedule measures the available page width for its split. The task list and reader scroll independently on desktop, and the active selection stays visible in the left-aligned list. Actions sit above the Summary and Delivery cards.

Task details show the model resolved for the next run, its supported reasoning level and its performance mode inside the grouped Delivery card. Inherited settings show the resolved value with a default label. A supported setting whose value is unresolved shows Unknown. Pause, Resume, Run now and Delete call the host directly. A proposed task offers Turn on (and Test now for checks) without Run now, and a completed one-time task must be edited before restarting. The action bar stays on a single row with at most two primary/secondary buttons plus a `⋯` overflow menu (`Edit in Bot`, `View code`, `Go back`, `Delete…`), and the Delivery card header keeps `Change in Bot` (`Ask Bot to change` for learning programs). The list header holds the `Active`/`All` filter tabs with counts and `New schedule` (replacing detached headers or footers), while `← Schedule` is hidden on desktop split view (`>= 824 px`) and shown on narrow screens with `inert` list focus trapping and Escape-to-back. The reader for a failed run shows its reason when known and offers Run now to create a new occurrence. Try again reloads a reader that could not open. A research task shows its prompt inside the Summary card when it adds information beyond the title. Requests from research sessions go to that Loupist's Bot and leave the session open.

The delete confirmation also explains that summaries already delivered to Bot
stay there without a link to the run. A long task name in a session header or
Bot result can shorten with an ellipsis while the date stays visible. The
tooltip carries the full label.

A task with a check shows its one-line `when_met_summary` as "When it is met",
applicable parameters (with target assets as chips, omitting empty `Reads` and
inapplicable fields like `band_percent` on `fact-changes`), recent check
evaluations and its versions in the detail. Standard host errors such as the
check timeout use the interface language in the evaluation history, briefs and
check review. The run's instructions sit behind an accessible chevron disclosure
toggle (Show instructions). `asset_ids` show the assets' names, and an id that is
no longer there reads Removed asset. View code toggles to Hide code. The dry run
lists each day the check would have been met, with that date and the reading it
returned. The Fact changes preset shows its bundled terms in the interface language,
including terms clipped to the host's storage limit.
While an approved check has a pending script update, its overflow menu keeps
Run now and Pause or Resume available for the approved version.
When a proposed check or pending update has not yet passed a dry run,
an inline status banner explains that Test now must run first and shows a
spinner and progress message while testing. Check history and Runs each sit in a
grouped card with calm empty states and EN/KO localization. Turn on, Test now,
View code and Go back call the trigger bridge commands. A trigger proposal notes
the daily limit of three runs in the quiet header metadata.

Task rows in Schedule surface the latest run outcome, quiet result ("Nothing to
report"), hold reason, or latest check evaluation alongside subject chips across
checks, scheduled research, and learning programs. Awaiting-confirmation rows
offer inline one-click Turn on (when confirmable or dry-run approved) or Review
(when an untested check needs a dry run first), and replacement proposals read as
"Proposed update". In Chat, schedule, check, and learning-program proposal cards
share a single raised card surface; proposed checks show "Waiting for your OK"
rather than "Paused", and learning-program proposals keep Open and Ask Bot to
change available while awaiting confirmation.

When a met check's explanation finishes, its Bot card copies the answer's
`evidence_refs` (`finish_trigger_card_in` in `chat/home.rs`, reading the run's
answer by `message_id`), and the card renders the explanation's citations as the
answer does, through the same `TurnProvider`, so each opens where it opens in the
answer. A card stored before this, or one whose explanation did not finish, carries
none and shows the explanation without citations.

The trigger delivery records the reading, occurrence time and explanation
state. A no-explanation occurrence targets its check, and a real explanation
targets its run, including one that failed. For older stored cards the host
identifies the synthetic run ID from the card's own message ID when projecting
the delivery. The host provides reason codes for status text and stores
only the model's summary or explanation in the body, which can be empty.

An alert is a research task whose prompt states the condition and evidence to check. A successful check that finds nothing to report can call `schedule_quiet` to keep its run in history without a Bot post or inbox entry; the task's Runs list marks it with the localized "Nothing to report" label beside its time, with its summary, and never as unread.

Schedule lists each task’s runs, newest first. Bot posts a dated copy of each delivered result. Open on the post leads to the same run reader as Schedule. The Schedule row counts unread results for the selected Loupist. While a run is in progress, including one started with Run now, a spinner takes the count’s place. The row’s tooltip and accessible name give the task title or the number of concurrent runs. In the collapsed sidebar, the spinner appears at 8 px in the icon’s corner. The latest unread count returns when the last run ends. Seeing a Bot delivery or its run reader for one second marks it read. Quiet successful runs never count.

When a Bot post's run failed, the card uses the recorded failure category in that
run's saved reply to explain what happened. It shows a general failure message
when that category is unavailable. The card shows the task's next scheduled time
when there is one and keeps the existing Run now action.

Continue in Chat opens the run’s session. Sending a message there adds it to Research sessions and changes the reader’s action to Open the session. The reader checks that the session still exists before opening it. A continued session that began with a scheduled request has a clock in the sidebar. Its header links to the dated run for a fresh session, or to the task for a continuing session. If the task or the individual run was removed, the header retains its origin as text. A chat started by the user keeps its own header even if a schedule later posts to it. [Run retention](../runtime/scheduled-runs.md#scheduled-chats).

The run reader centers its answer at the chat reading width. The header identifies the author and start time once.

With an active task, Schedule offers **Open at login** above the list if the installed Mac app can register and login is off. Choosing it enables menu-bar residence and confirms the change for this visit. Closing the hint dismisses it across all Loupists and restarts. Once login has been enabled the hint stays dismissed, including after login is turned off again.


## Watches

Watches are scheduled checks with a condition for reporting. Checks use a trigger. Scheduled research includes watches, other custom tasks and legacy briefings. Learning lists programs of kind `learning`. A learning program made from a bundled preset (`program.preset`: Track daily, Theme, Company filings, Economic series, Question, Market) names it in its Bot card's kicker ("Learning program · Market") and as Template in its Schedule detail; an id this build does not know is not shown. A turn-on refused at the Loupist's cap says that cap ("Up to 7 programs can be active."), read from the host's refusal. Empty sections stay hidden. Each heading shows how many rows it contains, under Active and under All. The header "{n} tasks · {time zone}" adds a line when today's background allowance is at least 80 percent used, and says it is waiting for tomorrow's allowance when that allowance is used up. A task held for the allowance, the AI plan limit, or credit says why. Run now sends one ordinary start request. If the host reports a hold, the task shows the reason inline. A check's detail shows its terms, cadence, reporting rule and notification policy. **Notifies** changes delivery directly. **Notify right away** alerts after a result, **Bundle with next alert** groups results for the daily notification at 18:00 local time, and **No desktop alert** keeps the result in the app. Saved `briefing` delivery sends results to Bot. The morning summary waits for its next daily time. A results follow-up starts the morning after the specified results date. Bot may give it `event_date` (a day, `exact` when announced, `estimated` when only expected); the task then carries `event {date, precision}`, older tasks have none, and `results_date`, when also given, must name the same day.

A learning row shows its title, up to three subject chips (then a count; an asset chip opens that asset), its cadence and next run, and the last outcome. It says it is waiting for another learning run when the app-wide learning slot is occupied. A refused manual learning run shows the hold reported by the host. The program detail shows the brief (six lines, then Show all), what it is about, when it runs, its depth, sources, what it keeps, how it reports, where it delivers, its request budget, and the model. Runs are newest first. Run now, Pause or Resume, Delete (after confirmation), and Ask Bot to change act on the program. Ask Bot to change drafts the request in the composer. A learning run says how many requests it used and, when the budget outcome is refused or cancelled, that it stopped at its request limit. It lists what that run's answer learned, by the run's message, as a wrapping chip strip of the page title and its outcome, with a text "+N" control after eight. The run header lines the request count up with Undo this run. The step trail stays the work log. That run does not repeat the memory-receipt summary or a sources-origin "+N" suffix. A briefing that is not a learning run still shows its saved-source receipt. Undo restores the sections that run filed and says how many sections changed since and were kept. Those counts are stored with the undo marker and returned on the run, so opening it again shows the same kept count and not the button. A learning program proposed in chat is a card in the schedule-card family: Turn on confirms it, and Not now declines it for the visit.

Edit opens the program editor (`LearningProgramEditor`): title, What to learn (at most 8 KB, counted as the host counts it), About (up to eight subjects: followed assets, World names, Lens pages or plain names), When (every day, chosen days or every few hours, in the schedule's own time zone; a one-time program keeps its time unless switched), Depth, Sources (every enabled connection or the ones already chosen, and web research), Keeps, Reports and Delivers. Save is the default action and stays off until a field changes; it sends only the changed fields with the revision the editor opened on through `learning_program_update`, which validates them as `learning_program_save` does. A direct edit needs no proposal, and a run in progress keeps what it started with. The patch carries `depth`, `sources` and `keeps` as their own fields. A refusal is `invalid_request` with `{field, reason}`: the editor shows its own line under that field and keeps the host's English `reason` out of the view; a stale revision says "This program changed. Reload". A paused program, or one without an AI account, stays editable and says why it will not run. Escape and Cancel close at once when nothing changed and ask before discarding changes. Undo all runs first asks the host for the counts with a dry `learning_program_undo_all` and states them (runs, sections restored, sections kept because they changed since); confirming undoes every run newest first in one transaction and leaves "Undid {n} runs ({k} sections changed since and were kept)". Sources stay, and a thesis move keeps its own Undo. A Lens section whose newest op a learning run filed, with nothing changed since, carries "Learned {date} · {program}" in the page reader, which opens that run here; a method's Lens learning panel says in one line why method learning waits (`knowledge_learning_state`). The host side is in [Editing, Undo all and learned marks](../knowledge/learning.md#editing-undo-all-and-learned-marks).

## Code


- Scheduled execution and notifications: `src-tauri/src/briefings/`, `src-tauri/src/scheduled_tasks/`, `src/components/briefings/`
- Schedule, Bot cards and chat exports share check-reading and task-title localization in `src/lib/scheduledLabels.ts`.

## Process lifetime

See [Process lifetime](../runtime/scheduled-runs.md#process-lifetime) for resident
operation, shutdown and worker recovery.
