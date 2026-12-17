---
name: loupist-portfolio
description: Manage live and paper books, sync exchange and broker accounts, verify positions and refresh valuations without adding revisions.
---

# Loupist Portfolio

A book holds local records shared across this profile’s workspaces. Loupist does not connect to accounts or place orders itself. Use the local owner’s project or folder workspace. Add `--workspace <id>` outside it. Keep read-only keys local and out of chat.

## Verify paper valuations

For public closes, match the listing, currency, session date and price basis. Find existing series with `loupist watchlist list --json` and `loupist chart list --json`. For a matching chart, check `result.source` and `result.last` with `loupist chart read-selection --object "$chart_id" --json`. Verify the last completed bar against the dated row in that source. Cite the source and date and use the observation time for each valuation.

For assets traded around the clock, match the chart’s venue and daily cutoff when available. A composite price can differ from a single venue’s close. Identify which one you used.

Intraday quotes and extended-hours trades cannot establish a regular-session close. Matching a price alone cannot identify a bar’s session. If sources disagree, check the venue’s closing record or a documented difference in basis. If the conflict remains, save the quantity, omit the disputed valuation and explain the discrepancy. Preserve existing marks until a correction is verified.

Only reported valuations enter portfolio totals. For cash held in its own currency, include the cash balance as both the quantity and the valuation amount. Check `loupist portfolio summary --book <id> --json` against the positions by currency and identify any missing marks.

## Connect multiple accounts

When asked to sync accounts, build one local bridge in the workspace with a read-only adapter per account. Use the user’s available APIs, SDKs or local data sources. Identify the actual accounts, position keys and units before writing. If a connection is unavailable, report which account is pending. Never substitute examples for account data.

Read `loupist portfolio list --json` first. Match `result.books` by `book` and `mode`, check `deletedBooks` for prior IDs, and create only missing books. Give each account its own stable ID, including multiple accounts with the same provider.

```sh
loupist portfolio create --book exchange-a --name "Digital assets" --mode live --json
loupist portfolio create --book broker-b --name "Equities" --mode live --json
loupist portfolio list --book exchange-a --json
loupist portfolio list --book broker-b --json
```

For each live book, keep a separate stream ID, sequence and revision. Start from `result.books[0].revision` after verifying the book. A newly created book normally starts at revision 1. A complete snapshot for an unknown ID at revision 0 creates a live book, so check the target every time. For paper records choose `--mode paper` explicitly.

1. Obtain the complete holdings and cash for one account, including every page, and reconcile any buffered updates at the provider’s snapshot boundary. Do not publish partial reads or convert timeouts or missing access into an empty account. A complete snapshot removes omitted positions.
2. Pipe one `portfolio.v1` JSON object per line to `loupist portfolio stream --stdin --json`. Use a dedicated pipe per account. Read one receipt before sending the next line. After `result.status == "committed"`, advance `seq` and copy `result.revision` into the next `baseRevision`, even when the revision stayed the same.
3. Apply ordered provider events or poll and reconcile. A delta replaces whole positions in `upserts` and names explicit exits in `removed`. Keep position IDs stable. A quantity change alone needs the rest of the row too.
4. On a gap, lost reply, stale revision, closed pipe or `resnapshot_required`, stop that pipe and reread the book. Check for concurrent edits. Reconcile with a complete fresh account read, use its current book revision, a new stream ID and sequence 1. Leave the other account running. Never reuse a sequence with changed data.

## Refresh live marks

For paper or live books, use the same `portfolio ingest --stdin --json` or `portfolio stream --stdin --json` frames. Changes only to `valuation`, `unrealizedPnl`, `quote` or observation times refresh Portfolio and advance the cursor without adding a revision, History entry or undo step. Adding or removing positions, changing quantities, cost basis or position details, and editing book metadata still create revisions.

For a valuation-only writer, add `--marks-only` to either command (RPC `investment.portfolio`, set `marksOnly: true` beside `frame`). This rejects book creation and holding changes with `holdings_changed`. Read the book again and reconcile. Keep the entire position including `costBasis` in each upsert. Omitting an optional field clears it. Use a delta with `removed: []` for a subset of positions.

## Wire format

These synthetic lines assume a newly created book. The second line refreshes the valuation at revision 2. The third changes the quantity and creates revision 3. Replace the times and revisions. Use Unix microseconds for `observedUs`. Supply decimals as strings with matching fractional scale. Each frame allows at most 1 MiB and 1,024 changes, with at most 1,024 open positions per book.

