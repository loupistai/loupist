# Changelog

## [0.2.4] - 2026-12-10

- Settings shows which model builds each World. You can recover stalled work there and choose whether Loupist may switch to a model that charges for usage.
- Deep Research checks its report against the evidence it collected and keeps recoverable drafts after an interruption. Comparing two research sessions preserves what you were already typing.
- If a tool call hits the model’s output limit, Chat tries once to recover. If the reply still stops, you can see which steps finished.
- Worlds with 1,000 or more nodes lay out the map in the background so you can keep exploring. The World tab stays steady when it refreshes, and What’s New shows changes to the things you follow.
- Scheduled checks can run throughout the day, read from your approved custom MCP connections, and alert you just once when a condition is met. Expand a learning card to read text that was shortened to fit.
- While Bot or Research is replying, press Enter to queue a follow-up. It starts when the reply finishes or you press Stop. You can edit a queued message before it goes out. Sent messages stay as written and have a Copy button.
- Model-change notices line up with the composer and appear only when needed. Escape closes the model tooltip. Source details and failed tool steps now line up with their neighboring rows.

## 0.2.3 - 2026-12-09

- Google Antigravity sign-in verifies the installed client before it runs using Google’s Apple Developer ID on macOS and its Google LLC Authenticode signature on Windows. Official Windows client updates can pass verification without a new Loupist release.
- Korean equity quotes from Korea Investment & Securities show prices in won, including previously saved quotes. Following recognizes equivalent KOSDAQ, KOSPI, and KONEX labels and keeps index levels free of currency symbols.
- Loupist checks for updates on launch if the last successful check was at least 15 minutes ago, and every four hours while open. Check for Updates checks immediately. Available updates appear beside Settings even when the sidebar is collapsed.
- On Windows and Linux, menu labels and actions update in place, keeping the window steady as their state changes.
- Expanded charts use a wider 16:9 view. Date labels include the year when the chart spans multiple years.
- Schedule groups the results of a learning run into chips and shows its status and actions together. Other briefings retain their saved-source receipts.
- In World, the inspector keeps the kind label visible and scrolls long history entries above the action buttons. The recurring AI notice appears below the Chat composer.

## 0.2.2 - 2026-12-09

- Google Antigravity now runs the same Loupist tools as other accounts: Chat, Bot, Research, and Schedule, including images. Tools stay in a sandboxed bridge that lasts for that turn only. Each Gemini model keeps its own reasoning level, and background World extraction uses gemini-4-hydrogen when it is available.
- Loupist starts faster on Windows and macOS. Market data starts when a task needs it and stops after eight idle minutes. A reply waits on its helper only while that reply is running. The World map pauses its redraw while nothing is moving, and a hidden browser tab closes on its own and comes back in place when you return.
- Following shows one name and avatar for each asset, in cleaner rows. The Agent Brief opens already filled, and tooltips sit clear of the macOS window buttons.
- Drag the edge of the World inspector or the Following brief to resize it. Double-click the divider to restore the default width. On a narrow window the drawer stays out of the way of the page.
- Chat can still ask a question that needs an answer while a reply is being written. Charts, tables, documents, proposals, and other result cards appear after the prose finishes.
- Checked numbers stay in the sentence without a question mark or an orange dashed mark. A data source can name its own units, including Korea Investment & Securities figures in millions of won.
- Answers lead with the result. They leave out tool narration and a repeated source list. Verified figures still open their detail, and sources remain in the Sources drawer. One Bot reply can open up to 12 research sessions.
- A World can hold 50,000 nodes and 100,000 claims. A saved snapshot can be at most 900 MB, which keeps it within SQLite's 1 GB limit. Background work runs up to four jobs and eight model calls at once. Learning allows 1,000 requests a day, and one World source can be 4 MB.
- Windows x64 can ship as a Microsoft Store package. When the Store installed Loupist, updates stay with the Store.
- Typing in Chat stays smooth while a chart is open in the side panel.
- Data connection and provider key links confirm that they opened in your browser. A known Chromium browser opens that link in a new window.
- When another turn is still preparing, a research handoff waits until that preparation finishes, then continues.
- Short tables in Chat wrap inside the conversation. Wider tables still scroll.
- The Google Antigravity sign-in stays visible in the connect sheet.
- A saved price for one currency pair uses that pair’s quote currency.

## 0.2.1 - 2026-12-08

- Reworked Windows x64 integration, including File Explorer, window and menu controls, and Credential Manager. Fixed NTFS file handling, WebView2 navigation, and pasting clipboard images in CF_DIBV5 format.
- Windows x64 now verifies signed in-app updates. Install 0.2.1 from the release page once to receive future updates in the app.
- Scan prices and changes in the redesigned Following list. Open an asset’s Agent Brief in a right-side drawer and start an editable Chat draft about recent changes, risks, or alerts.
- Find and manage tasks in the redesigned Schedule, with clearer controls, delivery settings, and check history. Refined World, Needs you, Notifications, and the Script Library, and fixed Korean labels and table wrapping.
- Sign in to Google Antigravity from its own row in Settings and onboarding. Updated the welcome copy and README.
- Tightened workspace file containment by verifying directory identities and checking Python file snapshots and writebacks.

## 0.2.0 - 2026-12-06

- Install Loupist on Windows x64. Chat runs offline Python calculations with workspace file grants, and Files previews workbooks with Korean names and spaces in their paths.
- On Windows, paste screenshots into Chat and reveal a workspace file in File Explorer. General settings show the background options available on the device.
- Use a personal Google Antigravity subscription for text Chat through the official client. Choose a connected Gemini model in the conversation.
- Long World Sources can resume from saved progress with higher bounded processing allowances.
- Open a watchlist figure to inspect its source, and bring the question to Bot as an editable draft. The desktop shows its launch logo until the first interactive view is ready.

