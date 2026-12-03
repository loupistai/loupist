# Asset pages

## Asset pages

A Loupist keeps one page per catalog asset ID. The page shows the user's name
and reference fields, the price and chart, Journal reasons and lines, the
current read and its moves, and its link to World. The page, its research
and its saved price read belong to that Loupist; another Loupist that follows
the same asset keeps its own ([What you follow](follow.md#what-you-follow)).
The page's Follow reflects and changes this Loupist's follow only.
Unfollowing removes that follow. The page and research remain available by
asset ID.

## Open and match an asset

The renderer sends an asset ID when opening a page. A saved link can fall
back to its exact reference ticker. An unknown asset returns an error, and an
ambiguous ticker returns candidates.

The model's `asset_page_read` and `journal_save.thesis.asset` resolve an ID first,
then an exact reference ticker, an exact name, and a name containing the query.
Multiple matches at the selected step return candidates. Reference fields
describe the listing the user or agent chose. An exchange code and a supplied exchange name have separate fields. A code alone leaves the name unknown.

The read-only historical page carries revision zero. A read under a historical cutoff keeps the earlier reasons, lines and dated
moves. The current read, price, saved call and feed since the latest move are
available on live reads. While Sources are still being read, that feed says so
and does not say nothing changed.

### Saved links

A saved asset link resolves its ID, then its exact reference ticker. An unknown
or ambiguous ticker shows the corresponding notice with a route to Following.

## Saved price reads

A price originates in a retained native or bundled read in the current
turn. With Memory saving enabled, the agent calls `price_read_save` with the
asset ID, the receipt's `citation_url`, and JSON Pointers to the selected
fields. For array results it selects the rows first, then applies field
pointers within each row. Rows need parseable dates, preferably ISO. The latest
parsed date or time selects the price, and the same parsing supplies chart days.
The observation keeps the kind identified by the selected provider field, such as
close, adjusted close, last, bid or ask. A generic `price` field leaves the kind unknown.

The host checks that this turn acknowledged the result, that its original
route is eligible for unattended read access, and that the retained payload
contains a finite scalar and a stated date. A canonical decimal string can
supply a scalar. The receipt and dataset preserve the source value. The
tool echoes the staged value. The host holds the extracted price, chart
points and replay arguments in memory throughout the pending save.
It can commit them after the cited dataset receives a newer revision.

When Memory can save, the host applies the reply's follows in the catalog
before it checks the staged reads. It saves each read for the same asset ID
while that asset is followed and records it in the reply's Memory changes.
If that ID is unavailable, the receipt lists the price read under items
that were not kept. A followed asset with no saved read carries
`price_read: "none"` in the followed context and can get its first saved
read on a later reply.

The saved call keeps its route and arguments. An explicit history call supplies
the chart's historical points. When that call is omitted, the host fills the
chart from the current call's rows and refreshes those points on replay if the
current call uses a rolling window. A rolling window updates two designated
ISO date arguments. The chart keeps one point per stated date.

### Price currency

The stored price records `currencySource`. `result` means the read states the
currency (its `fields.currency` pointer), or a quote for the same symbol in the
saving reply stated exactly one three-letter currency. The saved read keeps that
quote currency as `quotedCurrency` for its repeats. `listing` means neither did
and the asset's listing names an exchange whose venues quote one currency in
major units: an OpenFIGI code of the US, Korean or Japanese venues
(`finance_data/openfigi::listing_currency` reads the bundled directory's
country), or NYSE, NASDAQ, Nasdaq or New York Stock Exchange. Venues that quote
several currencies or minor units stay unknown. `none` leaves the currency
empty. Among the key-less providers, a yfinance quote states `currency` and
`exchange`, and yfinance, Cboe and TMX price histories state neither. Asset
search returns an exchange and no currency.

The asset page and Bot's tile write "Currency unknown" after a price whose
currency is `none`. The price's receipt adds a Currency row for `listing`.
`price_read_save` echoes the price with its source and a `currencyNote`. A saved
read without a recorded source reads a stated currency as `result`. One without
a currency gains one on its next repeat, when the listing has it.

## Host reads and refresh

On page open the host repeats the current call with up to 15 minutes of
reuse. Retrying a failed quote requests a fresh result. Replay uses ordinary tool authority
with the Loupist's captured connection grants and records the returned
provider, value, date, currency and retained dataset reference. The asset page
and Bot use the same stored value. The source chip on the page opens the
provider URL or a receipt with the dataset ID and revision. A repeat completes
the currency as the save did ([price currency](#price-currency)).

A failed replay preserves the last successful price and marks the read
`failed`. Losing the connection marks it `needs_connection`. A later turn
can replace a saved read. A quote retry replays a failed saved read once before
asking the agent for a replacement. A burst of follows from the UI or an
explicit check can start a short delegated price-setup run for a followed asset.
Each Loupist can have one setup in progress per asset. The setup sessions remain
searchable and stay out of the sidebar's recent sessions. Each asset keeps its
latest two: the one that set up, or last tried to set up, its current read, and
the one before it to compare with when a working read breaks and a new setup
fails. Setup runs only for an asset without a working read, so an older session
is an attempt a later one replaced. When a setup run ends, and at startup, older
sessions are deleted through the user's Delete path (`release_sessions` in
`commands/assets/setup.rs`), which reads each session's assets from the JSON
line its request ends with. A session the user wrote in stays, as does one whose
request cannot be read; one with no request set nothing up and goes. Saved reads,
prices and Memory the run saved stay.
If any asset in the run still lacks a ready saved read when setup finishes,
Bot posts the run's reply as one message. The host reports failures during
startup or lookup in the app language, names the assets still missing a ready
read, and includes any explanation the run returned. A busy Bot receives the
message through its normal delivery pass. Setup sends no desktop notification.
`asset_page_get` and `asset_price_series` accept `storedOnly` for renderer
updates after `assets-changed`. World inspector supplies `entityId` to
`asset_page_get` for a stored thesis read.

## Thesis and World

Reasons and lines are Journal entries. `thesis_update` cites dated evidence
from the reply. The host checks the allowed step and verifies a line's
reported number against the cited result. A crossed line records a move and
can reach Bot as a host post. The user can undo the latest move and unlink a
World entity. See [Thesis](thesis.md).

## Reading the page

The header shows the monogram tile, the name in the interface language (`useAssetNames`:
the saved name, or a Korean listing's Hangul name from World; the page hands that name to
the app header, and the palette lists a followed asset by it, so one name stands for the
asset on the screen), then the reference ticker
and exchange (its supplied name, otherwise its code) when the asset has them, and Following or a Follow action (`asset_follow` by
id). Below 1024 px, where the ask
box falls under the main column, an accent "Ask {Loupist}" beside it moves focus to that
box; from 1024 px the box heads the side column and the button is not shown. With a long
name the actions wrap under the name instead of widening the page; the name takes two lines
before it is cut and shows whole under the pointer, and past 28 characters the ask field's
placeholder leaves the name out (its accessible name keeps it).

The headline, price receipt, Following rows and chart values use the same locale-aware
price formatter. A stated currency uses its standard fraction digits. Without a currency,
values of magnitude one or more show up to two decimal places and smaller values
show up to six significant digits. The receipt
names the quote dataset by instrument, provider, available read and observation day. Its Details disclosure contains the selectable dataset ID and revision. When rounding changes the value, it shows the exact stored number under “Stored value”. A stated quote kind appears before the date on the headline
and in the receipt, for example “Close · Nov 19”. A quote without a kind
reads “As of Nov 19”. A stated time adds the viewer's local clock. The provider
and source chip follow the date in the headline. The display currency adds
one "≈" line when the price has a currency (currency design §5). The saved read's state adds
one line, each with one action: `failed` keeps the last price with its date and says the
latest read failed (Try again); `needs_connection` says the read's connection is off for
this Loupist (Open Connections); with no saved read or price for a followed asset the page
offers Find a price. Opening a page lets the host replay the quote with 15-minute reuse.
Find a price and Try again call `asset_price_check` with the asset ID. Setup runs for
a missing read or a retry that still fails. The price line reports active setup. When
its action disappears, keyboard focus moves to the updated line. An unfollowed asset
asks the user to follow it first. When setup needs an AI account, the page directs
the user to Settings → AI accounts. Bot reports the reason when price lookup
cannot start or cannot finish.

Knowledge schema 17 stores a session's confirmed closing value separately from its
last observed price. An intraday bid, ask, open, high, low, adjusted close or last
price does not establish or replace that close. Offset timestamps use the listing
time zone and date-only bars retain their stated session date. The change shown in
Following and on the asset page compares the current price with the latest confirmed
earlier close. Schema 16 observations keep their chart values after upgrade. Their
closing value stays unknown until a provider supplies a close.

The chart reads `asset_price_series`: the optional history read's points, else the points
replays stored. When two or more points exist it offers the ranges the points can fill (1W to 1Y,
opening at the widest range available) and reads each point by its date and value; fewer than 20
points say so. A single day shows a one-day history notice. Zero points show the empty
history state. A separate history request can show a cached chart while loading, and
a failed read offers Retry price history. The headline and Following compare the quote
with the most recent earlier listing session available, across weekends and holidays.
Without an earlier close, both show that the prior close is unavailable.

The main column holds the chart, an AI-learning status card (with a spinner and Open World action
while World is actively building sources or reading pending records about this asset) or an
autonomous AI-learning empty research card (when World is idle and nothing has been learned about
this asset yet, offering unsent Bot drafts to research the asset or start regular learning). A matching
World entity with an empty change feed still offers these research actions. A placeholder fills the
column if its initial reads are pending and there is nothing else to show. When World finishes
building during a visit, the open asset rereads its stored page, figures, report comparison, and selected
change window. Read history follows (the Loupist's moves, newest first, each
with its date and sources, and the day the first watchpoint was recorded — ten rows, then Show all),
Figures (`AssetFigures.tsx`), recent World changes (`SinceThisRead.tsx`), and latest report
comparisons (`ReportChanges.tsx`).

The side column holds the ask box (a question goes into Bot's composer with the asset's name and
listing; nothing is sent from here; suggestion chips offer recent changes plus either Re-check
latest read when a read exists or Learn key drivers & risks otherwise), the populated read &
watchpoints card (`AssetThesis.tsx`: hidden when an asset has no read, watchpoints or watch
conditions yet so the page never asks the user to author an investment thesis from scratch; when
populated, shows the read on its four-step ladder after a recorded verdict move, otherwise “Not
reviewed yet”, with Undo for the Loupist's latest move via `asset_verdict_undo` by move id, plus
tracked watchpoints and change conditions as Journal entries), Bot on this asset (`AssetBotCard`),
and the World line when the page matched an entity: its supplier and customer counts, Open, and
"Not this company", which unlinks it (`asset_entity_set` with `entityId: null`).

### Figures

The main column ends with Figures (`AssetFigures.tsx`), and the entity inspector shows the
same table under Key facts (`FiguresSection.tsx`). Both read `knowledge_entity_figures`, by
asset id or World node id, through the cutoff projection; the page never computes a figure.
Each row is one host row: a metric as the Source states it, with its currency, scope and a
basis other than actual. The renderer never merges two spellings of a metric. Columns are
the stated periods, in `periodEnd` order; a partial date sorts at the latest day it can
mean, a shorter period comes before a longer one that ends on the same day, and periods
without an end date follow in the order met (`figureGrid.ts`). A value is printed in the
interface locale with the row's currency and the cell's own scale, by the formatter that
prints calculation inputs. The metric column stays fixed while the periods scroll
sideways.

A cell opens its passage. An ended cell is struck through under the current one and says
what replaced it, or that it ended, with History: the inspector opens the claim, where its
history is, and the asset page opens the claim's history under the table. A cell whose
figure the host did not find in its passage carries the saved-passage note that answers use.
The read shows nothing for 300 ms, then a loading line; a failed read offers Try again;
in the inspector no rows read "No structured figures yet", while the asset page hides an empty card.

In the World, the inspector's table reads at the World's as-of date, the one History and
the claim history read at, and says "As of" that date under its heading; with nothing kept
by then it reads "No structured figures by" the date. The asset page has no as-of date, so
its table reads the current World.


### Bot on this asset

A followed asset's sidebar (`AssetBotCard`) lists the live scheduled tasks attached to that asset (matched via `subjects.asset`, `trigger.args.asset_ids`, or case-insensitive `subjects.name`) alongside a Bot delegation entry point rather than equity-only preset switches. When nothing tracks the asset yet, the card invites the user to let Bot watch for major moves or run regular learning (`+ Delegate tracking to Bot`) and offers two asset-class-agnostic starter chips (major moves & catalysts, and watch conditions when conditions exist or regular learning otherwise); clicking any of them opens Bot with an unsent draft naming the asset and its ticker/exchange.

Attached tasks appear in priority order (awaiting confirmation, running/active, paused) with their compact local cadence, latest run/check outcome or hold sentence, and a trailing inline action: single-subject active/paused tasks offer Pause or Resume directly, multi-subject shared programs show a Shared tag and open in Schedule, confirmable or tested-check proposals offer one-click Turn on, and untested check proposals offer Review to open Schedule directly on the check's dry run. Unfollowed assets show a calm follow prompt with zero disabled switches or delegation buttons. Offline mode keeps local schedule controls enabled and adds a quiet note that Bot requests queue until back online. Loupist settings → Learning links to learning programs, names the default weekday time (06:30 in the viewer's time zone), and holds the daily learning allowance (`learning_daily_requests`, inside the background allowance; 0 turns learning runs off and says so; otherwise at least a light update's budget) and the cap of active programs (`learning_program_cap`, 1 to 50). Each saves on its own; the host's refusal shows under its field, worded from its reason and bounds.
