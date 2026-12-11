# Workspace panel

The panel holds a conversation’s **Chat materials**, under three fixed tabs, **Sources**, **Charts & files** and **Learned** ([Panel design](#panel-design)), with browser and workspace-file readers as added tabs. This page calls the Sources tab's reader the Evidence reader and the Charts & files tab Work. It opens from "Open chat materials" on the activity sheet's In use tab ([activity sheet](chat-composer.md#activity-sheet)), from ⌘\, and from answer links, beside the current chat without changing chats or the composer's draft, files, pins, as-of date or selected artifact. **World** and **Lens** open as full pages in the main area from their sidebar rows, ⌘3/⌘4, the command palette and knowledge deep links ([sidebar](sidebar.md), [World and Lens](map-lens.md)). Explicit answer links, citations, artifacts and workspace files open in the panel. A Lens page opened from chat (a `lens:` link, a learned page's title, a saved Lens change) always opens in the Evidence reader; only that reader's Open in Lens goes to the Lens page. A principle has no page to read there, so its View opens on {Loupist}’s Lens. The Learned tab's "Open in World" and Expand open the selected name in World. "Back to chat" returns to the panel as it was. A tab opened from chat leaves focus where it was, and one polite live region in the app shell says "Opened {title} in the panel" in the interface language, a Lens record's title included.

The app stage fills the column under the page header. Docked materials share that space with Chat in the chosen direction. A narrow sheet stays inside the stage, and reader tabs reserve space for their close controls. A chart gives the plot the available height below its controls and above its note. A short dock scrolls so the plot keeps a readable minimum height. Narrow and short charts show the candle legend on hover to keep it clear of the price labels.

A new profile starts with the panel closed. A saved layout restores through Rust's bounded workspace UI state. A dock choice is stored there with the panel dimensions. Narrow windows retain the existing focus-trapped sheet instead of forcing a split that cannot fit. The retained readers stay per-chat bounded typed references.

Startup calls `browserTabsReset` before reading that saved layout. `BrowserManager::reset` drains every child webview and bumps generation, so a restored tab cannot attach to a webview from the previous page load. The command is `browser_tabs_reset` in `command_signatures` and `tauriBridge.ts` (`browserTabsReset`). History flags and layout stay in [Evidence and the browser](evidence-browser.md#chat-reading-column-and-in-app-browser).

The panel lists work created in the open conversation and restores only bounded references. It does not open itself for an empty state or by moving keyboard focus. The first names a chat saves open the Learned tab beside that chat when the window is at least 1280px wide and the panel is not the narrow sheet. If the user closed the panel in that chat, it stays closed. If they are already reading another tab, the Learned tab is marked instead of taking over.

The Evidence reader explains extraction warnings in the interface language on a soft warning background, including when page navigation surrounds the saved passage. Unrecognized warning codes show a general source limitation. The cited words keep the reader’s font size and foreground color against an accent tint in both themes. Markdown blockquotes use a neutral background in chat and saved readers.

Readers preserve selection, focus and scroll through navigation. Workspace panel
preferences store bounded references, not reader bodies; restoration repeats
ownership checks. A stored file that is too large, malformed, of an older shape or
fails validation reads as absent, so the next save replaces it; I/O failures still
surface as errors and never overwrite a good layout. The panel has one Work tab that
lists this conversation’s published charts, tables and documents (Rust `chat_artifact_list`) together with workspace files the host confirms the Loupist wrote. Rows are ordered by the latest write or revision. A file opens in Files. The list begins with "Preparing" rows for charts still streaming;
an item opens inside the tab under a status row with its title, a "Version n ▾" menu of the revisions Rust keeps (`artifact_versions`, newest first with dates) and the shown revision's date, and reads from its own chat. The menu explains that up to 20 versions are kept per item and the storage limit can leave fewer. Opening an item from the keyboard moves focus to All work, and All work returns it to that item's row; a row whose read fails keeps focus under the error. Choosing an earlier version reads it by `revision_id` read-only. "Restore this version" asks once, then `artifact_restore` appends it as the newest revision. The panel follows it and confirms the restore, including when the item opened from an answer. Answers still refer to the versions they showed, which can become unavailable when history is pruned. Charts dock at the bottom
and reading content at the side by default; using Dock records the choice per kind
(`dock_by_kind`), and the dock changes only when a different kind comes on screen. "Always dock at side" (or "at bottom", naming where the panel is) in the panel menu stores the current placement for every kind (checked while every kind docks there); turning it off clears the choices back to the defaults. A closed panel stays closed when background work finishes; document arrivals are retained in Work, while charts and tables render inline. Closing it marks that chat `dismissed` in the Rust-validated workspace UI state until the user opens it again. Content that arrives while
the user is working in the panel marks its tab with a dot instead of switching. On a conversation the page header carries two split buttons beside Activity, Split top and bottom and Split left and right: each opens the panel docked there, the one in use reads pressed, and pressing it again closes the panel. The page header and its buttons stay visible while the panel is open; the panel shows only on a conversation, so a World, Lens or Schedule page hides it until the conversation is back. Below 1060px the sheet is positioned in the stage under the page header, so it does not cover them. When the stage is at least 840px wide a side sheet leaves a strip of the chat, and the chat wraps into that strip so a line is not sliced by the sheet. Under 840px of stage the sheet covers the whole stage, because a strip that narrow cannot be read. Close on the panel header, ⌘\, Escape, and the narrow sheet's backdrop close it; in the browser's address field Escape first puts back the page's address, and in the Files filter it first clears the filter. Opening it from the keyboard moves focus to Close. Tabs and Add stay on the tab
bar, and the Add menu stays above the browser address field. The tab strip is light underline tabs on the panel background: the selected tab shows a 2px underline under its content and no fill, a hovered tab gets a soft rounded background, and one hairline separates the fixed Sources, Charts & files and Learned tabs from reader tabs only when reader tabs exist. A page tab keeps its title, up to 220px, instead of shrinking until a short host is cut; the tab row scrolls the selected tab into view when the fixed tabs take the rest of the row. Expand, Dock and the Always dock choice live in one panel menu on the docked panel; the
narrow overlay offers Close only. Expand in the Learned tab opens World
on the name selected in the chat’s view of World; on any other tab it covers the main area beside
the sidebar with that tab in one reading column and "Back to chat" (Esc returns first,
the next Esc closes the panel; the chat underneath is inert). Charts and wide tables in that view use a column up to 1200px wide. Expanded charts keep a 16:9 frame within the smaller of 68% of the window height and 640px. Prose stays on the reading column. "Back to chat" is unchanged. Closing the panel
returns focus to the page header's Activity button when the control that
opened it is no longer in that chat. When Chat is no longer the page, closing or unmounting the narrow sheet does not move focus back to that control. Chat is on screen only while `#main-panel-chat` is present, not hidden, and not inside a hidden, inert, or aria-hidden ancestor, so Settings and a covering asset page do not restore that focus. Opening a sidebar ask closes the sheet or the expanded column before that ask is focused, so the chat is not left inert. Leaving the
reading column returns focus to the panel menu.

A saved Work tab accepts an optional typed `selection` for its list, a pinned
artifact revision, a bounded relative workspace path or an owned working note.
The artifact selection stores the producer Chat, artifact ID, revision, digest
and pin state. Preference saves check ownership and saved digests in the
selection's own folder. A folder that is temporarily unavailable keeps its
tabs. If an available folder no longer has the producer Chat, the selection
returns to the Work list on save. The existing Files tab and legacy Work
artifact snapshots keep their wire formats.

A long page title truncates inside its 220px tab, before Close.

A completed `run_python` progress item carries `writtenPaths` for up to 32 successfully copied workspace files. These paths survive in the session history. Deleted files, write conflicts and failed runs are excluded.

## Panel design

This section is the design of the whole panel and the guide for later changes.

An investor opens the panel beside a conversation with three questions: what does this answer rest on, what was produced, and what does my Loupist now know that it did not before. The panel has one fixed tab per question, in that order, and every tab is an index that opens a reader in place.

| Tab | Label | Index | Reader |
| --- | --- | --- | --- | --- |
| What the answers rest on | Sources | Sources grouped by answer | The saved passage, or the live page |
| What was produced | Charts & files | Charts, tables, documents and written files | The item, with its versions |
| What this conversation taught World | Learned | Names and links from this conversation, as a map or a list | World, on the selected name |

**Why tabs.** Each part needs the panel's full height for its reader: a passage, a chart, a graph. One scrolling panel with three sections lost because it stacks three long lists (60 sources, 12 outputs, 200 claims) and leaves a reader nowhere to open. Two tabs lost because every pairing merges two different questions under one name. A panel that only follows the selection in the answer lost because it shows nothing until something is selected and cannot answer "what was produced". Following the selection is kept as behavior: a citation selects Sources and marks its row.

**Names.** A tab name says what is behind it. "Evidence" became "Sources", "Work" became "Charts & files", and "World for this chat" became "Learned". The reader tabs a user adds (Files, a browser page) keep their own titles. The Sources tab is selected when nothing else is, because it answers the first question. The pseudo-locale and a long-word locale wrap inside rows; the tab strip scrolls sideways and never truncates a fixed tab.

**The summary row.** Every index starts with one row: the count on the left, the tab's own actions on the right. No row holds only an action. "Open in World" is an action of the Learned summary row, next to the Map and List switch. In an empty tab there is no summary row, and "Open World" sits under the empty text as that state's one action.

### Each tab in three states

| | Empty | While a reply runs | Full |
| --- | --- | --- | --- |
| Sources | "Pages, filings and data your Loupist reads for an answer appear here." A reply that used nothing adds no group. | The running answer is the first group, with a "Reading…" mark. New sources append at the end of that group. If the reader has scrolled past that group, the list keeps its place. | Groups are answers, newest first, each headed by the question and a count. Rows keep the answer's own source numbers. Ten answers show; "Show earlier answers" adds ten. A filter field appears above eight sources and searches titles and publishers; the summary reads "12 of 60 sources". |
| Charts & files | "Charts, tables, documents and files your Loupist makes in this conversation appear here." | "Preparing" rows on top for charts still streaming. A finished item replaces its row in place. | Newest first, counts by kind in the summary row, fifty rows then "Show older". The same filter field appears above eight rows. |
| Learned | "Nothing learned from this conversation yet. Names and facts your Loupist saves appear here.", with Open World under it. | New names glow on the map for four seconds. The summary row shows "Saving what this reply taught…" while the host's learning job runs. | The summary reads "8 names · 12 links". The map is the first view up to 60 names; above 60 the list is. The switch overrides either for as long as the panel stays mounted on that conversation. |

Every list reads through the same three states: a loading line after 300 ms, an error with Try again, and the empty text above. Counts use `formatNumber`. No row shows a raw id, a tool name or a key.

### From the answer to the panel and back

1. A citation in the answer opens the panel on Sources at that source's reader, or at its live page for a web source ([Evidence and the browser](evidence-browser.md)). Focus stays on the citation, and the app's live region names what opened. The citation and the source's row in the index both carry `aria-current`.
2. "All sources" in the reader's status row returns to the index, scrolled to the current row with focus on it. A selected fill and semibold title identify that row. A row opens through the same `ChatDestination` as the answer's own Sources list, so both are one act with one result.
3. "Show in answer" in the reader's status row scrolls the conversation to the citation, moves focus to it and marks the sentence that cites it for 2.4 seconds. In the narrow sheet it closes the panel first. When the source was opened from a Markdown report, “Back to report passage” reopens the same revision and restores the clicked occurrence, focus and reader scroll position.
4. Opening a chart or document from the answer and from the Charts & files list both end on that tab with the item open under "All work".

The sentence mark is drawn with the CSS Custom Highlight API over the sentence `Intl.Segmenter` finds around the citation, so the answer's markup is not changed. Where the API is missing, the citation itself is marked.

### The panel itself

- **Width.** The side panel is 460px on a new profile, at least 360px, and at most 1280px or the stage less 420px for the conversation. Dragging the edge, or the arrow keys on the focused edge (16px, 48px with Shift, Home and End for the limits), set the width; double-clicking the edge returns to 460px. The width is remembered in the workspace UI state. A smaller window fits the panel without changing the remembered width.
- **Scroll.** The tab bar and a tab's summary or status row never scroll. Everything under them scrolls inside `.workspace-tab-body`; the panel and the page never scroll for it.
- **Open and close.** The page header's two split buttons, ⌘\, a citation and an output open it. Close, ⌘\ and Escape close it. A panel opened from the keyboard takes focus on Close; closing returns focus to the control that opened it, or to the header button when that control is gone.
- **Narrow window.** Up to 1060px wide the panel is a sheet over the conversation with a focus trap, and the conversation is inert. Under 840px of stage the sheet covers the stage, and its Close control carries the visible label "Back to chat". For the current conversation’s research report, a Back to summary bar closes the sheet and returns focus to the report card.
- **Landmarks.** The panel is a `complementary` landmark named "Side panel", a `dialog` as a sheet. The tabs are a `tablist` with arrow-key movement; each body is a `tabpanel` labelled by its tab. Each index is a labelled list and the filter is a labelled search field. Alt+← and Alt+→ move through the reader's history.
- **Themes.** Rows, marks and the sentence highlight use the shared colour tokens and are checked in the light and dark themes.

### Bot and a research session

The panel is the same in both: same tabs, names and order, so a user learns it once. Bot's conversation runs for months, and the limits above carry that length: ten answers per page in Sources, fifty rows per page in Charts & files. A scheduled result or hand-off post that carries sources is a group headed by its time, because no question precedes it.

### Pictures

`workspace-panel/before/` holds the panel as `origin/claude/v019-integration` drew it and `workspace-panel/after/` the rebuilt panel, in both themes at 1280×820, with one narrow, one ko-locale and one pseudo-locale cell. They come from the mock-bridge preview: `npm --prefix apps/loupist run preview:capture -- --scenarios side-panel-empty,side-panel-sources-running,side-panel-sources-full,side-panel-sources-marked,side-panel-made-full,side-panel-learned-full --themes light,dark --locales en,ko,en-XA`. The fixtures are an empty conversation (`side-panel-empty`), a running reply (`side-panel-sources-running`) and a full one (the three `-full` scenarios). A preview picture is headless Chrome and is not evidence for WKWebView.

### What the shell and the host do not supply yet

- **The running reply.** The thread list the shell passes to the panel (`workMessages`) receives a turn only when it ends. The Sources index already draws a streaming message as the first group, so the running state appears once `ChatView` reports its live message to the shell, as it reports step names to the map today. Until then a reply's sources appear when it completes. The "Preparing" rows of Charts & files read the same list.
- **What a conversation taught World.** `GrowthEvent` carries `originChatId` and a `summary`, but `KnowledgeMapNode` and `KnowledgeMapEdge` do not say which chat added them, and a `claim_added` event names no subject and object. The Learned tab therefore shows the names and links of this conversation, joined from events in the renderer, and cannot yet list "new here" claims in words. The host fields that would allow it: `learnedInChatId` on `KnowledgeMapNode` and `KnowledgeMapEdge`, and `subjectLabel`, `objectLabel` and `relation` on `GrowthEvent`.
- **Cited or only read.** `ChatEvidenceRef` does not say whether the answer's text cites it. A `cited` flag on `ChatEvidenceViewDto` would let Sources put cited sources first.

### Audit findings

`design-notes/audit-A.md` (on `origin/claude/loupist-codebase-audit-b0r43w`) appeared after this design was fixed. Of its 60 findings, one is about this panel.

- **A-34, the same documents are "Sources" under an answer and "Evidence" in the panel.** Answered: the tab is "Sources", the localized label the answer's own footer uses, so the click on that footer lands on a tab with the same label. A different localized word was proposed for the tab. The tab uses the footer's label instead, because the two must match. Three strings outside the panel still say Evidence and belong to their owners: `chat:numberChip.openEvidence` ("Open in Evidence"), the composer's `fromEvidence` ("Add from Evidence") and `app:…chatMaterialsHint`, which lists the old tab names.

### Reading a workbook

Files shows workbook values in a read-only grid with column letters and the original row numbers. Visible sheet tabs follow workbook order. Hidden sheets appear at the end as dimmed tabs with a hidden label. The caption names omitted charts, images and formatting and gives the displayed and total row counts for a truncated preview. While the host reads the workbook, Files shows a localized loading message. Preview refusals give their reason and leave Open available. Formula cells with a saved value have a corner mark. Formula cells awaiting calculation show an em dash, with a tooltip explaining how to calculate them.

The Files panel can request `workspace_workbook_read` with a workspace-relative XLSX or XLSM path and an optional zero-based sheet index. The host reports `checking_file` and `reading_sheet` while the request is pending. It returns sheets in workbook order, including hidden sheets, and defaults to the first visible, non-empty worksheet. Hidden worksheets and chart sheets remain listed. An explicit request for either returns `unsupported_sheet`. The projection reports one-based starting coordinates, used row and column counts, typed display cells, truncation and omitted features. Merged cells show their value at the top left. Formula cells show only their saved value and carry a formula flag even when that value is missing. Cells retain their number format when present. Charts, images, comments, visual styling and macros are omitted. XLS, XLSB and encrypted workbooks cannot be previewed.

The host opens the workbook relative to the selected workspace's retained directory handle, refusing symlinks, non-cloud reparse points, and (on Windows) unhydrated or recall-on-open cloud placeholders while admitting eligible locally hydrated Cloud Files entries (and rejecting all reparse points on private/runtime paths), and reads up to 8 MiB. Before starting Python it checks the ZIP headers, expanded lengths, a 200:1 per-entry ratio, and limits of 4,096 entries, 32 MiB per entry and 64 MiB expanded. The private WASI worker receives one read-only workbook and a fixed host script on macOS, Linux and Windows. It uses openpyxl in read-only, cached-value mode with VBA and external links disabled. The preview admits up to 64 sheets, shows up to 200 rows × 40 columns, limits cell text and format strings to 1,024 characters, and reserves 48 KiB for row data. Time and memory limits are 60 seconds of guest execution and 512 MiB of guest memory. Cold compilation has a separate host deadline. A dedicated preview lane retains 16 successful projections in memory by content digest and sheet. It operates independently of chat runs, agent worker admission, Activity, receipts and file writeback.

### Opening a document in its application

Files offers Open alongside Show in file manager for workbooks and for other admitted documents without a preview. On Windows, Show in File Explorer opens the checked item’s parent folder and confirms the item is selected in the ready Explorer view. Open names the default application when the host can resolve it and stays disabled until the launch returns. A launch failure names the application reported by the open request, displays the system reason when available and leaves Show in file manager in the error message.

On file selection, the Files panel can call `workspace_document_handler` to check admission and read the default application name before the user opens the file. The lookup uses the same workspace policy and document checks as the open action. It returns `allowed` with the nullable application name or `refused` with the typed reason. It only reads the file and asks macOS for its default handler. The open action checks admission again.

An explicit Files action can submit `workspace_document_open` with a Loupist ID and workspace-relative path. The host resolves the workspace again relative to verified directory handles, refuses symlinks, junctions, non-cloud reparse points, unhydrated Windows cloud placeholders, directories, and application bundles (while admitting eligible hydrated Cloud Files documents), and checks the opened regular file against the permitted document extensions and content. The allowed types are XLSX, XLSM, XLS, CSV, TSV, DOCX, PPTX, PDF, PNG, JPG/JPEG, GIF, WebP, SVG, TXT, MD and JSON. HTML remains a source preview. A refused request returns a typed reason. On macOS the host hands a file-reference URL for the admitted inode to LaunchServices and includes the default handler’s localized display name when available. Linux sends the checked descriptor to the desktop OpenFile portal. Windows keeps the file and parent directories pinned with write-sharing denied during `ShellExecuteW` dispatch to the system handler (which runs asynchronously after dispatch). Linux and Windows return a null application name. A `requested` response records dispatch to the operating system. On macOS the host waits for the system open command’s exit status. A launch failure returns `handler_unavailable` with the default application name and system reason when available. Files displays the failure with Show in file manager. The command is available to the renderer only.