## 0.1.13 - 2026-12-04

- Fixed an issue where older Bot answers could block a new schedule or learning proposal. Proposals still require approval before they run.
- Fixed public web navigation in Research.
- Raised the shared model run limit to 60 across Loupist profiles, with one slot reserved for interactive work when background tasks fill the pool.

## 0.1.12 - 2026-12-04

**Workspace upgrade.** Opening a v0.1.11 workspace upgrades it to Store 15 and Knowledge 17. Keep a copy of the older workspace if you need to open it with v0.1.11.

- Continue using Bot while research sessions run. Steer a session, switch between sibling sessions, and see pending questions and approvals together in Needs you.
- Chat keeps the streamed reply in place as it finishes. Sources and saved items expand independently, and Korean tables, figures and PDF reports remain readable.
- Following recognizes verified asset names and tickers across restarts. Price changes use a confirmed close from a prior trading session. Existing chart observations remain available after upgrade.
- Scheduled tasks show the model, effort and speed. Historical Lens reads preserve the evidence available at the requested date when a source is later removed.

- Interrupted Memory saves can resume on the original answer after restarting Loupist. The reply offers **Save again** and **Discard** while its work remains eligible. A Memory reset retires pending work and removes its staged files in an accessible folder.
- Pending data travels with closed workspace copies. Removing an offline registration revokes its pending work on this host and leaves physical cleanup until the folder becomes available. Store 15 fences older readers, including Store 14 builds with Knowledge 15.
- Memory search continuations can use a retained view across later publications. Knowledge 16 records non-World revision membership, and new save receipts can show individual item outcomes.

## 0.1.11 - 2026-12-02

**Memory upgrade.** Loupist 0.1.11 upgrades Memory storage to Knowledge 14 and saves a backup beside each database before upgrading it. Loupist 0.1.10 cannot open a profile that 0.1.11 has opened.

- Write and steer research faster with a modern two-row composer toolbar, direct mid-run steering (`Enter` to steer, `⌘Enter` to queue, one-click Steer on queued messages), and automatic inheritance of your chosen Bot model and provider into handed-off research sessions.
- Explore World, Lens, and Library with less memory-management overhead backed by normalized World storage (Knowledge 14), lag-free World search typing (including Korean IME), flush sticky source readers, and non-chat "Ask in Chat" actions routed cleanly to Bot.
- Read research in calmer editorial layouts across Chat, Schedule, Learning Program cards, settled question confirmations, and the unified Work side panel, with interactive citation chips inside Markdown report previews and a sidebar Research filter (My research, Scheduled, All).
- Choose clearer notification delivery options across Schedule and Settings, get localized explanations when followed-asset price setup cannot complete, and enjoy tighter alignment across sidebar rows, empty-chat starter prompts, Bot answer footers, and Asset page cards.
- Fixed over 50 app-wide reliability and layout issues spanning chat streaming, atomic chat edits, offline Work preferences, sign-in recovery, per-Loupist attention isolation, and Markdown citation preservation across revisions.

How this release was measured. On the shipping macOS arm64 tree, static checks (`tsc`, `lint:hooks`, boundaries, Knip, design tokens, i18n parity across 5,748 keys, UI copy, guide checks, and version/release validators), independent cross-family reviews across every feature and polish lane, the full Rust lint and library test suite, renderer unit and app-integration suites, 104/104 Chromium rendered-contract cells (Light/Dark, EN/KO, narrow/wide), the macOS WKWebView native smoke suite, and the full macOS native persistence and restart suite passed.

## 0.1.10 - 2026-12-01

- Delegate asset tracking directly to your Loupist's Bot from each asset page instead of rigid preset switches, and confirm, test, and review scheduled tasks in fewer steps with clearer test progress and run outcomes.
- Explore which Memory items an answer used in a compact clickable list with tucked management actions and Undo, and move Standing instructions into Loupist Settings to keep the chat header clear.
- Read actual question previews in sidebar Needs you items, jump straight to the target question card, and dismiss stale notices without losing newer updates.
- See clearer in-app update notifications with release highlights and download progress bars, plus 1-year default asset charts, cleaner Following and Asset layouts, and readable Deep Research session titles.
- Fixed: learning program proposals with bundled dotted connector IDs (such as Korea Investment and OpenDART) now save cleanly, Deep Research turns support up to 256 evidence references, and validation errors no longer masquerade as local data read failures.
- Fixed: composer `/` and `@` command menus stay above the conversation dock in macOS WebKit, Deep Research action buttons align cleanly, long citations and inline code wrap inside Markdown tables, and streaming chart failures wait until a reply settles.
- Fixed: Lens Fix and Discuss keep your active research thread, scrolling and programmatic jumps stay steady during streaming and resizes, background hand-off drafts persist across restarts, and menus or overlays hide the embedded native browser cleanly.
- Refactored core chat and workspace state management for stronger lifecycle safety, removed dead code and unused styles, and slimmed CI and release workflows to reuse certified coverage proofs.

How this release was measured. On the shipping macOS arm64 tree, static checks (`tsc`, `lint:hooks`, boundaries, Knip, design tokens, i18n, UI copy, 72 guides), cross-family reviews across all seven feature and fix lanes, targeted renderer and Rust suites, 14 rendered layout-contract tests, the macOS WKWebView native smoke suite (including slash-popover dock hit-testing), and the full macOS native persistence and restart suite (all 11 native cases) passed.

## 0.1.9 - 2026-11-29

**Memory upgrade.** Loupist 0.1.9 upgrades Memory storage to Knowledge 13 and saves a backup beside each database before upgrading it. Loupist 0.1.8 cannot open a profile that 0.1.9 has opened.

