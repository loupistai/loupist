# Answer anatomy

An assistant turn is derived in one place, `src/chat/turnView.ts`, from the message
alone. `deriveTurnView` returns an exhaustive state (`running`, `awaiting_approval`,
`stopping`, `complete`, `stopped`, `failed`), the segments in the order they happened,
one footer slot (the live line, or the settled row) and one string for the live region. The
card renders what it is given and keeps no status conditionals of its own. It keeps no
open policy either: `TurnProvider` wraps it, and a step's page, a source row or a
citation opens through the one `ChatDestination` path
([opening from chat](evidence-browser.md#opening-from-chat)).

The compact Memory footer counts applied and unsaved items. Expanding it shows individual save outcomes. Expanding Sources shows citation details independently. A citation preview stays inside the transcript when an article is open beside it. Because the step trail, `NumberChip` popovers, `Sources` drawer and `ChatReceipt` carry execution and provenance metadata, default answer prose omits tool logs, provider tags, raw URLs and duplicate source footers. When a turn ends with empty model prose and committed Memory, setup or price tracking work, a host-composed reply writes one concise locale-aware outcome summary. A new follow covers the price save for that same asset, and independent price saves contribute their own outcomes. The summary counts every refused item even when the detail list in `ChatReceipt` reaches its limit. Provisional commit text stays internal.

Research answers use the full conversation column for paragraphs, headings, lists, charts,
cards and the footer. Markdown tables in Bot and research replies fill the column and grow
vertically to show every row. Wide tables scroll horizontally inside their frame.
In Lens pages, scheduled answers, artifact documents and workspace
Markdown previews the same editorial Markdown and ruled tables fill the reader. Up to three
adjacent numbered citations stay attached to up to two trailing graphemes of the word they
follow (including punctuation) using inline non-wrapping clusters, with wrap opportunities
after every third citation and inside narrow table cells.
Closing brackets and adjacent Korean particles stay with the citation, including
when the answer inserts a space before the closing bracket.

Post-answer surfaces use a two-tier layout below the answer body: Tier 1 (`.message-deliverable-shelf`)
holds actionable handoff/schedule receipts, the finished Deep Research report card (matched by
exact `(artifact_id, revision, digest)` while preserving every other artifact document or revision),
confirmed delivered files (across native file tools and Python `writtenPaths`), and secondary outputs.
Tier 2 (`.message-footer-bar`) combines the sources trigger (opening the docked Side Panel `Sources`
tab focused on the answer's source group when open at `> 1060px`, or toggling the inline numbered
source list when closed, in overlay mode `<= 1060px`, or outside Chat), visible-at-rest warnings
(amber figure-check warnings via answer-local `FigureWarnings` and Memory save failure/partial/unsaved
notices), a lazy Memory summary disclosure expanding full `ChatReceipt` / `LearnedCard` / `UsedMemory`,
and Copy / overflow actions (`Print`, `Copy as Markdown`, `Response details`).

For a bundled connection read, the answer’s Sources summary and source chips use the
catalog display name for the recorded provider. A World Bank Indicators read appears
as an external source alongside other connection reads.

System activity uses plain, localized status copy. Compaction appears as reviewing
the earlier conversation, with distinct running, completed and incomplete labels;
it does not expose summarization rules or session bookkeeping.

A turn has three parts with one job each: the **ledger** (what was read), the
**document** (notes, cards, questions and the answer, appended in the order they
happen) and the **live line** (the one present-tense status, always the turn's last
line). Nothing is inserted above what is on screen; the ledger and the live line change
in place. This is a research session's anatomy. In Bot the same turn view draws no ledger
and no notes: the live line is one quiet line beside the Loupist's face without glyph,
"+N" or chips, and the settled row is the figures-checked-and-sources line and Copy
([Home Thread](home-thread.md)). The reveal, commit gate and anchored scroll are
the same on both surfaces.

Segments are prose, one ledger, cards, questions and approvals. A closed commentary
item is a note, keyed by its id: text a tool call followed, drawn at the answer's size;
a short note (one paragraph under 280 characters) steps back to the secondary colour
over 240 ms in place, and gives its place to the next text when it is the turn's last
block and a ledger lists it; a longer note is content and stays primary. The commentary the host
is writing now (`ChatMessage.draft`: the transport records it when the item is first
published, with the answer's length at that moment, and marks it settled when the
authoritative delta names it) is the answer while the phase is writing. The settled
answer keeps the key of the draft it first settled from (`answer_key`, said before the
text arrives), and `sessionRegistry.reconcile` carries that key over when the store
refreshes the idle chat, so the Markdown node survives the hand-off and the refresh and
nothing remounts or moves. Once a settled draft's text has grown the answer, the live
copy is not drawn again; a draft that closed unsettled (a tool call followed, or the
final text came another way) and any older commentary stay notes, wherever a
removal leaves them.

Every step of a turn is one **ledger** (`TurnLedger.tsx`), placed where the first step
happened; later notes do not open a second one. `ask_user` is not counted and has no
row: the question stands for it; an earlier reply's stored plan step is not counted
either and its plan stays in the expanded ledger. The ledger is the reply's step trail;
[The step trail](#the-step-trail) is its design. Memory reads with no step of their own
place the ledger before the live answer, where it stays. A reply stored before the agent's `plan_update` tool was
removed keeps its plan: the expanded trail shows it as a checklist above the groups,
and its `plan_update` calls have no row. No new reply makes a plan. A chart or table
card stands where its publish step started (`chartBlocks`/`gridBlocks` give each block
its `stepId`), so a card made before the answer sits above it, live and after reload. A
card fills as its publish call is delivered: Rust sends the staged content
(`artifact_staged`, a `ChatArtifactView`, never stored) and the card draws it while the
answer is written below, so nothing moves at commit, where only the stored reference
(`artifact`) follows. A revision the reply makes of an artifact it already showed keeps
its id and revision number and arrives as a second `artifact_staged` for that pair: the
stream keeps one part per `id:revision`, so the same card draws the corrected content in
place, and after the commit it reads the stored revision as any card does. A failed or
refused revision leaves the earlier draft on screen, and its step says so in the trail. A stopped or failed reply saved nothing, so its staged cards go. A failed publish
the model then calls again (chart or table, under any title) leaves no card of its own:
the retry's card stands for it and the ledger keeps the failed step. A
card the stopped reply takes away, still preparing or already filled from its staged
content, fades out in place as it was drawn (the same element, never mounted again;
120 ms; hidden at once under reduced motion) and is then removed. The turn holds the
height it had when the card began to leave (`--turn-hold`), so the removal never
shrinks the scroll range under the reader;
an answer that says "the chart below" can be wrong until the prompt says otherwise. A
question or approval is a block where it was asked, and settles into its one line in
the same place; answering a question holds the turn at its height (`--turn-hold`) while
the reply runs, so the shorter line never shrinks the scroll range and the page stays put.
The thread keeps its reading block at the same position when the window or side panel
rewraps the answers, context above the thread changes height, or a reply or its artifacts
finish rendering. The scroll position follows the block's layout, even if the browser
has already reset the scroll position or clamped it to the new range. A thread following
its end keeps the end in view through saving, completion and late content. A React commit
can restore the anchor before paint. Resize and browser scroll notifications share a
deferred layout pass. The status pill reads the result in a separate frame, and animated
following waits for a layout change when the browser clamps the scroll position. Behind the
full-page World or Lens the thread has no box (`display: none`): nothing is measured,
reserved or moved then, a lazy page's Suspense fallback showing it again does not reopen
it, and it shows where the reader left it; a question sent meanwhile goes to the top once
it shows. The card, the status pill and the ledger read the view alone; the pill
derives the cheaper `deriveTurnStatus`.

The footer slot keeps one control's height from the first frame. While the reply runs it
holds the **live line** (`TurnFooter.tsx`): a glyph, the label with a sheen (a 1.4 s
sweep, then a 1 s rest), the target, "+N" other running steps and the clock. The label
is, first match: Stopping; Waiting for you (an amber dot, the only amber in a running
turn); the newest running step in the catalog's localized words, whatever the host
wrote, or for a bundled market-data read, "Reading {what it reads}" in the interface
language ("Reading income statements" / "손익계산서 읽는 중") (its target reads "Still working" after 15 s without host activity); Writing;
between steps, the reply's last action, whichever came last: the latest note's last
sentence (identifiers removed, split by `Intl.Segmenter` in the interface language, one
line cut with an ellipsis, the whole sentence in the text; only what a reader of the
note sees: a link shows its label and a reference definition is dropped, an HTML anchor
shows its text, other tags go, and an autolink or bare URL shows only its host, so a
link's target is never shown or announced) with the phase glyph, or the
last finished batch with its step glyph. A batch is the trailing run of steps that
finished well and called the same tool since the last note or the last step of another
tool, in the step's own words, counted when there are several ("Read a web source ×10" /
"웹 자료 읽음 ×10"); a failed or stopped step names nothing done and is passed over
without ending the run. That line promises an accurate last action and
the clock: it never turns into Still working, and a long model round leaves it as it
is. A note is not said twice: in a reply that shows its notes on the page (a research
session), the reply's own footer reads Thinking, then Still working, under the note
instead of repeating its sentence; places that do not show the note keep the sentence
(the status pill, and Bot's working line, since Bot hides notes while it works). A
finished batch reads the same everywhere. With no note and no finished step: Still
working (15 s without host activity); Starting (no signal from the host yet); Thinking.
Bot's working line takes the same label. A label stays at least 600 ms and a finished step's label holds 800 ms before
Thinking, a note or a batch, so quick steps never strobe and the gap between steps
never flashes Thinking. The slot is the turn's only live region, spoken at
most every 5 s, then the receipt once. When the turn settles the live line fades out and
Sources (n), the receipt line and Copy fade in one after another in the same
place. A stop is one quiet line ("Stopped · kept 6 steps" and Try again, no border); a
failure is the bordered error block with "The steps and the text so far were kept." when
they were. The outline and details triggers fade into the meta row, which already has
their height; next steps and the as-of note render below the footer. The commit itself
waits until the answer's last received word is shown, at most 400 ms after the host's
`completed`, and changes no wrapping and no position of anything already read. On
older answers Copy waits for hover or focus. Sources and a failure stay visible.
Response details shows input and output tokens, including measured compactions.
It also shows the model request count when available. For an API-key account,
the details show an estimated cost or the amount billed when the service reports
it. Scheduled replies use the same answer card in the Schedule reader.
While a turn is active, Edit explains that it will be available when the current
reply finishes. Copy, sources, receipts, figures and Chat details remain available on
finished answers throughout the run. Reply in the conversation to correct an answer
or ask your Loupist to save a principle. The host still reads feedback stored on
older answers.
Copy takes every piece of prose the page shows, in page order: each note that stayed on
the page, then the answer, each as written, so indentation that makes code or a nested
list survives. A short note that gave its place is in the timeline only and is not copied.
The answer's text is decided in one place, `answerText` in `src/chat/turnView.ts`: the
final messages Rust stored as `content`, without a stopped reply's "Response stopped." or a
failed reply's placeholder. The card, Copy, Copy as Markdown and the Chat export (Markdown
and print) read it. Working text between tool calls is a note and never part of it. An answer
stored before 0.1.9 can begin with such text. It has no record of where its tool calls
stood in that text, so it is shown as stored.
Beside Copy, a settled answer's menu offers Print or save as PDF and Copy as Markdown;
an answer still streaming offers neither. Paper is the answer as drawn now
(`printAnswer`): charts as rendered, controls and the Sources fold left out, then its
Sources as a numbered list with each full URL and the AI notice, under the question's
words and the answer's date. Copy as Markdown (`answerMarkdown`) turns figure links and
citations into numbered footnotes with each Source's title and URL, as the Chat export does.

The renderer draws the reply's shell (name, time and "Starting") as soon as the
question is sent, 120 ms after the question rises in, without waiting for the host.

## The step trail

The trail answers, in this order, what an investor asks of a reply: what was read and
from where; what was computed; what was kept in Memory; what did not work and whether
it mattered for the answer; how long it took. It is one disclosure under the reply
(`TurnLedger.tsx`), built from one model (`src/chat/stepTrail.ts`) that the session's
ledger and Bot's sheet both draw (`TrailGroups.tsx`).

**One function names a step.** `describeStep` maps a step to its kind, glyph, verb,
object and quiet detail. A catalog tool takes the catalog's localized words; a bundled
market-data route takes "Read {what it reads}"; a tool neither knows falls back to a
sentence ("Used Acme Research", then "Read data", "Did a step" by its operation), never
to the host's English or a tool name. The live line, the status pill and Bot's working
line take their label from the same function (`actionLabel`). A connection's step is
named by the connection's display name and by what was read. Symbols read as a list:
three, then "+N", with the whole list in the row's title. An identifier the host put in
a target (a snake_case key, a `web:` hash) is never drawn; a connection's operation id,
the only name the host has for the dataset, reads as its words ("domestic index daily
by sector").
`stepTrail.test.ts` fails when a catalog tool has no kind or no label in a locale, when
a connection's tool does not resolve its connection's display name, and when a step
with no label does not fall back to a sentence.

**A summary by kind, with the steps one level down.** The expanded trail is not a
timeline. A research reply interleaves reads, searches and calculations, so grouping
only neighbours still leaves dozens of lines at 100 steps, and the order of steps is
the fifth thing a reader wants, not the first. Steps of one kind collapse into one
line with a count wherever they happened, in a fixed order: market data by source
("Read 9 market data series from Korea Investment"), web sources ("Read 14 web
sources"), Lens pages, saved notes, files, searches, calculations, what was kept in
Memory, what was made (charts, tables, documents, files), preparation, other steps,
what did not work, and the notes written along the way. A group opens to its steps in
the order they happened. A kind with one step is that step's row, with no disclosure.
A group longer than twelve rows shows ten and "Show all N". Steps for which the
host recorded nothing beyond their kind are counted in one line ("12 more steps, with
no detail recorded"), not listed as rows that repeat the group's words. Notes a later text
replaced on the page are read in the last group.

**Runs stay apart.** When the host retried the model request (a `retry` system step),
the steps before and after it are different attempts: each is a disclosure of its own
("Attempt 1 of 2 · 38 steps") holding its groups, the last one open. The collapsed
line counts all attempts and says how many there were.

**One row anatomy** for every kind: glyph (a site's favicon for a web source), verb,
object, quiet detail, state. A web source shows its title once, as the object, and
publisher · date as the detail where the evidence has them; a source read from Memory
says so there ("from Lens · saved 12 Nov"), which is what the removed header chips
tried to say. The object opens where a citation opens (the step's evidence through
`ChatDestination`), else its page. State is No result, Stopped, Skipped, or a duration
when the step took five seconds or more; nothing else carries a duration except the
whole reply and each attempt. A row wraps; nothing is cut with an ellipsis in the
expanded trail. A step with output or a retained result opens it in place, as before.

**A failure explains itself.** A failed step leaves its kind and is listed under
"N did not work" with its cause in plain words (the source could not be reached, it
took too long, it refused a value, it ended with an error, a rule turned it off) and
one consequence the stored steps can prove: "Tried again and it worked" (a later step
of the same tool and target succeeded), "A later step of the same kind worked" (same
kind and source), else "The answer does not use this" (a failed step returns no
result to cite). The host does not say which step replaced a failed one, so the second
line states the fact and claims no more. An empty result is not a failure: its row
stays in its kind and says "No result". A step paused or refused by a safety rule is
listed with the rule's own explanation and no alarm.

**The collapsed line is worth reading.** "31 read · 3 computed · 4 kept · 1 did not
work · 8m 1s": only the parts that are not zero, the same parts while the reply runs
(without the duration; the live line has the clock) and after it settles, so the line
grows in place and nothing changes kind at commit. A reply with none of the first
three says "N steps". A stopped reply ends "· stopped after 12s". The line wraps at
narrow widths and is never cut. It carries no chips: a chip truncated to a site's
first letters told nothing, four of them read the same, and the answer's sources are
already the footer's Sources (n). The trail never opens by itself.

**While the reply runs** the group holding the running step shows the running glyph
and the step's present-tense words; counts grow in place. Groups keep a stable key
(kind and source) and a fixed order, so a group that updates is the same button and
focus stays on it; the anchored thread keeps the reader's place when a group arrives
above. "Jump to latest" stays the thread's pill at the bottom edge above the composer:
it belongs to the thread, not to the trail, and the turn's room below its last line
means a trail row can always be scrolled clear of it.

**Keyboard and screen reader.** The trail is one disclosure with nested disclosures:
each is a button with `aria-expanded` whose text is its name ("Read 9 market data
series from Korea Investment"), so it reads "…, collapsed". Tab reaches every group;
Down, Up, Home and End move between the group buttons of a trail. A group's region is
`hidden` while closed, so its rows are in the document for the native progress dump
and out of the accessibility tree and tab order.

Both themes use the text and border tokens only; the failure group uses the secondary
colour and the alert glyph, never red text. The pseudo-locale and long words wrap
inside the row.

**Chat details, not a second trail.** The header's pulse button opens Chat details
(`ActivitySheet.tsx`), which holds what the trail cannot: the figures Rust checked against
their sources, what the chat learned and added to World, what it is using (connections,
Memory, files) with the way to the chat's materials, and earlier answers. It has no step
list of its own. In a research session the steps are under each answer, so its first tab
("This answer") says so and lists the checks. In Bot, whose thread draws no steps, the
same tab draws this trail (`TrailGroups`, the same model and rows) with the answer's
sources and checks.

What the host does not send, and the trail therefore cannot show: the localized display
name of a dataset read through a connection (a `kis_read` step's `target` holds the
operation id, drawn as its words); the title of a Lens page a step read when the step has no
retained result (`lens_read` has no `target`); the step that replaced a failed one and
whether the answer relied on it (`ChatProgressItem` has no such field); the error's
class for a failed Python run outside its output.

## Reading while it streams

The thread is grouped into turns (`<section class="turn">`, one per question). The
latest turn keeps a viewport of room below its question while it is being read, so on
send the question glides to 16 px under the top of the viewport (a question taller than
40% of it aligns its bottom there) and the reply writes beneath it. The page then moves
by itself only when a block is appended and the reader has not scrolled during the
turn: prose gets the lower 60% of the viewport, a card or question is shown whole with
room for the live line. An anchored reader keeps their place during growth, commit and
when opening the ledger or a disclosure. "Jump to latest", End, or scrolling to the very end
while the reply runs follows the end of the turn (18% of the remaining distance per
frame, at least one whole pixel, since WKWebView drops smaller scroll steps) until any
upward input. A chat opened with a reply in flight puts its latest
question at the top and does not make room; a settled chat opens at its end and stays
there while late content arrives, until the reader scrolls or a control in the thread
takes them elsewhere (an outline heading, a receipt's or table's number to check) or
pins something open in it (a number's popover by click, a citation card held open, a
quote receipt); a citation or prose link opened while a glide is still moving freezes the page there. The page then stays where the reader is. One rule decides all of this
(`followRule.ts`, [scroll](#scroll)). The jump control (`ChatStatusPill`) sits in the
thread's bottom lane, between the thread and the composer, only while the end of the
turn is more than 12 px below the fold and the reader is not following: what is new
below (the live label and clock, where a long label ends in an ellipsis and the clock
always stays whole; Waiting for you; Saving to Memory; Answer ready; Stopped; Couldn't
finish), then Jump to latest. A 32 px fade over the thread's last lines says more is
below. Neither changes the thread's height. Stop is the composer's trailing tile (Esc),
never in the turn or the lane; after a press it dims and ignores presses until the
host confirms.

## Streaming text

Rust streams the answer as a progress commentary item: the whole item once, then
only the text appended since the last patch (`ChatProgressPatch.append_text`), at most
every 32 ms. A commentary id is in `upsert_items` or in `append_text`, never both. When
Pi ends the message with a final answer, the `delta` that carries the authoritative text
names the commentary it replaces (`settles`); the renderer drops its live copy in the
same update, so a stop before the removal patch keeps no draft beside its settled text,
and the removal patch that follows then finds nothing. The durable progress format is
unchanged.

Prose runs through the reveal governor (`usePacedText`), then `stableMarkdown`, then
Streamdown with a word fade. The governor keeps the reader about half a second behind
the provider: each frame its rate eases (250 ms) toward the rate that drains the
backlog in 0.5 s (40 to 900 characters a second, faster once the host has finished) and
it releases whole words (one eojeol in Korean) from a budget, so a short stall is
invisible and a burst is spread out. A segment that mounts with text already received
(a resumed run, another chat) shows it at once; a hidden window, a stop or a failure
shows everything received at once with no fade; a stop request freezes the reveal; a
note a tool call followed shows its text at once so the ledger under it never moves.
A display that delivers no animation frame for 200 ms is treated as idle.
A hitch, or a 30 Hz frame, stays on animation frames. On an idle display
the reveal advances on a short timer and keeps its
frame request while text remains, then releases that request once everything
received is shown, so the next chunk can start the timer again. It returns to
animation frames when one arrives. The opacity fades (words, and headings and
tables that arrive whole) turn off while frames are absent, so streamed text
cannot stay invisible; a half-written table, a diagram frame and the hidden
controls stay while the host is still sending.
Under reduced motion it reveals whole sentences or blocks at most four times a second.
If the provider pauses at sentence-ending punctuation for half a second, the
sentence appears even when no following space arrives.
`stableMarkdown` holds a heading until its line ends and a table whole until a line that
is not a row follows it (a 100 px ruled placeholder stands in meanwhile, so rows never
arrive one by one and columns never re-flow), plus an open link or evidence link, an
open `$$` run and a marker that just opened. A paragraph that is only one evidence link
(to a calculation, a results read or any other result) is prose like any other: it
streams as a citation in its own paragraph, stays in the same prose segment at commit
and after a restart, and opens the evidence the answer cited; no card replaces it, so
the answer is never split around one and the number checks keep the links Rust counted.
A Mermaid fence is a 240 px ruled frame while the reply
streams and until the diagram renderer has loaded; the diagram block keeps at least that
height, and if the renderer fails the code shows. The rendered text therefore only grows;
`streamingMarkdown.test.tsx` replays the live scenario one character at a time to hold
that. Each released word fades in over 220 ms through Streamdown's `animated` option
(opacity only, 20 ms apart, the spans removed when the stream ends;
`src/styles/vendor/streamdown-animate.css`); headings and tables fade in whole, and
that fade is the same one the word fade skips when the display is not painting. There is
no caret. Streamdown's table, code and diagram controls are hidden while the text
streams. Code and math plugins load once into a module-level store, so a second answer
renders highlighted on its first paint and a plugin arriving mid-answer re-renders
blocks in place.

Each update of a streaming reply redraws only that reply. Earlier answers keep their render
because every callback a card receives keeps its identity across app renders, the run flags
reach only the cards that use them, a filled chart or table card compares its block by value
(`sameBlock`), and Bot's setup steps under the thread are memoized.

`scripts/probe-streaming.mjs` plays a live preview scenario (`chat-live-research`,
`-stopped`, `-failed`, `-question`, `-quick`, and the scripted `-phases` and `-long`,
see [replaying a reply](#replaying-a-reply)) on a real clock and records the live
labels, ledger texts, text update gaps and sizes, any block that moves down, every
page scroll, what changes at commit, layout shifts, long tasks and running animations,
with a filmstrip.

## While a reply runs

A research reply runs for minutes. What the reader watches in those minutes is the
product, so the running reply is designed as a sequence, not as a layout that happens
to change. This section is that design and the guide for any change to it. The two
sections above ([reading while it streams](#reading-while-it-streams),
[streaming text](#streaming-text)) hold the mechanics it names.

### Phases

One function, `deriveReplyPhase` in `src/chat/replyPhase.ts`, says which phase a reply
is in. It reads the reply as the stream and the store left it (`ChatMessage`: its
status, live phase, progress items, answer text, draft and pending save) and nothing
else. `deriveTurnView`, the status control, the message list and the card take the
phase from it; no component reads `status`, `phase` or `memorySaving` to decide one of
its own. A reload is not a special case: the stored reply and the progress snapshot
give the same input a live stream gives.

| Phase | It holds while | The reader sees | The reader can |
| --- | --- | --- | --- |
| `waiting` | The reply runs and has no step, note or text yet | The reply's shell and the live line: Starting, then Thinking, with the clock | Stop; type a message for after the reply |
| `working` | A step or note exists and the answer is not being written | The trail's one line counting steps, cards where their steps started, the live line naming the newest step or the last action | Stop, queue, guide; open the trail; open a filled card |
| `writing` | The host writes text and no step runs | The answer arriving word by word; the live line reads Writing | Stop, queue, guide; select and copy what is written |
| `saving` | The answer is stored and its Memory save is running | The whole answer with its sources and Copy; in that row one line: Saving to Memory | Read, copy, open citations; Skip saving; send the next message when the save waits on its own |
| `saving_blocked` | The save waits for another conversation of the same Loupist | The same line, naming the conversation it waits for as a link | Open that conversation; Skip saving |
| `done` | The reply is complete and no save is pending | The settled row and the trail's receipt | Everything a finished answer offers |
| `stopped` | The reader stopped it | What was kept and one quiet line that says so, with Try again | Try again; send a message |
| `failed` | The provider, the host or storage failed | What was kept and the bordered error with its actions | The action the failure names |

Two conditions sit on top of a running phase and do not replace it: **stopping** (Stop
was pressed and the host has not confirmed) and **needs you** (a question or approval
waits). They change the live line at once, without the dwell, because they are the
reader's own business.

`PHASE_MARKS` in the same module lists every transition the machine allows and names
the one mark that tells the reader about it. A mark is one change in one place: the eye can
catch it and is not pulled to it.

| From → to | Mark |
| --- | --- |
| `waiting` → `working` | The trail's line fades in above the live line; the label is replaced in place |
| `waiting` or `working` → `writing` | The first words fade in above the live line; the label becomes Writing |
| `writing` → `working` | A tool call followed the text: the text is a note, the label names the step |
| running → `saving` | The live line gives its slot to the settled row, which holds the saving line |
| `saving` ↔ `saving_blocked` | The saving line's text is replaced in place |
| `saving` or `saving_blocked` → `done` | The receipt fades in where the saving line was |
| running → `done` | The live line fades out and the settled row fades in, in the same slot |
| running → `stopped` | Reveal stops at once; the quiet stopped line takes the slot |
| any but `done` → `failed` | The error block is appended under what was kept |
| `stopped`, `failed` → `waiting` | Try again: the same reply starts over; its shell stays, its content goes |
| `done` → `saving` | A reload finds a save still pending for a stored reply |

A phase can be entered by a stream that is already past its start (a chat opened while
its reply runs, a reload during a save). Nothing animates on entry then: the reply is
drawn in its phase as if it had always been there (`useArrived`).

The stream has no event for three things the machine would otherwise read directly.
Each is derived, and listed here with the host type that would carry it:

- **The first token.** `ChatRunPhase` has no "first output" value; `waiting` ends when
  the first progress item or answer text exists.
- **A commentary item is the final answer.** `ChatProgressItem::Commentary` does not
  say whether a tool call will follow. Text written while `phase` is `writing` is
  treated as the answer; a tool call turns it into a note (`writing` → `working`).
- **The save started writing.** `ChatSaveActivity` reports waiting, not the moment the
  exclusive transaction begins, so `saving` covers both "queued, nothing ahead" and
  "writing".

### How the trail moves

[The step trail](#the-step-trail) says what the trail is. This is how it moves, as
classes in `src/styles/reply-motion.css` and three small components in
`replyMotion.tsx`; the trail's components apply them and carry no motion of their own.

- **A row arrives.** A row has `reply-row`, and `data-enter` only when it mounted
  while the reader watched (`useArrived`): it fades in and rises 8 px over
  `--gg-motion-normal`. A row drawn from the store, or in a turn opened mid-run, just
  appears. Rows that are already there are not drawn again and keep their order.
- **A repeated step becomes a counted group.** The single row gives its place to the
  group's line, which has `reply-fold` and fades in where the row was. It does not
  rise: nothing moved.
- **A group's count changes.** The group's line stays the same button, focused and
  open as it was. Its label is a `ReplyCount`: the new words rise in 6 px. The old
  words go at once, with no leaving copy, so the button never has two names.
- **The collapsed summary updates while collapsed.** The one line is a `ReplyCount`:
  the old words leave upward as the new ones rise in, in one cell, and the trail
  stays closed.
- **A step finishes or fails.** The row keeps its glyph, its place and its height;
  how it ended is said in words in the secondary colour, never by red or by motion.
  A glyph that must change in place uses `ReplySwap`, a cross-fade in one cell.
- The trail never opens or closes by itself, and never scrolls the page.

`ReplyCount` can hold a value for the live line's dwell (600 ms), so a burst of ten
steps reads as one change. The trail's two uses pass `dwell={false}` for now: the
trail's tests read the new words in the same tick. `trailMotion.test.tsx` holds the
four behaviours above on the trail's own components, over a scripted reply.

### Answer text

Text arrives through the reveal governor and `stableMarkdown`
([streaming text](#streaming-text)). The rules it must keep:

- What has been written does not move, re-wrap or change. Text only grows at its end.
- A construct that would re-flow as it grows is held until it is whole: a heading
  until its line ends, a table until a line that is not a row follows it, an open
  link, a formula. A table's place is held by a ruled placeholder of fixed height
  (100 px); a diagram's by a 240 px frame; a chart or table card by its frame from the
  moment its step starts. The held block lands below the last line written, so it
  shifts nothing the reader has read.
- A citation chip stays with the word it follows. It arrives with that word, never
  later, so a line never re-wraps for it.
- There is no caret and no shimmer on the text. The one sign that the reply is alive
  is the live line under it. Each released word fades in (opacity, `--gg-motion-word`);
  a held block fades in whole.
- At commit nothing in the text changes: same node, same wrapping, same position.

### The working-notes line

The live line (`TurnFooter.tsx`) is the reply's one present-tense line. It is always
the last line of the turn, in a slot that has one control's height from the first
frame. One note replaces the last in place: the old label leaves upward 6 px over
`--gg-motion-fast` while the new one rises in over `--gg-motion-normal`; a label stays
at least 600 ms (`--gg-motion-dwell`) and a finished step's label holds 800 ms
(`--gg-motion-hold`), so quick steps never strobe. Its label breathes (opacity only,
one cycle of `--gg-motion-breath`) while the reply works and stands still when it
waits for the reader. When the answer begins the label becomes Writing; the line does
not leave until the reply settles, because during writing it still carries the clock
and Stop's meaning. At the end it fades out over `--gg-motion-fast` and the settled
row fades in where it was.

### Scroll

One rule, `src/chat/followRule.ts`, with its hook `useFollowRule`, decides whether the
page may move by itself. The thread (`conversation.tsx`) asks it and does the
measuring and writing.

- The page follows the stream only while the reader is at its live edge: after
  sending (the question glides to the top once and each appended block may make room
  for itself once), after Jump to latest or End, or after scrolling to the very end.
- Any upward scroll, by any amount and by any input (wheel, touch, key, scrollbar),
  releases the follow at once. So does opening something in the thread.
- A layout change that clamps the scroll position to the bottom keeps following,
  even immediately after a downward wheel gesture.
- Returning to the very end while the reply runs resumes the follow.
- A released reader is never moved: not by growth, not by a tall table or card
  arriving, not by the commit, not by the save's receipt. The block they read stays
  at the same place in the viewport through re-wraps and late content.
- A reply that finishes while the reader is higher up does not move the page. The
  control below says it finished.

**Jump to latest** lives in the thread's bottom lane: a 44 px strip between the
thread and the composer, outside the scroller, so it covers no text, no step and no
card. The control hangs 4 px under the thread's edge and keeps at least 16 px from the
composer. The lane always has its height while the chat has messages, so the control
arriving or leaving changes no layout; the thread gives the lane its bottom padding. The thread
marks itself `data-docked` for that; a `:has()` selector on the lane re-matched on
every update of the reply and doubled the style work of a streaming answer. The control shows only while the end of the turn is below
the fold and the reader is released. It says what is new below, from the phase:
the live label and the clock while the reply works or writes; Waiting for you;
Saving to Memory; Answer ready when the reply finished while the reader was away;
Stopped; Couldn't finish. It fades in and rises 8 px; it fades out.

### The composer

While a reply runs the composer goes through four states. Each arrives and leaves by
cross-fade in place (`.reply-swap`); the composer's height changes only when its own
text wraps.

| State | Shows | Keys |
| --- | --- | --- |
| Running, empty | Stop in the trailing slot, with Guide now disabled if delivery is pending | Esc stops |
| Running, with text | Guide now (filled), Queue next beside it, Stop | Enter guides where available or queues attached context. ⌘Enter (Ctrl+Enter) queues. Shift+Enter starts a new line. Esc stops. |
| Stopping | Stop dimmed, ignoring presses, until the host confirms | — |
| Saving on the stream | Skip saving in Stop's place; Enter queues until the save ends | Enter queues |

The composer shows shortcut cues while a Research Session reply runs. A pending
instruction is a right-aligned user bubble with a dashed outline and a queued
caption. On Pi's delivery confirmation that bubble settles in place. The
host's UTF-8 offset splits the reply around the instruction in both live and
reopened threads. The final segment holds the turn footer and actions for the
canonical answer. A rejected instruction leaves the timeline and returns to
the [composer](chat-composer.md#chat-composer).

### Saving, and the end

When the answer is stored, the live line's slot becomes the settled row at once
(Sources, Copy), exactly as at a plain finish. The saving line (`ReplySaving.tsx`)
is in that row from its first frame, in the place the Memory receipt takes when the
save ends (`ReplySaveSlot`): the Memory glyph, "Saving to Memory…" with the live
label's breath, and Skip saving. When the save waits on another conversation the
line's text is replaced in place and names that conversation as a link; a long name
ends in an ellipsis, so the row keeps one line. When the receipt arrives it fades in
where the line was. A reply that was seen saving keeps that place when the receipt
has nothing to say, so Copy stays where it is. Nothing above the row moves at any of
these changes, and nothing in the row changes position.

### Quality bar

- Motion says what is happening. Nothing moves for decoration, nothing loops except
  the live line's breath and the one saving glyph, and nothing moves twice for one
  event.
- Durations and easings are the reply's tokens in `src/styles/tokens.css`, mirrored
  for scripts in `src/chat/motion.ts` (a test holds the two equal). No component
  carries a number of its own.

  | Token | Value | Use |
  | --- | --- | --- |
  | `--gg-motion-fast` | 120 ms | A line or control leaving |
  | `--gg-motion-normal` | 180 ms | A line, row or control arriving |
  | `--gg-motion-word` | 220 ms | A released word or held block fading in |
  | `--gg-motion-settle` | 240 ms | A glide of the page; a card filling |
  | `--gg-motion-stagger` | 30 ms | Between the settled row's controls |
  | `--gg-motion-tick-delay` | 60 ms | The new line waits for the old one to start leaving |
  | `--gg-motion-dwell` | 600 ms | The least time a live label stays |
  | `--gg-motion-hold` | 800 ms | A finished step's label before Thinking |
  | `--gg-motion-breath` | 2400 ms | One breath of the live label |
  | `--gg-ease-out`, `--gg-ease-in` | | Arriving; leaving |

- Only `opacity` and `transform` animate in a running reply. No colour, height,
  margin, background position or box shadow is animated or transitioned. The global
  control transition in `tokens.css` fades a control's colour; inside the save slot,
  where the receipt's links change colour as it fills in, it is limited to opacity
  and transform. Recorded on `chat-live-phases`: every animation inside the reply is
  one of the reply's own keyframes or Streamdown's word fade. The composer's colour
  transitions (its edge on focus, Stop turning into Send) are control feedback
  outside the reply and belong to the composer.
- `prefers-reduced-motion` has its own design, not an absence of one: words arrive as
  whole sentences or blocks at most four times a second; every arrival is an
  appearance without movement; a replaced line is swapped; the live label stands
  still in the primary colour and the clock alone shows the reply is alive; the page
  follows in whole steps instead of gliding; the jump control appears without rising.
- A 100-step trail and a 20,000-character answer stay smooth. Where the work is
  bounded:
  - The host batches progress to one patch per 32 ms, and the store hands the
    renderer a new reply at most every 32 ms (`useLoupistChat`).
  - The reveal governor releases text once per animation frame.
  - The follow writes the scroll position at most once per frame and reads layout in
    a separate frame.
  - Each update re-renders only the running reply; earlier answers do not render.
  - The collapsed trail renders one line and at most five chips, whatever its
    length. A row of the expanded trail that carries `reply-row` is skipped by
    `content-visibility: auto` while it is outside the viewport. Nothing is
    virtualized: a turn's blocks stay in the document so find, select and print work.

  `replyStream.perf.test.tsx` plays a scripted stream of 100 steps and a
  20,000-character answer, four times faster than it would arrive, through the real
  transport and card, and holds the ceiling: at most 95 commits of the running reply
  in any second (one per frame for the reveal, one per store update; 88 measured) and
  none of the earlier answer. `followRule.test.tsx` holds one scroll write per frame.
  The same stream in the design preview (`chat-live-long`, Chrome, 1280×820, eight
  times faster than it would arrive) ran with no block moving down and no task over
  50 ms from load to the commit; the commit, which draws the whole answer once
  without its word fades, took one task of about 130 ms. Under reduced motion
  `chat-live-phases` ran with no animation at all. WKWebView is not measured here.

### Replaying a reply

`src/preview/replyScript.ts` builds a reply as timed stream events: a note, the
steps, an answer with a table and its citations, a save that waits on another
conversation, the end, or a stop or failure at any moment. The phase machine's and
the card's tests replay it, and the design preview plays it on a real clock:

```sh
node apps/loupist/scripts/probe-streaming.mjs --scenario chat-live-phases --theme dark --frames 500
node apps/loupist/scripts/probe-streaming.mjs --scenario chat-live-phases --reduced-motion --scroll-test
node apps/loupist/scripts/probe-streaming.mjs --scenario chat-live-long
```

`chat-live-phases` is thirty steps, a table and six citations in about 37 s;
`chat-live-long` is 100 steps and 20,000 characters at eight times the pace, so the
probe's 45 s reach its commit. The probe writes a filmstrip and
`summary.json` (labels, blocks that moved, scrolls, layout shifts, long tasks, what
animated) under `apps/loupist/output/design/probe/`. In `npm run dev`, the same
scenarios open at `preview.html?scenario=chat-live-phases&theme=dark`, with
`&steps=`, `&chars=` and `&speed=` to change the script.

### What the code did before this design

Read in the code at `72f1033`, before 0.1.9, and the reason for each decision above:

- **Phases.** `deriveState` in `turnView.ts` returned six states; "waiting for the
  first token", "working" and "writing" were one `running` state told apart only by
  the live line's label, and a save waiting on another conversation was a flag inside
  the card. `ChatStatusPill`, `ChatMessageCard`, `ChatConversation` and `TurnFooter`
  each read `status` and `memorySaving` again to decide what to draw.
- **The trail.** One button whose count changed without motion; chips rose in; the
  expanded timeline's rows rose in; a repeated step was counted only on the live
  line, not in the list. The trail has since been rebuilt as a summary by kind
  ([the step trail](#the-step-trail)).
- **Answer text.** Already append-only: the governor, the held constructs and their
  placeholders, the word fade, no caret. One thing animated outside opacity and
  transform: a short note stepped back to the secondary colour by a 240 ms colour
  transition.
- **The live line.** In its slot, replaced in place with a dwell. Its sheen animated
  `background-position`; its timings were numbers in `TurnFooter.tsx` and
  `turnMotion.tsx` beside the CSS tokens.
- **Scroll.** The rule was right and spread over three refs (`mode`, `touched`,
  `following`) and eight callbacks of `conversation.tsx`. The pill lay over the bottom
  of the thread, 12 px above the composer, on top of whatever was there: a step list,
  a table's last rows. It said the live label or nothing; a reply that finished while
  the reader was above said only "Jump to latest".
- **Saving.** The saving line took the live line's row and pushed the settled row to a
  second row under it; at the receipt the first row went and the settled row jumped
  up by one line. Its glyph was a spinner, a second kind of loop beside the sheen.
- **Reduced motion.** Durations were set to zero globally; the sheen and tick had
  designed variants, the rest only stopped.
- **Cost.** Probed on `chat-live-research` (1280×820, Chrome): no block moved down, the
  commit changed no wrapping, and three long tasks over 50 ms. Nothing stated a
  ceiling or held one in a test.

# Answer failures

Provider failures are typed in Rust. No provider text reaches the renderer. Account and plan limits are not retried as ordinary rate limits.

Provider failures are classified in Rust (`pi/provider_failure.rs`; at most 8,192
characters inspected, then dropped) into typed kinds: `plan_limit`,
`plan_not_eligible`, `out_of_credit`, `model_gone`,
`needs_reconnect`, `rate_limited`, `offline`, `provider_unavailable` and
`context_too_long`. Exact plan and account codes match before the generic 429 and
403 patterns, so a plan limit never enters the busy retry and an ineligible plan
never reads as a sign-in problem. A stored kind this build does not know reads as
`other`. No provider text reaches the renderer. A busy key or local account counts down
and retries by itself twice, then says "try again later". The wait is the provider's own
hint when it sent one (`retry-after-ms`, then `Retry-After`, then the latest OpenAI
`x-ratelimit-reset-*` or Anthropic `anthropic-ratelimit-*-reset`, then an error-body
hint such as Gemini's `retryDelay` or "try again in 6.5s"), read in
`pi/provider_failure.rs` from the headers the Pi extension forwards for 429 and 503
responses, bounded to 1–120 s and stored as the answer's `retry_after_seconds`;
otherwise 20 s, then 40 s. A plan limit
is never retried automatically; it offers Manage usage, Try again and Use another
account. An ineligible plan offers an API key, needs reconnect offers Reconnect, and a context that is too long has no
retry. The account kinds also set the [provider status](../runtime/providers.md#shared-providers-and-world-processing).
A `model_gone` failure (404 `model_not_found`) prunes the model. Queued Bot
inputs and host-started research sessions keep their pinned settings and report
the failure. Other turns that have produced no text, tool call or accepted steer
ask once more using the current default on a fresh cold Pi
(`commands/chat_runtime/model_gone.rs`). The answer stores `replaced_model`
and names the model that answered instead. While offline a banner
shows and sent messages wait in the ordinary queue, sending on reconnect. Try again
queues the original question from the latest stopped or failed exchange, with its
attachments and as-of date. Admission verifies both saved message IDs and commits
the new question and the removal of that pair together. The old exchange stays in
the Chat if the app closes while the retry is queued or if admission is refused.
When online, the completed message's `offline_reads` flag shows a banner
explaining that some data could not be fetched because a source or the network
could not be reached.

## Learned line

Under every finished answer one line says what it learned, in this order:
"Read your principle · Learned n things · n names added to World · n relationships · n ideas · Used n pages". Sources are
not repeated here: the footer's Sources (n) toggle opens the numbered list. Only the parts that are not zero appear. Learned counts the sections the answer added,
replaced or retired, read by message id from `memory_learned`; ideas counts filed pages
that are ideas. The principles the host delivered lead the line; Used n pages counts every
other Lens page it delivered (methods, topics, ideas and a perspective), so no
page is counted twice, and each segment opens its own scoped list one panel at a time. A private chat, where saving is
off, shows no Learned part and does not ask Rust for one, and a running or failed answer
shows no line.

A reply with a durable ticket says **Answer saved. Memory save pending.**
**Save again** queues that reply and **Discard** keeps the answer and cancels
its Memory save. The controls sit inline with the receipt and the composer
remains available. A reset replaces the actions with **Memory was reset after
this answer.** A settled receipt lists what was saved and the items left out.
When the host provides item outcomes, the expanded receipt distinguishes
work already known, a target that changed, and an item whose dependency
was left out. Older receipts retain their original summary.
The row has no decorative left edge in either theme.

When Memory saving is skipped, the receipt gives the reason and the retained
answer stays as written. If an asset page changed during the reply and its new
assessment could not be saved, the receipt names the asset and explains the conflict.
A save that failed names its cause when recorded: an item Loupist
refused (`invalid`), a store busy past the save budget (`store_busy`), data it
could not write (`storage`) or a conversation or Memory that changed meanwhile
(`conflict`), and its last line says what to do next. For a failure with no recorded
cause or a save interrupted when Loupist closed, the notice says the answer was kept
and tells the user to ask their Loupist to save the items again. If the host recorded staged
items it discarded, the next line says that whatever the answer claims it saved
or filed was not kept. A save that kept part of its turn after refusing one item
([commit failures](../knowledge/growth.md#when-the-commit-fails)) reads "Partly
saved to Memory": its kept changes show as saved, each left-out item is listed
under Not kept, and the last line says what to do. The receipt lists
their kinds and titles under Not kept. Bot's scheduled and hand-off posts and the Schedule
run reader show the same notice.

Choosing Learned or ideas opens the card under the answer: each filed page, with every
added, replaced or retired section. Fix opens the Bot composer with the page pinned
and "Correct this:" ahead of the cursor (the Lens pin path; it never sends). Forget
retires that section through `memory_section_forget` and the row offers Undo. Nothing waits
for approval. Used principles and pages open a compact list spaced below the receipt.
Each item fits on one row and opens beside chat in the Side Panel. Not this time,
Edit, and Archive (with Undo) live in a trailing overflow menu.
