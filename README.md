<h1 align="center">
  <img src="resources/icon.png" width="56" valign="middle" alt="" /> Loupist
</h1>

<p align="center">
  <strong>The local-first AI Investment OS.</strong><br />
  Generic AI chatbots forget your research tomorrow and only spit out static text.<br />
  Loupist gives your AI agent a compounding memory and live native tools — right on your machine.
</p>

<p align="center">
  <a href="https://github.com/loupistai/loupist/releases/tag/v0.3.4"><img src="https://img.shields.io/badge/release-v0.3.4-2563eb" alt="Release v0.3.4" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb" alt="MIT License" /></a>
  <a href="https://github.com/loupistai/loupist/releases/download/v0.3.4/Loupist-macOS-arm64.dmg"><img src="https://img.shields.io/badge/macOS_13.4%2B-Apple_Silicon-24292f" alt="macOS 13.4+ Apple Silicon" /></a>
  <a href="https://apps.microsoft.com/detail/9PNDL3CWJSB4"><img src="https://img.shields.io/badge/Windows_x64-Microsoft_Store-0078d4" alt="Windows x64 Microsoft Store" /></a>
  <a href="https://loupist.com/docs/privacy-security"><img src="https://img.shields.io/badge/local--first-zero_telemetry-16a34a" alt="Local-first, zero telemetry" /></a>
</p>

<p align="center">
  <strong>
    <a href="https://github.com/loupistai/loupist/releases/download/v0.3.4/Loupist-macOS-arm64.dmg">Download&nbsp;macOS&nbsp;(Apple&nbsp;Silicon)</a> ·
    <a href="https://apps.microsoft.com/detail/9PNDL3CWJSB4">Microsoft&nbsp;Store</a> ·
    <a href="https://github.com/loupistai/loupist/releases/download/v0.3.4/Loupist-Windows-x64-setup.exe">Windows&nbsp;x64&nbsp;(EXE)</a>
  </strong> ·
  <a href="https://loupist.com">loupist.com</a> ·
  <a href="https://loupist.com/docs">Docs</a>
</p>

<p align="center">
  <img src="docs/assets/loupist-workspace-v030.webp" alt="Loupist workspace showing AI chat comparing positions alongside dual live candlestick charts, global Watchlist, and Portfolio on sample data" />
</p>

## Why Loupist

Most AI investing setups force a bad trade-off: **chatbots** have amnesia and trap answers inside throwaway text tables, while **static terminals** can't see your research or write custom tools for you.

Loupist connects both halves in one open-source desktop app powered by the AI subscription you already pay for (**OpenAI Codex, Claude, Gemini, Grok, OpenCode**, and other supported CLI agents).

|                       | Ordinary AI Chatbots & Static Terminals        | Loupist v0.3.4                                                                                                                        |
| :-------------------- | :--------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------ |
| **Memory**            | Resets every chat; notes drift out of date     | Your agent saves facts, reported figures, and relationships in **World** and writes research notes in **Lens**                        |
| **Verification**      | Unchecked quotes and hallucinated arithmetic   | Verbatim source passages with byte offsets + **0-LLM exact-decimal Checks** on reported figures                                       |
| **Charts**            | AI can't see your chart; terminals can't adapt | **Native Charts** where your agent reads the trendlines & levels you drew and writes live **Chart Scripts**                           |
| **Live Data & Tools** | Manual CSV exports and brittle side scripts    | Agent writes local **My code** collectors, syncs **Watchlist & Portfolio**, and connects your broker/exchange **Open API** or **MCP** |
| **Automations**       | You have to remember to check every morning    | Scheduled **Automations & Investment Bots** plus chart-signal wakeups running locally                                                 |
| **Privacy & Cost**    | Another cloud SaaS holding your portfolio data | **100% local-first & MIT open source.** No Loupist account, no server, zero telemetry                                                 |

## How the compounding loop works

```mermaid
flowchart LR
  Agent["Your AI Agent<br/>OpenAI Codex · Claude · Gemini · Grok · OpenCode"]
  Sources["Your Sources & Connections<br/>Filings · PDFs · Broker/Exchange Open API · MCP"]

  Sources --> Agent

  subgraph Learn["1. Learns Continuously (Knowledge)"]
    World["World<br/>Verifiable facts, reported figures,<br/>and relationships"]
    Lens["Lens<br/>Obsidian-style Markdown wiki<br/>+ 0-LLM exact-decimal checks"]
    World <--> Lens
  end

  subgraph Build["2. Assembles Live Tools"]
    MyCode["My code<br/>Local collectors & sync bridges"]
    Charts["Native Charts + Chart Script<br/>Drawing-aware AI & live signals"]
    Portfolio["Watchlist & Portfolio<br/>Live multi-currency tracking"]
    Bots["Automations & Bots<br/>Scheduled briefs & signal wakeups"]
    MyCode --> Charts
    MyCode --> Portfolio
    Charts --> Bots
  end

  Agent <--> Learn
  Agent --> Build
  Bots --> Agent
```

