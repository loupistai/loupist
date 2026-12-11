<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/loupist/assets/loupist-icon-dark.png">
  <img src="apps/loupist/assets/loupist-icon.png" alt="Loupist app icon: a violet face looking through a loupe" width="88" />
</picture>

# Loupist

**An autonomous, local-first AI investing agent that continuously learns on its own.**

Loupist runs on your machine, researches global markets, checks every figure against its source, and compounds what it learns into persistent **World** and **Lens** memory. Bring your own AI account or local model — your research history, files, and keys never touch a Loupist server.

<p>
  <a href="https://github.com/loupistai/loupist/releases/latest/download/Loupist-macOS-arm64.dmg"><img src="https://img.shields.io/badge/Download_for_macOS-Apple_Silicon-5b45e0?style=for-the-badge&logo=apple&logoColor=white" alt="Download Loupist for macOS (Apple Silicon)" /></a>
  &nbsp;
  <a href="https://github.com/loupistai/loupist/releases/latest/download/Loupist-Windows-x64-setup.exe"><img src="https://img.shields.io/badge/Download_for_Windows-x64-2b2d36?style=for-the-badge" alt="Download Loupist for Windows x64" /></a>
</p>

macOS 13+ (Apple Silicon) · [Windows x64 (Microsoft Store & Installer)](https://apps.microsoft.com/detail/9PNDL3CWJSB4) · Multilingual UI · [Install guide](installation.md) · [Changelog](CHANGELOG.md)

[![CI](https://github.com/loupistai/loupist/actions/workflows/ci.yml/badge.svg)](https://github.com/loupistai/loupist/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/loupistai/loupist?label=release)](https://github.com/loupistai/loupist/releases/latest)
[![License: AGPL-3.0-only](https://img.shields.io/github/license/loupistai/loupist)](LICENSING.md)

<sub>Research software only — never financial advice or trade execution. By downloading Loupist you accept the <a href="#disclaimer">disclaimer</a>.</sub>

</div>

<br />

<p>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="apps/loupist/assets/readme/learned-light.png">
  <img src="apps/loupist/assets/readme/learned-dark.png" alt="Loupist answering a question about Hanul Precision's Q3 margin decline beside the Learned panel, which automatically saves the report as a Source, creates a Lens page with Risks and Overview, records an Idea to test, and adds two entities to World.">
</picture>
</p>

<p align="center"><sub>Loupist answers a research question and automatically retains the Source, Lens pages, and World entities in the background. Screenshots use fictional sample data.</sub></p>

## Why Loupist

General-purpose AI chat forgets yesterday's filings, prints numbers without checking the math, and stops working the moment you close the tab. Loupist is an autonomous desktop agent built specifically so investment research compounds instead of resetting:

| | Stateless AI chat | Loupist |
| --- | --- | --- |
| **Memory** | Starts blank every session | Retains cited **Sources**, builds a temporal **World** graph, and distills reusable **Lens** methods across companies |
| **Numbers** | Unverified figures in prose | Checks every figure against its source passage or offline Python calculation and flags mismatches inline |
| **Concurrency & schedules** | One blocking chat at a time | Run parallel **Research Sessions** while chatting in **Bot**, plus scheduled briefings, checks, and learning programs |
| **Privacy & models** | Hosted account, single vendor | Local-first folders, OS credential store, zero telemetry, and your own subscriptions, API keys, or local models |

## Autonomous, compounding memory

Ask a question once, and Loupist keeps the evidence it rested on without being asked:

- **Sources** — Filings, web pages, and reports retained locally with the exact passages cited.
- **World** — A temporal knowledge graph built in the background, tracking companies, events, relationships, dated facts, contradictions, and point-in-time (`as of`) history as new reports supersede older ones.
- **Lens** — Living research pages on companies, assets, and themes, plus reusable **methods** Loupist works out on its own when sessions across different companies surface the same analytical check.

When a later question touches related companies or patterns, Loupist starts from everything it has already learned — naming the saved notes and methods it applied, each linked straight back to its evidence.

<p>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="apps/loupist/assets/readme/lens-history-light.png">
  <img src="apps/loupist/assets/readme/lens-history-dark.png" alt="Lens History tab showing methods Loupist learned autonomously, a review that kept nothing, and user-taught principles, alongside the steps of a learned method.">
</picture>
</p>

<details>
<summary><b>Worked example: how Loupist distills a method on its own</b> (fictional sample data)</summary>

1. You ask about Hanul Precision's Q3 operating review: *"What explains the margin decline?"* Loupist reads the filing and answers. Without being asked, it retains the report as a **Source**, creates a **Lens** page on Hanul Precision, notes an idea to test (*margins recover once utilization passes 80%*), and adds Hanul Precision and Morrow Components to **World** (first screenshot above).
2. Later research sessions investigate other manufacturers ramping new capacity, each citing its own disclosures.
3. Once independent sessions across different companies have filed notes, Loupist reviews them together and writes a reusable **method**: *Test whether capacity costs are temporary*. **Lens → History** logs every review, including reviews that chose to keep nothing (screenshot above).
4. Future questions about another manufacturer can apply that method automatically, citing both the method and the underlying reports.

</details>

You stay in full control of what is kept. Inspect any page with its evidence and revision history in **Lens**, edit, archive, or undo entries, pause learning, or switch on **Private chat** for a conversation that neither reads nor writes Memory. You can also teach Loupist explicit **principles** — a principle you state always outranks anything it learned.

> [!NOTE]
> Learning means persistent, source-grounded local Memory and analytical methods that later sessions read. Loupist does not train or fine-tune AI model weights, and retained memory is not a promise of investment returns.

## Verifiable numbers and offline Python

Every figure in a Loupist answer links to the source passage it came from or the local calculation that produced it. Loupist verifies each number automatically and flags discrepancies inline — showing the answer's figure, the source or calculated figure, and why they differ.

<p>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="apps/loupist/assets/readme/number-check-light.png">
  <img src="apps/loupist/assets/readme/number-check-dark.png" alt="An answer about Solsup Foods' operating margin showing 4 figures checked and 1 figure to check, with an expanded popover displaying the local formula (38.1 / 452.3 = 8.42%), OpenDART inputs, and the mismatch warning against 8.5%.">
</picture>
</p>

- **Built-in Python Code Mode (`run_python`)** — Runs locally in a pinned, offline WASI Python sandbox (no shell, no network, no host environment). Loupist computes over saved Sources and connected datasets in Python instead of eyeballing tables in prose.
- **Inspectable artifacts** — Interactive charts, tables, workbooks, and printable PDF reports open beside the chat and stay inside your Loupist's local folder.

## Parallel research and autonomous schedules

Loupist works across multiple threads and keeps monitoring even when you step away:

- **Non-blocking Bot + parallel Research Sessions** — Keep talking to **Bot** while handing deeper questions to dedicated **Research Sessions** (including plan-approved Deep Research). Queue follow-ups while a session runs; completed results report back to Bot automatically.
- **Scheduled briefings, checks, and learning programs** — Set up morning or evening briefings, ongoing learning programs that build on prior runs, and zero-AI threshold or fact-change checks that run locally and invoke a model only when a condition actually fires. Keep Loupist in the menu bar / system tray so scheduled runs continue after a restart.
- **Asset monitoring** — Follow any company or asset to get automatic price and chart context, report-over-report diffs, and Bot alerts whenever tracked **World** facts end, update, or conflict across dated sources.

<p>
<picture>
  <source media="(prefers-color-scheme: light)" srcset="apps/loupist/assets/readme/briefing-light.png">
  <img src="apps/loupist/assets/readme/briefing-dark.png" alt="Bot displaying a scheduled morning briefing on Hanul Precision's qualification costs and operating margin, two dated checks coming due, and suggested follow-up questions.">
</picture>
</p>

## Global markets, bring your own AI

### Ready for global markets out of the box

**No market-data connector is required.** Loupist researches stocks on global markets immediately using public web sources, independent blogs, company reports, and built-in keyless market data.

When you want deeper structured filings or market series, enable optional read-only packs per Loupist. Regional packs sit side by side: SEC EDGAR, FRED, World Bank, OpenDART, KRX, OpenBB, DefiLlama, OpenFIGI, and Korea Investment & Securities. Web search, Exa, and any custom MCP server are optional tools on the same list.

### Bring your own AI — zero lock-in

Connect what you already use and pick the model per conversation:

| Connection type | Supported options |
| --- | --- |
| **Personal subscriptions** | **ChatGPT**, **SuperGrok**, **Google Antigravity** *(text Chat via the official Antigravity client)* |
| **API keys & custom endpoints** | **Anthropic**, **OpenAI**, **Google Gemini**, **xAI**, **Upstage Solar**, **OpenRouter**, DeepSeek, Groq, Mistral, and 20+ more providers, plus any OpenAI-compatible endpoint |
| **Local models** | **Ollama**, **LM Studio**, **llama.cpp** *(loopback auto-detection)* |

Every Loupist has a multilingual UI, supports light and dark themes, and stores each research profile in its own isolated folder — so you can keep separate Loupists for different markets or styles without mixing their memories.

## Install

### macOS (Apple Silicon, macOS 13+)

1. Download [Loupist-macOS-arm64.dmg](https://github.com/loupistai/loupist/releases/latest/download/Loupist-macOS-arm64.dmg).
2. Open the disk image, drag **Loupist** to **Applications**, and launch it. Releases are signed with Developer ID and notarized by Apple.
3. Connect an AI account — or look around first without one.

### Windows x64 (Microsoft Store and installer)

Loupist uses Microsoft Edge WebView2 Runtime. Choose one installation method.

- **[Microsoft Store](https://apps.microsoft.com/detail/9PNDL3CWJSB4)** manages installation and updates.
- **Standalone installer** — Download and run [Loupist-Windows-x64-setup.exe](https://github.com/loupistai/loupist/releases/latest/download/Loupist-Windows-x64-setup.exe) for your Windows account. The installer is unsigned, so Windows may display an unknown-publisher warning. From v0.2.1 onward, **Settings → Updates** verifies the installer's Tauri signature before updating.

See the [installation guide](installation.md) for SHA-256 verification, GitHub build attestations, macOS signature checks, and upgrade details.

## Security model

| What | Where it lives or runs |
| --- | --- |
| Research sessions, Sources, World, Lens, Journal, and outputs | A portable folder on your machine, one per Loupist |
| AI sign-ins and API keys | Loupist's private app data folder on your machine |
| Data-connection keys | Native OS credential store (macOS Keychain / Windows Credential Manager) |
| Calculations (`run_python`) | Pinned offline Python runtime (CPython on WASI) — no shell, network, DNS, process spawn, or host environment |

Loupist reads and researches. Every bundled data connector is read-only, and the app has no brokerage or order-execution capability.

**What leaves your machine, and to whom**

- **Your AI provider** receives your messages and the Sources or saved notes used for an answer or World building. Each message includes your machine's UTC offset and local date (no time zone name or location). *Private chat* still sends messages to your chosen AI provider; local models stay on loopback.
- **Data services you enable** receive the tickers, names, or queries you look up (asset lookup sends search text to OpenFIGI when enabled).
- **The web** receives the pages Loupist opens and the searches it runs through your AI provider's search or Exa.
- **Loupist's maintainers receive nothing**: no Loupist account, no cloud sync, no analytics, and no telemetry. The app checks GitHub for signed updates about every 4 hours, and again on launch after at least 15 minutes, and always asks before installing.

<details>
<summary><b>How the app enforces these boundaries</b></summary>

- **React UI** submits typed intent through the Tauri bridge and has no direct filesystem, process, credential, or Memory-write authority.
- **Rust host** owns Loupist isolation, credentials, persistence, Memory transactions, grants, and worker lifetimes.
- **Native file tools** stay restricted to the active Loupist folder, run scratch, attachments, bounded global-instruction paths, and read-only bundled Skills; private app data and credentials are refused. See [Native tool permissions](docs/runtime/permissions.md).
- **`run_python`** is the only agent code-execution tool. It runs inside a pinned WASI worker that may write only `outputs/`, its own run scratch, and host-granted workspace subdirectories. See [Python execution](docs/runtime/permissions.md#python-execution).
- **Workers & secrets**: Model, market-data, and Python workers run behind Rust authority; World building runs in-process. Saving an AI key uses private process input rather than process environment variables. Workspace instructions and Skills load through bounded, hash-checked snapshots.

Report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

</details>

<details>
<summary><b>How Memory is structured</b></summary>

The sidebar organizes each Loupist into **Bot · Following · World · Lens · Schedule**, with **Settings** below. **World** also houses the Library (**Sources · Journal · Notes**). Each Loupist keeps its own isolated Memory folder.

| Kind | What it holds |
| --- | --- |
| **Source** | Retained filings, articles, and tables with origin metadata and exact cited passages |
| **World** | Entities, events, and dated relationships backed by retained Sources, with history and `as of` views |
| **Lens** | User-taught principles plus editable pages for perspectives, methods, topics, and ideas, with evidence and revision history |
| **Research note** | The Loupist's saved analysis, linked to its supporting evidence |
| **Journal** | Dated checkpoints, records, and later outcomes with their exact inputs |

Method reviews start automatically once two research sessions on different subjects (citing distinct Sources) have filed notes, subject to rate and daily allowance bounds. Every outcome is logged in **Lens → History**, and revised methods show dated **Then / Now** summaries.

Quit Loupist and copy a Loupist's folder (including `.loupist/`) to back up or move its conversations, Memory, and retained originals. See [Knowledge and Memory](docs/knowledge-model.md) for the full architecture.

</details>

## Develop

Loupist is built with [Tauri 2](https://tauri.app): a Rust host owning storage, credentials, and permissions; a React and TypeScript UI; the [Pi](https://github.com/earendil-works/pi) agent runtime; per-Loupist SQLite; CPython on Wasmtime for `run_python`; a bundled OpenBB read-only worker; and a local multilingual embedding model for World search.

Prerequisites: Node.js 26.13+ (see `.nvmrc`), Python 3.12 with `uv`, and Rust (CI pins `1.97.1`).

```sh
cd apps/loupist
sh scripts/setup.sh && sh scripts/stage-macos-arm64.sh
npm run tauri dev
```

Development builds store state in `~/.loupist/development/` and never touch an installed app's data.

- [Desktop development](apps/loupist/README.md) — staging, configuration, and local workflows
- [Native UI testing](apps/loupist/e2e/README.md) — driving the real app on macOS and Linux (Xvfb)
- [Repository guide](docs/README.md) — architecture, runtime, knowledge model, and checks
- [Release acceptance](LOUPIST.md) — end-to-end journeys a release must pass

From the repository root, run `npm --prefix apps/loupist run check:changed` for [quick checks](docs/dev/checks.md#quick-checks-for-a-diff). Run `scripts/verify.sh --affected` before opening a pull request.

## Contribute

Open bug reports and feature ideas in [Issues](https://github.com/loupistai/loupist/issues). For code contributions, read [CONTRIBUTING.md](CONTRIBUTING.md): branch from `main`, sign off commits (`git commit -s`), and review the [Contributor License Agreement](CLA.md). Coding agents start from [AGENTS.md](AGENTS.md).

## License

Loupist is licensed under [AGPL-3.0-only](LICENSE). See [Licensing](LICENSING.md) for app code, contributions, shared packs, and provider data, and [Trademarks](TRADEMARKS.md) for project name and logo usage.

## Disclaimer

Loupist is research software, provided free of charge and "as is" under the AGPL-3.0 licence, without warranty of any kind.

It is not a licensed investment adviser, broker, or dealer. Nothing it produces is investment, legal, or tax advice, or a recommendation to buy, sell, or hold any asset.

AI output can be wrong, incomplete, or out of date, and so can data from the services you connect. Verify anything you rely on against its primary source.

You alone are responsible for how you use Loupist and for every decision you make with it, including any investment loss.

You are also responsible for your accounts, API keys, and data, for the security of your computer, and for complying with the terms of the AI and data services you connect.

To the fullest extent the law allows, the authors and contributors are not liable for any loss or damage arising from the use of this software.
