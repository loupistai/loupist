# Model providers

Provider accounts, Auto, and the shared World-processing model are host state. The renderer does not see tokens.

Onboarding’s **Connect** step and **Settings → AI accounts → Add an AI account** list ChatGPT, SuperGrok and Google Antigravity together under **Sign in**. Selecting the row checks the standard install locations for the official CLI. Opening Chat, Settings or the provider picker does not run that check or launch the client. The Google panel links to the CLI installation guide and offers **Check again** if the client is missing. With the client installed, **Continue with Google Antigravity** verifies terminal sign-in support and starts the pinned client’s advertised `agy acp --login` flow with the same private profile. The protocol diagnostic under **Client diagnostics and FAQ** runs only on request. The connected panel offers **Reconnect or switch account** and **Disconnect**. Enter the one-time code from Google’s approval page in the open Connect form. The app lists Gemini models only after a fresh ACP session succeeds. Opening Chat never initiates browser sign-in. The client owns sign-in and account storage. Loupist retains model IDs, names and advertised thinking levels after personal OAuth and disables fallback AI credits in its client profile. Disconnecting removes the local model list. Starting a replacement sign-in invalidates the previous list before the official client can change accounts. An interrupted replacement requires a new explicit connection. Google’s hosted account determines eligibility and quota. [Official authentication](https://antigravity.google/docs/install/?tab=cli) · [AI credits](https://antigravity.google/docs/cli/credits/)

Chat’s model menu shows the thinking levels the Antigravity ACP session offers for the selected Gemini model. Models with a fixed tier retain their own model IDs. A connection saved by v0.2.1 keeps its models and uses the client’s default effort. Use **Reconnect or switch account** to discover the available levels for that account. When a turn specifies a level, the host selects the model and confirms the advertised level before admitting the message. The saved reply records the level the ACP session used.

Chat, Bot inbox, research handoffs, and scheduled runs dispatch `google-antigravity` through the unified `chat_runtime` pipeline (`setup` -> `launch` -> `stream` -> `finalize`) with full Loupist tool, workspace, Memory, staged-save, attachment, image input, thinking-level, `as_of`, and Auto selection parity. Before admitting a user turn, Rust acquires the `google_account` read lock and starts an in-process `loupist` MCP server backed by `ToolExecutor`, `ToolCapture`, `ToolPolicy`, `NativeGate` and `brokered_io`. On Unix it binds a socket in a private directory, verifies the peer user and process, and advertises the canonical `unix://` path. Windows binds an AF_UNIX socket in a private temporary directory and accepts `Host: localhost`. The host grants the launched AppContainer package read/traverse access to the directory and read/write access to the socket only for launches supplied with an MCP path. Concurrent clients of one account share a package SID. Each turn has a separate socket and Bearer token. Both transports reject `Origin` and verify the per-turn Bearer token in constant time. A credential-free macOS probe with `agy` 1.5.26 and a local Gemini-compatible fixture observed `initialize`, `tools/list` and `tools/call` on the supplied Unix socket with `Host: localhost` and the supplied Bearer header. Session tools worked with `config` read-only, including when the client logged denied writes to `mcp_config.json` and `.migrated`.

Chat starts ACP with `disableBuiltInTools: true` and supplies the bridge’s tool schemas through `_meta.antigravity.systemPrompt.append`. Antigravity’s lazy dispatcher asks for `session/request_permission` with the name `call_mcp_tool` and separate server, tool and arguments in both `args` and `rawInput`. The host selects the one-time allow option only during the active Chat prompt, for matching argument objects naming the `loupist` server and a tool in that turn’s live bridge catalog. The broker still applies tool policy and in-app approval requirements at execution. The sealed `antigravity-cli/settings.json` keeps strict review, requests review for all MCP calls, and denies built-in commands, file reads and writes, and URL access. Other permission requests are cancelled. World processing uses a separate sandboxed ACP session on the same account. Each request starts in an empty working directory with built-in tools disabled and an empty MCP server list.

The bridge issues an `Mcp-Session-Id` at initialization and requires it on subsequent requests. It admits up to 32 connections per turn. A successful HTTP response write and flush acknowledges the broker delivery. Shutdown stops acceptance, cancels pending requests and joins their handlers before turn settlement. The host uses one invocation ID for MCP tool progress, activity and evidence links, including simultaneous calls to the same tool. On macOS and Windows the host recognizes exact v1 and v2 policy bytes and publishes each replacement from a synced private sibling. Existing readers keep their snapshot and the Windows replacement receives its protected read-only AppContainer ACL before publication.

Both platforms verify the staged Antigravity client before launch. On macOS, Loupist checks native Mach-O architecture, Google LLC’s Apple Developer ID (`EQHXZ8M8AV`), the `cli` identifier, and Hardened Runtime. On Windows, Loupist checks the native PE32+ executable and its embedded Authenticode signature against local Windows trust data. The leaf must match the publisher details of Google LLC’s EV code-signing certificate and explicitly allow code signing. The offline check uses cached trust data without online revocation lookups. The verified file and its ancestors stay pinned until the AppContainer job exits. Development Claude checks retain their vendor digest pins. Apple Silicon and Windows x64 exercise the Google protocol under an isolated unsigned-in profile. The separate connected Google path uses the platform account broker, a bounded child, an empty working directory, and the turn-scoped `MCP_SOCK` socket. macOS applies a process and filesystem sandbox (`macos-offline.sb` + `macos-google-account.sb`). Windows launches the child in AppContainer with only the designated handles. Online sessions require outbound network access for the official client. Development builds additionally expose the official Claude Code help and executable check. Distributed builds retain the separate Anthropic API-key flow. [Google ACP](https://antigravity.google/docs/ide/extensions/acp/) · [Claude Code hosting terms](https://code.claude.com/docs/en/legal-and-compliance)

On macOS 14 the first loopback bind after five idle seconds can fail with `EPERM`. The online account profile permits TCP listeners on any local interface. The verified Antigravity client selects `127.0.0.1:0`. The offline diagnostic keeps its loopback-only network policy. If ACP reports a loopback bind denial during `session/new`, Chat, World and model discovery close the failed process before starting one replacement. The replacement Chat process receives the turn’s MCP peer grant. OAuth login and prompt dispatch each run once.

On Windows, Antigravity can atomically replace its OAuth token files in the private profile. The profile and its `antigravity-cli` directory allow file creation and traversal. Token files inherit read, write and delete access. The host refreshes these permissions on existing profiles without rewriting credential data. The protected `config` tree and `antigravity-cli/settings.json` stay read-only to the AppContainer.

The Windows integration test runs the signed installed client and a synthetic Gemini server in a disposable AppContainer. Both processes receive temporary homes. From the repository root, run the following in a Windows Rust build shell.

```powershell
$env:LOUPIST_TEST_GEMINI_SERVER = Join-Path $env:TEMP 'loupist-synthetic-gemini.exe'
rustc --edition=2021 apps/loupist/src-tauri/src/commands/provider_runtimes/windows/synthetic_gemini.rs -o $env:LOUPIST_TEST_GEMINI_SERVER
cargo test --locked --manifest-path apps/loupist/src-tauri/Cargo.toml --lib -- antigravity_synthetic_mcp_turn --ignored
```

## Provider manifest

[`provider-manifest.json`](../../apps/loupist/provider-manifest.json) is the one
table of built-in providers, bundled at build time. Each entry, in the order
Settings lists providers and their models (also Auto's order for providers with
no connection date), holds the labels, the Settings group, the key page, the API
key and its host variable (`api_key`), the sign-in (`sign_in`: label, flow, the
one authorization page Rust opens, the paste rule, billing note, usage page,
live plan models), isolated-inference support, native search routing (including `automatic` for xAI), the product names and the featured key-row position.
`development_only` entries (the Codex client) exist only in debug builds.
Presets (Upstage Solar) carry their fixed address, API format, key page and row.
Rust (`providers/manifest.rs`) validates the file at first use and derives the
catalog options, the credential-variable allowlist and every capability check
from it; capability checks also read a debug-only entry, so a stored record on
that client keeps its meaning. The renderer (`src/chat/providerManifest.ts`)
reads the featured sign-ins, key rows and product names from it; whether a row
can connect still comes from the catalog. `agent/provider-manifest.test.mjs`
holds the file to the pinned Pi catalog: each provider exists, its host variable
is the one Pi reads, a sign-in or key matches Pi's auth, isolated inference has
a guarded API, and the native-search adapters are exactly the `native_search`
providers. `support_bootstrap` is the startup model of every provider support
launch (`gemini-3.5-flash-lite` on `google`); the extension answers each support
command before any model request, so it is never called, and its key variable
gets a non-secret placeholder.

Adding a provider that can build Worlds touches the manifest
(`isolated_inference`), [`world-model-defaults.json`](../../apps/loupist/world-model-defaults.json),
the frozen [`world_defaults_earlier.json`](../../apps/loupist/src-tauri/src/providers/world_defaults_earlier.json),
`world_defaults::new_settings`, `an_earlier_list_chose`, Settings and Onboarding
`ProviderWays`, and the English and Korean locales. The remaining per-provider
code is a native-search adapter (registered in `agent/loupist-native-search.mjs`
and listed in `agent_harness.rs`, which a test requires), localized row copy
(without it a row shows the manifest's label or name) and any provider-specific
sign-in code in the provider extension. `google-antigravity` is not a manifest
row; its isolated ACP session already supports World building
([World building model](../knowledge/world-search.md#world-building-model)).

## Shared providers and World processing

Settings › AI accounts owns shared sign-ins, keys and the model catalog. It is the first Settings destination, followed by Usage, Loupists, Data connections, Chat defaults and Skills, then General (menu-bar residence, the AI notice and a privacy summary), Appearance, Keyboard and Updates. An unset Chat model follows the host’s recommended model. The catalog and scoped Settings snapshots identify the concrete choice before a turn starts. Response speed (Standard or Fast) sits under Advanced, where Fast selects the provider’s priority service tier.
The same page holds the app-wide World processing default and its opt-in fallback order ([World building model](../knowledge/world-search.md#world-building-model)). Show all and Hide all change every model of one account in one call. A card that schedules, the Chat default or World models still use says so, and offers Switch World when that account needs reconnect, hit a plan limit, ran out of credit, or is disconnected.
Needs you shows one row per account when reconnect, a plan limit or exhausted credit stalls scheduled or queued World work. Its action opens that account’s reconnect flow.
Its Add a provider sheet and onboarding share one list of ways to connect
(`components/settings/ProviderWays.tsx`, with Google Antigravity alongside featured
rows from the provider manifest); the sheet adds Pi's other key providers
under More providers. Dismissing the Settings picker or a step opened from it
returns keyboard focus to the button that opened the picker. Connect and add
stay at the bottom of the sheet while the fields scroll, so a short window does
not leave the action below the sheet. Each Loupist saves its own World settings
and processing bounds. An Antigravity account can build Worlds on its own. World prefers `gemini-4-hydrogen` and falls back to `gemini-4-neon` when Hydrogen is unavailable. Both prefer low thinking. A different account picker uses its lowest advertised level, and a fixed-tier model uses the client default. ACP confirms the selection before sending the prompt. A Google quota response holds background work until the next permitted probe. Its World model follows the connected accounts, trying its Chat
default's provider first, until the user chooses one
([World building model](../knowledge/world-search.md#world-building-model)).

Isolated inference reuses up to eight Pi support workers for the app. Each
worker uses a private working directory, a stripped launch environment and no
workspace tools or Chat session. One request runs at a time in each worker.
Rust clears its request and reply files before reuse. Credential changes and
changes to Pi's `models.json` or `models-store.json` retire stale workers before
reuse. Failed calls, 60 seconds idle, and app exit also retire workers. A call
waiting to check out a worker has its own wait limit. The model execution
deadline starts in Pi after checkout. An expired checkout sends no request
and returns the reserved call to World.

One `openai` slot holds either a ChatGPT sign-in (Pi's `openai-chatgpt` OAuth with
its dynamic client; the installation ID stays in Pi's private settings) or an
OpenAI API key, never both. Loupist passes `agentName: Loupist`. Pi puts it on the
sign-in page as `agent_name_hint`, and on the development Codex browser login as
`originator`. The host opens and stores that page exactly as Pi wrote it. An account
connected while Pi sent its own name keeps that name until the user signs in again. xAI's device login posts `referrer=pi` to
`https://auth.x.ai/oauth2/device/code`; Loupist rewrites that field to `Loupist`
(`withLoupistSignInIdentity`) and leaves the token request unchanged. API-key providers send no sign-in name.
xAI signs in with a SuperGrok device code. Claude, Gemini, OpenRouter and Pi's
other providers connect by API key only. A sign-in times out after 10 minutes. The legacy Codex client (`openai-codex`) exists only in debug
builds, for the e2e harness and evaluations.

Key pages, sign-in pages, and other external HTTP(S) links open through one launcher (`web/external_browser.rs`). When the default HTTPS handler is a known Chromium browser, Loupist starts that browser's executable directly with `--new-window` and passes the address as its own argument after `--`. On macOS the known handlers are Chrome, Chrome Canary, Chromium, Brave, Edge, and Vivaldi, matched by bundle id, and the app is activated afterwards. On Windows the known handlers are `chrome.exe`, `msedge.exe`, `brave.exe`, and `vivaldi.exe`, taken from the HTTPS UserChoice ProgId's open command. Safari, Firefox, Arc, and any other handler, and a failed direct launch, keep the system open (`/usr/bin/open -- <url>` or `ShellExecuteW`). The launcher does not use AppleScript, `open -n`, or `open --args`. Data connections setup and the provider connect sheet show “Opened in browser” beside the link once the open returns.

The Pi-backed Anthropic connection uses an API key. Claude subscription OAuth belongs to the official Claude Code runtime under its [product hosting conditions](https://code.claude.com/docs/en/legal-and-compliance). The `anthropic`
catalog entry has no sign-in flow, and `provider_connect` refuses it. At startup
Rust deletes a Claude sign-in grant an earlier build saved in Pi's `auth.json`
(`providers/unknown.rs`) and treats it as a disconnect: the card reads
Disconnected while schedules, the Chat default or a chosen World model still use the
account, and an Anthropic API key is left alone.

Rust owns each provider's status (`providers/status.rs`): one row per provider in
global `catalog.sqlite3`, sent by the `provider-status` event and in the catalog
view. A card reads Connected, Needs reconnect or Disconnected, with at most one
notice: `plan_limit`, `plan_not_eligible` or `out_of_credit`. Its heading names the
account (ChatGPT, SuperGrok, Anthropic) and the line under it does not repeat the
name ("Signed in since …", "API key saved on this Mac"). Each model's In menu switch
is named "Show <model> in menu". Settings words a built-in account as disconnected
and a custom endpoint as removed, and says AI account, never provider.
Connecting clears the notice and dates the connection. A request that fails with
one of those kinds sets its notice and `needs_reconnect` sets Needs reconnect;
rate limits, outages and a gone model change nothing; any request that goes
through clears both. Disconnecting deletes the row unless schedules, the Chat
default or a chosen World model still use the account (a Recommended one moves to
another account); a Disconnected card then says so,
and that connecting again lets them run, until Remove. Rust serializes provider support operations (sign-in, key
change, model discovery and native search), with native search able to overlap
read-only upgrade discovery. Concurrent model loads from startup, Settings and the
composer queue behind the current support operation instead of reporting contention
as a model failure. A queued load rechecks the credential generation and cache after
admission, and a discovery preempted by a credential change retries against the
new account. Startup discovers every connected provider absent from the catalog,
even when another account already has usable models; intentionally hidden models
stay hidden. With a usable saved default on a connected account without a
provider notice, the app can enable its menus while other accounts load.
A sign-in or key returns the provider's models itself, so Settings
starts no model load while the connect sheet is open. A card shows a localized load
error with Reload models only after discovery fails, never the backend's English error.
Removing a custom endpoint always deletes its card and status row, even when saved model choices still name it.
Startup also removes status rows left by older builds for custom endpoints absent from `models.json`. A fresh profile can save its first custom endpoint before that file exists. On Windows the reader checks each existing path component for reparse points before treating an absent manifest as empty.
Once sign-in is stored, a closed renderer event channel does not fail the completed connection.
Progress and completion messages use host copy, never provider-supplied prose that might contain a credential.
ChatGPT's loopback callback shows a self-contained Loupist page in the current
interface language (English or Korean). Pi confirms receipt of the authorization
code before token exchange. The page reads “Return to Loupist” and says the
provider approved the sign-in and Loupist finishes connecting in the app. It
ends with “You can close this tab.” Settings shows whether the exchange succeeded. On success or failure after handing off to the browser, the host
brings the main window forward. Cancelling from Loupist ends quietly. SuperGrok
uses xAI’s device-code page and has no local callback page.

For one ChatGPT login, including the development Codex client, the provider
extension observes the HTTP response headers and single-chunk body. It recognizes
`text/html` with Pi’s exact document title `Authentication successful` or
`Authentication failed`, preserves the HTTP status and escapes Pi's failure
message and details. Other titles and streaming pages pass through. Replacing a
fixed-length body updates its UTF-8 byte count. The extension restores the HTTP
method when login exits. Remove this wrapper if Pi gains a callback-page option.
The release sidecar check starts both real loopback flows and submits a wrong
state offline.

The callback uses the app's native icon and the light/dark values of
`--gg-color-bg-app`, `--gg-color-text-primary`, `--gg-color-text-secondary` and
`--gg-color-text-tertiary` from `src/styles/tokens.css`. It loads no external assets.

On a rejected exchange, the extension reports the HTTP status and a
fixed OAuth error code. Rust checks the code against its allowlist before logging
it and uses `unknown` for other values. The UI offers a fresh sign-in or an API key.
An explicit eligibility error selects the plan warning. A bare `invalid_grant`
selects `chatgpt_connection_rejected` because it does not identify a plan restriction.
An OpenAI consent cancellation (`access_denied`) keeps the declined wording and offers
the same key action. A failed extension event ends the support operation immediately,
including when Pi already acknowledged the command and writes no credential result;
the waiting card clears and other connection methods remain available. Pi owns OAuth
validation and exchange. The host and its logs receive only typed failure categories.
An API-key change sends the key only over Pi's private stdin RPC answer, once,
after the extension's secret-login callback requests `ctx.ui.input` with the exact
title `loupist-provider/1:api_key`. Rust checks the request type, method, title and
bounded id before answering. Unexpected prompts receive no key; cancellation,
the 10-second input timeout or the support-operation timeout discard pending
answers. The key is absent from launch arguments, environment, transfer files,
results and diagnostics; Pi persists a successful login in its private credential
store as before. Provider exceptions during key login become fixed host text.
Provider support skips Pi's background startup catalog refresh with `--offline`.
During discovery Pi fetches the requested public catalog from
`https://pi.dev/api/models/providers/<id>` with Pi's version and platform
User-Agent. The request needs no provider credential. The catalog supplies
model IDs, capabilities and limits, and Pi caches it for four hours.
App setup starts a background rediscovery for saved sign-ins without an attempt
recorded for the bundled Pi version. The renderer can read the saved catalog while
the pass runs and reloads it when a provider's models are published. The pass
revalidates the public cache and records the bundled version per provider after
an attempt finishes, including failures. If a credential change interrupts
an attempt, it stays pending. The ChatGPT plan list in this pass uses an
unexpired saved access token. When no plan models can be matched to Pi's
catalog, the pass reports the list as unavailable, keeps the saved models and
leaves the attempt pending for a later launch or a manual refresh.
Discovery checks built-in providers' model origins, transports and request headers
against the bundled Pi routes and reports dropped rows. OpenAI, Codex and xAI
also require the exact bundled base URL. Chat, isolated inference
and Pi-backed native search enforce the same check on cached models. xAI native
search sends its API key to a fixed xAI address and refuses redirects.
Personalized catalogs can still rotate OAuth tokens, and forced host shutdown
can interrupt Pi's graceful cleanup.
Discovery logs dropped row positions without catalog content. If no usable
rows remain after filtering out gone models, discovery keeps the saved list
and returns an error to the caller, so a manual refresh in Settings shows its
load error and retry action.
Explicit OAuth, live model discovery and inference can still use the network.
Pi persists rotated OAuth credentials before returning them, and model discovery
adopts that durable generation under its support lease.
Private support request and result files are removed on every normal exit, including errors; startup removes
files left by an interrupted process before another support operation starts.

While a provider needs reconnect or carries a notice, World processing and method
learning wait on it. Background inference records its outcomes too: Pi passes the
provider's error text (at most 8,192 characters) to Rust only for this
classification, and a completed call clears the hold. ChatGPT's subscription-sharing
usage limit is the same plan limit when Pi reports it as prose instead of the
`subscription_sharing_usage_limit_exceeded` code. For a plan limit or out of
credit, one background attempt per 30-minute window
(`PROBE_WINDOW_MS`, claimed once in `provider_probe`) lets an account that
recovered on its own clear; a reconnect or an ineligible plan waits for the user.
An in-process permit excludes concurrent probes. Preparation, runtime launch failure, cancellation before
dispatch and a confirmed `not_sent` result leave the window available; a completed or uncertain dispatch
spends it when its outcome is consumed.

The World queue admits one job on the main provider when its probe is due,
subject to the remaining daily allowance. A successful probe releases the
provider hold that day. After checking ready work, the scheduler waits for
the next future probe or cooldown across accounts. A partial HTTP 200 stream
that ends in an account error keeps its reserved call, even when Pi reports
zero output tokens.

The catalog exposes its current recommended model in `default_selection`. Global and project configuration snapshots carry the effective `modelSelection`, including a model identity, default flag, supported thinking levels and run controls, and the chosen settings. An unavailable selection has a null model and a typed reason; it occurs only when no account can run a model, or the configuration or catalog cannot be read. The host keeps a composer override for each saved chat in this app profile. When the composer sees that the selected model is hidden, removed or disconnected, it clears the override and uses the Loupist's default. Choosing the Default row also clears the override. [Chat composer](../ui/chat-composer.md#chat-composer).

Each project snapshot can carry a `defaultModelChange` with previous and current identities. Refresh the project configuration when catalog or provider status changes, and acknowledge a displayed change by ID with `model_notice_ack`. The host retains the notice across reads and restart until acknowledgement. The global catalog stores this per-Loupist observation separately from the selected model, using the extensible `app_settings` key space.

Auto is resolved in Rust (`providers/auto.rs`) at each Chat or scheduled
admission: an explicit model that is still offered runs; an empty choice, or one
that left the catalog, uses Auto. A stored choice (a Loupist's or the app's Chat
default, a scheduled task's model, the default a hand-off runs on) that is still
listed but cannot run, because its account signed out or disconnected or the user
hid it, also uses Auto, with the thinking level and run options Auto declares for
the model it picks (`SelectionCatalog::admit`, `auto::stored_fallback`). The stored
choice is not rewritten: it applies again once it can run. The snapshot reports it
in `stored_unavailable`, also for a stored model the catalog no longer lists (a
disconnect removes the account's models: `account_disconnected`; otherwise
`catalog_unavailable`), and names it in `stored_model`: by the catalog's name, or by
the name it had when the catalog dropped it (`provider_unlisted_model` in
`catalog.sqlite3`, kept per provider until the model is listed again or its provider
leaves the build). Chat defaults and the Loupist's settings keep showing the stored
model by that name ("Unavailable model" when none is known), never the fallback as
the choice, with "Not available now. Chat uses the recommended model until it is.",
and the composer names the model that runs. Chat refuses only when no connected
account can run any model ("No AI account"). A run records the model that ran. Connected providers rank by connection date,
earliest first and Needs reconnect last; notices are ignored, so Auto never moves to another paid
account because one hit its limit. Each provider in turn offers its first visible
model from [`chat-model-defaults.json`](../../apps/loupist/chat-model-defaults.json)
(bundled at build time) at its listed thinking level, otherwise its newest
reasoning model with at least 20,000 tokens of context. A qualifying model on a
sign-in that needs reconnecting can therefore precede a healthy account's plain
model. Once every account has been checked, Auto falls back to any visible,
connected model, preferring accounts that do not need reconnecting. "Newest"
is the catalog order: each provider's highest numeric
version first, then, within one version, the higher family tier that file
declares in `family_tiers` (3 for Opus, Pro, Sol or Astra, 1 for Haiku, Mini or Luna). A
family matches a whole word of the model's name or ID, the highest declared tier
wins (`flash-lite` is Flash), and an undeclared family takes the `unknown` tier,
2. A new family is ranked by adding it there. Astra's family tier affects catalog
ordering. Auto excludes Astra from the reviewed Chat defaults and from fallback.
Chat keeps GPT-6.1 Sol first and includes GPT-6.2 Sol at medium when it is available. With nothing connected, admission fails with a pointer to
Settings. An empty choice keeps the requested reasoning and run options only where
the resolved model supports them. A saved model can omit run controls such as
Performance. The settings snapshot and Chat admission fill omitted controls with
the model's declared defaults and keep explicit choices for validation. A missing
or malformed saved sign-in makes that account unavailable for Auto. If the shared
sign-in file is unreadable, the catalog can still offer independently available
environment credentials in builds that support them. Rust remembers each provider’s
last admitted default model. Scoped change notices cover default moves. The
catalog also reports removal of an explicitly configured global model.

Bot and research use the same reasoning-level resolution: an explicit choice,
then the saved Chat default when supported, then the model default from
`chat-model-defaults.json`. There is no surface-specific level override.
Admission resolves the level before sealing the Pi session cache. A research
handoff uses the same saved Chat default, retaining the Bot's model and Memory flags.

The 2026-11-12 World defaults review drops retiring `gpt-5-mini`, `gpt-4.1-mini`,
`claude-sonnet-4-5` and Groq's `llama-3.3-70b-versatile`. It prefers `gpt-6.1-terra` before `gpt-5.6-terra`
when the earlier Luna choices are unavailable. Every remaining Pi recommendation
and the support bootstrap model exists in the bundled Pi catalog. These choices
apply to new Loupists; saved World choices and manual model availability keep
their existing behavior.

A ChatGPT sign-in lists the models its plan offers (`GET /v1/models`, redirects
refused). The list reader retains at most one MiB of response bytes and cancels
the stream as soon as the total exceeds that limit. During sign-in and manual
discovery, a failed call, an oversized or malformed response, or a list sharing
no ID with Pi's catalog falls back to Pi's catalog. Providers without live plan
lists also use Pi's catalog. A 404 `model_not_found` puts the model
on a persistent gone list (`provider_gone_model`); refreshes leave it out until
the provider is connected again.

An OpenRouter account is read with one `GET https://openrouter.ai/api/v1/key` of the key already stored for that provider: redirects are refused, the body is capped, and a second read inside five minutes makes no request. Only the limit, the remaining balance, daily and monthly usage, and the reset period are kept; a missing key, a key with no limit, or any failed read is null, and nothing from the response is logged or stored.

Use a model on this Mac (`providers/local.rs`) probes Ollama, LM Studio and
llama.cpp on `127.0.0.1` at their default ports in parallel, 600 ms each, without
proxy or redirects. It reads model lists and serving context (GET requests, plus
Ollama's `POST /api/show`) and saves the chosen model, when its known context is at
least 20,000 tokens, as an OpenAI Chat Completions custom endpoint with a keyless
placeholder. The sheet's engine heading is a `fieldset.connect-engine` legend with `display: block` and a full width. Grid or flex on that fieldset collapses the heading to one character in WKWebView, so the title runs down the sheet one glyph per line.

A custom endpoint is a server that speaks OpenAI Responses, OpenAI Chat Completions
or Anthropic Messages (Ollama, LM Studio, vLLM, a gateway), with a name, address,
optional key and model IDs. Test (`provider_custom_test`) makes one `GET` of the
models list (8 s, redirects off) and sends a key only to the entered address, for
that call only. Rust validates the entry (https, or plain http only on localhost;
no credentials, query or fragment in the address; up to 20 providers and 20 model
IDs) and writes a `custom-` entry to Pi's `models.json` in the private agent
directory. That entry never holds a key, `$NAME` or `!command`. The key goes to
Pi's credential store through the same support command as other API-key
providers; a keyless server gets a placeholder. An edit keeps the saved key unless
a new one is entered; changing the address drops it. Removing signs it out,
deletes the entry and drops its models. Upstage Solar is a preset: Rust tests the
key against Upstage's fixed Chat Completions address and saves its `solar` chat
models as a custom endpoint. Saving a custom endpoint sets each model's Pi
`maxTokens` to 32,768. Previously saved entries receive this default on their
next save. Custom providers serve Chat and briefings; World
processing needs isolated inference and does not accept them.
When Test gets a missing-path response, the sheet suggests `/v1` only for a
server-root address; an address that already has a path gets guidance to check
the address and selected API format. The button reads Test connection. Its result
and the models it found scroll into the sheet's field column, never the window;
that column's grid rows keep their content height, because an auto row gives the
models list (a scroll box of its own) a zero minimum when the fields outgrow a
short window.

At startup `providers/unknown.rs` deletes state that names a provider this build
does not offer (release builds drop `openai-codex`): catalog models, status rows
and gone-model entries. A global Chat default naming one is unset, schedules that
named one use Auto from their next run, and a World model on one is forgotten, so
that Loupist goes back to Recommended. This is deletion, not migration; stored
answers keep their model record.

World extraction builds each bounded prompt/schema in Rust and launches isolated
Pi or Antigravity inference without Chat history, Skills, workspace instructions or tools. Returned JSON is locally validated; uncertain sent calls
are not automatically retried. Method-learning reviews use this same isolated
call, one bounded request at a time, and are not repeated after an uncertain
attempt. Embeddings remain local. See
[World processing](../knowledge/worlds.md#worlds-and-graph-processing) for defaults,
publication and recovery.

Chat tool calls and [saved price replays](../knowledge/asset-pages.md#saved-price-reads)
prepare the bundled market runtime using their captured connection grants. A
replay calls the provider without a model.

## Usage

Settings › Usage shows Today, 7 days and 30 days in the device's time zone.
Requests are grouped by AI account, local day, kind of work, Loupist and scheduled
program. Programs include scheduled checks that make no model requests.
For a check, Usage shows its last evaluation and the selected local days'
evaluation, data-read, met and model request counts. Schedule shows evaluations
alongside any model runs they started. Each AI account card links to this page from its seven-day total.

A request is one terminal Pi assistant message, including failed attempts and
automatic retries, or a compaction that reports usage. If a turn retries on
another provider, each account counts its own requests and the turn counts once
in the overall totals. Each isolated model call
sent for World building, schema review or method learning also counts. Local
embeddings and account management do not make model requests.

Input tokens include cache writes, with cached reads broken out. An attempt with
measured input and output can omit either cache counter. If required counts are
missing or token arithmetic overflows, Settings shows that the totals are partial.
Costs are
shown for API-key and environment accounts. Pi estimates costs from its model
prices and can also report a billed amount from the service, such as OpenRouter.
A total is labeled billed when every cost in it came from the service. Chat
uses the credential active for each account's requests. World costs use the AI account's
current credential kind when the ledger has no kind for the run.

ChatGPT and SuperGrok rows show Loupist's request and token counts. The plan's
remaining allowance is unavailable to the app. In ChatGPT, **Manage usage**
opens Settings › Usage. Go, Plus and Pro subscribers can set a percentage of
their weekly allowance as Loupist's app limit.
[OpenAI's app usage guide](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites)

Usage history starts when this feature first records work. The device retains
400 days of content-free aggregates in its global catalog. Bot usage omits
the Home chat ID. Removing a Loupist clears its association and any legacy
Bot chat IDs from usage history while preserving account totals. Usage reads the
catalog locally and sends no usage data over the network.
[Storage authority](storage-authority.md#schema-versions-and-upgrades)

## Code

- Pi startup / provider failures: `src-tauri/src/pi.rs`, `src-tauri/src/pi/`, `provider_failure.rs`
- Model providers / Auto: `src-tauri/src/providers/`, `provider-manifest.json`, `chat-model-defaults.json`, `src/chat/providerManifest.ts`, `src/components/settings/`, `src/components/onboarding/ConnectStep.tsx`
- Usage: `src-tauri/src/commands/usage.rs`, `src-tauri/src/runs/log.rs`, `src-tauri/src/store/model_usage.rs`, `src/components/settings/UsageSettings.tsx`