---

## 1. Your agent learns continuously

Turn on **Knowledge** in chat and your AI agent stops starting from zero. As it reads earnings calls, filings, transcripts, and reports, it checks what it already knows and autonomously records new verified facts and analysis into two modular, local libraries.

### [World](https://loupist.com/docs/map) — A graph of verifiable facts, reported figures, and relationships

![Loupist World graph tracing optical module supply chains with Entity Inspector showing reported figures and verbatim byte-range source citations on sample data](docs/assets/loupist-world-v030.webp)

- Your agent connects companies, products, macroeconomic indicators, policy decisions, and protocols. **Facts saved in one chat** are available in other chats in the same project.
- **Verify a relationship or reported figure** by opening the exact source passage. Follow connections across the graph (`Orin → ASTR → Koyo`) and review disputed claims.
- **Portable & independent**: [Export, import, and share](https://loupist.com/docs/backup) your **World** graph independently from your notes.

### [Lens](https://loupist.com/docs/lens) — Obsidian-style Markdown wiki + 0-LLM checks

![Loupist Lens peer comparison page with wikilinks, inline citations, and right-side 0-LLM exact-decimal Checks showing Clear and Triggered states on sample data](docs/assets/loupist-lens-v030.webp)

- **Living research wiki**: Your agent writes and updates structured Markdown pages with `[[wikilinks]]`, backlinks, properties, inline citations, and change history — while keeping your own `## My Notes` sections protected.
- **0-LLM exact-decimal Checks**: Attach deterministic numeric checks directly to reported figures (like revenue or margin thresholds) so Loupist flags `Clear` vs. `Triggered` with exact decimal arithmetic, zero LLM hallucination, and zero token cost.
- **Peer comparisons & modular sharing**: Compare companies side by side, [export or share](https://loupist.com/docs/backup) **Lens** independently from **World**, or open any existing Obsidian / Markdown folder as a local workspace via **Add project → Browse folder…** ([Connect research notes](https://loupist.com/docs/connections)).

---

## 2. Your agent builds live tools inside the app

Instead of dumping a static markdown table and calling it a day, your agent assembles working tools right inside your desktop workspace.

### [Native Charts & Chart Script](https://loupist.com/docs/calculations) — Drawing-aware AI charting

![Loupist Native Chart displaying candlestick prices, a custom Volatility Channel overlay, and the built-in Chart Script editor with Run & Apply and Ask Agent to Adapt controls on sample data](docs/assets/loupist-charts-v030.webp)

- **Your AI sees what you drew**: Draw trendlines, mark price levels, or highlight a bar range on a live candlestick chart — your agent reads your exact drawings, candles, and study values directly.
- **Clean-room Chart Script**: Ask your agent to write custom indicators, overlays, and `signal(...)` alerts in **Chart Script** (Loupist's clean-room indicator language), apply them live, and click **Ask Agent to Adapt** whenever you want to refine the logic.
- **Wake an agent from a chart**: Link a Chart Script signal to a local automation in the indicator's **Signals** settings so your agent wakes up automatically when price breaks your level.

### Live collectors, accounts, MCP, and scheduled bots

- **My code (Local Collectors & Bridges)**: Ask your agent to write Python or Node scripts that stream real-time quotes, pull filings, or sync accounts. Every script starts as a stopped draft for you to inspect before clicking **Start**, and Loupist checks its SHA-256 digest so unexpected edits pause automatic runs for review.
- **[Portfolio & Watchlist](https://loupist.com/docs/following)**: Track global equities, FX, and digital assets across live and paper books with multi-currency valuations, portfolio weights, and unrealized P&L.
- **[Broker / Exchange Open API & Custom MCP](https://loupist.com/docs/data-sources)**: Connect your own broker or exchange Open API or any custom MCP server — from read-only portfolio tracking all the way to human-approved order workflows. Loupist itself never places orders, and API keys stay strictly on your machine and out of chat.
- **[Automations](https://loupist.com/docs/schedule) & [Investment Bots](https://loupist.com/docs/research)**: Schedule weekday watchlist briefs, daily earnings & filing monitors, weekly World supply-chain checks, or custom Investment Bots locally while Loupist is open.

---

## Try these prompts first

[Connect your AI agent](https://loupist.com/docs/ai-account) using your existing **OpenAI Codex, Claude, Gemini, Grok, OpenCode**, or other supported CLI agent subscription. Turn on **Knowledge** in chat and paste any of these:

**1. Spin up a live dashboard + paper portfolio**

```text
Load 6 months of daily OHLCV for NVDA, TSM, and AVGO into Native Charts, add them to my Watchlist, and build a paper Portfolio with a 40/35/25 split so I can track weights, daily moves, and P&L side by side.
```

**2. Sync your broker or exchange via Open API (keys stay local)**

```text
Write a read-only Python bridge in My code for my broker/exchange Open API that loads credentials from my local .env file (never print keys to chat) and streams live positions and cash balances into a dedicated Portfolio book. Test it on sample data first so I can inspect the code and click Start.
```

**3. Build a compounding supply-chain graph + 0-LLM metric check**

```text
Research who supplies optical transceivers, glass substrates, and advanced packaging across NVIDIA's Blackwell rack supply chain. Map every cited supplier-to-customer link in World with verbatim source passages, write a peer comparison page in Lens, and add a 0-LLM exact-decimal check that flags if gross margin drops below 70%.
```

**4. Analyze your chart drawings + write a custom Chart Script alert**

```text
Read the trendline and support zone I drew on my MSFT daily chart. Write a Chart Script that plots a 20-day volatility channel with a breakout signal whenever price closes above the upper band on 1.5x average volume, apply it live, and draft an automation brief I can link to that signal under the indicator's Signals settings.
```

**5. Launch a weekday morning market & filing brief**

```text
Create a weekday 8:00 AM automation that scans overnight moves across my Watchlist, checks for new filings or earnings releases on my top holdings, flags anything that contradicts my Lens pages, and posts a concise morning brief with clickable links to every source.
```

---

## Download v0.3.4

| Platform                        | Channel                                                                                                                      | Notes                                                          |
| :------------------------------ | :--------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------- |
| **macOS 13.4+ (Apple Silicon)** | [Loupist-macOS-arm64.dmg](https://github.com/loupistai/loupist/releases/download/v0.3.4/Loupist-macOS-arm64.dmg)             | Signed & notarized by Apple · Apple Silicon only               |
| **Windows x64**                 | [Microsoft Store (`9PNDL3CWJSB4`)](https://apps.microsoft.com/detail/9PNDL3CWJSB4)                                           | Recommended on Windows · Managed Store updates                 |
| **Windows x64 (Standalone)**    | [Loupist-Windows-x64-setup.exe](https://github.com/loupistai/loupist/releases/download/v0.3.4/Loupist-Windows-x64-setup.exe) | Per-user NSIS installer · **Unsigned** — verify checksum first |

- **Verify standalone downloads**: Compare your file's SHA-256 hash against [SHA256SUMS](https://github.com/loupistai/loupist/releases/download/v0.3.4/SHA256SUMS) on the [v0.3.4 Release page](https://github.com/loupistai/loupist/releases/tag/v0.3.4) (see the [install & verification guide](https://loupist.com/docs/install)).
- **Check for updates** in Help or Settings → General. Starting with v0.3.2, direct installs on Mac and Windows check GitHub at launch and every 4 hours. Choose **Later** to snooze that release for 24 hours. Turn off periodic checks in General at any time. Choose **View release** to download an update yourself. Loupist never runs the unsigned Windows installer. Microsoft Store manages updates for its own installs.

### Updating from an earlier v0.3.x release

If you installed Loupist directly, download and install v0.3.4 manually. In v0.3.2 and later, choose **Help → Check for updates → View release**. In v0.3.0 and v0.3.1, use the download links above.

Save your work, stop running scripts, and quit Loupist. On macOS, drag the new app into Applications and choose **Replace**. On Windows, run the standalone installer under the same user account or, if you installed from Microsoft Store, update there when available. Keep your existing profile in place.

Loupist saves a recovery copy before upgrading your profile offline, then restarts. **Use v0.3.4 or later to open the upgraded profile.**

### Coming from v0.2.x

If you are upgrading directly from v0.2.x, Loupist starts with a fresh `loupist-desktop` profile. Your legacy databases, settings, and credentials in `~/.loupist` stay untouched — there is no automatic import. To browse existing Markdown research inside v0.3.4, open your notes folder as a local workspace via **Add project → Browse folder…**.

## Privacy

Loupist is local-first. Your workspaces, World graph, Lens wiki, scripts, and API credentials stay on your computer. No Loupist account or hosted server is required, and telemetry and mobile pairing are disabled. External AI providers, remote hosts, MCP servers, and data feeds you connect receive only what you share with them. See [Privacy and security](https://loupist.com/docs/privacy-security).

## Disclaimer

Loupist is open-source research software. It does not provide investment advice, portfolio management, or automated trade execution. Always verify market data, exact-decimal checks, custom scripts, and AI-generated output against primary sources before making financial decisions.

## Development

Want to build from source or contribute? Start with the [Development guide](docs/development.md), read the [Security policy](.github/SECURITY.md), or explore the [Loupist documentation](https://loupist.com/docs).

---

Loupist is a fork of [Orca](https://github.com/stablyai/orca) by Lovecast Inc. The desktop source is [MIT licensed](LICENSE). See [NOTICE](NOTICE) and [third-party notices](THIRD_PARTY_NOTICES.md) for attribution, data sources, and separate terms.
