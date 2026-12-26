# Loupist knowledge store

One local SQLite file belongs to the host's private profile. The host opens it with `Store::open` and invokes one Rust method per operation. Keep the connection on the owning host. No RPC, CLI, renderer, provider, network, or scheduling code runs here.

## Opening an existing store

The SQLite application ID (0x41494531) and v1 fingerprint domains remain stable across product renames. The writer checks the header and exact schema inside each transaction. Ordinary opens admit version 7 and may initialize a new empty file during authorized setup. The host checks the pinned binary with the path-free `capabilities` command. Offline maintenance calls `Store::upgrade_stage` on a private working image of a verified version 1 through 6 database. The same immediate transaction verifies every schema step and the final access projection. Preserve the sealed recovery set until publication or recovery completes. A rollback to an earlier configuration revision never downgrades SQLite.

The reviewed version 4 compatibility case adds only a nullable `config.annotation TEXT` column to schema 3. Existing annotations stay on their original rows. Version 5 adds capture and observation trust, destination heads, revisions, graph rows, pins, Lens parents, receipts, import backups and change events. Run `node crates/loupist-knowledge/schema-manifest.mjs` to compare Node SQLite against the checked manifest. Regenerate with `--write` after reviewing a migration. Each supported layout uses the v1 fingerprint with domain `schema` over the `type, name, tbl_name, sql` rows of `main.sqlite_schema`, sorted by type and name. It includes exact SQL text and excludes data, root page numbers and the exact `sqlite_stat1` and `sqlite_stat4` table definitions created by SQLite.

An old supported version returns `Error::UpgradeRequired` on ordinary open. A higher version returns `Error::NewerData`. Altered layouts fail closed. Keep the database intact and use a compatible build. Never reset, replace, or lower its version. This deliberately narrows the previous family-wide assumption. Even another additive change requires review of its semantics and a preservation test before enabling writes. Host provisioning must verify version 7 under the grant write lock after native open. If the service becomes unavailable, stop delivery and retire active grants. Reconcile permissions before resuming, including any revocation that failed to persist.

## Journal recovery

Maintenance verifies historical World and Lens source journals before publication. The native transaction commits the destination head, imported revisions, pending requests and a completion record in `journal_import` containing the source bytes, SHA-256 and imported sequence. Failed imports roll back together. Reopen to retry.

After cutover, a consistent SQLite backup of `knowledge-v1.sqlite` contains the migrated journals without `changes.sqlite`. For a complete profile, stop all writers and back up the entire profile together, including SQLite sidecars, processing preferences, receipts and any journals awaiting migration. A divergent source blocks publication. Preserve both snapshots and reconcile the edits before retiring the legacy file.

Version 6 stores an audience ceiling, review eligibility and normalized payload in `revision_access` for every sealed source row. Historical chat markers remain private to the desktop. Only a fresh authorized chat save or explicit review can publish a project revision. Reads verify the projection and recheck live trust and pin authorization.

Version 7 indexes World predecessors by destination and predecessor. The offline upgrade retains the revision rows and access projections.

A reviewed save reserves, captures and appends in one transaction. Interrupted older reservations stay intact and cannot block unrelated saves. Retry the identical reviewed request to finish one. Never clear a reservation based on age, since the earlier capture may already own evidence.

## Host boundary

- Resolve the host and project or standalone bot from the authenticated route. Supply `Context` from the host, including workspace, viewer, session, actor and caller key. The host must authorize the caller for the operation and destination before entering the store. A supplied vault ID cannot authorize a source.
- Keep `set_access`, `bind_route`, `set_route_access`, `capture`, `remove_passage` and `confirm` private to trusted host code. Synchronize revocations before further delivery. Recheck access at delivery if the host queues results.
- Allocate opaque IDs using the host's stable identity map. A source ID is unique per host and owning source. Bind two routes to that ID only after verifying equivalence. Grant and capture separately for each viewer and route. Captures accept up to 256 KiB of explicitly permitted UTF-8. Selectors are half-open byte ranges. No provider discovery or substitution occurs.
- Route v1 calls to the methods below. Parse strict mutation DTOs directly, cap request bytes before decoding and reject unknown operations. Never log drafts or passages. Treat source text as data.