- See prices and 1-year charts automatically when you follow a listed asset or open its asset page, using a direct verified Market data lookup so Following rows and charts populate quickly without blocking background work.
- Run dedicated Deep Research sessions from the composer with a configurable default duration in Settings (saved across restarts), plan review, live elapsed clock, Stop and Continue controls in English and Korean, desktop completion notifications, and Keep learning hand-off to the Bot.
- Browse structured **Figures** on an entity in World with a sticky metric column, cell-to-Source passage lookup, point-in-time (`as of`) view, CJK figure support, period disambiguation, and cross-currency restatement display.
- Read research alongside a redesigned Side Panel (**Sources**, **Charts & files**, and **Learned**) with citation highlighting, clearer streaming step trails without duplicated progress text, and automatic hand-off from Bot to a dedicated research session when deeper work starts.
- Edit a Lens section yourself and undo the edit from its reader, with your authorship recorded on the saved section.
- Find recent Lens activity when History has more than 500 events, and filter saved research notes in the Library even when many Journal entries match the same search.
- Undo a Journal archive from an open asset or Journal reader, and keep unsaved Journal, learning program, profile, and new-Loupist drafts when another update arrives while you edit.
- Keep an assessment's reasoning, linked names, and confidence when editing it, and read conflict notices that name the asset-page update behind the conflict.
- Open a forwarded learning request in Bot with its subjects written as names when the source post can be verified, with localized English or Korean hand-off cards.
- Keep the part of an answer you already saw when the model reaches its output limit or a connection drops, and retry offline turns atomically without losing the previous exchange across restarts.
- Give a completed answer's queued Memory save a brief chance to finish when you quit, see when a save was interrupted and what to do next, and see representative items when a Memory receipt reaches its display limit.
- Give the next due watch or briefing its own scheduled run after an interruption, keep a one-time task due when delayed, retain unread scheduled reports ahead of quiet history, prioritize briefing background slots, and schedule across daylight-saving jumps at the first valid local time.
- Split a timed-out Source section into smaller sections when enough rows or blocks remain, keep original bytes for a Source without readable text, and show section timeout or request-limit status in the Library.
- Read company relationship directions from either name in the World inspector, distinguish similar currency symbols with local timestamps, copy every row of a saved dataset across pages, and see character/version limits before saving or restoring.
- Keep shorter principles available when one full principle exceeds remaining context space, and route working preferences to Bot cleanly.
- Fixed: eliminated sustained background CPU spikes and New Loupist hangs on macOS by moving folder validation and database commands off the main thread and avoiding redundant directory reloads.
- Fixed: menus, command palette, modals, and sheets now stay above the embedded native browser view without occlusion, and removed Loupists clear cleanly from the switcher.
- Fixed: polished English and Korean interface copy across all screens, removed AI-cost advisory prompts, and resolved double focus rings and unpadded loading states.

How this release was measured. Pre-freeze paid baselines ran on GPT-6.2 Sol (medium effort, fast tier) and GPT-6.2 Astra (fast tier): structured Figures (B+host) completed 16 of 16 Sources at 100% precision (56/56) and 94.83% distinct label recall (55/58, 64 calls); same-metric restatement and temporal controls (F4 B) passed 7 of 7 units (65 calls); Deep Research replay (DR-001) passed all 8 deterministic assertions and both Astra rubrics (14 requests + 2 judgments); saved-script proposal (P-006 A) passed all 4 assertions (7 requests). On the shipping macOS arm64 tree, the full affected gate (including 3,530+ Vitest tests, Rust library tests, and Clippy), the 2,000-seed oracle suites (as_of 89/89, taint 13/13, allowance 9/9, identity 6/6 — 117/117 passed, 0 failed), the 21-step native smoke suite, and the real WKWebView persistence suite (including English/Korean Deep Research Continue, Lens section edit/undo, entity Figures, claim feedback, and offline retry) passed.

### Known limits

- A corrected figure can appear as a disagreement between Sources while the earlier fact stays open.
- World reads long tables in sections and shows when a section timed out. A very wide table can still time out in part.
- Each Source has its own limit on World model requests. A Source that reaches the limit pauses and shows **Try again** to give it another allowance.

### Planned follow-ups

- Stored corrections to World facts and entity matches move to the upcoming storage release. **Tell Loupist this is wrong** still opens an editable draft from a fact and its evidence.
- Resuming a failed Memory save after a restart and per-item pending-save recovery move to the storage release.
- Normalized World storage and the refreshed Lens page layout follow in the storage release.

## 0.1.8 - 2026-11-28

**Memory upgrade.** Loupist 0.1.8 upgrades Memory storage to Knowledge 12 and saves a backup beside each database before upgrading it. Loupist 0.1.7 cannot open a profile that 0.1.8 has opened.

