# Third-party notices

Loupist incorporates [Orca](https://github.com/stablyai/orca), copyright © 2026 Lovecast Inc., under the [MIT license](LICENSE). The [Loupist notice](resources/licenses/loupist/NOTICE.md) covers attribution, earlier AGPL releases, branding and external data. Keep the applicable licenses and notices with redistributed components.

## Desktop components

| Component                                           | License and notices                                                                                                                                                                                              |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Electron and Chromium                               | Electron uses MIT. See the Electron license and `LICENSES.chromium.html` in the distribution.                                                                                                                    |
| KLineCharts (`klinecharts`)                         | [Apache-2.0](resources/licenses/klinecharts/LICENSE) and [NOTICE](resources/licenses/klinecharts/NOTICE), including [TradingView Lightweight Charts](resources/licenses/klinecharts/LICENSE-lightweight-charts). |
| `heic-to`                                           | LGPL-3.0-or-later. See the [library sources, replacement instructions and notices](resources/licenses/heic-to/README.md) for libheif and libde265.                                                               |
| ripgrep                                             | MIT or Unlicense. See [ripgrep and dependency licenses](resources/licenses/ripgrep).                                                                                                                             |
| Monaco Editor                                       | [MIT](resources/licenses/monaco-editor/LICENSE) and [third-party notices](resources/licenses/monaco-editor/ThirdPartyNotices.txt).                                                                               |
| PDF.js (`pdfjs-dist`), `agent-browser`, `serve-sim` | [Apache-2.0](resources/licenses/Apache-2.0.txt).                                                                                                                                                                 |
| `smol-toml`                                         | [BSD-3-Clause](resources/licenses/smol-toml/LICENSE).                                                                                                                                                            |
| `node-pty`, `ssh2`, `transcribe-cpp`, KaTeX         | MIT. See the license files in their respective packages.                                                                                                                                                         |
| Dictionaries, emoji and UI assets                   | [SCOWL](resources/licenses/scowl), [Emojibase](resources/licenses/emojibase-data), [GitLab emoji names](resources/licenses/gitlab-emoji-names) and [shadcn](resources/licenses/shadcn) retain their own notices. |

**Anthropic Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`) is non-MIT third-party software. Its package directs users to its README and [Anthropic's commercial terms](https://www.anthropic.com/legal/commercial-terms). Confirm redistribution rights before publishing installers.

## Native Knowledge store

The [Knowledge store](crates/loupist-knowledge) and the [Node add-on](native/loupist-knowledge-node) use MIT. The [locked dependencies](native/loupist-knowledge-node/Cargo.lock) include [rusqlite](resources/licenses/rusqlite/LICENSE) (MIT), bundled SQLite (public domain), and serde, serde_json, sha2 and thiserror (MIT or Apache-2.0). Each crate retains its own terms.

## Asset catalog

Runtime asset lookup queries [OpenFIGI (Bloomberg) v3 mapping](https://api.openfigi.com/v3/mapping); no asset catalog seed is bundled. Review the [provider terms](https://www.openfigi.com/docs/terms-of-service) before public redistribution of cached metadata.
