# Growth and portability

Growth is an append-only event log of Memory changes. A folder copy is the portability path; there is no second sync store.

## Growth event log

Rust records committed Source, World and Lens changes in the append-only
`knowledge_growth_events` table. Events include retained Sources, added entities,
added/disputed/withdrawn claims, Lens page creation, revision, archive and restore (one event per page a filing changed) and moves
of an asset page's read (`thesis_moved`: the asset as subject and summary, the steps
as before/after summaries, the reason as rationale), with bounded summaries, actor
and available originating Chat/message IDs. They commit
with the corresponding Memory write; rolled-back transactions leave no events and
identical retained content adds none. Lens events preserve bounded before/after
summaries when the current document changes. World diffs cap detailed events at 2,000 and
append an explicit omitted-change summary when needed. The Chat receipt reads
`thesis_moved`; What's new does not list it.

World publications also record when a Lens section becomes Superseded.
The asset read-change calculation counts claim additions, endings, conflicts
and anchored Lens state changes after the asset's latest thesis move. It
retains the eight most recent rows and keeps the full counts by kind.

The typed `knowledge_growth_events` bridge command returns Loupist-scoped, time-filtered
pages with a cursor after checking that the Loupist is available, including deletion
quarantine. This ledger stores bounded summaries, not prior document
bodies or a quality score. Chat, World and Loupist settings read it. There is no
separate Growth page. Method-learning events name the Loupist and the
learning-review or World-job origin, with before/after summaries and a bounded
rationale. When a graph job publishes a Source saved from a Chat, those World
events copy that turn's chat id and message id. A World-added Source has neither,
so its events stay unattributed. A shared pack's Add and Remove write World events
with actor `import` and the pack's origin (`shared_pack` or `shared_pack_removed`);
an accepted shared method or perspective carries its `shared_pack` origin.

World publications record `claim_ended` when a claim gains an effective end and
`claim_conflict` when it gains a conflict link. A linked ending claim is included in
the growth summary. Ending a claim leaves its evidence status unchanged. A Lens
section that still relies on that claim can produce `lens_superseded`. These events
use the publication's existing limits and truncation counts. The host also
reconciles previously published endings when their effective dates arrive. It
records a `claim_ended` event at evaluation time and makes that transition and
any Lens changes available to checks resuming the recorded change feed. The
supervisor remembers the committed head and its earliest future ending for
each folder binding. Instant endings wake at their timestamp. Future calendar
endings wake at the next midnight in the local time zone. A head, binding or
clock change causes a fresh check.
A publication that makes an ended claim current again records `claim_reopened`.
The asset page's since-read counts it with the page's claim changes, and What's new
lists it as "Current again: …" beside the ending it follows (`whatsNew.ts`).

The host binds `claim_corrected` and `entity_corrected` to the resulting World
revision and records the user as actor. Repeating a dispute on the same image
binds its receipt to the existing head. Clearing a mark leaves earlier receipts
intact. If the Clear becomes the oldest checkpoint, an earlier dated view
can still show the mark when the host verifies its birth and publication.
Clear records the opening dispute's time and revision in its local receipt.
This preserves the dated mark even when the claim was already withdrawn or
disputed by a Source and the user's action left its status unchanged.
A retained, continuous claim can remain withdrawn across unrelated
truncated publications. A removal closes its lifetime, so its old withdrawal
can use only evidence from that lifetime. A new import born Disputed records
both its birth and its independent dispute within the publication budget.
A Source that independently disputes a relationship already marked wrong
records its own transition. Undoing the personal mark preserves that Source's
verdict and the publication that supplied it.
The entity event shown in the growth feed names the action and its peer.
Proofs used to restore private Lens and asset bindings stay in the local store.

## Saving one completed turn