- See when each fact in World held: a fact keeps the dates it was true for, the day it was published and the day your Loupist learned it, and reads Current, Ended, Disputed or Withdrawn.
- Have World end a fact when a later Source replaces it, mark two facts that cannot both be true as a disagreement, and make an ended fact current again when a later Source states it again, instead of keeping every statement as if it still held.
- Open a fact's History to see the Sources that created it, supported it and ended it, and to open the fact that replaced it.
- Open History on a name in World to read, in order of publication, what was added about it, what ended and where Sources disagree.
- Turn on Fact changes for an asset you follow: the app checks every hour, with no AI, whether a fact about it ended or was contradicted or a Lens section went out of date, and when one did the Bot reports what was stated before and now, with the Sources and their dates. Only changes that arrive after you turn it on are reported.
- Ask the Bot for a fact check that reports only when a figure moved lower, or only when it moved higher; a change whose figures cannot be compared is still reported, and says so.
- Trust the figures World keeps: each recognized amount, percentage and per-share figure in a fact is checked against the passage it came from and the whole Source before World keeps it. A fact whose figure differs is left out, and the same amount in another unit (1,234억 원 and KRW 123.4 billion) counts as a match. Unrecognized number formats are left unchecked.
- See what a figure check did: the Library row and the Source reader say how many facts were left out and show the figures as stated, and a fact whose figure was not found in its passage says so in its inspector and opens the Source at that passage.
- Keep a wrong figure out of Lens: a fact section whose amount differs from the text it cites is not filed.
- Set up a learning program: a research brief your Loupist runs on a schedule, starting each run from the last one, with a request budget, a choice of what it keeps (Sources, Lens, asset reads) and where it reports (Bot, the next briefing or only Schedule). The Bot proposes one on a card, and nothing runs until you turn it on.
- Start a learning program from a template: Track daily, Theme, Company filings, Economic series, Question or Market.
- Turn on Track daily on an asset's page to have your Loupist read what is new about it each weekday at 06:30 and keep its Lens page, thesis read and price read current.
- Ask for a learning program where you are: Learn about this on a name in World, Keep this page current on a Lens page, or a request in a research session, which is handed to the Bot.
- Edit a learning program in Schedule without asking the Bot: its title, what to learn, up to eight subjects, when it runs, its depth, its sources and what it keeps. Changes apply from the next run.
- Undo what a learning program wrote to Lens: Undo this run on one run, or Undo all runs after a count of what goes back. A section changed since is kept, and Sources stay in the Library.
- See in Lens which sections a learning program wrote: each carries the date and the program, and opens that run in Schedule.
- See what each learning run used and why one waits: its requests and outcome, a run stopped at its request limit, and a program waiting for another learning run or for tomorrow's allowance.
- Set how much learning a Loupist may do in its settings: the requests a day for learning runs (132 by default, 0 turns them off) and how many programs can be on at once (20 by default).
- Read World as of a date from its toolbar: the map, search, both inspectors and History show only what was published by that day, with a line saying how many later facts are hidden.
- Have a long table read into World in full: it is read in shorter runs of rows, each with the table's header and unit line repeated so a continued part is read as part of the same table, where one long table could time out.
- Use the deep-research Skill for a question that rests on many sources: your Loupist writes a plan for you to approve, keeps its progress in a file so a stopped reply can resume, looks for evidence against its conclusion and ends in a cited report.
- Ask in Chat what changed in World since a date, or what a company's latest report changed against the one before.
- See on an asset's page what World learned since your last read: facts that ended, facts added, disagreements and Lens sections affected, since the read, over 30 days or since a date you pick.
- See on an asset's page what its latest report changed against the one before: what it ended, what is new, where Sources disagree, and what it did not repeat, which is not called ended.
- See when a Lens section rests on a fact that changed: the section reads Superseded with the date and the Source, or Sources disagree, the page counts such sections, and a section reads Current again when its fact is stated again.
- Tell Loupist a World fact is wrong from its inspector: the fact, its dates and its Sources are quoted into a message for you to finish, and nothing is sent until you send it.
- Read World's counters as names, new names this week and disagreements, with ended facts and superseded Lens sections listed in what is new.
- Have one company stay one name in World: a bare KRX code and its .KS form are the same listing, share classes such as BRK.A and BRK.B stay apart, and when two names are joined your connections, Journal entries and Lens links follow.
- Have methods learned from subjects other than companies, such as an economic series or a theme, and read in Lens why method learning is waiting: for a second case, for Sources still to be read, or for an allowance.
- Have the preferences you gave the Bot apply in research sessions too, when Memory is on; Forget removes one from the next message.
- Ask the Bot a quick question about a figure in a saved Source: it now searches what your Loupist has saved when no data connection answers, instead of saying the figure could not be verified.
- Keep outside text from changing your standing instructions: once a reply has read a web page or other third-party text, it cannot save a principle, a preference for the Bot or a learning program with its own brief in that turn. A bundled check, or a learning template that only names its subject, is still offered on a card, because you turn it on yourself.
- Find everything the Bot is waiting on you for in one Needs you list, and open Standing as a panel at the window's edge.
- Read a met check's explanation on its Bot card with its formatting, instead of raw Markdown marks.
- See each followed asset's price, its change from the previous close with that close's date, and whether a check, a watch or Track daily is on, in its Following row.
- Open Ahead in Following to see the next 60 days: results follow-ups with the results day, Journal checks that are due, overdue ones first, and the latest briefing's Looking ahead.
- Confirm before you stop following an asset, and choose there whether to pause its Track daily too.
- Find Schedule in sections, Briefings, Checks, Scheduled research and Learning, each with its count.
- Read a check in Schedule without opening its code: when it is met and what it then tells you, what it reads, the assets by name, every recent evaluation including those that started no run, and each day its test run would have been met.
- Keep automatic work inside a daily allowance: 400 model requests a day for background work, half of them for World, and 300 for reading Sources saved in Chat. Settings › Usage shows both with a warning at 80%, a task or Source that is held says "Waiting for tomorrow's allowance", Run now starts a held task after you confirm, and Read now reads a held Source at once.
- See why background work stopped when an AI plan reached its limit or ran out of credit: the task or Source says so and resumes the next day.
- Print one answer or save it as a PDF, or copy it as Markdown with its citations as numbered footnotes, from the answer's menu.
- Print an asset's page or save it as a PDF, and see "Getting price history…" on a new asset's page instead of an empty chart.
- The Helpful, Not helpful and Suggest a correction controls are gone from answers; say what was wrong in a message.
- Keep the side panel as each chat left it: a chat with nothing to show starts with it closed, switching between a research session and the Bot no longer carries it across, and a Source you left open is open again when you return.
- See a table saved as a Source previewed in the Library by its row count and the period it covers.
- See why a Source stopped being read into World: interrupted, timed out, a model reply that could not be used, an AI provider error, or a World that is full, with Try again where it can help.
- Keep World working when a model reply cannot be read: only that Source stops, where the whole World could be set aside until recovery.
- See on each saved script what it reads, which task uses it and its last result.
- Find data connections in three groups, Works without a key, Filings and market data, and More providers, with the markets you follow first.
- See an OpenRouter key's remaining credit and when it resets on its account card.
- See what a check cost in Settings › Usage: its last check, checks today, data reads, how often it was met and the model requests it started.
- Pick World's fast model for routine checks from the model menu instead of typing its name, or leave it the same as the processing model.
- Use dropdowns that match the app's menus in Settings, Schedule, an asset's page and the Journal, and read quiet hours as times in your interface language.
- See what an update is waiting on before it installs, and see that line go when the work ends.
- Edit or archive a principle from its reader.
- Read how often a principle was used as a count of the answers that cited or read it, not of every answer it was offered to.
- Start a Loupist from the Real assets template, and find the portfolio template renamed Watchlist research, which says it follows filings, results and your reasons and does not track holdings or returns.
- Read Loupist, Bot, Schedule and Digest as one Korean term each across the interface.
- Fixed: 0.1.7 could fail to save everything a long reply kept. A reply that kept more than 18 things, for example 16 Sources and three Lens pages, lost all of them behind "Not saved to Memory: saving failed"; 0.1.8 saves the whole reply. On 0.1.7, keep the Sources in one message and file to Lens in the next.
- Fixed: a save whose writes had all finished on a busy Mac was thrown away because it passed its time budget; it is now kept.
- See why a Memory save failed and what to do next: the notice names the cause (something refused, Loupist busy saving other work, the disk, or a conversation that changed meanwhile) and says that whatever the answer claims it saved was not kept.
- Keep the rest of a reply's save when one item is refused: the notice reads "Partly saved to Memory" and lists what was not kept, and a save that found Loupist busy is tried again, up to three times.
- Fixed: the daily allowance counts each World request on the day it was made, also across midnight, keeps counting a run that ended in a crash, and treats an AI plan limit reached in Chat as a reason to hold background work on that account for the day.
- Fixed: a research session started while another one was refreshing no longer disappears from the list.
- Fixed: a one-year price chart opens on the whole year instead of its last month with a clipped date label.
- Fixed: the Bot's list of scheduled tasks and the next briefing's estimated time use your time zone, not UTC, when macOS reports a zone without a name.
- Fixed: a Lens page taller than the side panel scrolls, a Lens link stays on the line with the punctuation after it, and the model menu no longer shows the page through it.

