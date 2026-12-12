# Onboarding

At launch the desktop document centers the Loupist face in the last saved theme,
using the system appearance for a fresh profile. A slow launch adds one quiet
status after 600 ms. The first usable welcome, workspace, or recovery view
replaces the face immediately. The launch screen takes no focus and has no
animation. Changing tabs or switching Loupists keeps the shell mounted.
An empty profile can start Welcome while provider discovery continues. A returning
profile with an acknowledged notice can open its workspace during discovery.
Folder recovery takes precedence over onboarding and the notice dialog.
If the renderer module fails to load, the document offers Reload app.
Host setup failures show a native error before the process exits.

Creating or importing a Loupist finishes in Bot. Failed creation leaves the name step open; a failed notice save leaves the shell notice gate available to retry, with or without an AI account. Onboarding opens with no Loupist, or for a new profile with neither an AI account nor an acknowledged notice. Once open it stays open until it finishes, even when connecting an account or creating the Loupist clears that condition; once finished it opens again only when the last Loupist is removed. `App.tsx` latches it while rendering, not in an effect: without an AI account, creating the Loupist makes the condition true again until the notice is saved, and an effect of that commit can run after the notice reply and reopen the name step (seen in a background WKWebView window). Removing the last AI account leaves saved Chats and research readable; new answers need an account.

Welcome requires acknowledgment of the AI notice and offers trusted folder import.
Connect offers an AI account or Look around first. Back returns to the previous
step, skipping Connect when already connected. Each step, forward or back, puts
focus on its heading. Import opens Import a Loupist, named like Settings › Loupists'
Import Loupist button. Connect shows ChatGPT, SuperGrok and Google Antigravity in
the same sign-in rows as Settings. Selecting Google opens its client step.
Escape closes that step and returns focus to the Google row. Other ways to connect
scrolls inside the step and offers Anthropic (Claude requires an API key), OpenAI,
Gemini, xAI, Upstage Solar and OpenRouter keys, a model on this Mac and a custom
endpoint. Sign-in shows Open again and Cancel (also Escape), plus Copy the sign-in
link if opening or reopening the browser fails. A failed reopen returns the
host-validated URL from the active sign-in. When Pi awaits manual entry, "Browser didn't
come back?" offers a paste field after 20 s, immediately if opening failed.
Rust validates it (`providers/support.rs`): ChatGPT accepts only
`http://127.0.0.1:1455/auth/callback` with one `code` and `state`; the debug Codex
client accepts its localhost callback or `code#state`. SuperGrok shows a device
code. The device-code event carries `browser_opened` and the validated
`verification_uri` so the renderer can offer the link if the browser did
not open. Typed failures offer Retry or Use an API key for an ineligible plan.
If ChatGPT cannot listen on its loopback port, the alert identifies the local
port and the support diagnostic records a fixed socket error category.
Local setup failures use the same bounded failure event as provider errors.
On Windows, the isolated Pi sign-in process receives the OS-provided
`SystemRoot` for loopback sockets and TLS. SuperGrok HTTP failures record
the device authorization or token polling stage and the status code only.

Create shows My portfolio preselected in the template grid (`LoupistTemplateFields`)
and Continue. Custom also asks for Focus. Crypto, Macro and Commodities offer follow
chips; Real assets is absent. A tapped chip is picked and a second tap drops it; another
template drops the picks. The picks are followed in the Loupist once it is created, here
and in New Loupist, never in the Loupist that is open. The selected template, starter
and tone wear the accent.
At window heights up to 620 px, template descriptions remain in their accessible names while the visible cards use just their titles. The Name step wraps the focus beneath the name, beside the face.
Name follows (`LoupistIdentityFields`): the face at 64 px beside the name, the Name
field filled with the template's suggestion ("Chip Loupist"; Custom suggests none) and
editable, the ten face colours, and Create Loupist. Onboarding and New Loupist
keep a typed name when another template is selected. Returning to Custom
recovers its focus for the current creation flow. Preset focus and tone use defaults
and can be changed later in Loupist settings. The notice explains that background
source reading builds World and learns methods using the AI account, and can be
turned off in Loupist settings. In New Loupist the notice stays visible as the form scrolls. It sits beside Cancel
and Create at window heights up to 620 px and above them in taller windows. An existing AI account skips Connect. An existing
Loupist skips Create but still gets Name, with Save and continue: its stored name is
kept, unless it equals its folder's name (what the host stores for a folder registered
without one, such as the development seed), when the template's suggestion replaces it.
No screen shows a folder name as a Loupist's name. Onboarding creates no schedule.

Until the user sends a message in Bot, its greeting offers setup cards alongside
suggested questions (`BotGreeting`). Without an AI account, **Connect an AI account** comes first.
**Add assets to follow** opens Following when the list is empty. **Get a morning
briefing** drafts a request when the briefing is off. After the first follow,
the greeting suggests questions about the followed assets. If the Loupist has
no active principle, a separate prompt below the cards drafts one for the user
to complete. **Hide this suggestion** dismisses the prompt for that Loupist on
this Mac. Questions and drafted requests wait for the user to send them.

## Code

- Loupist creation / import / profile: `src/components/onboarding/`, `src/app/AppDialogs.tsx`, `src/app/useLoupistDirectory.ts`, `src-tauri/src/commands/loupist.rs`
- Native file chooser: `src/bridge/tauriBridge.ts`, `src-tauri/src/commands/dialog.rs`
