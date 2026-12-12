# World and Lens

World (the code calls its components `map`) shows the names, facts and relationships supported by the Loupist’s saved Sources. Lens highlights names the host already recorded with `applies_to` and does not invent neighbors. The Loupist’s Lens, including Reset, is [Memory](../knowledge/memory.md#the-loupists-lens).

## World and Library

World starts reading the overview as soon as its Loupist’s catalog arrives.
Processing settings can arrive later and update the status line. While a Source
is queued or running, or World is recovering, the shell checks progress again
2.5 seconds after both reads have settled. An unchanged content version lets
the open overview keep its graph. Changes to its World or other inputs, explicit
refreshes, and changes of Loupist or as-of date request a fresh projection.
If the host cannot establish a content version, the next catalog response also
requests a fresh projection.

The Sources list and reader name tool origins using the completed research activity in the interface language. An unknown tool reads “Source saved”.

The page draws entities, claims and their evidence from the `knowledge_map` projection.
A claim whose endpoints all identify the same node is a fact about that name.
The inspector shows it in Key facts with its date and Source. Facts do not add
to degree, relationship counts or the direct and two-hop scopes. The projection
keeps bounded fact entries for What's new and disagreements, apart from the
relationship budget, and reads mirrored World tables via bounded SQL (top entities by indexed degree, watched assets, Lens/Journal, and up to 2,000 claims and 2,000 facts without loading the full snapshot). The status line names World and joins its parts (scope count, followed-asset weekly changes when any followed asset changed or unbounded weekly count when none are followed, disagreements, updating; [growth](../knowledge/growth.md#in-world)) with one " · " separator. On a narrow map it wraps inside the visible canvas, so each part stays whole.
World search, off-thread Web Worker force layout (with O(N + E) adjacency seeding and ego-subset scoping) and replay use the drawable World items. The sidebar's Lens and World rows (⌘4, ⌘3) open Lens (research principles and methods) or World as full pages in the main area, each under its own page header ("Lens", "World"); a conversation keeps its own view of World in its side panel ([workspace panel](workspace-panel.md)). Deep links, the palette's names and principles, What's new and Bot cards open the same pages, and a link to an entity opens its direct connections and details. The Bot's sidebar contextual menu opens scheduled-task history. Lens shows its title on one row under the page header, with no Back button of its own; a page title that is read after opening takes focus without a ring. In a wide Lens page the rule/method/history list and its document stay in separate, independently scrolling columns; a long list cannot take away the document's height. In a compact Lens page, opening an item replaces the list, and Back restores it. Compact section tabs retain their full accessible names when the visible labels are shortened. This release leaves pack Share off that row ([This release](../knowledge/sharing.md#this-release)). Linked principles and methods open the shared reader. Corrections go to the Bot with the item attached. A newly added relationship can open directly from an answer in World; a relationship whose two ends are one thing (same node or a shared name) is not offered.

Under **Filter**, **Highlight Lens applications** highlights the entities the host already recorded with
`applies_to` and lists those names. A Lens with no such entity stays unlinked:
World says it has not been applied and does not invent neighbors or dim the canvas. A new Loupist can have only its seeded standing Lens in the projection;
World still shows first-visit guidance and Add source until it has a drawable
World node. The filtered-results message is for existing World nodes hidden by
filters. Fit, Replay, Export and List view stay unavailable in that empty state.
The projection also marks each name the user follows (`watched`), drawn as a dashed ring. `applies_to`
weights count turns, not correctness or causal influence. Per-kind
total/shown/truncated counts make the bounded projection explicit. The standing
perspective is the base view a Loupist starts from; its title shows as written and is
marked as the base perspective in the application filter. In the Lens detail, the Pages
list, the page reader, Lens History and a chat's filed-in-this-answer card, a section
name the app generates shows in the interface language (`knowledge/hostDefaults.ts`):
the English default heading of a suggested section key (Beliefs, Focus, ...; method
learning writes Use when, Steps, Checks and Limits) and the Statement a principle save
records (the localized principle label on the Lens page). A heading the user or the model chose is kept. The seeded placeholder sentence is not
presented as something the Loupist learned.

Entities draw in eight categories, in legend and filter order: Company (World kind
Organization), Person, Product (Product), Technology (Technology), Industry
(Segment), Market & asset (Asset), Event & metric (Event, Metric) and Other (Place,
Policy, Entity and any other kind). Each locale supplies its own category labels. A Metric
stays in Event & metric, draws as a small faded dot, takes a canvas label only
when selected or hovered, and does not hide a neighbour's name; name chips outside World (the activity sheet, the palette) use the same faded color; the number itself
stays in the subject's Key facts. Rust adds up to four non-Latin aliases to each
entity as `localNames`. When the interface language prefers a CJK local name,
World shows the first matching one on the canvas, the tooltip, search, the list and the
inspector, with the English canonical name under the inspector heading. Search
matches the canonical name and every local name; "Ask about this" pins the canonical
name. Every surface that prints a relation (the inspector's connections and
Relationships view, the canvas tooltip, the list, What's new and briefing rows, chat
link and hand-off paths, answer receipts, the Source reader and pack review) names it
with `relationName` (`components/map/relations.ts`): the reviewed types in
`knowledge.relations` first, then the bundled table of common open relations in
`knowledge.customRelations`, both keyed by the stored SCREAMING_SNAKE name. Any other
name reads as lowercase English ("raised prices for") in every language. Localized
labels for ownership and other directed links identify the target's role. For
example, a subsidiary points to its parent company. No
model is called, and the stored name stays the relation's identity, so `world_read`
and other model-facing reads keep the canonical English. The inspector groups
connections by the label shown, so two stored names with one label share a heading.
The curated template relations appear in the table with the labels What World tracks
shows; labels a background review gives a new relation are not consulted yet.

### Notes on a name

An entity's inspector lists **Notes**: the active Lens pages anchored to it, from
`knowledge_lens_pages_for_node`, each with its title, kind and summary. A note opens
the page in the Lens reader. Under World's As of date the inspector reads Notes and its
Thesis as they stood ([World as of a date](#world-as-of-a-date)). The Lens kinds draw as Lens nodes (`lens_perspective`,
`lens_method`, `lens_principle`, `lens_subject`, `lens_idea`) with `applies_to` edges from
their anchors. The legend still shows one Lens row. What's new names a new Topic or
Idea beside new Methods and Rules.

### Editing a Lens section

In the Lens page reader each section offers **Edit** beside Forget. The section is edited in
place: its Markdown in a text field and what it rests on as chips, each with a remove control;
**Save** sends `lens_section_edit` with the page revision the edit started from, and **Cancel**
leaves the section as it was. The section becomes the user's and keeps only the refs left;
the Contested and Superseded state is decided again on those. A page that changed meanwhile
returns the host's stale-revision error (`conflict`): the reader says so, reads the page
again and combines independent text changes and reference removals with the latest section.
Overlapping edits show the original, draft and latest passages for a choice before Save.
If the section disappeared, the draft stays available to copy until Cancel. A section
whose newest change is the user's edit shows "Edited by you · {date}". In the page history the
newest change of each section offers **Undo** (`memory_op_undo`)
(`components/memory/SectionEditor.tsx`).

### What World tracks

Loupist settings list, under World building and in plain words, the kinds of things and links World tracks
beyond the basics, with Stop tracking on each kind, and the twenty most recent
changes. Each change says who made it (starting setup, you, a background review),
what it added or removed, and offers Undo while it still changes something. There
is no Apply or Dismiss: changes already apply
([how](../knowledge/worlds.md#presets-changes-and-undo)). The same words appear in
the Bot's "Your World now also tracks ..." message. Copy never says ontology, schema or
entity type.

Companies and markets with a connection to another name offer a Relationships view beside Facts:
claims grouped by relation, one row per counterpart ranked by weight, then degree,
then name, six per group then "+n more". A short horizontal line beside each name is
solid for a claim, dashed for a disputed claim and dotted in the method colour for an
applied Lens. Its thickness reflects claim weight in the supplier and customer groups.
Applied Lens entries (`applies_to`) close Other on one "Lenses applied" line. Hover or
keyboard focus widens the matching canvas line to 2.5 px. Clicking a counterpart
opens its inspector and Back retraces the visit. Clicking a Lens opens its document.

The Library drawer has three tabs: Sources, Journal (your entries) and Notes (the Loupist's research notes). A Journal selection, a Journal change in a chat receipt and the palette's "New Journal entry" open the Journal tab; the palette action also opens its new-entry form (`requestLibrary` in `components/map/libraryState.ts`).
When the canvas is narrower than 720 px, Library covers it. Closing Library reveals World again.
The source and note filters stay at the top of the list while it scrolls.
Entity and claim inspectors and Source and note readers open alongside World.
They share a remembered width. Drag the left divider to the width you want and
release it to save that width. With the divider focused, Left and Right resize it. Home and End set the limits. Double-click
the divider or press Enter or Space to restore the default width. World reserves
room for the canvas as the window narrows. At 900 px or less of World width the
inspector opens as a bottom sheet.
A finished World job that left facts out because a figure differed from the passage says so
on its Library row and in the Source reader ("9 facts were left out: their figures did not
match the passage"), with the host's examples (at most eight, each with the figure as stated)
behind a disclosure (`DroppedFigures`; job reads run four at a time, once per finished job).
In the claim inspector a support whose figure World did not find says "Figure not found in the
cited passage"; its Open source carries the claim's passage when the host knows it, and the
reader then shows and marks that passage. A passage that does not fit the saved text, or a
saved section that does not start at the Source's start, opens the Source as before.
In a live World, “Mark as wrong” records a dispute on the selected claim.
“This did not end” is available when the claim has a reference ending and names
the claim that superseded it. The inspector reads the updated edge, shows
the date of the user's correction and offers Undo. Selecting an as-of date
shows the marks in force on that day and hides the editing controls.
Entity corrections share one release gate. The isolated development journey
enables personal aliases, joins, separation and undo of an eligible user join.
The claim inspector offers "Tell Loupist this is wrong" for a claim in any state: it
puts the claim's proposition, its dates and its Source titles, quoted, into the composer
of the current research session (a new one when the current Chat is Bot or none), with
the caret after "This is wrong because" (`claimCorrectionDraft`). Nothing is sent; what
the user sends is an ordinary message.
"Learn about this" in an entity's inspector and "Keep this page current" on a Lens
subject page (`LearnRequest`) send Bot the user's request naming the entity or page and
open Bot, where its learning program proposal card arrives. The request carries none of
Bot's composer draft, pins or as-of date and waits until Bot is idle and has a model. Both
are disabled, with "Needs an AI account" or "Memory saving is off" under them, when
`learnBlock` finds no AI account or Memory reading or saving off.
World follows the latest published revision, including when opened from an
older link. If a detail or search result is newer than the canvas, the page
refreshes the overview before showing that result. Selection and scope stay
open, and What's new keeps the row being read as new changes arrive. Its event
read uses the overview's revision and ends at its latest recorded change. Busy reads retry twice
before showing an error. Try again gets the current World.
The sidebar World row shows the session spinner while a Source job is running,
queued Sources are ready to run, or World recovery is in progress. Its tooltip
and accessible name include the same Source count as the Library's Processing
filter when the host provides one. When processing needs the user, the sidebar,
World status line and Library show the reason. The sidebar keeps its ordinary
shortcut in that state. With no AI account connected at all (readiness note
`no_account`), they say "World is waiting for an AI account. Connect one in
Settings > AI accounts.", and World's status line, the Library and the Source
reader offer Manage AI accounts; "Choose another AI model" is for accounts whose
models exclude World's. Sources paused at their request allowance are counted
there ("3 Sources paused at the request limit"), and the status line offers Continue
all, which asks first, beside the World building settings control
([allowance](../knowledge/worlds.md#queue-and-interruptions)). A price-data Source
never reads as updating ([price data](../knowledge/worlds.md#price-data)). Connecting a provider refreshes the status with World
closed. The icon rail places the spinner in the corner of the World icon.
Reduced motion keeps the ring still.
The inspector's close control stays in the corner while the facts scroll. The kind chip stays inside that padding. History text wraps inside the column. The action footer is a sibling of the scrolling body, flush with the bottom of the column: an opaque raised bar with a hairline. History scrolls inside the body and cannot show under or below the footer. A linked history row grows with its text, so a long line does not sit on the metadata under it. The not-advice line is not in the inspector. Below 900 px the inspector opens as a bottom sheet, and that control stays inside the sheet. An entity's name leads its inspector: the kind and Following sit above it in the side column and follow it on the sheet's first line.
The application filter acts on the World canvas. It highlights the entities a
Lens was applied to and names them. It does not draw the Lens, and it does not
treat a claim line as an application. When every applied name is outside the
current scope, World says so and can show the whole World, instead of dimming
every visible name.
Library is a toolbar button. Saved sources, Journal entries, notes and scripts use rows that grow with their text. **More actions** contains Replay and List view, followed by **Export image (PNG)** and **Export replay video** under the Export label. Fit sits on the canvas beside the legend. List view is a checked item that keeps its name. The conversation’s List view button keeps its name when pressed. Escape in search closes an open result list first; with none open it reaches World. Closing an inspector returns focus to where the name was chosen (the canvas, a list row, search); a name opened from elsewhere returns focus to search. When the row leaves too little room (or World is 900px or narrower), the Scope segment folds into the Around menu, whose first section holds the three scope choices, and the Around button reads just the focal name ("TSMC ▾"). With no names yet, What's new, Filter and More are disabled and the empty World offers Ask in Chat and Add source.
Search, filters, a list fallback and Fit support navigation; camera/selection and
Library state are retained per Loupist. Opening World, or drawing its first names,
frames every shown name in the area the inspector, status pill and legend leave free,
each dot whole and the outermost 24 px from that area's edge;
a selected name is the centre of that framing as soon as it is drawn, with the zoom
chosen so the rest still fits around it. A camera saved for the scope returns only
while at least half the shown names sit in that area at no less than half the fitted
zoom; otherwise World frames again. The camera moves only once the canvas element
has the measured size, and until the person pans, zooms or selects, the opening view
or a Fit is framed again whenever the canvas or its free area changes size, so it is
framed for the size the page settles at. The opening view also waits, for about two
seconds at most, until the renderer has given every shown name a position, and framing
leaves out a name without one: a single such name made the whole camera NaN in WebKit,
which drew only lines in the top-left corner. A later selection only pans.
The Library, What's new, a bottom-sheet inspector or a reader sheet covers part of the
canvas; `MapCanvas` measures what each covers into `--map-covered-*` and `--map-overlay-bottom`
on the stage, and the status pill, key strip, Fit, hover tooltip and filtered-results message
sit in what is left (`e2e/map-layout.mjs` checks this in preview captures and the native
smoke). A panel counts where it lands, not where its slide-in draws it, since nothing resizes
when it arrives. A camera move made while another still eases ends after it, so a reframe for
a panel opened during a Fit is not undone when the Fit ends. With no names there is no canvas
to measure, so the empty World's message moves beside the Library by the Library's width. Use in Chat attaches a draft reference;
opening a reader does not itself deliver evidence to the model. Sources can be
added as Text, File or Link; link-only saves do not fetch the page.

Each sidebar visit starts on the whole World. Returning from Chat preserves the open inspector and list view while clearing the anchor. If the Library reader was open, it returns to the same source or note alongside the graph. Selecting a visible node opens its details.
**Show its connections**, a search result or an entity link centers World on that name and its direct links.
The Around menu also offers followed and recent names and **Pick in World**. The two local
scopes require a center. **One step further** adds a second hop, bounded at 150 names (the center,
its first ring, then second-ring names by degree). **All** clears the center and keeps any open details.
Replay uses the whole World and returns to the current scope when closed. What's new lists changes across the whole World.
With the canvas focused, arrow keys
walk the focal's neighbors clockwise, Enter selects, Shift+Enter re-centers,
Backspace steps back (ten steps) and 1, 2 and 0 set the scope. On a scope or focal change, names leaving fade out and names entering fade in over 120 ms (instant with reduced motion); leaving names take no clicks while they fade. A drawing of at most
30 names labels every name where space allows. Label priority is the focal name,
then followed names, then the ten best-connected names; these stay named
when zoomed out and may lie across their own spokes. A Journal ring keeps its
ordinary place in that order; at a pane edge its name also tries the side toward
the drawing and shortens before it is dropped (`components/map/labels.ts`).
For the 1,000-name All view, keep relationship lookup for label placement indexed
by endpoint and reuse selection and learned-neighbor sets until their inputs change.
The native frame probe targets p95 at or below 33 ms without dropping those labels.

The World stage fills the space below its toolbar. The preview geometry check measures the page against the bottom of the app frame and checks that the legend and Fit stay inside the uncovered stage.

The canvas reads like a graph view. Each name is a round dot in its kind's colour (the
legend's tokens), sized by how many relationships it has; zooming in spreads the drawing
out, and a dot grows on screen to at most 1.5 times its radius (`DOT_ZOOM_CAP` in
`components/map/labels.ts`). Relationship lines stay one screen pixel wide and quiet.
Pointing at or selecting a name keeps it, its lines and its neighbours bright and dims the
rest, easing over 160 ms; the pointed dot grows slightly and glows. Names fade in with
zoom: the focal name, followed names, the ten best-connected names, a selection and its
neighbours stay named, the next best-connected names fade in between 0.6 and 0.85 times
zoom and every other name between 1.2 and 1.6 times, so labels never form a wall. On opening World, names spread out from the middle of their drawing and settle into place with a
spring over 700 ms; a name that arrives in an update grows out of a name it links to. In
the dark theme the best-connected names, and a lit neighbourhood, carry a soft glow.
Reduced motion draws the settled World and changes focus without easing. Between transitions
the canvas draws only on demand, so when the last running transition (settle, fade, glow,
pulse or replay) ends it draws one more frame: the canvas never rests on a frame from
part-way through, whichever of its timers or frames comes first. The layout itself
is computed once and frozen (`layout.ts`), so names keep their places across updates and
exports. A name pushes only on names within 200 layout units, so names without
relationships sit at the drawing's rim instead of in a far ring that Fit would have to
include. A claim from a name to itself (a value reported about it, `REPORTS`) is no
relationship (`isDrawnRelation` in `knowledge/mapItems.ts`): the layout and the canvas
leave it out, as do the relationship counts in World, chat materials and the answer
receipt (it still marks its name as new). As a layout link of length zero it put that
name at NaN, so its dot was not drawn and, in the dark theme, its glow threw and took the
canvas down.

What's new, replay and export are in [What changed](../knowledge/growth.md#in-world).

### World as of a date

**As of** in the toolbar opens a year, month and day field (1990-01-01 to today; no later
day is offered) and **Today**. The date belongs to this World view: a different Loupist or a
new visit starts on today. While a date is set, the overview and every World read under the
view (search, highlights, both inspectors, a claim's history and History) send it as `asOf`
([point-in-time answers](../analysis/point-in-time.md#point-in-time-answers)), and a banner
under the toolbar reads "Showing what was published by {date}. {n} later facts are hidden."
from the response's `asOfReport`. A date before the first Source shows the empty World with
that one line and no first-visit actions. Replay keeps its first-seen order. What's new
lists what this Loupist learned recently, so the toolbar leaves it out while a date is set
(`components/map/MapAsOf.tsx`, `WorldAsOfContext` in `useMapData.ts`).

The entity inspector sends the date to its Notes and its Thesis read as well and labels
each "As of {date}". A name the dated World does not hold has neither. A note shows the
summary it had at the end of that day and a Thesis the read its moves had set by then. Under
a date the inspector hides what writes: Learn about this, a Lens page's learning panel and a
principle's Edit and Archive. Open asset page still opens today's page.

**History**, in the entity inspector after its facts, lists the change feed about that name on the published axis
(`knowledge_world_changes`, `about: {node}`), oldest first, twenty rows a page with Show more;
each row names its kind and publication date and opens its claim. Under an as-of date the
host reads the feed of the World that had read only what was published by then
(`components/map/MapEntityHistory.tsx`).

Chat materials shows the names and relationships for the conversation, with counts such as "4 names · 3 relationships" and an "Open World →" button. The answer's
receipt line counts names and relationships added by that message (growth events
with its `originMessageId`); clicking either segment selects and highlights them
in the panel. World growth events carry a chat id only when the published
Source was saved from a Chat turn; a Source added in World stays unattributed,
and the receipt counts only events for that message.
While a reply runs, a step that read World nodes shows "· n in World" (the host
attaches the node ids of acknowledged World reads to the step, at most 32), and the
panel highlights those nodes until the run ends; names stay outside the glow.

A small filled warning dot at a node's upper right marks an entity touched by a
disputed claim, separate from selection and from the followed ring; the legend
shows a Sources disagree row while one is drawn, and a row for the highlighted
names while a Lens is applied, plus the red dashed conflict line when drawn. The inspector lists those conflicting
reports above Key facts, with source titles, dates and exact Source actions.
When an entity has a matched asset thesis, Facts also shows the current read and
a link to the asset page. Opening the inspector reads stored research by entity ID.
Incoming links in Facts and in the listed Relationships groups point from the
other name to the open name and retain the stored relation's meaning.
Reports that share a relation and the same role-labelled endpoints are one group,
because a World claim has no conflict-pair id. Explain the disagreement under them opens
a new topic Chat whose composer holds the entity, up to three disputed relations as pins
and a question, never sent. When the workspace covers the chat, that action closes
the cover so the draft is on screen. If the reader leaves before that chat exists,
the page they moved to stays, and the question and pins are still saved on the new chat.
A `world_read` whose view holds disputed claims adds
`sources_disagree` to its result (the claim count, up to eight entity ids and a hint to
show the difference with a [conflict card](../analysis/grids.md#grid-cells) instead of averaging or
picking one). Perspectives, principles and methods appear in the application filter,
including ones with no `applies_to` edge. The legend is a key strip across the bottom of the stage, open by default at every size, with a first-visit lead line while the World hint is unread. It lists at most eight rows
built from the kinds actually drawn, ranked by how many drawn names each covers,
with "Other" last, one row for the plain stated-relationship line, one row for the dashed ring around what you follow and, while a Lens
highlight is on, one row for the highlighted names; the
least-drawn rows fold under More.
Its band is always reserved so no node sits under it; in a narrow pane it hides while a name is selected. A collapse is remembered app-wide. World views of up to 60 names label every dot that fits. The status pill carries counts only; disagreement uses the disputed-line colour for the line, dot, count and legend. The stats chip carries the conflicting count.
A link card in the Bot opens World with `view.highlightEntityIds` set to the
path's nodes, seed first, so the same highlight that marks disputed names marks the
seed, each middle name and the far end; nothing else on the canvas changes.

## Code

- World / replay / export: `src/components/map/`, `src-tauri/src/knowledge/map.rs`, `src-tauri/src/commands/export_file.rs`
