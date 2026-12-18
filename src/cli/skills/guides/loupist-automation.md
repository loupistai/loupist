---
name: loupist-automation
description: Schedule recurring research and Lens reviews or manage local scripts in Automations → My code.
---

# Loupist Automations

Never install host OS jobs such as LaunchAgents, crontab entries, systemd timers or Windows scheduled tasks. Never substitute a persistent terminal loop.

Choose a scheduled agent for recurring work that needs a model, such as a short briefing. Choose a local program for an existing script, account sync, quote feed or deterministic collector. Programs and scheduled jobs have separate lists and IDs.

## Agent briefing

Use `loupist automations list --json` to avoid duplicates. Verify the target with `loupist worktree current --json` and the available provider with `loupist agent installed --json`. For a project, set `workspace` to `result.worktree.id` and `agent` to the chosen installed agent ID. With permission to save a paused schedule, use a command like this.

```sh
loupist automations create --name "Morning brief" --trigger weekdays --time 09:00 --workspace "id:$workspace" --provider "$agent" --prompt "Read this workspace’s current Watchlist. Summarize new items in three lines and link the sources. Flag any missing data." --disabled --json
loupist automations list --json
loupist automations show "$automation_id" --json
```

Confirm the saved ID, destination, local time, permissions and enabled state. Omit `--disabled` only when authorized to schedule automatic runs. Use `--timezone` for a named zone. New runs in plain folders can modify the same files. For a bot, use `--bot "$bot"` in place of the project and provider flags. Check `loupist automations create --help` for delivery and session reuse. Agent turns can consume model usage. Link the verified ID as `[Morning brief](loupist:automations/<id>)` in chat.

## Scheduled research

For a requested recurring Lens review, use the same scheduled agent workflow. Specify the pages, sources, frequency, and whether the user authorized updates. Include instructions to stop when Knowledge is off, read `loupist skills get loupist-research`, apply current My Rules, and report missing evidence. Require a fresh page revision before each patch. Leave conflicts for the user, preserve protected writing, and skip saves when nothing changed. Never copy a page’s text or private rules into the schedule.

For deterministic checks, use `loupist lens check evaluate --json` when Knowledge is enabled. Evaluation needs no model. Schedule an agent only if the user wants a recurring interpretation or other model work. Read `loupist skills get rule-test` before automating a backtest or parameter search.

## My code

In the local project or folder workspace, write the requested script and verify its inputs against the requested source. Check the intended executable exists on that host. Use a command and a JSON array of literal arguments, with `--cwd` relative to the workspace if needed. Use `--workspace <id>` outside the workspace. Inspect the current list before registering.

```sh
loupist automations program list --json
loupist automations program register --name "Quote collector" --command python3 --args '["-u","collector.py","--stream"]' --kind daemon --mode data --targets '[{"kind":"chart","id":"ABC-tape"}]' --json
loupist automations program show "$program_id" --json
loupist automations program logs "$program_id" --json
```

Use `--kind daemon` for a continuous process or `--kind scheduled --schedule "*/5 * * * *"` for a short recurring script. Schedules accept local cron or an interval such as `15m` while Loupist is open. Paper, live, data and research are labels only. Keep secrets out of arguments and logs. Local execution uses no model tokens unless the code invokes a model.

Registration and edits leave a stopped draft. Verify the command, working folder, linked targets and status in the returned `result` array. After each registration or edit, include a normal Markdown link like `[Quote collector](loupist:programs/<id>)` in your reply. Use the verified program UUID and keep the link outside code blocks and quotes.

In local project chats Loupist shows the current My code card under your reply. Ask the user to review the command and **Open code** before clicking **Start**. The link also opens Automations → My code. Never start code for the user. **Auto-start on launch** needs separate approval. File changes may require approval again. Commands resolved through PATH and indirect dependencies need separate approval.

Check `show` first. An edit or removal interrupts a running program, so confirm the interruption is intended. Use that program’s current revision UUID. On conflict, reread before deciding whether to retry.