```jsonl
{"schema":"portfolio.v1","book":"broker-b","stream":"broker-b-1","seq":1,"baseRevision":1,"observedUs":1700000000000000,"kind":"snapshot","complete":true,"holdings":[{"positionId":"p1","name":"Example","unit":"shares","quantity":{"value":"2.50","scale":2},"currency":"USD"}]}
{"schema":"portfolio.v1","book":"broker-b","stream":"broker-b-1","seq":2,"baseRevision":2,"observedUs":1700000001000000,"kind":"delta","upserts":[{"positionId":"p1","name":"Example","unit":"shares","quantity":{"value":"2.50","scale":2},"currency":"USD","valuation":{"amount":{"value":"255","scale":0},"unit":"USD","currency":"USD","observedUs":1700000001000000}}],"removed":[]}
{"schema":"portfolio.v1","book":"broker-b","stream":"broker-b-1","seq":3,"baseRevision":2,"observedUs":1700000002000000,"kind":"delta","upserts":[{"positionId":"p1","name":"Example","unit":"shares","quantity":{"value":"3","scale":0},"currency":"USD","valuation":{"amount":{"value":"306","scale":0},"unit":"USD","currency":"USD","observedUs":1700000002000000}}],"removed":[]}
```

Use `positionId`, `name`, `unit` and `quantity` for every position. For cash include `"isCash":true,"currency":"USD","unit":"USD"` and put the amount in quantity. `costBasis` and `unrealizedPnl` use the valuation shape with their actual units. Omit unknown values. Never convert cost or P&L into a price.

To publish a live unit price to Watchlist, include `assetId` equal to the exact listing’s `chartId`, matching `market` and `currency`, and for example `"quote":{"price":102,"changePercent":1.2,"observedUs":1700000001000000}`. Use source observation times no later than the frame. Only live streams supply these quotes.

## Run locally

The managed program receives the CLI path and workspace ID. Use literal arguments. Load local configuration explicitly because arbitrary shell variables are not inherited. A minimal Python writer for one book follows. Run each writer independently, with its own failure handler following step 4.

```python
import json, os, subprocess

def publish(book, stream, revision, updates):
    command = [os.environ["LOUPIST_CLI_COMMAND"], "portfolio", "stream",
               "--workspace", os.environ["LOUPIST_WORKSPACE_ID"], "--stdin", "--json"]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True, encoding="utf-8") as pipe:
        for seq, update in enumerate(updates, 1):
            if seq == 1 and (update["kind"] != "snapshot" or update.get("complete") is not True):
                raise ValueError("A complete account snapshot is required")
            frame = dict(update, schema="portfolio.v1", book=book, stream=stream,
                         seq=seq, baseRevision=revision)
            pipe.stdin.write(json.dumps(frame, allow_nan=False) + "\n")
            pipe.stdin.flush()
            reply = json.loads(pipe.stdout.readline())
            receipt = reply.get("result") or {}
            if not reply.get("ok") or receipt.get("status") != "committed" or receipt.get("objectRef") != book:
                raise RuntimeError("Reconcile this account before resuming")
            revision = receipt["revision"]
        pipe.stdin.close()
        if pipe.wait() != 0:
            raise RuntimeError("Check the last receipt")
    return revision
```

Read `loupist skills get loupist-automation`. Check the existing program list to avoid duplicate collectors. Register the bridge once as a stopped draft. Ask the user to review and start it in Automations → My code. It runs locally while Loupist is open.

```sh
loupist automations program register --name "Account sync" --command python3 --args '["sync.py"]' --kind daemon --mode live --json
loupist automations program list --json
loupist portfolio summary --book exchange-a --json
loupist portfolio summary --book broker-b --json
```

After Start, check the program status and logs, then verify each book’s positions against its account, revisions, sequences, timestamps, stale status and valuation coverage. Keep totals separate by unit and currency. In chat link `[Digital assets](loupist:portfolio/exchange-a)` and `[Equities](loupist:portfolio/broker-b)` using the real IDs. Distinguish a stopped draft from a verified live sync.

## Single changes and recovery

- For an authorized immediate change pipe one frame to `loupist portfolio ingest --stdin --request-id <id> --json`. After a lost reply check `loupist portfolio list --request-id <id> --json` in the same workspace. Never reuse an ID with different data.
- For review first, use `portfolio propose --stdin`, `portfolio list --pending`, then `portfolio apply <proposal-id> --expected-revision <n>` or `portfolio discard <proposal-id>`. New marks can supersede a pending draft at the same revision to prevent approval from restoring old values. Reread the book and submit a fresh proposal for review.
- Inspect `loupist portfolio history --book <id> --json`, paging with `--before-revision <n>`. For an explicit rename use `portfolio rename --book <id> --name "New name" --expected-revision <n>`. Delete or recover the latest change only on request using `portfolio delete` or `portfolio undo` with `--book <id> --expected-revision <n>`. Check stale status and resnapshot when needed.
