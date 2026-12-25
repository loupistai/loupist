# Loupist Product & Safety Invariants

Preserve these invariants across desktop, CLI, workers, bundled skills, and agent prompts.

## Global multi-language and connector-agnostic design

- Support all desktop UI locales without single-country or single-language bias. Preserve original scripts, tickers, leading zeros, and exchange MICs across storage, search, and imports.
- Leave financial methodology to the user. Keep generic investment advice and canned analysis recipes out of agent prompts.
- Keep World and Lens as the defaults under Knowledge while keeping Obsidian, brokers, exchanges, market feeds, and MCP servers optional and pluggable.
- Preserve support for every Orca agent provider.

## Credential isolation

- Store broker/exchange API keys, OAuth tokens, and MCP secrets in protected profile or bot-tool credential storage (`src/main/loupist/investment-apps/`, `src/main/bots/bot-tool-credentials-async.ts`).
- Never place credentials in chat transcripts, CLI arguments, logs, World or Lens records, or `My code` command lines.
- `My code` launches with a strict environment allowlist (`src/main/loupist/program-environment.ts`) so shell secrets are not inherited implicitly.

## `## My Notes` byte preservation and privacy

- User-owned sections (`## My Notes`, nested subheadings, and `<!-- loupist:user-owned -->` blocks) are stripped from agent/public reads by `omitUserSections` and restored byte-for-byte across edits by `restoreUserSections` in `src/shared/loupist/lens-sections.ts`.
- Any attempt to alter or overwrite user-owned text raises `user_owned_section_protected`.

## 0-LLM exact-decimal honesty and `as_of`

- Deterministic Lens checks and numeric comparisons run with zero LLM involvement using exact arbitrary-precision decimal arithmetic (`src/shared/loupist/decimal-check.ts`, `crates/loupist-knowledge/`).
- Reject floating-point approximations, exponents, and implicit unit or currency conversions.
- Preserve verbatim citations, `period`/`date`, and `as_of` recording cutoffs (`observation_as_of`, `figi_as_of`). Fence untrusted World data with `src/shared/loupist/world-disclosure.ts`. Never fabricate quotes, bars, dates, or figures.

## Knowledge ON/OFF

- Enforce per-workspace defaults and per-session overrides (`src/main/loupist/context/chat-knowledge-settings.ts`, `src/main/loupist/context/knowledge-access-policy.ts`).
- When Knowledge is OFF, do not read, query, mutate, or advertise World or Lens state, and never prune an explicit OFF override on a retained session.

## `My code` SHA-256 verification and `Auto-start`

- `My code` (`src/main/loupist/program-*.ts`, `src/main/loupist/desktop-program-approval.ts`, `src/renderer/src/components/investment/programs/`) manages user-reviewed local scripts, daemons, and adapters separately from `Bots` and `Schedules`.
- New registrations and execution edits start as stopped drafts. Name, shortcut, and label edits preserve active approval.
- Loupist checks a SHA-256 digest over the command, arguments, working directory, and local script bytes (`src/main/loupist/program-approval.ts`). Any modification revokes approval and marks **Changed · Review required**.
- **Auto-start on launch** (and optional background or login restoration) is opt-in, off by default, and revoked when turned off or invalidated.

## Connector-level order toggle and Orca MCP inheritance

- Live and paper order execution is gated solely by the connector's order toggle plus active grant and environment checks (`src/main/loupist/investment-apps/orders.ts`). Do not add an extra live-order confirmation popup on top of an enabled order connector.
- Reuse Orca's native MCP settings and workspace/bot inheritance for local owner project chats and private bots (`src/main/loupist/investment-apps/grants.ts`, `src/main/loupist/investment-apps/audience.ts`).
- External read-only connectors (`src/main/loupist/investment-apps/external.ts`) filter out write-capable and destructive tools.

## External and non-owner protection

- Enforce `investmentAudience` (`src/main/loupist/investment-apps/audience.ts`) and `src/main/loupist/context/knowledge-access-policy.ts`.
- Non-local sessions, external recipients, non-owner chat tabs, and non-private bots or groups cannot access private credentials, order routes, private assets, or owner-only Knowledge and Lens writes.

## Chart Script

- `Chart Script` (`src/shared/chart-script/`, `src/main/loupist/chart-script*.ts`, `src/renderer/src/components/investment/ChartScript*.tsx`) is Loupist's clean-room, sandboxed, deterministic indicator and signal language.
- Keep it bounded in operations and bar count, with no network access, external imports, host APIs, or order execution.
- Keep UI copy, documentation, comments, and diagnostics strictly free of third-party charting or scripting brand trademarks.