`source_save` and `note_save` stage changes using acknowledged material.
`principle_save` uses the [User principles](lens.md#user-principles) contract.
Source retention preserves delivered bytes; note and Journal evidence must name
exact reads or valid same-turn Source save references. Chat retains its answer
before waiting for Memory. Rust commits the final Memory receipt, authorized
changes and graph jobs together. Lens pages change only
through `KnowledgeWrite::file` ([filing](lens.md#filing)): every op lands or is
logged with its outcome, and a stale section edit is skipped, never a proposal.
`lens_file` ([turn tools](../agent/turn-tools.md#turn-tools)) stages page deltas
whose basis handles Rust resolved against the turn's reads; the commit files them
with `FilingOrigin::Turn` (chat, assistant message, user message, unattended) in the
reply's transaction after the Sources, so a same-turn `saveRef` names the retained
Source. The answer's `memory_update` reports each filed page once with its op
outcomes, and `learned_digest` derives the hand-off and delivery cards' `learned`
from the log.
The receipt holds every change the turn's budgets admit: 64 Sources, a note's
Journal pair or working note, 8 principles and 32 Lens pages. A build-time check
keeps that bound in step with the budgets, because a refused receipt rolls back
the whole save. Each save step has 10 seconds to reach the store, counted on every
lock wait before and during its writes; once all of a transaction's writes have
succeeded, it commits even past that budget.

A staged Source returns `saveRef`; job lookup before commit reports
`waiting_for_turn_commit`. Processing begins after completion. Failed/cancelled
turns publish none of these staged changes. A completed answer whose save is
skipped also publishes none of its staged Memory; one that kept part of its
turn publishes only that part (below). The receipt records the
reason and up to 32 distinct discarded items. It takes their kinds and titles
from acknowledged writes still staged when the host checkpoints the answer.
When the list fills, it keeps at least one title of each discarded kind.
Titles are limited to 160 characters. The receipt keeps those titles across
a reopen or interrupted save, including on scheduled and hand-off deliveries.
Native file writes and `run_python`
copy-back have already happened. There is no agent shell. The answer's Memory row reports actual retained changes.

### When the commit fails

The answer and its artifacts commit first. The Memory writer rechecks the
original request, the answer, current permissions and the bases for its writes.
A refused item and its dependent items appear under **Not kept**. Independent
items can still land. A retained Source, its index and its graph work commit
together. The receipt and Bot review settlement use the same transaction as
the accepted changes. A storage failure rolls it all back. The short live
retries wait one second and then three seconds. After an ambiguous commit,
Rust checks the stored receipt and the ticket before attempting another write.

### Pending saves

An eligible interrupted save has a ticket in the folder database and an
immutable private file containing the original admitted work. The answer
checkpoint publishes the ticket. The Memory transaction consumes it. Replay
uses the original delivered bytes, timestamps and user turn. It makes no model
request and uses no additional allowance. The receipt shows the result on the
original reply even if another turn has since finished.

Replaying a principle save preserves its optional kind and title. Older
tickets that omit both still save the principle and use its statement as
the receipt title.

Recovery runs at launch and on idle. Only the oldest outstanding ticket in
each Chat can run. A failed durable attempt waits one minute, five minutes,
thirty minutes and then two hours between later attempts. **Save again** makes
that reply due and preserves its order. **Discard** retires the ticket and
keeps the answer. A ticket expires after seven days. Staged files and
outstanding reservations share a 64 MiB budget per Loupist. At capacity the
oldest dormant saves can expire early. Each Source is limited to 8 MiB.

When a save targets a specific revision or value, the host compares its
original basis with the current target inside the commit. Each accepted or
refused item keeps its original identity and ordinal in the reply receipt.
Later reads of the receipt can identify an accepted revision that has since
been superseded.

## Folder portability

Wait for the app to finish closing before copying a Loupist folder, including hidden `.loupist/`.
During use, committed changes can live in the WAL. Successful close checkpoints them,
verifies rollback-journal mode and leaves a single portable SQLite file. After an
interrupted close, reopen the original folder with its side files and close it before
making the copy. The folder
contains Chats, Memory, retained originals, datasets, artifacts, attachments,
scheduled definitions/history and the [shared Loupists](sharing.md#sharing) it added. Provider
credentials, the GitHub sign-in, Pi caches and process leases remain app-private.
The derived World index travels in the folder database and rebuilds on first use
when its embedding model or revision does not match.

The folder database carries the World tables and checkpoints. [Retained World revisions and checkpoints](worlds.md#retained-world-revisions-and-checkpoints)

For a standalone copy of the current World, choose **Export World…** in
**Loupist settings → Learning** and select a `.json` destination in the native
Save dialog. Rust exports the current snapshot body, which can include retained
World content. Copy the folder to carry the full Loupist and its history.

Open a copied folder to restore its saved identity. Use Reconnect folder when
you move a registered workspace or replace its directory with a copy at the
same path. Select the restored directory and confirm that you trust it before
opening its pages. The saved profile name survives copying and reconnecting.
An empty folder cannot replace saved data, and a registered identity cannot be
opened as a second independent Loupist. Removing its registration preserves the
folder.

Asset pages carry their local ID, saved name, thesis and saved price data
in the folder. A copied folder keeps those pages. Each Loupist's followed
list, display preferences, grants and credentials live in the app profile:
another app that opens a copy or fork shows its pages and reasons with
nothing followed, and the original app keeps the original's follows.
Removing a Loupist's registration removes its follows.

Unix device numbers may change after a reboot or remount. On reading a registered
profile, Rust silently refreshes a changed device number only if the stored path
still opens as a directory without following its leaf as a symlink, its inode is
unchanged, and its filesystem birth time proves the same directory generation.
The private runtime requires the same evidence. A saved birth time must match
exactly. For legacy identities without one, birth must be no later than that
catalog profile's update time, compared at full birth-time precision; an ambiguous
final millisecond fails closed. A legacy workspace also requires birth no later
than the folder profile's positive `created_at_ms`, checked against the catalog's
original creation time when available. That value is captured before database
creation and ordinary edits/reconnect preserve it, so later profile updates cannot
advance this cutoff. An unusable creation value (zero) leaves the catalog cutoff
alone; this is a known limit. Missing, zero or negative birth times never permit
silent recovery on any platform. macOS uses descriptor `st_birthtime` and Linux
uses `statx` `stx_btime`.

Legacy private runtimes keep only the catalog cutoff: their directories are
legitimately allocated after profile creation is sampled, so the folder creation
value cannot bound them. This is a known limit without a tolerance window. That
identity check guards accidental replacement; a process able to recreate this
private directory can already write inside the existing one. The directory holds
Chat caches/CWD files, attachments and activity, while shared authentication and
run capability files live elsewhere. After first recovery, or for new bindings,
the stored birth time must match exactly.

The folder must pass reconnect admission with exactly one profile bearing this
Loupist's ID. Recovery keeps a no-follow database descriptor and the same SQLite
connection open from admission through commit, checks that SQLite and the live
path still identify that held file, and repeats ownership, digest and foreign-owner
validation inside its transaction. The folder remains SQLite's main database;
the catalog is attached to it. Root and runtime identities, including optional
`birthTime { seconds, nanoseconds }`, in both profile JSON copies and the root
device/inode columns change in one transaction with rollback journals, before
restoring catalog WAL. The optional identity metadata also travels in deletion
journals; SQL columns and renderer contracts do not change. Manual reconnect
compares its runtime against the pre-recovery saved profile.

Existing bound connections are never rebound. A missing path, changed inode or
birth time, newer replacement, foreign or missing data, or symlink still requires
the ordinary unavailable-folder recovery; a failed identity write rolls back both
databases. Ordinary access and deletion enforce a saved birth time when present.

Registration validates database identity/schema, SQLite integrity/foreign keys,
record ownership and declared blob hashes/sizes. A folder in an earlier format is
validated as an upgraded copy and upgraded on registration; a pre-ladder format is
refused as `earlier_version` and one a newer build saved as `newer_version`; see
[Schema versions and upgrades](../runtime/storage-authority.md#schema-versions-and-upgrades). Data-directory/database symlinks
are rejected. Re-registered schedules and World processing are paused: opening
saved data does not authorize automatic execution. Interrupted graph jobs retain
the ordinary recovery requirements.

## Code

- Growth event log: `src-tauri/src/knowledge/growth.rs`, `src-tauri/src/commands/knowledge.rs`, `src/contracts/knowledge.ts`

## In World

What's new lists growth events since the last visit (the same per-device value as
the morning message), 7 or 30 days, or a date, grouped by day with one row per
subject: names, relationships, reported values, conflicts, methods and principles. When the Loupist follows assets, What's new and its toolbar badge open on a followed-first digest (followed assets, their 1-hop neighborhood, high-signal truth updates and Lens changes) with a `Following` / `All` switch and an explicit button to inspect remaining unfollowed World changes; initial event loading caps at 20,000 events with an explicit Load older control, and large feeds render inside a 40-row virtual window. Relationship and
conflict rows are built from local names and the translated relation. A claim whose two ends are
one name (the same node, or names that share a spelling, `oneName` in `knowledge/mapItems.ts`) is
a value reported about it, never "A → A": it reads "6 new facts about KRW-BTC" and opens that name,
whose Key facts list the values; a disputed one reads "Two sources disagree: KRW-BTC (reports)".
Changes one publication made that would read the same (kind, ends, relation and Source) are one
row, and a reported-values row counts them; changes that differ in any of these stay separate.
The same rule keeps the Bot's morning questions from asking how a name is linked to itself.
A World change records the publishing revision and, when a Source job published
it, that job's Source record and revision. Corrections, merges and shared pack
imports have no single Source. Historical events remain readable without that
identity. A new name and the facts added about it in that publication share one
row, with the fact count next to its kind. Facts about an existing name keep
their own row.

One definition of "new" serves the drawer, its groups, the toolbar badge and
World's "new this week" (`firstSeenAfter` and `whatsNewTotals` in
`components/map/whatsNew.ts`). A name is new in a range when World first saw it
after the range's start (its first `entity_added` ever, the overview's
`firstSeenAtMs`) and it exists now. It is listed and counted once, in the row or
group of the change that first added it in the range; a later Source that adds
it again or reports values about it shows those values as facts about the name,
never the name as new. A name World had before the range that comes back is not
new. One that has left World stays as a dimmed row and is not counted.
Relationships follow the same rule per claim. A name or claim that a bounded
overview leaves out is taken to exist; such a name opens by its id. Every count is
computed over all pages of the range's events, after they join. Two World names
that share a spelling are two names here, as on the canvas.

Four or more rows from the same Source in the range shown collapse into one
expandable row, however many publications they came from: a long Source is
processed in chunks minutes apart, and its counts add up in one group. The group
carries the time of its latest change and keeps its disclosure as further chunks
arrive. Its title opens the Source in the Library. The group shows the
numbers of new names and facts. Its children list the newest change first; within
one publication, names come first, ordered alphabetically. The group only
presents the rows: Replay still reveals each publication at its own time. The
reader keeps disclosure state while the drawer
stays open, and pages of events join before the drawer counts or renders them.
The drawer's totals add up every row in the range: "+N in World" is the new
names, equal to the groups' "new names" plus the name rows outside groups, and
the relationship and disagreement counts are claims. The toolbar badge counts the
entries the list shows since the last visit (a Source group counts once). World's
"new this week" is the drawer's name total for its last seven days. Row actions still open the inspector or Lens entry and
dim items that have left World. Replay and date ranges use the underlying
changes. Bot does not repeat this growth. Schema and truncation events are
excluded.

Replay reveals the current projection by first-seen timestamps; it is not a
historical snapshot or revision browser. Export creates a PNG or a replay video
(MP4 when supported, otherwise WebM) with Loupist/date/count/disclosure context.
React captures the canvas; Rust `export_save` owns the native save dialog,
size/extension validation and file write. Cancellation returns no saved path.
