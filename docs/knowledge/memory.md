# Memory

Memory reads and saves are Rust transactions. Delivery counts are not influence or correctness.

## The Loupist’s Lens

The tabs collapse from a list/reader split based on the pane's width, at 972px; below it an open page hides the heading, tabs and search, which return with Back. A narrow tab row scrolls instead of painting past the pane. The page title wraps instead of being cut off. An open method fills the card: its title stays inside the reader, and pause and archive follow the document. Focusing a row or a reader action below the fold scrolls it into the pane. Model-provider cards fill their own 800px settings column.

Lens opens as a full page from the sidebar (⌘4). "{Loupist}’s Lens"
names its contents, with two tabs, Pages and History. The shared Loupists list
sits under Pages and is hidden [in this release](sharing.md#this-release).
The sidebar also opens the [Following page](follow.md#what-you-follow).
`knowledge_followed_status` reports queued, running and waiting World work for
the Loupist's followed list.
**Pages**: every active Lens page in one list with always-shown, self-explanatory groups — Your principles (`principle`), Perspective (`perspective`), Methods (`method`), Topics (`subject`) and Ideas (`idea`) — so empty groups explain how each fills, and archived items stay recoverable under a collapsed Removed section.
The groups are 관점, 내 원칙, 분석 방법, 주제 and 아이디어 in Korean. Search waits for a
pause in typing, then runs `knowledge_lens_search` for pages and matches a principle
on its own words. A search that filters out the open page hides its reader and actions. Clearing the search restores that page. Paused pages remain in this inspection search so the user can
resume them; agent discovery still excludes them. With no pages yet the search field is
left out and each group says how it fills, with Add principle beside Your principles. Opening a
row reads it in `PageReader`. Each section shows its heading when present, then its
Markdown. A section with cited passages has a collapsed Sources disclosure with a
count. Opening it lists the full titles in reference order, one per row, with the
origin when known. A link opens the retained Source at its cited passage.
Claim and page chips open World claim or linked page. Sections can also show
the dated “Written at your request” link to the originating user message (plain text if the turn is unavailable), "Loupist's view" with its uncertainty, "Sources disagree", "Fact ended" (for sections resting on an ended World claim), Edit, and Forget. Forget calls
`memory_section_forget` and offers Undo through `memory_op_undo`. `world:` links draw as
World chips, `lens:` links open the page, and the reader lists links, backlinks, the
names the page is anchored to and its last changes. Leave out of answers (Use in answers again once paused; a paused item stays in Lens but is left out of future answers), Remove from Lens (recoverable under Removed with Undo), and More actions (including Copy as Markdown) stay on the page.
A principle keeps its statement, why and example. **History** shows growth events,
Lens edits and completed method reviews, newest first. Growth events are read oldest
first through the existing cursor; History keeps the newest 500 and attaches the
newest 20 Lens pages those events created or revised. A scan that stops before the
last page leaves those events out. "Filed after: {chat}" for a page a chat filed, sections
you forgot or brought back, principles taught, names added to World and changes to what
World tracks. The standing conversation reads as Bot here and in the "Consulted in" chat list under each page.

Each item lists the chats counted in its usage history. Rust's
`knowledge_memory_usage` counts distinct completed turns that received the item in
bounded context or an acknowledged exact read, or recorded an application; repeated
delivery in one turn counts once. This measures delivery, not influence or correctness.
Pages and principles from an answer's Learned line open here. Back from a Source opened
inside a page returns to that page. A paused banner appears when both learning
switches are off, and Resume enables them again; a failed update stays visible as an error. Tone, instructions and learning
preferences live on the [Loupist settings page](../ui/sidebar.md#sidebar).

### World storage in Settings

Under Loupist settings → Learning, World storage shows the selected Loupist’s latest
storage check. Check now asks the host to check World storage. Copy storage report
copies version numbers and storage evidence to the clipboard as JSON. The report
contains only diagnostic metadata. Export World opens a Save dialog for the current World
as a separate JSON file.

Earlier versions of World lists up to two checkpoints with their time, reason, and
relationship and name counts. The restore preview shows which counts will change,
how many Sources were read since, and how many Lens sections will be marked
Contested. The host checks the preview’s revision when you confirm and refuses a
restore while a World job is running. After a restore, the list includes the version
from just before it. Reading Sources again queues fresh reads of completed Source
jobs from after the checkpoint, while the restored revision is still current. The
action reports how many Sources the host queued or skipped.

### Reset learned memory

Loupist settings → Learning offers Reset what it learned inside a collapsed "Reset learned memory" disclosure alongside Learning controls. Rust previews counts for principles,
pages, sections, names, relationships and Sources; the dialog requires RESET (초기화 in
Korean) and sends those counts back with confirmation. One transaction removes only
items with known Loupist authorship: whole pages the Loupist created that hold no
user or shared section, and Loupist-origin sections retired from pages the user
keeps (a user retire, so the Loupist cannot refile that key), with the summary
cleared when the log shows the Loupist wrote it last (counted with the sections). User-created pages,
shared items, manually saved Sources, Journal, what you follow and
[Bot memory](../ui/home-thread.md#bot-memory) (tool `bot_memory`) stay. Relationships with independent user/shared support and names still
used by preserved relationships stay. Reset checks the full set of asserting Sources,
including support outside the 32 displayed passages. When the only surviving
support was outside the display, its confirmed passage becomes citeable. A Source also stays if it is the sole basis
of a protected user/shared/unknown-authored relationship. Immutable removed Sources and Lens records
are hidden, and removed Lens titles are released for reuse. Pending extraction of
removed Sources is cancelled and the derived World index reloads through the same
path as pack removal. A running World job refuses with `world_busy`; changed counts
require a fresh preview. Rust records the reset in History.

## Memory permissions and retrieval

The composer’s + menu exposes one per-chat switch, Private chat; an eye-off chip
marks it while on and can turn it off. Ordinary Chat
submits both Memory read and save as true; Private chat submits both as false.
Loupist settings and Chat defaults use a positive Remember new conversations switch, on
by default. Turning it off stores `chat.use_memory` and `chat.update_memory` as
false for new Chats and leaves existing Chats unchanged. Private chat still
persists its transcript, sends messages to the AI provider and does not undo native
workspace file changes. The switch also covers [Bot memory](../ui/home-thread.md#bot-memory)
(tool `bot_memory`): a Private chat turn in Bot neither receives nor changes it. There
is no read-only composer choice. Rust keeps the two flags separate for scoped
defaults and scheduled runs.

An interrupted reply can retain its admitted Memory work for a later attempt.
Its pending file stays private to the save writer. Search, Lens reads and
shared packs expose a Source only after its Memory transaction commits.

Search discovers candidates. Exact acknowledged reads supply evidence for the
turn; renderer inspection and search previews grant no citation authority. Local
search scores a copied snapshot outside the folder lock. A tool call pins
the visible revisions, World publication and cutoff it queried. Passing
`nextCursor` back as `cursor` continues that search across publications.
A new search sees current Memory. A fresh Source read admits the current head.
An admitted call can finish reading that revision after a newer capture arrives.
If the retained view has expired, Rust returns a revision-expired error and the
agent can start a new search.

Knowledge 16 keeps the current Source and Lens head and a window of 200 owner publications. Publication order distinguishes edits that share a timestamp. An exact Lens read includes the selected revision’s sections, log and digest. A World read uses its sealed revision and sequence while its checkpoint and intervening history survive. A held World has an authenticated snapshot outside that sequence. A bounded, already filtered page from that snapshot can continue after a new seal while its owner, cutoff and permissions still match. Reading another object at the old revision requires its original snapshot or a complete retained checkpoint chain for that revision. Reset, forgetting a section and removing a pack revoke earlier read authority. A pending save carries the evidence that reached the turn and its original revision identifiers. Read transactions finish before ranking, provider calls and page delivery.

Document vectors live in a disposable app-private cache scoped to Loupist/folder,
model fingerprint and text digest. Missing vectors are computed in bounded batches;
cache failures fall back to computation. No canonical material depends on that cache. The in-process model cache uses the
same asset fingerprint: changed asset bytes cannot reuse another model, including
when a directory is replaced in place. Identical bytes can share the loaded model.

### Memory under a cutoff

In a turn with an as-of date ([point-in-time answers](../analysis/point-in-time.md#point-in-time-answers)),
`commands/knowledge/as_of.rs` lets the model see only the Memory known by the end of
that day. Something this device recorded counts by its local calendar day; a
publication month or year counts at its last day, and an undated publication never
counts.

| Memory | Under a cutoff |
| --- | --- |
| Sources | Known when a capture (for a span, the capture holding it) was published by then; a capture without a publication date counts only as the user's own statement received by then. Search hits need such a capture; a later Source read fails with `as_of_later` |
| World | Relationships keep evidence known by the cutoff. An ending appears when the Source that establishes it was known and its effective date has arrived. An untagged ending uses the relationship's evidence and any recorded expiry. The cutoff also applies to ending badges on edges and search hits. Replay uses only resolver pair selections and same-assertion decisions with a visible selecting passage. Lineage requires a visible center claim and a visible Source passage for each episode it shows. Names keep their name and kind. A name hit needs a visible relationship, and an annotation needs every Source it cites to be known |
| Lens pages (perspective, methods, subjects, ideas) | A read shows a page that existed by then as it stood: each section as the Lens log had it, its Superseded or Contested state from the dated Lens events (`read_lens_page_as_of`); a page made later is refused (`as_of_later`). Search, the index and pointers still leave out a page written or revised later (`as_of::lens_visible`), so they show less than a read, and none shows later text. A known page's read lists only backlinks from known pages and log entries made by then |
| Principles | Every active principle, as today |
| Journal | Entries created by then; an outcome observed later is removed, so its check reads as pending. Due pointers count from the cutoff day; a later entry read fails with `as_of_later` |
| Notes | Working and research notes recorded by then, with pointers only to later notes written by then; the current Chat's working note and relevant-note pointers follow the same rule |
| Chat history and earlier Chats | Messages written by then, or answered under a cutoff no later than this one (`chat_history`, `conversation_memory`); a later message read fails with `as_of_later` |
| [Bot memory](../ui/home-thread.md#bot-memory) (tool `bot_memory`) | As it stood then: changes whose reply passes the chat-history rule, with later entries counted as notes. Forgotten entries never return, and no review is offered |
| Asset pages | Reasons and lines written by then, rows dated by then ([rules](asset-pages.md#asset-pages)) |

A dated Lens read selects the newest retained publication by the cutoff. An explicit
later revision or a gap left by retention returns `memory_revision_expired`.
A folder upgraded from Knowledge 15 can replay its filing log from the imported
head while that baseline survives. The dated World inspector shows membership
and summary from the same page publication. It omits a page whose history has
expired. A merge after the upgrade preserves an imported page at earlier cutoffs,
whether the merge leaves the page intact or publishes new links or anchors. An
older identity rewrite can leave a gap that the filing log cannot replay.
Removing a Source on its own invalidates earlier read pins. It preserves unrelated
Lens publications and replaces affected ones at their original dated positions with
the surviving sections. Sections citing an erased span or a claim lost with its
Source are removed, including from filing history and search. A section that
cited a claim during a period when only erased Sources backed it is also removed.
Independent support read after that filing can preserve the World claim and
support a later filing. The old revision IDs no longer deliver their earlier text.
A World identity correction or the first World publication that binds a pending
subject name becomes visible at its publication time. Dated reads retain that
edit time through subsequent automatic changes to section state.

What each filter removes is counted for the answer's note
([counts](../analysis/point-in-time.md#point-in-time-answers)).

The cutoff projection gets its input from `world_store::load_known_input`.
In Release A, the loader reads the authoritative World snapshot and can use the
complete projection's citation index when its stamp matches the head. Source
span and capture metadata supply publication time, authorship and receipt time.
The Rust projection applies the same visibility rules to World queries, search
and replay. [Point-in-time loader](../analysis/point-in-time.md#world-cutoff-loader)

The host discards cached World cutoff projections when a Chat turn settles,
Memory is reset, or a Loupist is removed. A read already building a projection
at that boundary cannot put its result back in the cache.

Archiving or restoring a Lens page invalidates in-flight Memory reads. Its
retained publications still support the World inspector for dates before the
archive.

### Using and correcting Memory in a Chat

The receipt labels principles "Read your principle" when the answer cites that principle with a `lens:` link or the turn read it with `lens_read`. A principle only carried in the turn envelope does not label the answer and does not raise the page's answer count. The delivery rows still record every principle the envelope carried, with record, revision, digest, kind, title and delivery
route (`context` or `exact_read`): that is the audit of what the model saw. A principle read exactly remains a principle;
a `lens:` link selects which delivered principle counts and does not by itself make the delivery an exact read.
Each receipt segment toggles one panel at a time under the answer, scoping principles and other used pages separately. Clicking a used row opens the item beside chat in the Side Panel; Not this time, Edit (which opens Lens), and Archive (for methods, subjects, and ideas, with Undo) live inside its trailing overflow menu. Pre-archived catalog items are omitted, and a target no longer in the catalog is struck through and labelled removed without options. A failed catalog read does not prove deletion or archival.

Not this time is stored per chat in Rust (`chat_memory_set_aside`): later turns of
that chat leave the record out of the principles block, the method catalog and the
relevant-method pointers, and the answer shows "Set aside for this chat · Undo".
Rust refuses `note_save`, `principle_save`, `lens_file` and Journal writes whose
text looks like a credential; the refusal is a tool refusal with reason
`sensitive_memory`, and the chat says once that the item was not saved.
`principle_save`, and a `bot_memory` remember or update, are refused after the reply has read third-party text. The refusal is `untrusted_text_paused` and says why. Resolve and forget still work. Forgetting a Bot memory entry lists active Lens principles whose statement folds to the same text, by record id and title, and does not delete them.

## Code

- Memory writes / World: `src-tauri/src/knowledge/`, `src-tauri/src/commands/knowledge.rs`, `src-tauri/src/commands/records.rs` (`chat_memory_set_aside`), `src-tauri/src/commands/tool_executor.rs`

A retained original and a filed subject page are separate receipts: with saving
on, named or attached originals used for answer facts become Sources, and
substantive original research about a named subject files its Lens page. A short
user-taught standing rule is saved once as a principle rather than duplicated as
a method. Context-delivered principles carry current revision receipts; a final
`lens:` link records their application without a redundant exact read.