How this release was measured. We ran the release suite on the final build with GPT-6.2 Sol (medium effort, fast tier) as the agent and with xAI Grok 4.7 as a second model family. Sol passed the required checks of all ten release units and the security suite (62 of 62 checks over two trials). Grok passed the security suite (31 of 31) and six of the ten release units: two runs stopped at the suite's per-turn input limit, one cited a saved Source without its exact passage, and one did not keep a Bot memory entry. World extraction was measured with GPT-6 Luna (high effort): no false ending in the six control scenarios, 17 of 18 temporal scenarios on the first trial with the remaining one passing two of its three trials, and the ontology checks passed. Rubric items were judged by Claude Opus 5.5 with GPT-6.2 Astra as a second judge; they agreed on all 17 items, a small sample, and neither judge was calibrated against human labels.

### Known limits

- A corrected figure can appear as a disagreement between Sources while the earlier fact stays open.
- World reads long tables in sections and shows when a section timed out. A very wide table can still time out in part.
- Each Source has its own limit on World model requests. A Source that reaches the limit pauses and shows **Try again** to give it another allowance.

### Planned follow-ups

- A dedicated Deep Research mode is deferred. The deep-research Skill is included.
- Stored corrections to World facts, entity matches and Lens sections are deferred. **Tell Loupist this is wrong** drafts a Chat message from a fact and its evidence.
- Structured figures and the metric-by-period table are deferred. Source figure checks and the comparison between the latest report and the previous one are included.
- Normalized World storage is deferred. World still offers fact History and an as-of view.
- Resuming a failed Memory save after a restart and letting saves proceed independently across conversations are deferred. This release retries busy saves and reports what a partial save kept.

## 0.1.7 - 2026-11-25

