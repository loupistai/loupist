# Chat turns

A turn freezes its authority in Rust, then Pi runs in the selected workspace. The workspace is a starting directory, not a sandbox.

## Chat

Chat admission returns `memory_busy` while a Memory writer holds the Loupist.
A queued submission can retry when that active `memory_write` leaves the run list.
An interactive reply waiting its turn to save frees its conversation once its answer
is stored ([saves that wait on their own](#saves-that-wait-on-their-own)); a scheduled
or hand-off reply keeps its thread reserved until its save resolves. Either leaves other
conversations free to start. A same-thread conflict or a full worker pool keeps its own
refusal.

Chat acknowledges a submission once the user turn is durable. If host setup
refuses it earlier, the composer retains the request for retry and shows the
refusal. Local diagnostics record the failed phase and a fixed reason code.

SQLite owns the transcript. Pi JSONL is a derived cache. Rust prepares the turn
once in `commands/chat_runtime/setup.rs`, capturing model, Memory policy, connectors,
Skills and workspace resources. Each turn launches a disposable Pi process with
fixed authority. Cache reuse requires matching transcript, runtime, configuration,
resource and connector seals; changed valid seals rebuild from SQLite. The runtime
seal includes the turn's as-of date, so changing the date starts a cold session.
Confirmed Pi shutdown is required before cache reuse or cleanup.
A turn with approval taint leaves no reusable cursor. The next turn rebuilds
from bounded SQLite history and applies its trust checks to restored material.
Pi's boot and its first pipelined controls may take 60 seconds, because a loaded
Mac boots Pi slowly; a later control on a running Pi has 10 seconds. Stop or a Pi
exit ends either wait at once (`pi/execution.rs`).
Cold sessions retain historical attachment metadata even when an original is missing
or changed. Restored text prefixes have a separate 1 MiB budget; at most two
historical images share the turn's 5 MiB image budget with current images.
Extracted Markdown is labelled separately
from digest-verified original content.

On the host's first locked open of a Loupist folder, Rust settles an admitted
request that still lacks a terminal reply. This happens during startup for
available folders and when an unavailable folder is opened again. The
transcript gets one stopped reply and keeps the request and accepted guidance.
An untitled session takes the title that request would have given it on
completion (its first line, after leading bundled Skill mentions such as
`$deep-research`, `$world`, `$learning` or `$triggers`, shortened to 40 characters,
or its first file's name), without a model call. Mention stripping applies only to
message text, so a `$` in a file name stays while the name is still shortened.
A dollar amount or a ticker is left as written. A request
that is only those mentions leaves the stored title empty, and the session list
shows the Skill's name when it has one. A title stored as only the mention that
opened that request is shown the same way, from the question when the request has
one. A rename to a mention is kept when the opening request did not itself start
with that mention. A reply the user stops, or that fails, does the same when it
settles (`ChatSession::title_unfinished_reply`, sent to the renderer as a `title`
event, applied after Stop too). Such a title is provisional (`titleProvisional`): the
next finished reply titles the session as it would an untitled one, and a rename
keeps the user's title. Bot and sessions that already have a title keep theirs.
A saved draft or other terminal reply stays as written. Live chunks and pending
question or approval controls are process-local. The session, history and export
all use the stored status. An independent Bot post can arrive after the stop and
the stopped turn still offers **Try again**. A scheduled request runs again
through its task's **Run now**. A completed answer waiting for Memory keeps its
answer and interrupted-save receipt.

The host registers each interactive approval and question with its Loupist,
thread, turn, message, request ID and expiry. The chat stream places the card
in the transcript. Its controls, turn Activity and the global **Needs you**
worklist read the same host snapshot. A decision names the displayed host epoch
and revision. A stale decision refreshes the review. Each new host process has
its own epoch. A temporarily unreadable Loupist keeps its last known durable
items, with its scope marked unavailable until a successful read.

Brokered reads become usable evidence only after client acknowledgment. The
turn-local `result_ref` records payload and provenance; it expires with the turn.
The turn can retain up to 512 result references. Pending and acknowledged results
share that count and a 32 MiB registry budget. A stored reply can carry 512 evidence
references with up to 8 MiB of excerpts in total. Each excerpt can hold up to
8 KiB and each derived reference can link to up to 256 upstream references.
Persisted `ChatEvidenceRef` snapshots remain inspectable even when Memory is off
or a reply fails. A read receipt proves delivery, not truth. Native file calls and
`run_python` produce Chat activity. Python results can also be cited, and Python
steps keep a host-owned ledger for replay.

Host-issued citation links resolve against the message's evidence. A citation of a
credential-free web page opens that page in a browser tab, one tab per address.
The saved passage stays in the Evidence reader (one tab per Chat with back/forward
history) and is one step away when the page cannot open. Citations without a usable
URL open that reader directly. An equity price-quote basket stays an inline receipt
and does not open the raw excerpt. Derived and saved-context results stay inline under their step. Free-form text cannot mint evidence
authority. Chat artifacts are Markdown documents, charts and `grid` tables.
Markdown links and table cells can cite evidence by id. `chat_artifact_read`
returns those references from the reply that published the revision so
citations and [checked cells](../analysis/grids.md#grid-cells) work after a reload or
a Chat branch change. Reading or restoring an older Markdown revision can
recover its cited evidence from the publishing reply if that reply is retained.
The lazily created `chat_artifact_revisions` table keeps bounded
snapshots in the same database, without changing its schema version; deletion of
an artifact cascades to its history. Publication, restore and pruning are atomic.
A delivered `artifact_publish`, `chart_publish` or `grid_publish` call also streams its staged content
(`artifact_staged`) so the card fills at once. A revision in the same reply replaces
the staged card under the same artifact id and revision. That event writes nothing;
only the reply's commit stores one final revision per artifact and sends its
`artifact` reference. A failed or undelivered revision leaves the earlier draft,
and an interrupted deep research turn may keep its delivered Markdown as a local draft. Both Memory switches must permit saving, the turn must be outside an as-of cutoff, and reset, connector and Don’t save policies must still allow retention. These drafts belong to the chat and never publish Memory changes.
[Artifact history](../analysis/charts.md#visualizations) describes retention and revision reads. [Item surfaces](../analysis/surfaces.md#where-each-item-appears) owns that UI mapping.

An acknowledged data read keeps its ordinary evidence receipt. The saved price
read path can use that receipt to register a repeatable provider call, then
replay it outside a model turn. See [Saved price reads](../knowledge/asset-pages.md#saved-price-reads).

Host progress keeps finish times even for same-millisecond
steps, and `failureReason` is one of `timeout`, `unreachable`, `provider_error`,
`empty_result`, or `invalid_input`. Only these fixed codes cross the presentation boundary;
provider error prose stays out of the row's reason.

### Local workspace execution

Pi's CLI CWD stays in a private runtime directory. Native `read`, `write`, `edit`,
`ls`, `find` and `grep` operate from the selected workspace, the Loupist
folder. Rust refuses file calls outside admitted roots: the folder, this run's
scratch and this Chat's attachments. `run_python` is the code execution tool.
It stays allowed after third-party text and in unattended runs, without a card
([Native tool permissions](permissions.md)).
Workspace reads and folder selection report a bounded, actionable error rather
than raw filesystem diagnostics. File changes are immediate and survive a failed
or cancelled reply. Local-tool activity
records are published immediately; their latest file snapshots are synced together
at the turn boundary, including cancellation and recorder drop. Approval and
question waits remove their registry entries when their response future is dropped. Python may
write only host-granted workspace subfolders, `outputs/` and this run's scratch.

`workspace-tools` holds pinned, digest-verified `rg` for offline content search
(`apps/loupist/scripts/stage_workspace_tools.py`). Rust supplies a bounded manifest
of individually authorized entries. `ls` and `find` display/filter that list;
`grep` passes identity-checked file descriptors to `rg` as stdin, so the engine
cannot traverse private subtrees. A missing search target returns a not-found
message. Rust reads only admitted local `.gitignore` and `.ignore` files; host
git config and `.git/info/exclude` are never consulted.
Sidecar checks fail if `rg` is missing, linked or altered.

`run_python` does not use a shell PATH. The worker receives no host environment.
Its offline packages are the pinned WASI stack staged by
`apps/loupist/scripts/stage_python_runtime.py`.

Python can ask Rust for admitted reads through the bundled `loupist` module.
Rust serves requests between isolated starts, and only the final start can copy
back files. Activity groups the reads under the Python step. See
[Reads and replay](../capabilities/scripts.md#reads-and-replay).

Rust snapshots bounded instructions in this order: global `AGENTS.md`, one selected
workspace-root instruction, then `.loupist/AGENTS.md`. Root precedence is
`AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`.
Ancestor/nested instructions, automatic project settings and JavaScript extensions
are not loaded automatically. Skill precedence is bundled, project `.loupist/skills`,
`.agents/skills`, `.pi/skills`, then global `skills`. Rust and Pi verify the admitted
paths, bounds and hashes. Changes invalidate the session cache.

Explicit `$skill-name` mentions select methods without changing Memory permissions.
`@` context supplies selected references or file paths; it does not acknowledge a
read. For a small text attachment inside the workspace, the host supplies its relative path and digest for workspace_capture. The response cites the returned evidence link. Saving the original as a Source requires Memory writes.
Rust labels the captured attachment from the message's upload record. Reader
and receipt labels use that name while the capture keeps its exact file locator.

The composer keeps unsent drafts and pending turns per Chat during the app
session. Live guidance accepts text; attachments/references belong to a later turn.
Try again resubmits the original failed/stopped request, its saved attachments and its
as-of date using current settings after clearing its derived cache. Accepted `steer`
messages stay in the history and are skipped when choosing that request; local file effects remain.

### Turn authority and finalization

Rust independently gates Memory reads and writes. Search, Skill selection and
renderer inspection do not grant exact-read or write authority. Broker delivery
uses acknowledgment and a commit barrier; an indeterminate barrier aborts the turn.

An interactive Bot or research turn can finish directly from reader admission
when it has a settled answer, no staged Memory change, including a Source or
price read, no explicit Bot memory edit, no staged research hand-off, and no
Memory tool read or Lens link to apply. One Chat transaction records the answer,
evidence, artifacts, final checks, automatic Lens delivery receipts and the Bot
review queue. The composer returns to Send on completion. The receipt records
no Memory change with saving on and omits the Memory update with saving off.
An orderly quit drains a direct commit that already owns completion. After a
crash, an uncommitted answer follows stopped-turn recovery and a committed one
reopens as complete.

#### Receipt bounds

A reply's receipt lists each non-price Memory change the turn could stage.
Exceeding `MAX_MEMORY_UPDATE_CHANGES` (106) in `domain/chat.rs` refuses the
receipt and drops the turn's whole save. Items a save leaves out are capped by
`MAX_DISCARDED_MEMORY_ITEMS` (32), and each title by 160 characters
(`MAX_DISCARDED_MEMORY_TITLE_CHARS`). Figure-check replay copy stays in
[Number checks](../analysis/number-checks.md#when-a-number-is-missing).

For turns using Memory save admission, Chat stores the generated answer, checked
numbers, and published artifacts before waiting to save Memory. The live saving state
separates remaining storage work from writing the reply. The save waits in FIFO
order and takes exclusive admission in the same coordinator step that confirms
no other turn of the Loupist holds Memory. A turn holds Memory from its admission
until its first broker call ends, because setup and launch read with no call open,
and then only inside a broker call. A turn waiting on the model between calls, such
as a long deep research reply, does not hold back another conversation's save, and
its next call can see what that save wrote (`runs/coordinator.rs`). **Skip saving** ends the wait and keeps the answer
and its outputs. An interactive reply's save then waits on its own, and the reply
shows its wait and **Skip saving** itself
([saves that wait on their own](#saves-that-wait-on-their-own)). The wait
also ends at ten minutes. If the app exits before saving, the stored answer
and artifacts remain available. Eligible Memory work resumes from its durable ticket. Scheduled results and
research hand-offs still deliver the completed answer with its skip reason.
Qualified quiet checks stay quiet and keep their reason in run history.
If writing the answer itself fails, the live view keeps the generated text
available for copying and shows the save error. Rust tries to store a generic
failure placeholder so reopening the Chat shows the error.

The Memory transaction updates the Chat receipt with authorized changes and
graph jobs. In Bot, changes to [Bot memory](../ui/home-thread.md#bot-memory)
(tool `bot_memory`) and its review queue ride in the same Chat compare-and-swap. It also records acknowledged Lens delivery receipts
and usage, including principles actually attached to bounded context when the turn
saves no new Memory. The host records each receipt's kind and revision; model text
cannot set it. A conflicting Lens update becomes a proposal. Failed or cancelled
turns publish no staged Memory or completed delivery usage; immediate file,
dataset-import and schedule changes have their own persistence boundaries.

Editing a sent message archives its tail and records the replacement user message
in the same admission transaction. On admission, Chat refreshes the saved
version list and the replacement message's identity and timestamp. The answer
continues streaming in place, and the earlier version is available at settlement.

A user question or approval parks its tool call. Once all parallel broker
calls finish or park, the Chat releases reader admission while keeping its
thread and Stop control. The tool re-enters as a reader before it continues.
An unpinned read or search can see a newer head after the wait. Exact delivery
receipts keep the revision that was actually read. If an applied Lens link
points to a different current revision, or the item is paused, the host leaves
out that application row and records it in the run diagnostics. A Memory reset
during the turn skips the turn's staged Memory transaction. The background
method worker and World enqueue use the current learning settings.

Chat progress keeps the saving start time, terminal save time when observed,
time spent waiting for Loupist admission, and the last single blocking
conversation identified by the coordinator: the one turn that holds Memory. The live event carries the same
facts as the stored progress. An abrupt quit can leave a saved answer without
an observed saving end time.

A turn's as-of date (`ChatSendRequest.as_of`, `YYYY-MM-DD`) must lie between
1990-01-01 and today on the device; admission refuses any other value before the
user turn is appended. Rust stores the date on the request and on every terminal
answer, including failed and stopped replies; those replies also retain any replaced
model name. The host's
`chat_retry_last` returns it so Try again repeats it. The turn's tool policy carries
it, and a tool's own `as_of` argument can only narrow it. With a date, setup filters
automatic context ([Memory under a cutoff](../knowledge/memory.md#memory-under-a-cutoff)),
the turn envelope gains a `loupist-as-of/1` block beside live time (the cutoff, its
end of day, the rule and `not_evidence`), and each tool applies the cutoff
([point-in-time answers](../analysis/point-in-time.md#point-in-time-answers)). As-of refusals keep
their own broker error codes: `as_of_unsupported` (the source cannot show that
date), `as_of_empty` (nothing dated by then), `as_of_later` (a saved item or page
from after the date) and `as_of_before_check` (a Journal review before its check
date). `source_save` refuses undated material with an argument error whose message
starts `as_of_undated`, under the code `malformed_request`. A step whose tool failed
with `as_of_unsupported` gets the progress status `skipped`, not `failed`.

Rust records the checks before Memory admission and supplies them to the
renderer when saving begins. `number_checks`
(at most 200) holds the [number checks](../analysis/number-checks.md#number-checks); a
number link past that bound stays a citation with its text as written. An
as-of turn's `as_of_report` holds its cutoff; the tools refused with `as_of_unsupported` (with
their connection) and the reads that returned `as_of_empty` (with a target taken from
arguments such as `symbol`, `corp_code` or `query`), each listed once and at most 16;
and the Memory left out, counted by kind across context assembly and tool reads.
Message validation allows them only on answers and checks their bounds.

A settled turn with acknowledged Memory writes but no answer text can receive a
host-composed receipt summary. Unfinished tools, provider/process failures and
storage errors do not qualify. Host diagnostics are bounded/redacted and exclude
raw credential-bearing payloads. A failed commit keeps a content-free
[phase and reason category](../dev/diagnostics.md#diagnostics) in the local run log
and eval trace; the host never copies the raw storage error into that category.

In a Research Session, `chat_steer` requires the run ID observed by the renderer
and a client-generated instruction ID. A stale run conflicts before it can
receive guidance. Before sending a Pi steering RPC, Rust reserves the client ID
in the Chat store. An identical retry joins the pending receipt or reads the
stored outcome, including after restart. The renderer keeps the same ID when
delivery is unconfirmed and uses a fresh ID on resubmission after a definitive
host rejection. Reusing the ID for a different run or text conflicts. Bot's home
thread returns `invalid_request` and directs the
caller to send a follow-up.

Pi 1.5.2 reports the RPC disposition `queued` or `handled`. Rust records a
delivered instruction when Pi consumes it as a user message at a model turn
boundary, including when that event precedes the RPC response. Internal budget
notes share the Pi queue and stay out of Chat history. Stop closes admission
for new instructions while retries of an in-flight instruction can still
receive proof of delivery during the drain. At settlement, Rust rejects
instructions that Pi has yet to consume.

A reply's answer is the text of the assistant messages that end the model's run:
it stopped and called no tool (`commands/chat_runtime/answer.rs`). Text in a
message that calls a tool is working text, whatever stop reason the provider
reported. Pi runs calls accompanied by an OpenAI-compatible `finish_reason:
"stop"` and marks calls truncated by a length limit as failed (`pi/response.rs`). That text
stays a progress note. It never reaches `content`, a settled `delta`, the
checkpoint, the export or Copy. A steer that Pi consumes after a settled answer
opens a new answer segment. The `instruction` stream event and stored steer
identify the reply and the UTF-8 byte boundary before the instruction. The saved
thread's optional `timeline` orders user messages and answer ranges, and cold
context and `chat_history` follow that order, including for a stopped reply
that retains settled text. Crash recovery shows the stopped placeholder whole
after the delivered instructions. When citation repair moves a boundary, Rust
stores the new offset on the instruction and its durable receipt. Events with
repaired `final_text` also carry the changed offsets in `steering_offsets`,
keyed by instruction message ID. The full answer text stays on its original ID
for the Memory receipt, Copy and export. Legacy steers retain their saved
history order.

Pi's `agent_settled` remains the completion barrier. The host closes steering
admission there and can commit the answer with no further steer RPC responses.
If Pi settles at its response length limit after truncating a tool call and
there is no answer text to keep, Chat asks once for smaller tool calls or a
concise answer in the same turn. Stop and the original turn budget still apply.
When a provider disconnect, timeout or output limit interrupts an answer, the
failed reply keeps the streamed, admitted text on reopen, including after an
Antigravity ACP `max_tokens` stop. The failure card identifies any saved steps
and answer text separately. Text from tool rounds
and earlier retry attempts stays in progress. The failure receipt reports the
interruption, and only a completed turn can commit its staged Memory or documents.
Cold context and `chat_history` use the existing failure placeholder for the
interrupted answer.
While saving, the reader can copy the answer and open its citations, figures, files
and Activity. The status names and opens a single identified blocking conversation.
Feedback on the saving reply, and edits that would set it aside, wait for its
receipt. A reply that saves on its stream (a host-composed receipt) keeps the session
active and the composer's **Skip saving**, and new messages queue behind it. Other
conversations can start during the wait. The Memory busy notice applies during the
exclusive transaction.

On completion the receipt shows any skip reason. The warning also appears on
delivered Bot results and in the Schedule run reader. Reasons include a user
request, the wait deadline, app exit, save failure or a Memory reset.

The extension defers automatic compaction after a finished answer until the next
input. A cancelled or deferred attempt leaves no successful or failed compaction step in the
answer's progress. Compaction before a prompt and between tool rounds retains its
normal error, timeout and cancellation handling.

#### Saves that wait on their own

An interactive Bot or research reply that needs a Memory save and has answer text
gives its conversation back once the answer checkpoint is stored. The coordinator
queues the save and releases the thread in one step (`runs/coordinator.rs`): the
save keeps its FIFO place among the Loupist's writers and waits for every turn that
holds Memory, including a new turn of its own conversation. The reply takes its title
with the answer, and its stream ends there with a `completed` event that has no
receipt. The composer returns to Send, results that waited for the Thread are posted,
and the next message runs as a normal turn. That turn's setup and first call read
Memory as committed at that moment, with the earlier answer in its history and none
of its pending changes; the earlier save can apply after that call.
Its own save queues behind the earlier one. Scheduled, hand-off, price-setup and
host-composed turns keep their thread through the save.

Pending saves are listed by message: `chat_saves` returns each one's run, thread,
message, wait and save activity, and `chat-save-changed` reports a new wait or, once
the save is applied, skipped or bounded, the stored reply with its receipt
(`commands/chat_runtime/saves.rs`). The renderer reads the list after subscribing, so
the wait shows on the reply after a reload. The receipt updates the reply while
retaining its delivered instructions and their corrected offsets in the live view.
Each reply keeps "Saving to Memory ·
waiting for …" and its own **Skip saving** (Stop of that run) until its receipt
arrives. The line names the session it waits for; one whose first reply still runs
has no title yet and is named from its request, as a stopped reply titles it
(`waitedOnChatTitle` in `src/app/chatTitle.ts`, `src/lib/requestTitle.ts`). The session
list holds a request from the moment it is submitted (`ChatSessionRegistry`), not only
once its answer ends, so a session started in this window is named the same way. The wait
stays in memory: writing it to the row would race the next turn. At relaunch the host reconciles checkpointed tickets before scheduling eligible work.

When a Home offer or ask changes, its committed message is published to the same
`chat-save-changed` channel before the current reply ends. The event names the
earlier message and carries its stored card state. The answer checkpoint reads
the latest Chat row before adding its own reply.

Every write of a pending save is scoped to its message ID and retries a lost Chat
compare-and-swap after reading the row again. Steering, terminal replies and the
answer checkpoint retry in the same way. A new turn's request write retries when only
receipts changed. The Memory transaction finds its own reply by ID and never appends
it. It keeps a rating, seals its Pi cache only while its reply is still the last
message, and otherwise leaves the newer turn's cache. A Bot turn that began before an
earlier save changed Bot memory seals no cache, because its envelope holds the older
entries. Its Bot memory changes were checked against that older memory, so at its save
each applies on its own: one whose entry the earlier save resolved or forgot, or a new
entry past the limit, is left out and listed as Bot memory under Not kept, and the rest
of the reply's Memory saves. A malformed change or a storage error still fails the save.

This is the one place a pending save shapes a later turn: the next turn's Bot memory
envelope leaves out the entries a pending save of its conversation resolves or forgets,
and that save's review batch, since the user asked for them to go. Entries the save adds
or rewrites are not shown until it applies. A skipped save leaves those entries and its
batch as they were, and the remembered request is queued in transcript order.

A history edit or version switch must keep the pending reply and its original
user turn in the active lineage. An active writer holds back deletion. Deleting
a dormant Chat retires its tickets with its history. A later turn and a rename
can proceed while the save waits. A replay gets its own run ID and enters the
same Memory writer queue. It releases the writer before cleanup, notifications
and retry delays. A broker call waiting for an exclusive writer has its own
30-second deadline.

The host projects `pendingSave` and the ticket generation on the stored message.
List results and events identify the Loupist, Chat, reply and attempt. The
renderer subscribes before its first query. **Save again** and **Discard** act
on this reply alone. A reset retires its work even when the preview counts are
zero. A stale retry returns `pending_save_reset`.

Chat and delegated research allow up to 256 observed model rounds, including
reported compaction requests. When work is still in progress at that ceiling,
the host stops the worker and settles the interrupted reply. This bounds loops
that keep returning successful tool results. Scheduled Chat uses its frozen
request budget.

### Deep research time budget

Selecting the bundled `deep-research` Skill makes a research session reply the user
started a deep research reply; Bot, Bot hand-offs and unattended runs never are. Setup freezes a time
budget into the turn (`deep_research_limit` in `commands/chat_runtime/setup.rs`):
the request's `deepResearch.minutes`, else Chat defaults `deep_research_minutes`
(15, 30 or 60; absent is 30). A request may name only those limits. Without the
Skill, a named limit is ignored and the reply is ordinary. The composer's chip and the `/`
Skill list select the Skill the same way, with a `$deep-research` mention in the
prompt, so both reach the same decision.

The turn budget (`runs/budget.rs`) has a time form beside the request form of
unattended runs. At the limit the host steers Pi once with a `loupist-host-note/1`
block; its acknowledgement matches no pending guidance, so it never becomes a user
turn. The run loop asks the budget once per wake (`TurnBudget::step`). At the limit
plus five minutes the host cancels the reply as an unattended
budget cancel does (`budget.outcome = cancelled`): the reply is stopped, files stay
and staged Memory is dropped. The time form never refuses a read.

The plan starts with `loupist-research-plan/1` YAML frontmatter recording markets,
subjects, open questions, cutoff and status, followed by a Markdown checklist.
At 75% of active time, the host asks Pi or ACP to begin synthesis. In Pi, the
model sees the latest six tool rounds in full. Earlier web fetches and large
structured results from this reply keep their exact source handles and citations
in the projected context. The host keeps the original evidence. At 400 of 512
results or 24 of 32 MiB (including staged reads), Pi warns the model once.

The host sends a `turn_budget` snapshot at start and on pause and resume.
Each snapshot includes the frozen limit and monotonic active time (`elapsedMs`).
The renderer advances the sample on its monotonic clock until the next snapshot.
A non-null `pausedAtMs` freezes the display. Resume explicitly clears it.
At the time limit ACP cancels the active prompt and sends the wrap-up instruction
in a new prompt on the same session once the previous generation settles.
The stored reply keeps `deep {limitMs, outcome, primaryReportRef?}`. The first delivered Markdown document is the report and subsequent documents are supplements. Keep learning follows the request’s typed Continue links to its original user message. The report can be opened even when the time limit was reached. The host retains the outcome, and every message read returns it;
a reply without it, including every reply stored before it, is ordinary. The
reply's stored status settles `outcome` in one place (`DeepResearchTurn::settle`):
`finished` before the note, `limit` after it, `stopped` for Stop, the hard stop or a
quit, and `failed` for an error, including one before the reply streams. Startup recovery matches the admitted request to its frozen limit and last
validated plan checkpoint. The stopped reply carries these and the request’s as-of date.

`chat_deep_research_continue` takes the composer's current choices and submits the
host-composed Continue message for the session's last reply when that is a deep
research reply that did not finish: `$deep-research` with the interface language's
sentence, the same limit, and the same as-of date. Continue retains the
investigation's title, including an original provisional title or a rename.
It inherits the active plan from the reply it continues. The host records a
successful workspace write to `outputs/<slug>/plan.md` in
`progress.activePlanPath` and publishes changes in the progress stream. A
Python copy-back can select a plan when it creates exactly one qualifying
path. Edits keep the selected plan. Older progress uses the latest qualifying
write, or an edit when no write was recorded. The Continue envelope uses
this path directly. When such a reply ends while the main window is not in
front, the desktop notification queue receives the session's title and the
answer's first line (`notify_deep_research` in `briefings/desktop.rs`).

### Research hand-offs

A successful Bot reply commits all its acknowledged `research_open` requests in
one transaction with the assistant message. Each Bot reply can open up to 12 distinct
research sessions. Further distinct requests return `research_handoff_limit`. The
opening turns share the background model pool with schedules. Only Bot can open
these sessions, so one reply's batch cannot create descendants. Identical retries
share their original reservation. The host stores each child’s hand-off ID,
Chat ID and title in reservation order, independent of ACK order. Each delivery
has its own ACK token, so discarding one retry cannot revoke another's ACK. The
renderer receives the references in the completed stream or the released save's
`chat-save-changed` event. It reads a legacy scalar child ID as one reference.
When the Memory writer is busy, the pending save keeps the acknowledged requests
in reservation order together with their composer selection. Replay checks the
original folder binding before creating children. Older tickets with one hand-off
replay it as the only child.
The child model receives the session's assigned research question and optional
brief as its primary task, with the user's original message in Bot labeled below
as background context only (delimiting the Bot note when the source turn saw
untrusted text). Rust resolves the original message by Loupist, thread and
message ID, including retained Chat versions, and stores it on the opening
message while Bot's title, question and optional brief also arrive in the
hand-off note. The transcript
projects the brief, or the question when the brief is absent, as a Bot-authored
opening. This projection also applies to sessions saved by 0.1.2. An identical
retry of that source turn and normalized `requestKey` returns the same child.
Reusing its key with different arguments conflicts. A later Bot turn can reuse the
same key. Legacy hand-off rows can be replayed with their original source and key,
and can coexist with newer siblings.

A retained **Look into it** action supplies its scoped connection and the
user's current composer choices, including Auto. Rust records the opened
status with the target. While the request is queued or running, identical
retries return the same receipt and different settings conflict. After it
finishes, fails or stops, the next click starts a fresh session and keeps the
earlier one in history. The link tracks the new hand-off ID even when its start and
the previous result share a timestamp. **Try again** on a stopped link session uses the same
scoped action and opens its new session. An unavailable link leaves storage unchanged.

Both hand-off paths keep a matching explicit Bot composer selection in the app
profile. Each new child references that selection in the transaction that creates
the sessions, so the entire reply retains its choices across a restart. A session
opened from Default follows Settings. If a directly retried or edited Bot turn
switches to Auto after a model removal, each child opens on the model and controls
Auto resolved for that turn. Its composer follows Settings for later turns.
The host-started opening turn uses its admitted model. If the provider has
removed that model, the turn fails with
`model_gone` and the Bot receives the failure.

When a subscription provider removes the selected Chat model, Loupist records the
failed reply and removes that model from the catalog. The next request requires
a new send. An explicit ChatGPT plan choice stays with its Chat and queued
input across restart and reasoning-level edits. Before saving the request or
starting Pi, the host checks that the selected model still belongs to the
signed-in subscription. Changing the account waits for the active plan turn
to finish or stop. If only an API key remains, reconnect the subscription or
choose another model before sending.

Created children wait for an ordinary Chat admission. The host resumes them at
startup and when model capacity or Memory writer exclusion releases. It gives each
waiting Loupist a turn before admitting another child for the same Loupist.
Bot posts the outcome when the run ends. While this app holds the run, the session's
thread carries `handoff_run`, and showing the session attaches to the same Chat
stream used for an ordinary turn. The host sends the opening transcript, replays
answer deltas and delivered instructions in order along with current progress,
then follows new events. Each viewer can detach without
cancelling; a lagging viewer gets a reset signal and can reload the snapshot.
If the run has already ended, the viewer refreshes through the revisioned workspace
reader and applies the result only while it still owns that Chat.
Guidance (`chat_steer`) steers the existing run, as it does a reply the user
started, and Stop in the session cancels it. When the run ends, Bot gets one post
with the outcome ([Bot](../ui/home-thread.md#home-thread)).

This app holds a Running hand-off while its Chat run is registered or its live
lease is alive. The registration keeps the same thread through the wait to save,
and the terminal sink holds the live lease until the outcome write finishes. If
that write fails, viewers receive a stream reset and the host releases the lease
and recovers from the opening reply before notifying the renderer. A pass that finds
a Running row with neither settles it in one transaction using the opening
reply's recorded status. A retained answer carries its Memory skip reason.
A run that loses its outcome in the same app instance is reported as failed.
An unfinished run recovered from an earlier instance is reported as interrupted.

Typed Bot hand-offs use Delegated. A verified World link uses the ordinary Session
surface with its own language context. Neither host-started path offers
`ask_user`; a new user-started reply uses the ordinary interactive policy.

Both paths use the admitted model, thinking level and run options and preserve
the allowed Memory choices. Rust checks any advisory pins against owned records
and revisions. Paused, removed, stale and Memory-off pins can be omitted.
Attachments, as-of dates and chosen
Skills are outside the hand-off. An interrupted or unverifiable pending hand-off
shows a reason when it stops. The user can request the work again in a new turn.

`chat_send` accepts an optional `edit_message_id` for an edited user message.
Admission archives the old tail and appends the edited message in one SQLite
compare-and-swap. An earlier admission failure leaves the active transcript
intact. An empty transcript from a legacy `chat_branch` call exposes
`recovery_version_id`, which `chat_version_switch` can restore.

A user message can carry `retry_context` with its admitted artifact revision
and Memory pins. A typed retry reads those references from the saved exchange,
rechecks access and uses the available originals. Older messages retry without
staged references.

## Code

- Chat execution: `src-tauri/src/commands/chat_runtime.rs`, `src-tauri/src/commands/chat_runtime/`, `src-tauri/src/chat/`
