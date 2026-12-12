# Positioning and voice

This page owns audience, product language and copy standards. Implemented behavior
belongs to [Architecture](architecture.md) and [Knowledge and Memory](knowledge-model.md).

## Product promise

**Watch. Remember. Explain.** A Loupist watches what you follow, remembers how you
think, and explains what changed, with the evidence attached.

A loupe is the small lens an appraiser holds to examine something closely; a Loupist
is the one who examines. The name is the agent noun ("a Loupist", "my semiconductor
Loupist"). It claims care, not authority: an examiner, not an adviser.

Loupist is for individual investors investigating companies, industries and
markets. It combines provider-backed Chat, read-only data connections, local
calculation and retained Memory. Each Loupist is a local folder with multiple research sessions.
Source retains material, World connects claims, Lens holds principles and editable research pages,
and the Journal holds the user's own judgments.

[Loupist creation and import](runtime/storage-authority.md#where-data-lives) keep research in local
folders. AI accounts are separate from the saved local data. The desktop does not require a Loupist
account or provide cloud/mobile synchronization. Local schedules depend on the
app process; they are not an always-on cloud service.

## Voice

Lead with the user's question, result or next action. Use concrete words and show
failures with a recovery action. Distinguish retained evidence, processing status,
a proposed change and a committed save. Do not call a retrieval hit, record count
or saved method proof of better analysis; evaluation must test subsequent work.
Keep incidental product explanations in the relevant guide. Show the actual hold when an allowance stops work. Explain where data goes and
confirm purchases, permissions and permanent changes at the relevant action.

Each locale uses its formal register. The rules are in
[Interface localization](../apps/loupist/src/i18n/README.md#interface-localization).
Call the agent "your Loupist" or its name, a research companion in the active locale.
Bot is a place. The sidebar shows Bot, Following, World, Lens, and Schedule.
World and Lens open as full pages from the sidebar. In a conversation, Activity
opens the activity sheet and the split buttons open Chat materials. World contains
the [Library](ui/map-lens.md#world-and-library), with Sources, Journal, and Notes tabs.
Lens holds principles, perspectives, methods, topics and ideas. Use the localized
World name in interface copy. Keep the existing identifiers in code and storage.
Do not expose storage IDs, hashes, worker names, raw envelopes
or byte offsets as product concepts. Put source limitations, model usage, commands,
file access and actionable diagnostics in the appropriate details.

## First-run terms

Onboarding, World and Briefings explain the product words in place. New copy
uses the same meanings.

| Term | What the interface says |
| --- | --- |
| Loupist | A research companion for one topic. It remembers what you read together and learns how you like to research. |
| Bot; research session | The standing conversation; a separate conversation for one question. |
| Following | What you follow with this Loupist; each Loupist keeps its own list. Following is not a holding or a trade; the app keeps no record of what you own. |
| World | Connections from Sources; background reading is World building. |
| Library; Source | Saved material and its retained evidence. |
| Lens | Your principles and research pages, with evidence and history. A perspective is a starting view. |
| Principle | A criterion taught by the user; it outranks methods. |
| Method | A check the Loupist learned, or one saved from Chat. |
| Journal | The user's own judgment. Research notes are the Loupist's saved analysis. |
| Schedule; briefing | Timed work; a briefing reports what changed for followed assets and can share a reasoned view. |
| Memory; Private chat | Everything it keeps; Private chat skips Memory use and saves, but still saves the chat and sends it to the AI provider. |
| AI account; Data connection | Model sign-in or key; a source of data. |
| this Mac | The user's machine, wherever copy says what stays local; never "this device" or "this computer". |

The welcome screen also says the app reads sources, builds a map of what the
user follows, and leaves the choice with the user.

Loupist is an AI research companion that can share its view; it is not a licensed adviser
and never trades. Journal entries
record the user's judgment, not an assistant recommendation. Avoid promises of
returns or improved prediction. Learning means retained evidence/methods, not
model-weight training. [Investment judgment](agent/prompt.md#investment-judgment)
owns the detailed model behavior boundary.

## Visual language

Use cool neutral reading surfaces, clear source access and one iris-violet accent
(`#5b45e0` light, `#6a55f2` dark) on primary actions, focus, links and identity. Reserve
price-direction colors for data. Avoid decorative AI brains,
circuits and opaque intelligence scores. Preserve keyboard focus, long-form reading,
light/dark themes and the minimum desktop size. The
[design rubric](dev/ui-qa.md#design-rubric) owns measurable review standards.

### Application icon

The app icon uses the same round face and loupe as the in-app avatar, on a
rounded paper tile. The generator reads the drawing from
[`LOUPIST_FACE`](../apps/loupist/src/lib/loupistAvatar.ts) and the light and dark
palettes from [the theme tokens](../apps/loupist/src/styles/tokens.css). The 16,
24 and 32 px renditions use a larger face inside the tile so the eyes and lens
remain visible. The browser favicon uses the 32 px rendition.

With Pillow installed, run both commands to regenerate and verify the light and
dark artwork, favicon, Tauri bundle icons and embedded provider sign-in icon.

```sh
python3 apps/loupist/assets/icon-source/make_loupist_icon.py
python3 -m unittest discover -s apps/loupist/assets/icon-source
```

On macOS, development and E2E bundles copy the same ICNS as the release bundle.
The menu bar uses Tauri's default window icon. The disk image contains the app
with its bundled icon.