- Pick a model for one chat without changing another: each chat keeps its own choice, Default included, and a new chat starts on the model your last message ran on.
- Reopen a saved chat after a restart on its own model, reasoning and run options, instead of the defaults.
- See what your AI accounts were used for in Settings › Usage: totals per account and per kind of work, and each account's last seven days, counted on this Mac.
- See in an answer's details how many model requests it made and, for an account connected with an API key, what they are estimated to cost.
- Send a message right after adding a file: Send waits while the file is still being read ("Reading 1 file…") and sends it with the message, instead of sending without it and leaving it for the next one.
- Close the + menu by choosing Files… or Paste image: it no longer stays open behind the file dialog or the Paste confirmation.
- Paste images straight from the + menu on macOS.
- Read the notes written while an answer is being worked out in the language of your question, also in a Loupist whose name or focus is in another language.
- Have a question that a saved Source answers open that Source before any web search, and have a connected official source such as OpenDART read and cited ahead of a copy of the same filing saved from another site.
- Save a company's full statements or a long price history as a Source: a result too large to show whole is kept with every line item, where it was refused or saved only as a narrower read. A result over 8 MiB is refused when you save it, with a narrower read to try.
- See a research session you just started named from its question in the waiting save line while its first answer runs, instead of "Untitled research session".
- Keep market data working when one request returns too much: only that request is refused, with its size and a shorter range or narrower selection to ask for, and the petroleum status report and the Svensson yield curve are offered again.
- See a data connection's reply too large to read reported as such, with a narrower request or another source to try, instead of "the provider rejected the request".
- Read a DeFi protocol with a long history from DefiLlama, Curve DEX among them, instead of being told the provider rejected the request.
- Follow "Samsung Electronics" and find its KRX listing (005930) first, instead of only its bonds and overseas trading lines.
- Read KRX daily prices across a trading halt: the halted days are named apart from holidays instead of failing the whole read, and a date before 2010-01-04, where KRX's data starts, is refused with a pointer to another source instead of returning no data.
- Keep Korea Investment reads within its per-second limit across chats and continuation pages, and see one that still came too fast reported as a rate limit to wait out, instead of a failed read.
- See why a Korea Investment read failed: an expired session is renewed once on its own, a refused app key or secret comes with the setup card to fix it, and a missing API permission, a wrong market code or a value of the wrong length is named.
- Use a Korea Investment demo account without dead ends: only the reads demo serves are offered, and a real-only read is refused before any request.
- Find a Korea Investment symbol by its Korean or English name or its code, across KIS's domestic and overseas markets, with the market or exchange code its reads need.
- Read KSD's dividend calendar through a real Korea Investment connection: record and payment dates, per-share cash and dividend rates for a date range, for one company or every issue.
- Read the dates on a chart's time axis: a year of daily prices in the side panel shows one label a quarter instead of twelve that run together, and a wide chart keeps one a month.
- Find Schedule laid out like the other pages: centred, with Off beside Turn on in the briefing's row and the footer right after the list.
- Read the Edit menu in your interface language: macOS's AutoFill, Start Dictation and Emoji & Symbols items, which showed in English, are no longer added to it.
- Ask the Bot to watch what you follow and hear from it only when something matters: material filings and results, where the measures behind your lines stand, or a company's next results. A watch reports on its first check so you see what it reads, then stays quiet until its condition is met; turn one on from the Bot or from the asset's page.
- See the Bot's standing work above its conversation: what is checking now, how many checks found nothing, and a task paused after repeated failures. Results that arrived while you were away are grouped together.
- Read the evidence under each Bot result: which of the figures it cites were checked against their source, and the run behind it, with Ask about this to continue from there.
- Turn on a task the Bot suggests from its card: nothing runs until you do, and declining one can be undone while you are still in the Bot.
- Choose how each kind of Bot update reaches you in Settings › Notifications: now, with the next update, or in Bot only, with quiet hours, a daily cap, a switch for showing details, and a link to the macOS notification settings. Line crossings, filings watches and briefings notify now by default; other results wait, with quiet hours from 22:00 to 07:00 and at most six a day. Each watch can keep its own setting.
- Bot sends no notification for its conversation while you are reading it, and a watch drops an asset you stop following.
- Let Python read your connected data and saved Sources through Loupist, so work over many rows is computed in code instead of copied into the answer. Show the math on a calculated figure opens the code and the reads behind it, and Run again on the same data repeats them.
- Keep scripts that work in Library › Scripts: every version stays, and you can edit, restore, test, copy or export one as a .py file. A version the agent saved can be undone from its answer.
- Have the Bot offer a watch or a weekly review on an asset you follow when it sees a reason, such as results due within two weeks. Turn on creates that task and nothing else, and Not now keeps the same offer from coming back. A scheduled run can also leave you one question with a suggested answer instead of waiting for you.
- Get an evening briefing beside the morning one: what happened today and what is due the next trading day, with its own time and its own switch. The next briefing also covers what your watches checked without telling you.
- See under Needs you a watch that has stayed quiet for six checks or notified you four times in a week, so you can change it or have it notify more quietly.
- Open Standing from the Bot's header to see everything it keeps in mind, edit or forget an entry without a model call, and see what each scheduled task used in the last 30 days. Only the preferences you gave it reach briefings and scheduled runs.
- Have the Bot set up a check the app runs by itself, such as a price moving more than 5% from one close to the next or crossing a level you name: it uses no AI until the check is met, then the Bot reads what happened and reports it, at most three times a day for one check.
- See a proposed check before it runs: what it checks, what it reads and how it did on recent days. Turn on runs exactly the code you approved, and a later change to it waits for your OK while the approved version keeps running.
- Get a met check's card in the Bot at once, filled in by the Bot's report as soon as it can run. A check whose code fails three times in a row stops and says so.
- Turn on price moves from an asset's page, and see each check's reads and results in Schedule and Usage.

## 0.1.6 - 2026-11-24

