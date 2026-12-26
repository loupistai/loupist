## My code

In the local project or folder workspace, write the requested script and verify its inputs against the requested source. Check the intended executable exists on that host. Use a command and a JSON array of literal arguments, with `--cwd` relative to the workspace if needed. Use `--workspace <id>` outside the workspace. Inspect the current list before registering.

```sh
loupist automations program list --json
loupist automations program register --name "Quote collector" --command python3 --args '["-B","-u","collector.py","--stream"]' --kind daemon --mode data --targets '[{"kind":"chart","id":"ABC-tape"}]' --json
loupist automations program show "$program_id" --json
loupist automations program logs "$program_id" --json
```

Use `--kind daemon` for a continuous process or `--kind scheduled --schedule "*/5 * * * *"` for a short recurring script. Schedules accept local cron or an interval such as `15m` while the selected host is running. Paper, live, data and research are labels only. Keep secrets out of arguments and logs. Local execution uses no model tokens unless the code invokes a model.

Check `show` first. Execution changes or removal interrupt a running program. Avoid changing the command to add a shortcut. Use that program’s current revision UUID. On conflict, reread before deciding whether to retry.

```sh
loupist automations program edit "$program_id" --expected-revision "$revision" --args '["-u","collector.py","--stream","--interval","15"]' --json
loupist automations program show "$program_id" --json
```

### Launch and recovery

- Link one or more existing chart IDs or portfolio books with `--targets '[{"kind":"chart","id":"ABC-tape"},{"kind":"portfolio","id":"paper"}]'`. Read the IDs from `chart list` and `portfolio list` in the same workspace. Links are navigation only. The script must write to those targets. Use `--targets '[]'` on edit to unlink.
- **Auto-start on launch** is off by default. Use a workspace executable or a direct Node or Python script. The desktop checks the approved files before resuming. Stop pauses automatic starts until the user resumes. Turning off auto-start revokes it. Programs normally stop on quit. If available, the user may opt into continued background operation and login restoration per program.
- Loupist checks a SHA-256 digest covering the command, arguments, directory and identified local file bytes. A mismatch blocks the automatic run and shows **Changed · Review required** until reviewed. Execution changes clear approval. Imported dependencies may still change. Keep checkpoints and rotating logs in separate data files outside approved inputs. A changing file passed as an argument can invalidate approval.
- Launches use an allowlist of system, home, temporary directory and locale variables, absolute PATH entries and the managed launcher variables below. Secrets exported in `.zshrc` are unavailable. Have the user configure a protected credential source the program reads directly. Never print credentials.
- An approved background daemon can retry after failure. Treat every start as repeatable. Check durable results before repeating any external operation. Leave an uncertain result pending. Handle transient disconnects in the program with exponential backoff, for example 1, 2, 4 seconds up to 60 seconds plus jitter. Reset after a stable connection. Re-read `chart read-selection`, check `feed.streamId`, backfill missing bars in chronological order, and resume the same stream at `feed.seq + 1`. Checkpoint only acknowledged batches. Scheduled jobs should exit after one pass.
- Handle SIGTERM on POSIX by stopping new work, saving a checkpoint, closing the feed and exiting promptly. Checkpoint regularly in case of forced termination, including Windows job shutdown. Use unbuffered logging (`python3 -u` or `flush=True`). Only the last 16 KiB of combined output is retained.

## Connect the script

The managed process receives `LOUPIST_CLI_COMMAND` and `LOUPIST_WORKSPACE_ID`. Invoke that launcher with literal arguments and `--workspace`. Do not depend on arbitrary shell variables. Keep diagnostics separate from data.

- For quotes, read `loupist skills get loupist-assets` to select the exact listing and `loupist skills get loupist-chart` for `chart stream`, sequencing and backfill.
- For account sync, follow `loupist skills get loupist-portfolio`. Use a separate live book and independent `portfolio stream --stdin --json` pipe per account in one bridge. After each committed frame, advance `seq` and use the returned revision. Live marks keep the same revision. Add `--marks-only` for a writer that must never change holdings.
- When Knowledge is enabled and the user wants to record verified findings, send one UTF-8 structured JSON or tabular artifact of up to 1 MiB as shown below and check the receipt for blocked rows and conflicts.
- For an explicit request to call an existing chat, read `loupist skills get loupist-execution`.

```python
import os, subprocess
from pathlib import Path

subprocess.run([os.environ["LOUPIST_CLI_COMMAND"], "knowledge", "ingest",
                "--workspace", os.environ["LOUPIST_WORKSPACE_ID"], "--stdin", "--json"],
               input=Path("report.json").read_bytes(), check=True)
```
