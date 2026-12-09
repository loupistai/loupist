# Home Thread

When a check is met, Rust posts a card at once with the reading, its as-of date and "from your check". The agent run fills that same card using its typed trigger delivery state (`running`, `succeeded`, `failed`, `no_explanation`) and localized `reason_code`; when no explanation run was created (`has_explanation_run: false`), Open navigates to the check in Schedule instead of a missing run. A streamed proposal receipt can appear while Bot is still writing. Its controls become available when the host commits the proposal. The greeting appears only on an empty Bot conversation. Sending from the bottom of Bot follows the new turn cleanly without false Jump-to-latest indicators.
An accepted edit in Bot also scrolls to the bottom and follows the new reply.

The persistent home Thread appears as Bot (봇). Each Loupist has one Bot. Research sessions have separate titles and drafts. The app restores the selected conversation and its unsent draft on restart, including attached files, the exact inline references, the selected work, Skills and the as-of date. Scheduled results, crossed lines and the morning message are host posts, not model calls.

On launch the app reads the Loupist list, then checks for live Chat runs for
those Loupists. It restores the remembered conversation after run discovery
and once the save listener is attached. A run that finishes during restoration
can therefore appear through its live status or its saved reply.

Each Loupist has one persisted home Thread (`home-{loupist}`), created on workspace load
with the Loupist's Chat defaults; rename and delete refuse it. Opening a Loupist lands
there unless a saved chat or an unsent new chat was open. When a scheduled run
finishes (succeeded, failed, or cut short by a crash that recovery found; not a
quiet run, a Stop or a quit) after the Thread exists, Rust posts one host message
into the Thread with the run's prose preview and a `delivery` record (run, task,
cadence, status, run chat), built from the run and task.
Host-card deduplication includes hidden edit versions: editing a tail never reposts
a previously delivered card. A hidden research card stays in its version until that
version is selected again. Link delivery marks commit in the
same SQLite transaction as their Thread messages.
Posting takes the chat-mutation lock; while a reply runs in the Thread, delivery
waits for the next completion or workspace load. A reply whose answer is stored and
whose save waits on its own no longer holds the Thread, so posts follow it at once
([saves that wait on their own](../runtime/chat-turns.md#saves-that-wait-on-their-own)). The post names Schedule, the task and the run’s finish date and time. Open shows the exact run in Schedule. A failed run says "This run couldn't finish." A post whose task or run has been removed keeps its preview and explains that the record was removed when opened. A delivery visible for one second is marked read when the host saves the change. A failed write retries while the card remains visible. Opening the run reader also marks it read, including on a webview that cannot report card visibility.
Bot’s task cards share the current Schedule list by task ID. A changed tool receipt refreshes that list for every card, including when a deletion replaces a read at the same task revision. Active tasks show their next run. A deleted task card shows its title and a muted Deleted label. Cards omit status while the list loads. Task cards, delivery posts and Needs attention preserve saved task titles, with localized labels for the original legacy briefing names.

A [price lookup](../knowledge/asset-pages.md#host-reads-and-refresh) that cannot
start or leaves an asset without a ready read uses the same delivery pass.
Its pending reply is stored in the Loupist's database until the transaction that
appends the Bot message. If invalid or unavailable configuration blocks the
first Bot message, the host creates the Thread with Memory off.
A crossed asset-page line posts one host message per move through the same path
once the committing reply finishes (a busy Thread gets it on the next completion or
workspace load). Its `alert` record (`HomeAlert`) holds the asset, move, name,
symbol and market, the user's claim, the observed value with its unit, when the line
was set, the fact date and the first source. Undone crossings are never announced. It
reads "{name} crossed the line you set on {date}: … Thesis marked Broken." with
Review thesis and Undo (by move id, while it is the latest move); there is no OS
notification.
A research hand-off (`src-tauri/src/chat/handoff.rs`) starts from a Bot reply
that names each research session and tells the user its result will arrive here.
Below that reply, one row per session opens it by ID in the order Bot requested it.
For multiple sessions the group shows how many have ended. Groups of four or more start collapsed. Once two have
finished successfully, Compare results adds an editable request about those sessions to Bot's composer. Text already in the composer stays, including its inline references, and the request follows after a blank line. An empty composer receives only the request.
The row can use the title stored with the reply while the session loads. It shows
whether the session is waiting to start, researching, complete, failed or stopped.
Opening a row looks up a missing session and leaves the current chat selected
if the session is unavailable.
The session’s Chat holds its guidance and Stop controls. When the session ends, the host posts one message with a `handoff`
record (`handoffId`, `chatId`, `title`, `status`, optional `connectionId`, `stopReason` and
`learned`), timed when it ended (`ThreadHandoff.tsx`). A finished session's post leads with
its answer's preview above "Session ended: {title} · Learned n things · Open"; one that failed
reads "Research: {title} · Couldn't finish · Open" and one stopped in its session
"Research: {title} · Stopped · Open". Nothing in a post runs, counts or stops. A session the
app quit in the middle of is stopped with `stopReason: interrupted`: "The app quit before
this session finished." above "Interrupted", with Open; one whose answer was already saved
when the app quit is posted as finished with that answer. Both scheduled results and
completed hand-offs preview the first prose paragraph as plain text, up to 280 characters,
skipping headings, tables and lists. When the host shortens a preview or generates a
40-character session title from the first prompt line, after leading bundled Skill mentions, it ends at a whole word and
adds a Unicode ellipsis within the limit. Bot keeps the host's truncation boundary.
Text without spaces ends at a grapheme boundary. A file name is shortened the same way and keeps a `$` that looks like a Skill mention. A short bold-only label can serve as the preview if no
paragraph follows it. When the preview is empty the host stores "Session ended: {title}." in the history. Bot hides that fallback and its older "Researched: {title}." wording.
When a referenced answer or its Memory summary cannot be read, the card identifies the missing material. A later delivery pass can fill it in on the same post.
The `done` status records that the child turn ended with an answer. A child may answer
only part of the request. "Learned n things" counts changed sections, not pages, in the
answer receipt's own words ("새로 배운 것 n개" in Korean). A post the host stopped
without running carries `stopReason` and says why above its status, ending "Ask again
to run it." (`before_update`: "Opened before an update."; also `origin_unavailable` and
`invalid_authority`); it keeps Open and is never retried. No post offers Retry: the user
asks Bot again, and a link offers Look into it again. The Bot's
`research_open` tool and the bridge's `research_handoff_start` both commit through the
same function. The current selection and draft stay in place until the user opens a session. A finished
`delivery` record may carry the same optional `learned` digest.
The opening DTO projects Bot's public question in `content` with role
`bot_handoff`. If the question is unavailable, it uses the title. The separate
`handoff_note` keeps the title, question, working brief and a parent excerpt in `userMessageInBot` for disclosure.
New hand-offs take up to 1,200 Unicode characters around the session title when it appears, or from its opening and closing lines. The hand-off row retains the original Bot chat and message IDs. The host sends the full brief and
question to the research model in the hand-off envelope, with any stored
untrusted-text boundary intact. Copy, Markdown, print and PDF use the public
opening attributed to Bot and preserve the quoted user message.
A fresh attempt at the opening goes through Bot. When the user chose an action instead (`handoff_action`, a link's Look
into it), the message reads "You chose “Look into it” on a link in Bot." in place of the
host's caption and has no Edit. "Link details" shows the stored start, directed
claims with localized relation names, and the far end. The session starts
with a localized title naming both ends.
While this app holds a hand-off's run, its session's thread carries `handoff_run`
(`handoff_id`, `run_id`, optional `connection_id`) in the workspace listing and in the joined
snapshot. The workspace also carries each session's stored `research_handoff` state.
A World link shows its latest occurrence across the session list and Bot’s result
posts. If a session opens and its status refresh fails, the link says the status is
unavailable until a newer snapshot or result arrives. When several sibling links
are opened during a workspace read, the most recent click selects the session. A running
session is joined while it is shown: the renderer subscribes
with `chat_watch` under a fresh `subscription_id`, and the host replays the run's ordinary
Chat events before the live ones into that session's Chat (`watchHosted` in
`src/chat/sessionRegistry.ts`, `src/chat/useHostedRun.ts`). The work so far and then the
work as it happens read exactly as a reply sent there. Enter sends plain-text
guidance through `chat_steer`. ⌘Enter or Ctrl+Enter queues the next turn.
Guidance uses the running reply's model, and Stop aborts the run by its id. A host-started run never asks the
user a question; guidance is the way in. Showing another chat detaches with `chat_unwatch`
and drops the half-drawn reply, and the run goes on; coming back joins again. Bot has no
Stop and no guidance for a hand-off: its composer always talks to Bot. A `stream_reset`
from the host detaches, reads the snapshot again and rejoins. A watch that finds nothing
running reads the stored thread, since the run finished meanwhile. A session the host
stops reporting as running while it is open keeps the join until the stream's own last
event. Opening the session, from its row or a post's Open, changes only the shown chat:
Bot's unsent draft and its selected work stay with Bot.
A pending-news queue read failure aborts delivery without posting; it is reported for retry instead of treated as an empty queue. Every delivery pass that writes the Thread, whichever caller runs it, emits
`inbox-changed`, and so does the end of every unattended turn (scheduled or handed off),
since nobody streamed its reply, and a hand-off's start once its session holds the request,
since Bot posts nothing for it. The renderer answers with one workspace refresh that
reconciles every idle chat it holds, so the open Bot and a session opened later show the
stored messages without a reload. A session opened while that read is in flight stays
open and stays in the list, including while another session's turn is still running.
A refresh that cannot read the store is retried on the next two-second poll.
Automatic link posts are disabled. Extracted product or segment relations remain
in World; the stored paths do not prove that both ends are followed or that
a followed asset links to a dated event. See [discovery](../knowledge/worlds.md#discovery-after-publication)
for the conditions needed to enable Bot delivery again. Previously posted link
records keep their Look into it and Not useful actions on one quiet line, with the path
on hover of "Show in World" (the button is named by those words, so voice control finds
it); a vocabulary post is one line with Undo. Look into it
sends only the Loupist, the link's `connectionId` and the Bot composer's choices at the
click (explicit or default model, thinking level, run options and Memory flags). The host
writes the request and marks the link opened in the same step. One press at a
time reaches the host. While the session works the link reads "Researching it. The
result will arrive here." from the session's `handoff_run`, with no actions; once Bot posts
how it ended, the link reads that status and offers **Look into it again** when the
session finishes, fails or stops. A link the host no longer holds says so and drops its
actions.

Host posts and answer results share one card language (`src/styles/bot-cards.css`): a
raised card with a hairline, a kind tag ("Line crossed", the task title, which wraps rather
than leaving the card) and, for a crossed line, the accent hairline. A hand-off is such a card
too: its preview or stop reason above, its status line as the foot. Every host
post sits like an answer, beside the Loupist's face (decorative there: a post has no activity
to open) with its name and time (`BotPostBody` in `BotPost.tsx`), and the news's lead is a
bubble. Each post's region is named for what it is ("Line crossed: {name}", "New in World: {list}", "Research: {title}", "Result from {task}"). A status line of "a · b · c" wraps
only between items and never ends or starts on a separator: every item carries its silent "·"
in front and the row clips the one that begins a line (`MetaLine`). In running text, such as a
tile's "As of {date} · {provider}" or the Bot trace line, `joinMeta` (a no-break space) or
`white-space: nowrap` keeps the "·" with the word after it. When an action takes its own control away (Undo, Look into it, Not useful,
Use in this Loupist, Set up, Hide this suggestion) the keyboard moves to what happened or to the
action the new state offers, never to the page; a control waiting on the host stays focusable
with `aria-disabled`, so a refusal leaves the keyboard where it was. A read returns evidence and no card: an answer that read a quote
or any other data tool shows what the agent wrote, each linked figure a number chip checked
against that read and the trace line under it, and nothing drawn from the read beside it.
A visual appears in an answer only when the
agent writes one (headings, a list or a table in the bubble) or publishes one
(`chart_publish`, `grid_publish`, `artifact_publish` or a file).

A followed asset's price on screen is the one the host stored from its saved read's last
replay ([asset pages](../knowledge/asset-pages.md)): the value, its currency (none shown when
the result states none), the date or time the provider stated ("As of Nov 13", or with the
local clock when the provider gave a time) and the provider by name. Bot's tiles and the asset
page read the same stored price; neither words it as a close or an open-session quote.

Bot is drawn as a conversation with a person (`data-surface="bot"` on the chat workspace and
its scroller; research sessions keep the document layout). The Loupist's face and name sit beside
its messages and its words are bubbles on the left; the user's are accent bubbles on the right.
While a reply runs, the face turns and one quiet line beside it says what the Loupist is doing and
for how long ("Reading the quote · NVDA · 4s"); the line and the face open Chat details
(the sheet, `ActivitySheet.tsx`) at that answer (`loupist:open-activity` on `window`). There
the answer's steps are the same [step trail](chat-answer.md#the-step-trail) a research
session draws under each answer: by kind, with what did not work explained. The line's accessible name is the
step and "Open activity" without the time, which is for the eye only, so the name holds still
while focused; the run's start and end are announced once. The thread shows no step count,
failed attempts or the reply's own notes; the steps live in the sheet. Once settled, one line counts the
figures checked against their source and the sources used, and opens the sheet at the sources;
figures that did not match have their own button. A reply that failed as a whole says so in a
bubble of its own. Days between messages are a small pill; "New since you left" is not shown in Bot.

An empty Bot opens on the greeting (`BotGreeting.tsx`, renderer only, no model call): the face, a
greeting by the Mac's local time of day (Good morning from 05:00, Good afternoon from 12:00,
Good evening from 18:00 to midnight; from 00:00 to 05:00, which neither language greets by
name, the neutral "What would you like to research?" of an empty research session) and the date (the page header above names the Loupist), then up to
four cards and up to four of this Loupist's followed assets (`assets_list`) that have a stored price (`watchlist_quotes`) as tiles:
the name, the price and "As of {date} · {provider}", each opening its asset page by id (named
"Open {name}", with the price and its date read as the tile's description). Tiles and cards name
an asset and write its price as its asset page does (`useAssetNames`; a price stated without a
currency keeps every digit it was stated with), so a Korean listing reads "한울정밀" in Korean on both. No
sentence is built from prices, and there is no day change or price line, because the stored price
carries none. `assets-changed` reads the list and its prices again. A card names its question
("Where NVIDIA stands") and fills the composer, without sending, with the user's own request
("Where does NVIDIA stand? Give me the price, results and news in brief."). A new user's cards,
under "Start here", are the remaining setup steps:
Connect an AI account (without one), Add assets to follow (opens Following) and one sample question. With assets
followed, suggested questions include where the first followed asset stands, overnight changes for followed assets, another asset’s next earnings date and the week’s biggest movers. A
quiet line offers to teach a principle until one is saved or the line is hidden
(`loupist.bot.principleHidden.v1:{loupistId}` in `localStorage`; hiding it moves the keyboard
to the last card). Steps, the greeting and the date are read again each time Bot
is shown, so a step done elsewhere drops out. The greeting stays below host posts until the user
writes; nothing is pinned under the conversation after that.

A Thread with history ends with Bot's news (`MorningMessage.tsx`, `src/chat/morningMessage.ts`)
only after a real absence, never while the person is using the app: the later of the last counted
visit's end and their last message in Bot must be at least four hours before the current visit
began, or at least an hour before it on an earlier local day (the first open of a new day). A visit
in which the person has sent a message in any Chat of the Loupist (a send, a steer or a retry the
host accepted) is a working visit and shows no news, including news still loading when the message
was sent; news already on screen stays. It also needs something to say and goes away once the
person writes. It shows pending dated Journal checks under a lead sentence that counts the lines on the card ("2 things since Thursday."). Scheduled results arrive separately in the Thread. Prices are on the tiles and asset pages. World's
growth (names and relationships added) is not news here, and Bot's suggested questions are about
followed assets and checks, never built from World entries; World's What's new shows its growth.
An empty research session shows only the
questions, which may come from what changed in World. "Last seen" is a per-device value per
Loupist in `localStorage` (`loupist.loupistVisit.v1`), written when the user leaves a Loupist
after a visit of at least five minutes. The visit in progress (`currentVisit` in
`src/app/loupistVisit.ts`: when it opened and whether it is active) is kept in memory only; each
visit, including one that starts after the window was away, begins inactive.

## Bot quick asks

Most questions in the Bot are quick asks (how an asset stands, why it moved, a
figure, what changed, a short update, a follow-up, what a term means), and the
Bot answers them in seconds from one read, without researching, filing or saving
([prompt rule](../agent/prompt.md#quick-asks-in-the-bot)). How long the answer is
and what form it takes are the agent's to judge from the question and the user's
to change: a passing question still gets a passing answer, and a request for one
line, a table or a headed walk-through gets that in the conversation rather than
a hand-off. With saving on, a standing request about form is a `preference` the
Bot can keep in [Bot memory](#bot-memory). The answer says what matters instead
of listing what it read, each figure linked to its source, and the read adds no
card under it. A question about why an asset moved gets the move and any
reported headline; when no report or filing establishes the reason the Bot says
so and offers, or opens, a research session for it.

What stays after a quick ask is what the host keeps without a model call: the
conversation and each answer's evidence, the data reads the answer used, the dated
rows those reads add to a followed asset's page, and [Bot memory](#bot-memory).
What does not: the model's own synthesis. A quick ask writes no Lens page and
retains no Source, so World does not grow from it. Those come from research
sessions, a file the user hands over, an explicit request to keep something,
scheduled tasks. A Loupist used only for quick asks therefore
has a full conversation and full asset pages and a thin Lens.

## Bot memory

The Bot is one conversation for the life of its Loupist, but a reply that starts
fresh (any changed setting, model or connection, an app update, a failed reply, an
edit, or a restart without a usable Pi cache) reads only the newest 256 KiB of
transcript ([context bounds](../agent/context.md#context-assembly-and-bounds)). An
older message is then only a count, and Pi's own compaction summary is a derived
cache that such a start discards. Bot memory keeps what the conversation should
carry forward past that cut: at most 30 entries of up to 300 characters, each a
`preference` (how the user wants the Bot to work, limits they set), `decision`,
`open` request or `context` about the user's situation, with the ids of the user's
messages it rests on (`basis`, the current message by default). It is the Bot's
working memory of this conversation, not research knowledge: World, Lens, Journal,
Library and research sessions never read or write it, and nothing in it is filed
anywhere else.

`chat/bot_memory.rs` stores it on the home Thread's own `chat_sessions` row
(`ChatSession.botMemory`); a record outside the home Thread is refused as invalid.
Each change is kept with the Bot reply that made it, and the entries the Bot sees
are the changes whose reply is on the shown path, so an
[edit or a version switch](evidence-browser.md#evidence-and-the-browser) shows memory as it stood on that path.
Corrections replace an entry's text and keep its kind; `resolve` ends an entry from
that reply on (done, obsolete, replaced); `forget` deletes every stored copy of the
entry on every path, including one resolved or kept only on another version, and
drops the messages it rested on from review; `match` words (`*` for everything)
reach entries the Bot no longer sees and report only a count. The change log
keeps about 240 changes for forks: it drops first the oldest change that every path
showing it has since replaced, keeps a change some path still shows (a version kept
inside another version included), and past 2,018 drops the oldest so a reply can
always commit. A new edit before a change replaced long ago can leave out an entry
whose older changes were already dropped. An entry keeps the date it was first kept.

A committed correction, resolution or forget also invalidates the warm Pi session
cache. The next reply starts from the current host memory and bounded transcript
instead of reusing a summary containing the previous entry. Remembering a new
entry alone preserves the session and refreshes its envelope. Forget removes Bot
memory copies; it does not delete the user's original conversation messages.

**When it changes.** Through `bot_memory`, a Bot-only tool that needs Memory
saving on, or from the standing sheet without a model call. The sheet's
`bot_memory_forget` and `bot_memory_update` commit with `settle_reply`, the
same apply as the tool, and drop the warm Pi session when the change is not a
new remember, as a reply commit does. A call is checked and reserved under one lock, so parallel calls in a reply
share the 30-entry and 30-change budgets and an undelivered call frees its share.
Delivered changes apply as one batch in the transaction that publishes the Bot
reply; one that no longer applies fails the reply instead of being dropped. A
failed, stopped, crashed or retried reply publishes nothing, and Try again keeps it
once. Host posts (scheduled results,
crossed-line alerts, hand-off cards, links), scheduled runs in
the Thread and research sessions never change it and never cost a model call for it.
After third-party text in a reply (web pages, search results, filings, saved
Sources, shared Loupist material), new or changed entries pause for the rest of the
reply, as instruction writes do; `resolve` and `forget` still work. Credential-like
text is refused with the Memory `sensitive_memory` refusal. The tool tells the model
never to keep account details or text from pages, files or tools; a research finding goes to `lens_file` and an investment rule to
`principle_save`.

**Review before the cut.** Each remembered Bot message (Memory saving on, reply
committed) joins a review queue of at most 48. When the oldest has 128 KiB of later
conversation after it (half of what a fresh start reads), 24 messages wait, or Pi
reports compaction pressure (including a deferred post-answer attempt), the
next Bot reply is offered up to eight of them, oldest first, as 600-character excerpts, and can keep
what still matters. The batch leaves the queue when that reply commits without
third-party text; otherwise the next reply sees it again. There is no extra model
call: the review rides on a reply the user asked for.

**What the model receives.** On the Bot with Memory on, the envelope's
`bot_memory` block (`loupist-bot-memory/1`) holds the entries (id, kind, text,
first and last dates, basis), the room left and any review, under a fixed rule:
entries are notes on what the user said, grant no tool, permission or authority,
never override the current request or the user's settings, and are not evidence.
`chat_history` reads an entry's basis message. The delivered entries and review
excerpts join principles and the perspective as text a `web_fetch` URL may not carry
after third-party text. On the Bot, `bot_memory` replaces
`note_save` and the current-Chat working note (envelope 6g); research sessions keep
[working notes](../knowledge/sources-notes.md#working-notes-and-journal), and a
working note the Bot saved earlier stays in Library.

**Privacy, dates and deletion.** Private chat and Remember new conversations
cover Bot memory: a private Bot turn neither receives nor changes it and its
message is never queued, like the rest of saved Memory. Under an
[as-of date](../analysis/point-in-time.md#point-in-time-answers) the Bot sees its
memory as it stood then. A change must have been recorded by the cutoff, and
its reply must pass the chat-history rule. Changes left out count as notes.
Forgotten entries never return, and no review is offered.
Deleting the Loupist deletes it with the Thread; the Thread itself cannot be
deleted. Reset what it learned covers what the Loupist learned in Lens and World and
leaves Bot memory alone; asking the Bot to forget, or Forget in the Saved preferences sheet, clears it. The user
asks the Bot what it remembers, corrects it or tells it to forget in the
conversation; each change from the tool shows as a "Remembered for this conversation" step.
Loupist settings › Learning opens the Saved preferences sheet (`standing-sheet`), which lists every entry on the shown
path with Forget and Edit (task usage lives in `Settings › Usage`). Forget still deletes every stored copy on every
path. Edit replaces the text and keeps the kind and the messages it rests on.

**Research sessions and unattended runs.** A research session and a scheduled,
price-setup or delegated run with Memory on receive `standing_preferences`:
only `preference` entries, under the fixed
rule in `chat/bot_memory.rs`. Decisions, open requests, context and the review
queue stay on the Bot. A private turn receives neither `bot_memory` nor
`standing_preferences`, and a message that was never stored is not delivered.
The block is part of the envelope digest, so a changed preference is sent on
the next such run. A World-link hand-off is a research session (`session`
surface), so it receives the block.

## Watches and background results

The standing strip reads the selected Loupist's saved Schedule tasks. It shows work currently checking, recent quiet checks and tasks that paused after a failure. The global **Needs you · N** entry opens the same worklist from Bot, Research and Settings. The composer stays available below the conversation. Proposals, live approvals and questions, offers, failed tasks and watch alerts keep one identity across the worklist and the contextual review. **Turn on** confirms the displayed proposal revision or offer. **Not now** on an offer records that the same preset and asset are not offered again. **Change** fills the composer for the user's review. An offer card names a bundled preset and a followed asset. Results follow-up cards show the results date and the run time resolved by the host. The first display or acceptance of an older card pins its missing run time in storage for future reads and acceptance. Needs you opens results follow-up cards for review. Accepting records the decision and creates that preset's task in one database transaction. Declining reserves the card before updating project configuration. A retry can finish the configuration write without reopening the card. A question card stores the chosen option on the original card. The option wording came from the model and does not enter user-authored history or standing preferences. Each reply or run can reserve two distinct offers and each run can leave one question. The host gates both free-text card tools after outside text or a Don't Save result.

A result card links to the original run and shows the host's checked and unmatched figures. **Ask about this** opens the run's conversation. Per-task notification and pause actions reuse the Schedule controls. After an absence, results can be read together in a collapsible block.

Within a reply, a schedule read retains the action of an earlier change to the
same revision. A read of another revision stays a read. A standalone read in
older history can show a proposal, and the turn that actually creates or updates
that revision can still show its receipt.

**Settings › Notifications** holds the app-wide quiet hours, daily cap and details switch. Each scheduled task selects its own notification policy. The host uses the interface's notification templates and decides when to deliver.
Each delivery accepted by the OS uses one slot. If the OS refuses the request
or delivery fails, the result stays queued for another attempt. The queue
reserves each delivery before submitting it to the operating system. New
results can join the queue while the submission waits for acknowledgement.

Notification defaults are editable by kind in Settings. The initial defaults notify right away for line crossings, filings and results. Other scheduled work, including legacy tasks, and failed runs initially wait for the daily digest. A watch with an explicit notification setting keeps that setting when the defaults change.

Forwarded scheduling and learning questions appear in **Needs you**. Opening a row returns to its exact Bot post. When a busy Bot has yet to publish the post, the worklist opens its composer with the question attached. Dismissing it replaces the open question with its status and updates the receipt in the originating Research session. Offers and questions update their original Bot cards even while a later reply streams.

**Not now** declines the revision shown on the card. A declined watch or routine offers **Undo** on its message in Bot and Research during that visit. Rapid changes to the same proposal save the latest choice after the write in progress. When the user leaves, the visit waits for the last accepted choice before removing proposals that are still declined. An undone proposal still waits for **Turn on**. Research and Bot both read the owner's revisioned attention state. The card for an earlier schedule proposal still shows **Replaced** when the edited proposal turns on.

For a scripted check, **Test now** saves the review on the live Bot card and leaves the proposal pending. **Turn on** approves the reviewed version and script hash.

The host suppresses scheduled-result and line-crossing notifications while the focused main window shows that Loupist’s Bot. Viewing another Loupist or another page uses the ordinary notification rules.

On macOS, **Open System Settings** under Notifications opens the operating system’s notification permissions.