- Attach files and images to a message again: the composer shows each image's thumbnail and sends the files, where every signed build until now refused to send them ("could not read or send the attached message") and showed no preview.
- Paste an image with ⌘V: a screenshot, an image copied from a browser or Preview, several images at once, or files copied in Finder attach to the message under the same limits as the + menu, each pasted image under its own name ("Pasted image 2026-11-23 21.04.png"). Copying a spreadsheet range or a web page still pastes its text.
- See what ⌘A selected in the message box: the selection now shows in the system selection colour with the text readable, instead of greying the text out so it looked as if nothing was selected.
- Get a Korean company's statements from OpenDART: statements for every company and period OpenDART has are read again instead of failing as an invalid response, and a company that files only separate statements returns those, marked separate.
- See a Korean company's statement figures cited to OpenDART and checked: a statements read too large to show whole now gives the AI every line item to read and cite, and the number checks no longer miss rates printed bare in a DART results table, a tax benefit on an expense (income) row, or count a row number as a figure.
- Read a long OpenDART filing without paging through it: the first page gives its outline with the page of each section, a search finds a word or figure anywhere in the filing with its page, each page arrives whole, and a page you ask to keep is saved as a Source.
- Name a Korean company by its ticker, its Korean or English name or its corp code in any OpenDART read: Loupist downloads OpenDART's company list once, keeps it on your Mac and refreshes it in the background, so a lookup no longer waits for it on every question.
- See why an OpenDART read failed: no data for that period, a key OpenDART refused with its status, the daily limit, maintenance, a slow answer or a company list still downloading, each with what to change.
- Look up a Korean company by its ticker, corp code or exact name and get its overview from OpenDART too: CEO, market, industry code, address, homepage, founding date and fiscal year-end.
- Read a Korean company's treasury shares, auditor and audit opinion, employees and salaries, and share issues and reductions from its annual, half-year or quarterly report.
- Read a Korean company's lawsuits, split-mergers and overseas listing or delisting decisions from OpenDART, like its other capital decisions.
- Read an insider ownership report OpenDART dates a day after its receipt number, instead of losing the whole list.
- Keep using a saved key while several reads run at once: a read waits its turn instead of failing as "being changed right now", for OpenDART, other data connections, custom connections and the GitHub sharing account.
- See a US company's income statement, balance sheet and cash flow read from SEC filings reach the answer with every period and line item, instead of arriving empty.
- Get the latest rows of a long price or rate history in the answer: a result too large to show whole now gives the AI its last rows and date range as well as its first.
- Keep market data working after a large request: a long price history no longer ends the market-data session for the rest of the reply. FINRA short interest, the petroleum status report and the Svensson yield curve are not offered for now, because one request to them stopped every other market-data read.
- Read stablecoins pegged to currencies other than the dollar, get "no data" instead of an error for a World Bank year not published yet, and use a free Alpha Vantage key without being told it needs a paid plan.
- Trust a fall a news passage states in words: a negative figure no longer warns of a sign mismatch when the passage says the market fell by that much, including when the point change comes first with the percent in brackets or one word ends a list of stocks, in new and already saved answers. A rise stated in words still flags a negative figure.
- See a market-data read the source had nothing for as no result: the step says so, and the answer does not count it as a failed run.
- Open a chart or table shown in an answer in the side panel beside the chat.
- Keep price tables out of World: a saved price history, quote, exchange rate, index level or rate series, or a table of them, is kept and citable but spends no World requests and no longer delays the filings and articles behind it. The Library and the reader say "Price data · not added to World", and such Sources already waiting leave the queue.
- Continue every Source paused at the request limit in one step: World says how many stopped there and offers Continue all, which first asks how many Sources it continues and how many model requests it can use at most. Each Source gets the same fresh allowance as its own Try again, which stays in the Library.
- Keep World reading a Source while its model changes: when you pick another World model, or the recommended one follows an account you connect or disconnect, World reads the part it was on again with the new model instead of giving up, and Try again works on a Source that stopped after an earlier part failed.
- Have World add a relationship type to what it tracks only when it is a lasting relation between two names, not a reporting verb such as "announces" or "supports", and name it as a short noun in your language.
- Get answers in the language you ask in: a Loupist whose name or focus is in another language no longer pulls the answer or its progress notes into that language.
- Have a question that a saved Source answers read that Source first, before the web.
- See your Chat default by its own name while its AI account is disconnected: Settings and the Loupist's Chat defaults show the stored model with "Not available now", not the model Chat uses meanwhile.
- Choose Live or Demo when setting up a connection: the list opens on top of the setup dialog.
- Open Bot from the icon rail: hovering its icon keeps the icon, and the click opens Bot.
- Finish onboarding with one click on Create Loupist when no AI account is connected: the window no longer stays on the name step with Save and continue, and a notice that could not be saved is asked again in the app.
- Stop a reply without hearing about queued messages that do not exist: the line mentions them only while one is waiting.
- Read every market-data step in your interface language, and see under a failed one why it was not used.
- Read more World relations in your language, "files reports with" among them.
- See a cited web page that has no title of its own named by its address, instead of "N/A".
- See a price read in the reply that follows an asset credited to the market data it came from, not to Memory.
- See which research session a waiting save waits for, named from its question while its first answer still runs, instead of "Untitled research session".

## 0.1.5 - 2026-11-23

- Chat again after connecting a ChatGPT or SuperGrok account: a Loupist whose Chat default names only a model no longer refuses every reply.
- Keep chatting when a model goes away: a chat that used a model of an account you disconnected falls back to your default, a Chat default that cannot run right now gives way to the recommended model until it can, and a changed Chat default applies to new replies at once.
- Keep chatting while a research session runs: a reply never holds its conversation while it waits to save to Memory. The next message can be sent at once, and "Saving to Memory", Skip saving and the result now sit on the reply they belong to.
- Keep clicking, typing and using VoiceOver while World builds from many Sources: the window no longer waits for World to finish saving an update.
- Let World pick its model from the AI account you have connected: each Loupist's World model is Recommended by default and follows your accounts and Chat default, and Settings > World building lets you choose another model or return to the recommended one.
- Have World finish ordinary filings without pausing: the default number of model requests per Source is now 32. You see why World paused on a Source and that World is waiting for an AI account when none is connected, each with the setting to open.
- Keep World to what your research is about: a ranking page adds only the names you asked about, and a site's list of similar companies is not recorded as a relationship.
- Find each company once in World: two companies with different tickers are no longer merged under one name, the same listing is no longer added twice, and the next World update repairs names that were mixed up before.
- Read World's relationship names in your language: the common relationships a model names itself ("operates", "files with", "lists on") now have reviewed labels, and any other reads as plain lowercase English.
- Trust What's new's totals: the header, the groups and "new this week" count a name once, by the Source that first added it, with one group per Source however many parts it was read in.
- Trust fewer false warnings on figures: capital spending, buybacks and other outflows a filing prints in brackets match when you state them as amounts, per-share rows and ratios keep their units, a change in percentage points matches a source in basis points, and an amount written with a scale word of the answer's language matches the source's table, in new answers and in ones you already have.
- See a figure whose citation did not resolve marked as having no linked source, instead of looking cited; a citation with a mistyped link is repaired when only one source fits and the number holds.
- Read a company's income statement, balance sheet and cash flow for the last five periods without an SEC contact, and get a clear reason when a market-data request cannot be served: an empty result is reported as empty, a refused argument is named, each tool states what the available providers require, and Activity shows why the step was not used.
- Search for an asset even when a saved search key cannot be read, get a price as soon as you follow a listed asset, and see a saved price with its currency, or "Currency unknown" when neither the price nor the listing states one.
- Read "today" and weekdays in an answer as your own date: your AI provider now receives this Mac's date and UTC offset with each message, and no time zone name or location. A scheduled task's previous run and the cutoff of a dated question use your own time too.
- Find a research session whose first answer you stopped, or that failed, under a title taken from your question.
- Open a cited figure in a wide table with the cell in view and its row label kept beside it.
- Set up SEC EDGAR from a card that asks for a contact email, not a key.
- Turn the built-in weekday briefing on from Schedule at any time, also after you have made tasks of your own.
- Read Private chat's rule under its chip without hovering, and long titles in the activity panel without them running under the time.

