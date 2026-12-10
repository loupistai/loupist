# Native tool permissions

What a native file tool (`read`, `ls`, `find`, `grep`, `write`, `edit`) and `run_python` may do in one Chat reply. Rust decides file calls from the target's path class and whether the reply has read third-party text. Nothing asks the user. File tools work inside the admitted folders. `run_python` stays allowed after third-party text and in unattended runs, without a permission card. Disallowed file calls are refused with a `next` that tells the model what to do instead.

The file policy is one pure module,
`apps/loupist/src-tauri/src/agent_harness/native_policy.rs`. The extension
(`apps/loupist/agent/workspace-tools.mjs`) asks `native.authorize` before every
native file execution with the resolved file (`read`, `write`, `edit`) or the resolved search
root (`ls`, `find`, `grep`; the workspace by default).
`AppToolExecutor::native_authorize` (`commands/tool_executor/workspace.rs`) parses the
request once and decides. Unattended runs refuse native file tools before this policy
(`briefings/policy.rs`). `run_python` is not part of that refusal. A trigger evaluation is a separate entry: sealed snapshot, no workspace, no attachments, scratch only, at most 20 seconds a round. In this build the sealed read serves `followed` and `price` only; any other call, including the web, is `not_approved`.

There is no agent Bash tool. Model code does not get a shell, the host Python, or a JavaScript runtime.