## Review and publication

1. `config` returns revision zero and blank settings for a new authorized scope. Workspaces of the same project share its head. Restricted and unsupported states withhold the document. Explicit off retains history.
2. `put_draft` takes a request ID, draft ID, expected draft revision (zero creates), base configuration revision, intent, questions and either an edit or a rollback target. Resume with `draft` in the same viewer, workspace and session. Rebase by submitting the edited proposal against the new head and last draft revision with a fresh request ID.
3. `preview` returns the before state, complete proposed draft and opaque SHA-256 preview hash. Show the scope and diff including removals. Only an explicit field view enables `Definition::display`. No external recipients or automation are supported.
4. After an authenticated user approves this exact review, the trusted host calls `confirm` with the chosen v1 `Apply` request. Use the same user context and unchanged request for `apply`. Rust recomputes the review, consumes the decision and draft, appends the revision and records the receipt in one immediate transaction. Publish invalidations only after success and deduplicate by scope and revision.
5. Retry a lost response with the identical mutation or retrieve `receipt` under the original principal. Reusing a request ID with changed input conflicts. Use `resolve` to open pinned evidence. A rollback to revision zero clears configuration. All rollbacks append a reviewed successor and leave permissions and tombstones untouched.

The v1 fingerprint is SHA-256 over compact UTF-8 JSON of `["aie.knowledge.v1", domain, input]` in the declared Rust field order. Text and line endings are preserved. Hosts should forward the returned digest unchanged. The SQLite application ID identifies the compatible schema family. Only additive migrations may preserve it.

## Optional identities and observations

Schema 2 adds empty tables. These operations work in blank and off scopes without enabling any definition, jobs or provider. Only a trusted host acting for a user may register a record. The host must establish authorship, permission to retain the full capture, the complete original record boundary and the user's intended operation before constructing `VerifiedOriginal`. The library checks the exact selected UTF-8 bytes and decodes one strict typed v1 JSON record. It cannot establish origin from shape or hashes. Keep excerpts, transformed data and ambiguous mappings as references outside this API.

- Allocate global asset IDs in the host's identity map as 32 lowercase hexadecimal digits. Keep allocation and reuse decisions off tool channels. `register_asset` binds an immutable identity digest to each host and ID. Every scope registers its own authorized original. A label or ticker never chooses an ID. `asset_candidates` returns authorized exact spelling matches in stable ID order, including multiple candidates. Timestamps filter identifier and listing validity. Register the issuer before its securities and securities before their listings. Security links preserve the supplied relation and underlying ID. Link paths are limited to eight edges.
- `review_identity` records a user-reviewed merge or split for a pair of the same kind. `identity_history` keeps both originals and the decisions accessible under current grants. No operation redirects IDs, coalesces evidence or modifies another scope.
- `record_observation` accepts a caller-selected stream and expected revision. Use zero for a new witness. A correction appends to the expected head, requires a new original, preserves all measurement dimensions and cannot move publication backward. Use separate streams for contrary witnesses. Exact retries return the existing revision. One selected record cannot count twice via another route or surrounding whitespace.
- Times are UTC microseconds since the Unix epoch. Validity and effective periods include the start and exclude the end. `observation_as_of` selects by effective instant and inclusive local recording cutoff. `observation_history` returns the authorized prefix through that cutoff. The store orders recording times strictly within a stream. Every contributing original and asset dependency must still resolve. A revoked or deleted correction blocks the affected result without falling back to an older reading.

An observation preserves decimal text and a fractional digit count. A leading minus is allowed. Exponents, JSON numeric amounts and mismatched scales are rejected. The limit is 128 digits. Supply `"nonMonetary"` or an explicit three-letter uppercase currency code. Units and dimensions carry no implicit conversions.

