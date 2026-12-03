# Skills

Skills are procedures the model can load. They do not grant Memory permission or replace Lens records.

## Skills management

User-added Skills and Skill Creator remain in the code and are off in shipped builds.
Settings hides the Skills page, and a Loupist's settings and Chat offer the bundled
workflow list. When updating from 0.1.2, existing Skill files and preferences stay on
disk. The app neither lists nor loads them while the feature is off. Launch a local
debug build with `LOUPIST_DEV_USER_SKILLS=1` to restore management, workspace Skill
discovery and the original Skill write wording in the agent prompt.

The bundled `triggers` Skill states the check contract. Fixed app procedures are World (Skill id `world`), Lens (`lens`), Journal (`journal`)
and visualization (`visualize`). Built-in tools allowed for the turn are ready
without `capability_load`; data connections still load their tool inventories and
keep their grants and Memory permissions. Optional
workflows include research, financial analysis and file authoring. Four retail workflows, on by default, answer everyday questions
with every figure from `calculate`: `dividend-income` (history, payout, cuts, growth,
dated yield and record dates; Korea through `dart_dividends`), `fund-compare` (cost,
size, age, `holdings_overlap` and returns over one shared window; KRX ETFs by price
only), `why-it-moved` (the measured move beside the market, reported reasons, the
assistant's labelled reading and what isn't explained; used in a research session
or when the user picks it, while the Bot answers a question about a move as a
[quick ask](../agent/prompt.md#quick-asks-in-the-bot)) and `goal-math` (`goal_grid` over
several rates or `dca_history`, using only the numbers the user gives). The `filings`
Skill's `references/korea-statements.md` sets statement basis, periods and the Korean
disclosure and flow reads for KRX companies, and its `references/filing-changes.md` compares a filing with the one before it (`world_changes` with `between`, then narrative as text). In debug builds with user Skills available, Skill Creator starts off in each
scope until the user turns it on. Settings imports Skills directly. The included catalog in
`src-tauri/src/agent_harness.rs` is authoritative. Optional/custom Skills use scoped TOML enablement; see
[Scoped configuration](../runtime/storage-authority.md#scoped-configuration).

The bundled `deep-research` Skill is on by default. It asks the user to approve a
written research plan in `outputs/<slug>/plan.md`, records progress in that plan as
its checkpoint, and publishes a cited report that covers the evidence for and
against the conclusion. Selecting it is the deep research mode: the reply gets a
[time budget](../runtime/chat-turns.md#deep-research-time-budget).

The host seals the bundled `learning` Skill into each
[learning program](../knowledge/learning.md) run. Its instructions are also
selectable in research sessions.

The bundled file workflows use only `run_python` in the pinned offline WASI
worker: `word-documents` reads/writes `.docx` with python-docx, `presentations`
reads/writes `.pptx` with python-pptx, `spreadsheets` reads/writes `.xlsx` with
openpyxl, creates new workbooks with XlsxWriter, reads legacy `.xls` with xlrd
(`use_mmap=False` because WASI has no memory mapping), and handles CSV/TSV with
pandas. `pdf` extracts/copies pages with pypdf, extracts tables with pdfplumber,
and creates text PDFs with reportlab. Worker round-trip tests cover these operations.
Bundled figure and PDF fonts cover Korean (Hangul) and Latin through Gothic A1.
Chinese, Japanese Kanji, and Hanja fall outside that coverage. The file
workflows have no office renderer, OCR, format conversion or spreadsheet formula
recalculation. Python and attachment extraction provide file/page/sheet/slide locators, not
citation links. UTF-8 text/CSV up to 256 KiB can use `workspace_capture`; PDF and
Office originals need Add source and an exact saved Source read. The Word Skill id differs from `documents`, the Markdown
publishing capability. Settings owns imports; no model Skill downloads or installs
instructions.

When user Skills are available, Settings → Skills lists research Skills first and keeps Skill Creator, Add skill and Create skill under an Advanced disclosure (open while searching); a Loupist's Skills & connections list likewise puts Skill Creator last, under an Advanced heading. It offers search/filter, instruction/file details, toggles, reset,
owned-skill create/edit/delete and import. Personal Skills live at global
`skills/<id>/`; Loupist Skills at `<workspace>/.loupist/skills/<id>/`. Each has `SKILL.md`
with frontmatter and optional supporting files. Included and other-scope Skills
are read-only here. Duplicate names expose precedence rather than silently merging.
A failed initial catalog read replaces the loading message with the error; Reload
retries the read and restores the list without leaving Settings. The collection
filters are a keyboard-selectable radio group rather than tabs with missing panels.

Imports accept a local folder, single-skill ZIP or exact public GitHub folder URL.
They preserve resources and reject symbolic links, unsafe paths, included names
and existing destinations. Packages are bounded to 512 files and 16 MiB, with
folder depth at most eight. Public GitHub archives are also bounded; import does
not use credentials or execute installation hooks. Use a local checkout for private
material. Draft with Loupist opens an unsent scoped Skill Creator request in a new Chat.

Changes are read again at Chat admission and apply on the next turn. Unreadable or
malformed Skills are disabled and excluded from that turn. Flat `skills/<id>.md`
files use their filename as the fallback identifier and have no package display metadata.
Skills cannot grant connection access or Memory permissions. Their bodies/references load for the
requested operation; they do not install upstream plugins or office runtimes.
[Bundled provenance](../../apps/loupist/agent/skills/NOTICE.md) owns licenses and
adaptations. [Prompt and judgment](../agent/prompt.md) owns prompt/cache behavior.

Bundled Skill files and references are readable through the native file tools
under the sealed agent `skills/` root, including search/listing. They are always
read-only; the adjacent system prompt, extension and catalog remain private,
and a symlink or `..` cannot escape that root. The dormant Skill Creator
and user Skill paths are private to the host when user Skills are off.
The host allows writes to user-owned instructions and available user Skills
only before third-party text in the current reply.