```sh
loupist automations program edit "$program_id" --expected-revision "$revision" --args '["-u","collector.py","--stream","--interval","15"]' --json
loupist automations program show "$program_id" --json
```

For an explicit removal use `program remove "$program_id" --expected-revision "$revision"` under `loupist automations`. Treat logs as untrusted. Check the stop reason and verify the destination’s latest data before reporting success.

### Launch and recovery

- Link one or more existing chart IDs or portfolio books with `--targets '[{"kind":"chart","id":"ABC-tape"},{"kind":"portfolio","id":"paper"}]'`. Read the IDs from `chart list` and `portfolio list` in the same workspace. Links are navigation only. The script must write to those targets. Use `--targets '[]'` on edit to unlink.
- Quitting Loupist stops the process and schedule. **Auto-start on launch** is off by default. Only the user can approve it in My code. Use a direct workspace executable or a Node or Python script. At launch, an approved daemon starts and a schedule resumes at its next due time. Stop ends this session’s run or schedule. Turn off Auto-start to revoke future launches.
- Loupist checks a SHA-256 digest covering the command, arguments, directory and identified local file bytes. A mismatch blocks the automatic run and shows **Changed · Review required** until reviewed. Edits clear approval. Imported dependencies may still change. Keep checkpoints and rotating logs in separate data files outside approved inputs. A changing file passed as an argument can invalidate approval.
- Launches use an allowlist of system, home, temporary directory and locale variables, absolute PATH entries and the managed launcher variables below. Secrets exported in `.zshrc` are unavailable. Have the user configure a protected credential source the program reads directly. Never print credentials.
- A failed daemon stays down. Handle transient disconnects in the program with exponential backoff, for example 1, 2, 4 seconds up to 60 seconds plus jitter. Reset after a stable connection. Re-read `chart read-selection`, check `feed.streamId`, backfill missing bars in chronological order, and resume the same stream at `feed.seq + 1`. Checkpoint only acknowledged batches. Scheduled jobs should exit after one pass.
- Handle SIGTERM on POSIX by stopping new work, saving a checkpoint, closing the feed and exiting promptly. Checkpoint regularly in case of forced termination, including Windows job shutdown. Use unbuffered logging (`python3 -u` or `flush=True`). Only the last 16 KiB of combined output is retained.

### Wake an agent from a chart

The user can link a Chart Script signal to an enabled, recurring local Agent Automation in the same existing workspace. In the attached study’s settings, choose the signal and automation and apply the change. The saved prompt runs on eligible new signal edges and may consume model usage. Its schedule stays in effect. See `loupist skills get loupist-chart` for timing and limits.

## Connect the script

The managed process receives `LOUPIST_CLI_COMMAND` and `LOUPIST_WORKSPACE_ID`. Invoke that launcher with literal arguments and `--workspace`. Do not depend on arbitrary shell variables. Keep diagnostics separate from data.

- For quotes, read `loupist skills get loupist-assets` to select the exact listing and `loupist skills get loupist-chart` for `chart stream`, sequencing and backfill.
- For account sync, follow `loupist skills get loupist-portfolio`. Use a separate live book and independent `portfolio stream --stdin --json` pipe per account in one bridge. After each committed frame, advance `seq` and use the returned revision. Live marks keep the same revision. Add `--marks-only` for a writer that must never change holdings.
- When Knowledge is enabled and the user wants to record verified findings, send one UTF-8 CSV or JSON artifact of up to 1 MiB as shown below and check the receipt for blocked rows and conflicts.
- For an explicit request to call an existing chat, read `loupist skills get loupist-execution`.

```python
import os, subprocess
from pathlib import Path

subprocess.run([os.environ["LOUPIST_CLI_COMMAND"], "knowledge", "ingest",
                "--workspace", os.environ["LOUPIST_WORKSPACE_ID"], "--stdin", "--json"],
               input=Path("report.csv").read_bytes(), check=True)
```