```json
{
  "version": 1,
  "measurement": {
    "assetId": "105b062aeb6142f2917d0824b082b094",
    "metric": "cost",
    "startUs": 100,
    "endUs": 200,
    "basis": "survey",
    "measurementScope": "main site",
    "unit": "per box",
    "denomination": { "currency": "EUR" }
  },
  "value": { "value": "10.5000", "scale": 4 },
  "complete": true
}
```

## Private assets and OpenFIGI reviews

Schema 3 adds an empty private journal. Opening a database never performs a lookup, rewrites a catalog identity, or promotes a legacy identifier. Even an identifier tagged `OpenFIGI` in an existing `Identity` is a discovery hint. The catalog APIs, observations and identity reviews retain their previous meaning.

Only the authenticated user on the owning host may use these Rust methods. A private record belongs to one host, project or standalone bot, and viewer across sessions and workspaces. Use private source routes for the user's originals and decisions. Keep their pins, IDs, hashes and lookup results out of agent context, shared documents and provider caches. Recheck permission on delivery. The store never sends a query, grants a permission or schedules work.

### Register and find

1. After the user approves retention, capture the complete typed record and call `create_local_asset(ctx, request_id, &VerifiedOriginal)`. The host store allocates 16 random bytes as 32 lowercase hex digits in the same host ID namespace as the catalog. It keeps the original private. No FIGI is required.
2. Use `asset_subject` with that ID or an existing scoped catalog ID. A subject has either a local extension or a catalog original. Register dependencies first. Unlisted securities can retain an issuer reference, class, series and rights when known. A new listing can refer to the same security and its market composite. Keep conversions on separate IDs. Crypto pairs reference ordered component IDs. Venue products reference a pair, venue and product type. Use separate IDs for native coins and tokens. A contract requires its network.
3. Use `add_asset_alias` with a separately approved original and `asset_aliases` to inspect provenance. `local_asset_candidates` includes authorized catalog matches, local names and aliases. It compares exact spelling and applies known validity at the requested instant. It returns each matching ID once and preserves ambiguity. Keep leading zeros, original script and market code case.

```json
{ "version": 1, "name": "라온칩", "kind": { "unlistedSecurity": { "shareClass": "우선주" } } }
```

```json
{ "version": 1, "name": "도자기", "kind": { "individual": { "category": "소장품" } } }
```

### Bind and revisit

Capture one `FigiReview` original after the user approves the exact target, identifier, level, action and prior revision. `review_figi` records a user selection or withdrawal. The example uses an illustrative local key.

```json
{
  "version": 1,
  "assetId": "105b062aeb6142f2917d0824b082b094",
  "level": "share_class",
  "expectedRevision": 0,
  "action": { "bind": { "figi": "BBG001S6K037", "field": "shareClassFIGI" } },
  "reason": "Reviewed the ordinary share class"
}
```

- `review_verified_figi` additionally requires a host-created `VerifiedOpenFigi` for the exact decision. The host must authenticate a direct response or verified archive and check the query, job correspondence, target, relationships, level and relevant dates before attesting. Pin the authorized query and select the complete matching row in the original response. Retain the verification time and rule version. Rust checks access, evidence times, the check digit and the exact response field. Only the host can establish origin or semantic equivalence. Never construct either trusted wrapper from a tool or an imported claim.
- Levels are `share_class`, `composite`, `trading_venue`, `crypto_asset`, `crypto_pair` and `crypto_product`. Preserve the source field separately. A primary `figi` alone conveys no level. Issuers, currency components and individual assets have no FIGI binding here.
- The first `bind` expects revision zero. A `correct` replaces the entire active link, including its verification state. The string `"withdraw"` ends it. Each action names the expected predecessor and appends one successor. A fresh bind after withdrawal must name that withdrawal. Never treat a retry receipt as the current link.
- `figi_history` resolves every revision through the inclusive recording cutoff. Each successor ends its predecessor's recorded interval. `figi_as_of` and `figi_candidates` first select the latest revision known by that cutoff, then check its evidence and effective interval. Missing validity remains unknown. An expired, inaccessible or withdrawn head never exposes an older binding. An independently evidenced correction remains readable if an earlier original disappears. Reverse lookup returns all authorized matches at the requested level, including duplicate local subjects. Check the returned evidence before use.
- Use a fresh request ID for each private write. Exact retries under the same scope, viewer, caller key and access epoch recover the original result even after restart. Reusing an ID with changed inputs conflicts. Writes require current pins. Reads require current grants and acquisition of the same immutable bytes, including all target dependencies. Rebinding or removing a passage can withhold results.

