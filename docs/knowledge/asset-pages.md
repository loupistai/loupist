# Asset pages

## Asset pages

A Loupist keeps one asset record per catalog asset ID. Its Agent Brief opens
inside Following and shows the name and reference fields, the stored price,
recent facts and the latest read, related research and tracking, and its link
to World. The record, its research and its saved price read belong to that Loupist.
Another Loupist that follows the same asset keeps its own record
([What you follow](follow.md#what-you-follow)). The brief's Follow changes the
current Loupist's follow. The asset record and research remain available by ID
after unfollowing.

## Open and match an asset

The renderer sends an asset ID when opening a brief. A saved link can fall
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
or ambiguous ticker opens a brief with the corresponding notice.

## Saved price reads

A price originates in a retained native or bundled read in the current
turn. With Memory saving enabled, the agent calls `price_read_save` with the
asset ID, the receipt's `citation_url`, and JSON Pointers to the selected
fields. For array results it selects the rows first, then applies field
pointers within each row. Rows need parseable dates, preferably ISO. The latest
parsed date or time selects the price, and the same parsing dates each stored observation.
The observation keeps the kind identified by the selected provider field, such as
close, adjusted close, last, bid or ask. A generic `price` field leaves the kind unknown.

The host checks that this turn acknowledged the result, that its original
route is eligible for unattended read access, and that the retained payload
contains a finite scalar and a stated date. A canonical decimal string can
supply a scalar. The receipt and dataset preserve the source value. The
tool echoes the staged value. The host holds the extracted price, historical
observations and replay arguments in memory throughout the pending save.
It can commit them after the cited dataset receives a newer revision.

When Memory can save, the host applies the reply's follows in the catalog
before it checks the staged reads. It saves each read for the same asset ID
while that asset is followed and records it in the reply's Memory changes.
If that ID is unavailable, the receipt lists the price read under items
that were not kept. A followed asset with no saved read carries
`price_read: "none"` in the followed context and can get its first saved
read on a later reply.

The saved call keeps its route and arguments. An explicit history call supplies
historical price observations. When that call is omitted, the host builds the
series from the current call's rows and refreshes those points on replay if the
current call uses a rolling window. A rolling window updates two designated
ISO date arguments. The series keeps one point per stated date.

### Price currency

The stored price records `currencySource`. `result` means the read states the
currency (its `fields.currency` pointer), a quote for the same symbol in the
saving reply stated exactly one three-letter currency, or the read's symbol is
one pair whose suffix is a canonical ISO 4217 quote currency (`BASE-QUOTE` or
`BASE/QUOTE`). The base is not read as a coin or a ticker. A list of symbols, a
suffix that is not that canonical code, and a minor-unit spelling such as `GBp`
stay unknown until a later source supplies one. The saved read keeps a same-reply
quote currency as `quotedCurrency` for its repeats. `listing` means none of those
stated a currency, and the asset's listing names an exchange whose venues quote one currency in
major units: an OpenFIGI code of the US, Korean or Japanese venues
(`finance_data/openfigi::listing_currency` reads the bundled directory's
country), or NYSE, NASDAQ, Nasdaq or New York Stock Exchange. The same function
also accepts a closed, case-insensitive set of Korean domestic equity boards:
`KS`, `KP`, `KQ`, `kospi`, `kosdaq`, `konex`, `KOSDAQ SE`, `Korea KOSPI SE`,
`KSC`, `KOE`, `South Korea`, `대한민국`, `코스피`, `코스닥` and `코넥스`. A bare
ticker does not imply a currency. Venues that quote several currencies or minor
units stay unknown. KIS domestic equity prices (`domestic_stock.inquire_price`,
`inquire_daily_itemchartprice` and `inquire_daily_price`) state `KRW` on the
normalized result. Overseas quotes keep the provider's `curr`. Index levels stay
unstamped. `none` leaves the currency empty. Among the key-less providers, a
yfinance quote states `currency` and `exchange`, and yfinance, Cboe and TMX
price histories state neither. Asset search returns an exchange and no currency.

The Agent Brief, the Following list, and Bot's tile write "Currency unknown"
after a price whose currency is `none`. An index level whose security type is
`Index` and whose currency is empty shows the figure alone on the Agent Brief,
its receipt, and the Following list. The price's receipt adds a Currency row
for `listing`.
`price_read_save` echoes the price with its source and a `currencyNote`. A saved
read without a recorded source reads a stated currency as `result`. One without
a currency gains one on its next repeat, when the symbol names an ISO quote
currency or the listing has one. The asset page, `model_read`, the Python saved-price read, and the Following
list apply that completion through one in-memory helper when they read an
already saved price, and do not rewrite the row. The helper leaves an index
level unitless: security type `Index` or `Equity Index`, or a KIS index price
operation (`inquire_index_price`, `inquire_daily_indexchartprice`,
`inquire_index_daily_price`, `inquire_time_indexchartprice`), does not gain a
listing currency. A listing currency already saved on that index is cleared in
memory, and the stored row is left unchanged. A currency the result already
states is kept. A follow that
records raw `kospi`, `kosdaq` or `konex` stores `KP`, `KQ` or `KONEX`, and does
not replace an OpenFIGI figi. Matching a follow treats one ticker on equivalent
boards as the same listing: `kosdaq`, `KQ`, `KOSDAQ SE` and `코스닥`; `kospi`,
`KP`, `Korea KOSPI SE` and `코스피`; `konex`, `KONEX`, `KE` and `코넥스`. `KS`
is not `KQ`. The screen shows the venue name when the stored exchange or
`exchangeName` is a raw board id, including a canonical code whose name is still
`kosdaq`. KONEX uses the directory code `KE`, so the country is Korea and the
label stays `KONEX`.

## Host reads and refresh

On brief open the host repeats the current call with up to 15 minutes of
reuse. Retrying a failed quote requests a fresh result. Replay uses ordinary tool authority
with the Loupist's captured connection grants and records the returned
provider, value, date, currency and retained dataset reference. The Agent Brief
and Bot use the same stored value. The source chip in the brief opens the
receipt with the dataset ID, revision and available provider link. A repeat completes
the currency as the save did, including a quote-currency suffix on the requested
symbol ([price currency](#price-currency)).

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

The header shows the asset's localized name, ticker and listing, plus a pressed Follow
toggle. Removing a follow with active daily learning opens the daily-task dialog.
The header's Ask button opens this Loupist's Bot home, focuses the composer and appends the
asset's name and listing to the existing draft. This also works from an open research chat.
Close, Escape, or a click on the narrow backdrop dismisses the brief.

A stored price appears on one line with its currency, change from the previous confirmed
close when known, stated date and available provider. Older dates include the year.
The numbered source opens the price receipt, including the provider URL when available,
dataset ID and revision, currency provenance, and the exact stored value when rounded.
The receipt explains a missing earlier close. A failed or disconnected read keeps the
price and marks it as not refreshed. Try again or Open Connections is available in the receipt.
A missing price leaves room for research. An active lookup shows a short status.
The host continues automatic price setup and current-price replay on open.

Knowledge schema 17 stores a session's confirmed closing value separately from its
last observed price. An intraday bid, ask, open, high, low, adjusted close or last
price does not establish or replace that close. Offset timestamps use the listing
time zone and date-only bars retain their stated session date. The change shown in
Following and in the brief compares the current price with the latest confirmed
earlier close. Schema 16 observations keep their observed values after upgrade. Their
closing value stays unknown until a provider supplies a close.

Both price surfaces read stored points solely for the previous-close comparison.

The brief shows the World description, the latest read with its evidence and Undo
when available, and up to four facts or changes with Sources. The brief uses the same
status labels for World facts and changes, including the stated validity end date for
ended facts. An added or active fact is hidden only when its wording repeats a summary
clause after case, whitespace and final-period normalization. Summary formatting preserves
quantities and source URLs. An issuer header is omitted only when its name matches the
asset or World entity and its parenthesized fields contain identifiers. While World is reading
and there is no brief yet, the drawer shows
learning progress. Once idle, an empty brief offers an editable research draft. The drawer
refreshes its stored read when World finishes building. View in World opens the matched
entity with its full facts and history. Its link shows the supplier and customer counts
when available. “Not this company” unlinks the match.

### Figures

The World entity inspector shows a figures table under Key facts (`FiguresSection.tsx`).
It reads `knowledge_entity_figures` by World node ID through the cutoff projection.
Each row is one host row: a metric as the Source states it, with its currency, scope and a
basis other than actual. The renderer never merges two spellings of a metric. Columns are
the stated periods, in `periodEnd` order; a partial date sorts at the latest day it can
mean, a shorter period comes before a longer one that ends on the same day, and periods
without an end date follow in the order met (`figureGrid.ts`). A value is printed in the
interface locale with the row's currency and the cell's own scale, by the formatter that
prints calculation inputs. The metric column stays fixed while the periods scroll
sideways. The table opens at its newest columns. Each dated header shows the end date
and localized period kind, with raw stated periods available to assistive technology.
Undated or unknown periods keep the stated label. The first eight host rows appear
initially; Show all reveals the remainder. A dash marks a missing value.

A cell opens its passage. An ended cell is struck through under the current one and says
what replaced it or that it ended. History opens the claim's history in the inspector.
A cell whose figure the host did not find in its passage carries the saved-passage note that
answers use. The read shows nothing for 300 ms, then a loading line. A failed read offers
Try again. With no rows, the inspector says “No structured figures yet.”

In the World, the inspector's table reads at the World's as-of date, the one History and
the claim history read at, and says "As of" that date under its heading; with nothing kept
by then it reads “No structured figures by” the date.


### Bot on this asset

Tracking & research offers a summary of recent changes, research on drivers and risks,
and a tracking request. Each action opens an editable draft in this Loupist's Bot home.
After the user sends a tracking request, Bot proposes a task for review and confirmation.
The drawer lists related research sessions and tasks matching the asset's ID, trigger asset
IDs or case-insensitive subject name.

Attached tasks appear in priority order (awaiting confirmation, running/active, paused) with their compact local cadence, latest run/check outcome or hold sentence, and a trailing inline action: single-subject active/paused tasks offer Pause or Resume directly, multi-subject shared programs show a Shared tag and open in Schedule, confirmable or tested-check proposals offer one-click Turn on, and untested check proposals offer Review to open Schedule directly on the check's dry run. Unfollowed assets show a calm follow prompt with zero disabled switches or delegation buttons. Offline mode keeps local schedule controls enabled and adds a quiet note that Bot requests queue until back online. Loupist settings → Learning links to learning programs, names the default weekday time (06:30 in the viewer's time zone), and holds the daily learning allowance (`learning_daily_requests`, inside the background allowance; 0 turns learning runs off and says so; otherwise at least a light update's budget) and the cap of active programs (`learning_program_cap`, 1 to 150). Each saves on its own; the host's refusal shows under its field, worded from its reason and bounds.