The host's private Pi bootstrap uses a mode-0600 file, opened without following
symlinks and removed after the extension reads it. Its runtime/workspace metadata
remains limited to 64 KiB. A separate, optional continuation input (current request
and full turn envelope) is limited to 512 KiB; encoded bootstrap JSON is limited to
1 MiB. Neither payload travels in command arguments or environment variables. The
extension restores this host input after compaction without turning a model-written
summary into authority ([context delivery](../agent/context-delivery.md#memory-and-context)).

## Exposure

| Exposure | When |
| --- | --- |
| Clean | No third-party text admitted in this reply yet. Returned history or retained material can raise the tier. |
| ThisTurn | This turn raised the untrusted-text tier ([Untrusted text](untrusted-text.md)). |
| Custom | This turn read a custom-connection result. File rows behave as ThisTurn. `run_python` stays allowed. |

### Delegated research

Typed Bot hand-offs, including `research_open`, use the Delegated tool policy.
They inherit the Bot reply's final exposure, including reads delivered after the
hand-off was staged. Custom exposure restores the outbound pause and carries
Don't-save forward when the source connection applied it. The recorded connection
identifies the source of the restriction and does not grant access to it.

A verified World link opened with **Look into it** starts at ThisTurn on the
ordinary Session surface. It keeps the same tool policy as a user-started
Session, subject to that exposure and the host's exclusion of `ask_user`.
Rust applies the receipt before the broker or Pi starts. No host-started
research run can ask a question; the user can open it and queue a follow-up.

Only the actual stored user request supplies user-typed sites. The Bot's note
and the World link's names and relationships are context. A later interactive
turn that receives retained third-party hand-off context starts at ThisTurn
and uses the interactive tool policy.

## Path classes

A target declared under the bundled `skills/` root is checked for escape before
resolved-path matching: if `..` or a symlink resolves outside that root, it is Outside, even
when the destination would otherwise be admitted Workspace. Targets are resolved
(symlinks of the existing ancestor followed, `..` removed, a dangling symlink
followed to where it points, up to 40 hops), then matched in this order; the first
match wins. A link chain that loops or cannot
be read is refused for every tool. The extension's `canonicalTargetPath` resolves
the same way, so its write pin agrees with Rust. A root is found among the
target's ancestors by exact spelling or by the filesystem identity (`(dev,
ino)`) of an existing folder, and the rules below apply to the components after
it. A firmlink or a case alias of a root on a case-insensitive volume therefore
counts at whatever depth it spells the root, while on a case-sensitive volume
`~/RESEARCH` is another folder, or none, and is Outside. Names inside a root
(`AGENTS.md`, `skills`, `.ssh`, `.git`) compare without case.

1. Credentials: `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gcloud`, `~/.kube`,
   `~/.netrc`, `~/.git-credentials`, `~/.npmrc`, `~/.pypirc`, `~/.config/gh/**`,
   `~/.config/git/**`, `~/Library/Keychains`, the shell startup files (`.zshrc`,
   `.zprofile`, `.zshenv`, `.zlogin`, `.bashrc`, `.bash_profile`, `.profile`,
   `~/.config/fish/**`) and the container runtimes' folders, whole: `~/.docker`
   (its `config.json` credentials and Docker Desktop's `desktop/docker.sock`),
   `~/.colima`, `~/.lima` and `~/.rd` (Rancher Desktop). One table
   (`CREDENTIAL_HOME`) defines this class. Both the home spelling and its
   canonical target are protected, including a store symlinked into the workspace.
2. GitDir: inside the workspace, any path with a `.git` component (the `.git`
   file or folder itself and everything in it, a nested repository's too) and
   the `hooks/**` and `config` of a bare `*.git` or a submodule's
   `.git/modules/<path>`. Another repository's git directory is Outside.
3. BundledSkill: the sealed agent `skills/` root, including `SKILL.md` and
   supporting references. Native file tools may read, list and search it, never
   write or edit it. The adjacent prompt, extension and catalog are AppPrivate,
   even when the agent resources sit inside the workspace.
4. Instructions: workspace `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`,
   `.loupist/AGENTS.md`, `.loupist/config.toml`, Skill entries under `.loupist`,
   `.agents` and `.pi`, the global `AGENTS.md` and everything under the global
   `skills` folder.
5. Scratch: this run's `TMPDIR` (`<app data>/loupists/<id>/pi-runtime/<chat>/temp`).
6. Attachments: this Chat's attachment folder, which the host asks the model to read.
7. AppPrivate: anything else under the app data root (credentials, other Chats'
   runtime folders, `.pi/settings.json`) or under the Loupist's data folder
   `<workspace>/.loupist` (the database, other Chats' attachments, the activity
   log), except its `skills` folder.
8. Workspace: inside the selected workspace, the Loupist folder. A default
   Loupist is created inside the app-data namespace: its strictly nested selected
   workspace counts as Workspace, while its own `.loupist` store, other Loupists,
   runtime folders and the rest of app data remain private. Selecting the app-data
   root itself or a parent never grants access to its private contents.
9. Outside: everything else.

When user Skills are dormant, the host classifies the global and project Skill
trees and the bundled Skill Creator subtree as AppPrivate before matching
BundledSkill or Instructions. Native reads, writes and searches cannot use the
dormant files. The host still loads ordinary project instructions and available
bundled Skills.

## Policy table

| Tool | Class | Clean | ThisTurn, Custom |
| --- | --- | --- | --- |
| read, ls | BundledSkill, Instructions, Scratch, Attachments, Workspace | Allow | Allow |
| read, ls | AppPrivate, Credentials, GitDir | Refuse `protected_path` | Refuse `protected_path` |
| read, ls | Outside | Refuse `outside_workspace` | Refuse `outside_workspace` |
| find, grep | root contains the app data root | Refuse `protected_path` | Refuse `protected_path` |
| find, grep | otherwise | as read | as read |
| write, edit | BundledSkill | Refuse `bundled_skill` | Refuse `bundled_skill` |
| write, edit | Scratch, Workspace | Allow | Allow |
| write, edit | Scratch, Workspace: an existing file with another hard link | Refuse `protected_path` | Refuse `untrusted_text_paused` |
| write, edit | Instructions | Allow | Refuse `untrusted_text_paused` |
| write, edit | AppPrivate, Attachments, Credentials, GitDir | Refuse `protected_path` | Refuse `protected_path` |
| write, edit | Outside | Refuse `outside_workspace` | Refuse `outside_workspace` |
| run_python | | Allow, no card, including unattended runs and both exposure tiers. | Allow |

A file whose link count is above 1 has another name on disk, and the classes
see only the name the call used: `notes/alias.md` hard-linked to `AGENTS.md`
is Workspace. After third-party text its `write` and `edit` are refused with a
`next` that says to write a new file instead. Other access to multiply linked
files is refused with `protected_path`: another name could be a credential or
app database file. Ordinary single-link files are unaffected.

Every refusal carries a `next` for the model. `outside_workspace` says to ask the
user to attach the file to the chat or copy it into the Loupist folder, and the
Chat step says the same to the user, as `protected_path` and
`untrusted_text_paused` steps already do ([Chat turns](chat-turns.md)). A search rooted at the workspace is allowed, but Rust builds a bounded list of
individually admitted entries before listing or matching, opening each directory
without following links or non-cloud reparse points (`O_NOFOLLOW | O_DIRECTORY` on
Unix, `WorkspaceLocalAccess` on Windows) and reading ignore files from opened
handles rather than pathnames. Private subtrees, git metadata, links and special
files never enter that list; on Windows, directories or entries requiring cloud
hydration are skipped without triggering downloads and reported as truncated. Each Windows
directory walk opens a separate enumeration cursor relative to the held directory, so a
child admission check cannot advance an active listing. Local
ignore rules come only from admitted regular `.gitignore` and `.ignore` files; host
git configuration and `.git/info/exclude` are not read. `node_modules` is omitted.
Traversal stops at 10,000 visited entries, 2 MiB of metadata, depth 64 or five seconds
and reports truncation. Narrow the search root when the list is truncated.

An allowed file call returns the canonical target as `resolved`. Reads, writes
and edits also carry the file's `identity` (`{dev, ino}` as strings, `null` when
no file exists), plus `parent` (nearest existing parent directory and its
identity) for writes and a single-use `grant_id`. When `brokered_io` is active,
Rust binds the run's root identities (`workspace`, `scratch`, `attachments`, and
bundled `Skills`), revalidates the root and admitted `parent` identity before
creating any missing parent directories, and executes probe, read, access
checks, exclusive create (`O_CREAT | O_EXCL` / `FILE_CREATE` for new files), and
identity-verified in-place truncate-and-write through the opened regular-file
descriptor rather than reopening pathnames in the Node extension. Write content
is transmitted once in the broker I/O write frame and stripped from persisted
chat traces, and brokered `read` and `grep` I/O responses propagate export-trust
`untrusted_text` delimiters derived directly from the opened file bytes. Because
edits overwrite an existing handle in place after verifying its identity,
concurrent readers can observe partial contents and a mid-write I/O error can
leave the existing file truncated or partially written. In legacy non-brokered
test fixtures, the extension verifies the opened descriptor's identity, regular
file type and link count before reading or truncating and refuses a
last-component symlink. `ls` and `find` use the admitted handle-enumerated list.
`grep` opens only listed files through anchored directory descriptors, checks each
descriptor, and passes it to `rg` as stdin with no filesystem search arguments or
ambient configuration. Its output is capped at 50 KiB.
`run_python` runs in a separate worker process. It does not share the Pi process with file tools.

Three host tools also take a workspace-relative file: `workspace_capture` and
`dataset_import` read one, `dataset_export` creates one. Each call takes the
native decision for a `read` or `write` of the same path, so the Loupist's
private folder, git metadata, credential stores and hard-linked aliases are
refused as they are for the file tools. A capture reads what a native read may,
including this Chat's attachments. An import or export also refuses a path with
a dot-folder or dotfile at any depth (`.loupist`, `.git`, `.agents`, `.pi`,
`.env`), and an export never creates an instruction file, whatever the
exposure. `dataset_export` stays available after third-party text; without this
gate it could write that text where a later reply loads it as instructions
(`host_file_gate` in `src-tauri/src/commands/tool_executor/workspace.rs`).
A search skips an entry it cannot read and reports the list as truncated; only
an unreadable search root fails the call.

Native Web Research identifies HTTPS requests to `sec.gov`, `www.sec.gov`,
`data.sec.gov`, and `efts.sec.gov` with `Loupist <configured contact email>`.
The address comes from the SEC EDGAR connection in Settings. Direct SEC reads
require this setting. A cross-host redirect drops the identity, and a redirect
into another SEC host requires its own direct read. Native SEC requests across
all chats are spaced at least 125 milliseconds apart.

## Python execution

`run_python` is broker method `python.run` with permission always. The model sends `code` or a saved `script`, with optional `inputs`, `args`, and `timeout_seconds`. Code is at most 64 KiB. The timeout defaults to 60 seconds and cannot exceed 120. The worker is `loupist-python-worker` in the staged `python-runtime` resource. The host verifies the executable before spawning it; release builds ignore worker and runtime environment overrides and enforce the platform's bundle trust check. It hosts Wasmtime 50.0.1 and the pinned CPython WASI snapshot in `apps/loupist/python-worker/runtime.json` (ClayGendron/wasi-python v0.1.4). The host does not invoke native Python for model code.

Python code uses the bundled `loupist` module to read admitted data and Memory.
The Rust host verifies each request between worker starts, using the same grants,
as-of cutoff and third-party text policy as direct calls. Custom reads require
the current read-only Always approval inside an interactive turn. Web, write
and model calls are outside the exposure table. The worker has no host callback.
Only a completed worker round can request a replay. Partial request files from
stopped workers have no effect on copy-back.
See [Reads and replay](../capabilities/scripts.md#reads-and-replay).

Each call snapshots the allowed workspace files, this Chat's attachments and a scratch directory into a private host-owned tree. The guest sees `/workspace` as its relative cwd, `/attachments` for this Chat as read-only, `/scratch` for this run as writable, and `/usr/local/lib` for the runtime as read-only. Matplotlib's data directory is a separate read-only preopen. The snapshot omits dot directories recursively, app private roots, credentials, `.git`, symlinks, hard links, special files and nested instruction locations. Top-level workspace files are read-only. Writes are granted only for `outputs/`, which the host creates, and for existing non-dot top-level subdirectories the host allows. The worker never receives a live host directory as a writable WASI preopen.

The worker has no network and no DNS. TCP, UDP and IP name lookup are disabled, and every socket address check fails. It does not inherit the host environment. The guest environment is only `HOME`, `TMPDIR`, `MPLCONFIGDIR`, `MPLBACKEND`, `PYTHONTZPATH` and `OPENBLAS_NUM_THREADS`. There is no shell and no process spawn. The module's `host.call` import returns failure for every argument. Linear memory is limited to 512 MiB. The parent caps captured output at 64 KiB. The parent kills and reaps the child on cancellation and on the wall timeout, including a blocked sleep or a module load, and the worker exits if its parent dies. The wall timeout is the call's timeout. Until this worker and runtime have compiled once in the private cache (`python-cache/compiled`, recorded in `python-cache/compiled.id` when a worker ends by itself), it adds 180 seconds for that compile: the worker's guest clock starts only after compilation, and a first call on a busy Mac took 33-51 seconds to compile. Only one Python call runs at a time in an app process; queued calls can be cancelled and wait at most their requested timeout, plus the same 180 seconds while the cache has not compiled, since the call ahead may be that compile. A broker disconnect cancels the host-owned run without dropping its cleanup or file copy-back.

The offline packages include numpy, pandas, scipy, Matplotlib, statsmodels, scikit-learn and ReportLab. The guest cannot install a package or fetch one. macOS arm64 is the release host, Linux is a development host, and Windows x64 has an installed QA build. All use the same WASI snapshot and a native worker built for the host.

The Windows installer places `loupist-python-worker.exe` and the pinned data in `python-runtime/` beside the app. The app checks the installed files against its build-time manifest digest, retains the verified files during execution, and reserves runtime and worker environment overrides for unpackaged debug development. The signed release path also requires matching Authenticode signers. Windows launches the worker suspended and attaches it to a single-process Job Object before resuming it. The app closes the job on teardown, and Windows terminates the assigned worker if the app dies. The shared supervisor waits for the job to empty before it reads the results or copies changes back. Windows creates the compiled cache with an inheritable DACL for the app user and SYSTEM. Reopening the cache checks ownership and permissions and refuses reparse points before Wasmtime loads any compiled code.

Matplotlib discovers the bundled Gothic A1 Regular TrueType font in its
read-only data directory. Its default sans-serif list starts with Gothic A1,
and its negative tick labels use ASCII hyphens. Use
`seaborn.set_theme(font="Gothic A1")` when setting a Seaborn theme. To set the
font through `seaborn.set_style()`, pass `rc={"font.family": ["Gothic A1"]}`.
The bundle contains one Regular face. Use non-italic styling for Korean
Matplotlib labels.
ReportLab registers the face as `GothicA1` on first import from the read-only
runtime. It is the default for canvases, unstyled tables, and the paragraph
styles returned by `getSampleStyleSheet()` except `Code`. The aliases
`GothicA1-Bold`, `GothicA1-Italic`, and `GothicA1-BoldItalic` use the same
Regular face.

On macOS the worker is signed with the hardened runtime and `com.apple.security.cs.allow-unsigned-executable-memory`. Wasmtime 50 maps executable memory with W^X `mmap` rather than Apple's `MAP_JIT`, so that entitlement is required for the worker to run. The Loupist app binary does not receive it. Pi keeps its own entitlement file for the Node runtime. That file is not applied to the app.

Rust copies allowed guest writes back to the host, including writes made before cancellation or timeout. It reapplies the native path policy to every destination, including newly created names. Both backends open each name relative to a held directory and reject links, replaced parents and hard-linked files. Copy-back verifies the identity and content of each host file before replacing or deleting it. The host never extracts guest archives into the workspace. Unix preserves existing permission bits and removes incomplete new and replacement files after an I/O failure.

Windows separates filesystem admission into five explicit contexts:

1. **Traversal (`WorkspaceTraverseDirectory`)**: Intermediate directories inside a selected local fixed-NTFS workspace admit ordinary directories and eligible Cloud Files sync-root/placeholder folders while rejecting symlinks, junctions/mount points, and non-cloud reparse points.
2. **Local enumeration (`WorkspaceLocalAccess`)**: Files panel listings, native `ls`/`find`/`grep` walks, and Python snapshot input walks require locally available entries verified on opened/reopened handles (`CF_PLACEHOLDER_STATE` failing closed on API errors) and skip `OFFLINE`, `RECALL_ON_OPEN`, `RECALL_ON_DATA_ACCESS`, and unhydrated placeholders without triggering cloud downloads.
3. **Reads**: Admitted regular files (including eligible hydrated Cloud Files items) open relative to verified directory handles without following symlinks or non-cloud reparse points, checking file type and link count.
4. **Python staging and writeback**: Private snapshot staging uses an inheritable DACL for the app user and SYSTEM and creates guest directories matching the source directory's case-sensitivity setting (or explicitly refuses unrepresentable colliding trees prior to publication). In case-insensitive directories, a case-only file edit may resolve to the original leaf spelling recorded in the snapshot. Writeback verifies its parent, file identity, and original bytes before replacement. Workspace walks exclude private snapshot directories, hidden/system files, ambiguous Win32 names, the installation root, and worker/runtime trees. Existing files with alternate data streams (`Zone.Identifier`), reparse points, readonly, hidden, system, offline, or recall attributes are protected from edits and deletions, while benign `ARCHIVE`, `NOT_CONTENT_INDEXED`, `NO_SCRUB_DATA`, and `PINNED` flags (alongside owner, group, DACL, and creation time) are preserved across supported writeback replacements.
5. **Strict private & runtime paths (`StrictNoReparse`)**: App data, `<workspace>/.loupist`, scratch and attachment roots (which bind to their original directory identities before Pi starts), the compiled Python cache, the updater install-error marker, and verified Pi and Python runtime trees reject all reparse points unconditionally.

The host excludes app private roots, worker/runtime trees, and `.loupist` from snapshot inputs and copy-back. A missing, replaced, or reparse-point scratch or attachment root contributes no files.

Windows publishes a complete, flushed file from a temporary name without replacing an occupied destination. To edit an existing file it first moves the guarded original into a sibling `.loupist-pybackup-*` directory under its original filename. If publishing fails, it restores the original when its filename is vacant. A concurrent creation keeps its filename and the original remains in the backup directory. An interruption can leave the backup and a temporary file in the parent folder. Recover the original from the backup after comparing it with any file now at its original path.

The snapshot is limited to 2,000 files and 32 MiB. Large folders produce a partial snapshot: existing `outputs/` files first, then newer modification times, then path. Files that do not fit are omitted rather than rejecting the call. The result reports `snapshot_omitted_count`, up to eight `snapshot_omitted_paths`, and `snapshot_scan_truncated`; when a subtree could not be scanned, the count is a lower bound and the path ends in `/`. Omitted host files never become deletion candidates during copy-back. Snapshot selection retains at most 10,000 admitted entries and 32 directory levels; directory enumeration uses bounded candidate storage. Copy-back is limited to 256 changed files and 32 MiB, with an 8 MiB limit per file. Copy-back walks visit at most 10,000 entries and 32 directory levels; at most 256 writable roots, including `outputs`, are admitted. If the workspace already has an ordinary file named `outputs`, the call explains that it must be renamed before Python can run. Snapshot omissions and copy-back truncation are reported independently. Oversized output files and changed host files are reported individually so other allowed results survive. Removing or renaming an existing directory is reported as a conflict and leaves its original host subtree intact; remove individual files when needed.

Copy-back visits writable roots and directory entries in name order, descending
into each subdirectory as it reaches it. Within each directory it checks removed
files after the remaining entries. If the remaining walk budget cannot enumerate
a directory, copy-back stops there. The file and byte limits trigger the
truncation indicator when they cause a change to be skipped.

Copy-back records the digests of new and changed files as third-party text
when the turn has seen outside content, including through broker reads, a saved
script or a tagged snapshot file. A later read recognizes the same bytes in a
renamed or copied file.

## Renderer Content-Security-Policy

The window's page runs under `app.security.csp` in `apps/loupist/src-tauri/tauri.conf.json` (CSP).
Tauri attaches it to every page it serves from `tauri://`, so a signed build enforces it in WKWebView:

| Directive | Sources | Why |
| --- | --- | --- |
| `default-src` | `'self'` | Scripts, fonts and everything not listed below come only from the app bundle. There is no `'unsafe-eval'` and no `blob:`. |
| `img-src` | `'self' data:` | Bundled images and image bytes the renderer already holds as `data:` URLs: attachment previews, favicons, chart and map captures. |
| `style-src` | `'self' 'unsafe-inline'` | The bundle's stylesheets and React's `style` attributes. |
| `connect-src` | `ipc: http://ipc.localhost` | The Tauri bridge only. The page fetches nothing else; Rust reads the web. |

Tauri adds a nonce to the launch document's inline stylesheet. With a nonce in
`style-src`, Chromium blocks dynamically inserted, unnonced style elements.
The Vite build extracts the styles shipped inside `force-graph` and
`float-tooltip` into the World canvas chunk's same-origin stylesheet.

The renderer creates no object URLs. A file the user picks, drops or pastes is read once with
`FileReader` into a `data:` URL, which is its preview, its saved draft copy and what `chat_send`
receives (`prompt-input.tsx`); a `blob:` image or a `fetch` of a `blob:` URL is blocked. Code does not
evaluate strings: the AI SDK's zod runs jitless (`src/lib/zodJitless.ts`, imported first by both
entry points) and Vega charts use the expression interpreter (`ast: true`).

Desktop `tauri dev` loads the Vite server directly and Tauri attaches the policy only to its own
`tauri://` responses, so a development window, the native suites on Vite and the design preview run with
no policy at all. The release renderer (`apps/loupist/e2e/release-renderer.mjs`) serves the built pages
with the configured policy plus a `report-uri` and fails a run on any violation.
To check the World preview against WebView2's additional style restriction,
serve the built preview with `style-src-elem 'self'` as well.
the web gate's `release-policy` step (Chrome, core scenarios) and `npm run test:native:release`
(WKWebView, [Release renderer](../../apps/loupist/e2e/README.md#release-renderer)). Run both when the
policy or what the renderer loads changes. Add a source only when a feature cannot work without it,
and record the reason in this table.

## Residual risk

- Python can modify files in an authorized workspace subfolder. That includes `outputs/` and any existing non-dot top-level directory the host grants. A file there may be instructions for another program, such as a build script or a hook outside `.git`. This boundary does not make those programs safe to run later.
- The worker's hardened runtime still allows unsigned executable memory. A bug in Wasmtime, Cranelift or the WASI engine can use that mapping. The entitlement is on the worker binary only. It is not on the Loupist app.
- The CPython standard library inside the sandbox can still read the granted preopens and can spend the memory and time budgets. Those budgets do not stop an engine bug.
- The 512 MiB cap covers guest linear memory, not the worker's resident size. Compiling the fixed runtime adds host memory and CPU costs; the private compiled-module cache reduces subsequent startup costs. Calls run serially to prevent parallel compilers multiplying that overhead. The snapshot and copy-back byte limits do not impose a live guest disk quota: temporary writes can use disk space until the call ends and its private tree is removed.
- File changes that the host copies back survive cancellation. Path checks and execution are separate operations. Another Chat or a local process can change a path during the call. Copy-back refuses a host file whose contents changed. Brokered native file operations anchor relative opens to retained root handles and verify existing parent identities without following symlinks, while on POSIX an already-open directory descriptor follows a concurrent OS-level `rename()` of that open directory by another local process with write permission on its parent; neither boundary freezes the rest of the machine.
- Hard-link checks on file tools run at authorization. Another local actor can change link topology afterwards. Descriptor checks also refuse a newly multiply-linked file.
- A Python snapshot containing exact bytes tagged as third-party exports raises the untrusted-text tier when its result is delivered, and its stdout/stderr are delimited. Without guest read tracing this conservatively applies even if the program did not read that file. Derived copied-back files receive content-addressed tags before publication, so later reads preserve the boundary. Ordinary calculation output and unclassified local files do not raise the tier. A new reply starts clean unless admitted history or retained results raise it. The user's next message does not erase injected text from conversation history.
- The web-fetch boundary limits direct `web_fetch` targets. It is not a general exfiltration firewall. See [Untrusted text](untrusted-text.md).
- Pi and Python runtime verification runs fresh per-launch manifest and directory-membership digest checks against build-time digests and retains non-mutating, non-reparse read-shared file handles and non-deleting directory handles on Windows without changing installed directory permissions or DACLs, so an abnormal exit cannot leave an installation unreadable or mis-permissioned. Because the default Windows NSIS `currentUser` installer leaves the user installation directory writable by the same OS user's processes outside Loupist, preventing additions inside the installation tree by same-user processes requires a deployment-protected installation root (such as `Program Files`).