## Structured imports

Use `loupist knowledge ingest --stdin --json` for UTF-8 CSV or JSON. The workspace holds up to eight pending inputs (1 MiB each) for 15 minutes in memory. CLI input is restricted at rank 10. Only the desktop can attribute a file to an enabled MCP connection. The chosen rank (15, 30 or 40) never removes the custom connection restriction. Check the original file and digest before approving retention.

Use a comma delimiter, unique headers, a decimal point and no thousands separators. Supply a calendar `period` (year, YYYY-Q1 through YYYY-Q4 or YYYY-MM) or `date` (YYYY-MM-DD). Use one metric and value per row, or metric labels as columns with common dimensions. JSON arrays can inherit metadata from enclosing objects. For example

```csv
entity,ticker,venue,period,metric,value,unit,currency,scope,basis,lang,scale
주성엔지니어링,036930,XKOS,2024-Q1,매출액,1.250,통화,KRW,group,reported,ko,억
```

Listed and private companies need no prior registration. The example uses synthetic figures. Use `entity` for a name, `symbol` or `ticker` for a code, `lei` for an issuer, `isin` for a security, and `figi` with optional `figiLevel` for an instrument identifier. The import convention defaults to `trading_venue`. Other levels are `composite`, `share_class`, `crypto_asset`, `crypto_pair` and `crypto_product`. These are source claims and never create reviewed FIGI bindings.

When the source links a listing to a named World relationship, include both the name and the ticker. Preserve leading zeros, `venue` (MIC or a supported exchange name or Wikidata ID), `terms` and `quoteCurrency`. Qualified symbols include `036930.KQ`, `005930.KS`, `6758.T` and `VOD.L`. The measurement’s `currency` is independent of the listing. Optional identity columns may be empty on other rows in the same CSV.

Use an explicit `instrument` category for instrument checks. Crypto rows can include `network` and `contract` together or `network` alone. Instruments can carry `isin` and `figi`. They cannot carry `lei`. Use `metric` and `value` for custom measures. The codes `tvl`, `net_flow`, `market_cap` and `funding_rate` also work without a category.

A batch accepts up to 2,048 figures. The author worker replays the input against the current destination, generation, mappings and source rank. It commits the original once, with typed observations, asset candidates, byte selectors, row numbers, pointers and verified value pins in World revisions. These are imported witnesses. They do not authorize registering user-authored originals or merging catalog IDs. Ambiguous or conflicting identity leaves the whole batch uncommitted. Check `issues` for the failing row and reason. CSV counts the header as row 1 and JSON starts at record 1. Approved daily or minute price data creates a new chart.

The independent metric and unit tables share the language order in `number_scales_units.v1.json`. The starter issuer pack uses only [Wikidata structured data under CC0](https://www.wikidata.org/wiki/Wikidata:Licensing), with issuer labels, P1278 and P414 statements qualified by P249. Class terms, currency and display suffixes are local conventions. Run `node crates/loupist-knowledge/issuer-hints.mjs` to regenerate from the pinned revisions, or pass a directory of the corresponding Q-number JSON files. Review both output files. The loader checks the SHA-256 before use. Hints cover seven issuers and fourteen listings, without any guarantee of historical listing coverage.

For the larger issuer catalog, run `python3 crates/loupist-knowledge/issuer-pack.py DIR` against a local source snapshot. Only an intentional refresh needs `--fetch`. Review `data/global_issuers.v2.json.gz`, its SHA-256 sidecar and `data/issuer-sources.json` together.