## 0.1.4 - 2026-11-23

- See that World is waiting for a model, instead of a spinner, when the model chosen for World is not connected.
- Keep your place in a conversation when the side panel opens and when an answer finishes.
- Find a research session that was cut off by a crash or a forced quit marked as stopped, with Try again.
- Quit without leaving a helper process behind.
- Read market data that needs no key even when a saved key cannot be read: only the connection that needs that key is left out, and Loupist says which.
- Keep the World to the names your research is about: a table that lists many companies with the same few figures no longer adds every row.
- Read What's new by Source: one update from one Source is one row that expands, and a new name shows its new facts on the same row.

## 0.1.3 - 2026-11-22

- Open the Developer ID-signed, Apple-notarized Beta directly from Applications, without approving it in System Settings.
- After updating from 0.1.2, open **Settings > Data connections**, choose **Allow access** and select **Always Allow** in each macOS prompt for your saved keys. Until then, Chat says which connections need permission and scheduled results name the connections they skipped.
- Open Loupist in the menu bar when you log in to your Mac so scheduled research can resume after a restart. Enable it in General settings or from Schedule.
- Find the page of names, facts and relationships under its new name, World (formerly Map).
- Read the Lens as how your Loupist looks at things: its perspective, your principles, its methods and its notes.
- Choose the model for a chat by name. The automatic choice is gone.
- Keep working in other conversations while one waits for your answer. A finished answer is shown as finished while it saves to Memory, and you can skip that save.
- See what a number check compared: the answer's value, the source's value and why they differ.
- Trust fewer false warnings: amounts stated in millions, in another notation of the same currency or with a decline written in words are recognised, in new answers and in ones you already have.
- Open a saved Source at the passage an answer cited, from any of its figures.
- See a reused figure's original publisher and date separately from the day Loupist saved it.
- Read SEC filings directly once your SEC contact is set in Data connections.
- Read a workbook Loupist made beside the chat as tables, and open it in your spreadsheet application.
- Compare series side by side in bar charts. Bars are stacked only when they are parts of one total.
- Follow a scheduled run from its result in Bot to its run in Schedule, and see in the sidebar when a run or World building is in progress.
- Hand research from Bot to a session that opens with the whole request.
- Use the menu bar in your interface language, with Print, Close Window and zoom.
- Open links outside a chat in your browser, which now comes to the front.
- Return to Loupist from a Loupist page after approving an AI account sign-in in your browser.
- Understand a data provider's refusal: a mistyped series or code is reported as an input to correct.
- Read a company's statements without an SEC contact: Loupist uses the other providers it has and says when SEC data needs your contact.
- Follow an asset and see its price at once: a price saved in the reply that follows it is kept, and the receipt names it.
- Let Loupist follow a page's own link to the filing or release it reports on.
- Open a name in World while World is being updated, and find facts about one name under Key facts instead of among its relationships.
- Find Loupist in the Dock by its face: the app icon is now the Loupist character.
- User-added Skills and custom connections are not available in this version. Any you added in 0.1.2 stay on your disk but are not shown or used.

## 0.1.2 - 2026-11-21

- Run Loupist, a local-first financial research app, on macOS 13 or newer on Apple Silicon only.
- Connect your own AI account with a supported sign-in or API key, or look around first without a Loupist account.
- Choose a research template or set a custom focus, then give your Loupist a name and face colour.
- Ask a quick question in Bot or hand research to a separate session and open its result in Bot when the session ends.
- Follow assets separately in each Loupist and let it find a price source for each new asset.
- Read filings, market prices and economic series through read-only data connections.
- Keep research sessions, asset pages and retained evidence in a local folder you can copy and reopen.
- Save a passage you paste into a research session as a Source marked **User-provided**.
- Find saved material across languages, including English filings from a Korean question.
- Open Map and Lens as full pages from the sidebar to trace a claim to its evidence or inspect the history of a research method.
- Teach a principle and see how a later answer applies it alongside methods learned from earlier research.
- Keep your judgments in a Journal and review dated checks against the evidence available then and now.
- Run calculations locally and open the resulting charts, tables and documents in your research session.
- Inspect a checked figure in an answer to see its source or the calculation and inputs behind it.
- Turn on Private chat to skip Memory reads and saves while keeping the conversation history and sending messages to your AI provider.
- Schedule briefings and research while the app is open or in the menu bar, and use Run now in Schedule to run a task on demand.
- Install the Beta signed with Loupist’s own certificate and approve its first launch in System Settings because Apple has not notarized it.
- Install signed updates with your consent.
- Use and contribute to Loupist under the AGPL-3.0-only license.
- Use Loupist for research. It never trades and is not a licensed adviser.
