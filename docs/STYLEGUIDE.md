# Style guide

New or updated interface work uses standard shadcn/ui in
`apps/loupist/src/components/ui/` and Tailwind v4 utilities. Existing legacy
`src/styles/*.css` files stay in the tree. The ratchet in
`apps/loupist/scripts/check-design-tokens.mjs` freezes every non-exempt
stylesheet at the line count recorded for untouched `main` (v0.2.4). A
ceilinged file may shrink or be deleted. Growing it, or adding a non-exempt
`.css` file, fails the check. The scan treats the extension case-insensitively and counts a final line even without a trailing newline.

## Stack

- **Primitives.** The components already in `src/components/ui/`, built with `radix-ui` and `lucide-react`. Import them from `@/components/ui/*`. Do not add a component library. This tree does not yet include checkbox, collapsible, scroll-area, separator, skeleton, or table.
- **Tailwind v4.** Utilities for new work. No new `.css` file.
- **Tokens.** `src/styles.css` is the Tailwind entry and still imports the legacy sheets. `src/styles/tokens.css` defines the custom properties. New work uses the utilities mapped in `src/styles.css`: `bg-background`, `text-foreground`, `bg-card`, `bg-popover`, `bg-primary`, `text-primary-foreground`, `bg-muted`, `text-muted-foreground`, `hover:bg-accent`, `border-border`, and `text-destructive`. `bg-muted` and `bg-accent` read `--shadcn-muted` and `--shadcn-accent`. `--muted` and `--accent` are not installed tokens, and `--muted` stays a forbidden legacy alias. There is no `--positive`, `--negative`, `--warning`, or single `--radius` custom property. Status and price colors remain `--gg-color-positive`, `--gg-color-negative`, `--gg-color-warning`, `--gg-color-price-up`, and `--gg-color-price-down`. A rising price is not a status color. Radius utilities come from the `--gg-radius-*` scale. Legacy sheets may keep `--gg-*` names. Do not add a raw color outside `tokens.css`.

## Space, type, and radius

Use `rounded-md`, `rounded-lg`, and `rounded-xl`. Spacing is the Tailwind scale: `gap-2`, `gap-3`, `p-4`, `px-3`, `py-2`. Type is `text-xs`, `text-sm`, `text-base`, and `text-lg`. Do not invent arbitrary sizes such as `px-[13px]` or `top-[17px]`.

Control heights come from `Button` (`default`, `sm`, `lg`). Fields use the shared field styles. A dense settings row is `gap-3` or `gap-4` inside `p-4`, not a custom pixel row.

## Which primitive

| Need | Use |
| --- | --- |
| Action | `Button`. `default` for the primary action, `outline` or `secondary` for the next, `ghost` for a toolbar, `destructive` for a destructive confirm, `link` for inline navigation |
| Short text | `Input`. Longer text uses `Textarea` |
| Boolean | `Switch` |
| One of several | `SegmentedControl` or `RadioGroup` when the choice is immediate. `Select` for a long list |
| Views with panels | `Tabs`, and only when each trigger has `TabsContent`. A filter is not a tab |
| Modal | `Dialog`. A side inspector is `Sheet` |
| Group | `Card` for a self-contained block |
| Disclosure | `Disclosure` |
| Empty | `EmptyState` with title, description, and action. It has no icon prop |
| Page title | `PageHeader` |
| Waiting | `Spinner` |

Icons sit in controls and inline status at 16px. Do not place decorative icons above headings, in empty states, in feature lists, or as tiles. The Loupist face and an asset monogram are the only identity marks.

## Migration

Keep a hook class and add utilities beside it. Do not add a stylesheet for a screen, and do not grow a ceilinged legacy file to restyle one. `src/styles.css` is the Tailwind entry. It has a line ceiling, as the other non-exempt sheets do.

Style the screen you own. A hook such as `settings-page` may still appear in a file another lane owns. Leave that file alone.

Strings come from the locale catalogs. A component does not embed a second language's sentence. A long translation wraps inside the control. Check 700×560 with a long catalog, not only with English.

## Focus and motion

Use the primitive's focus ring. Do not add a second outline or a left border that appears on selection. Entrance motion uses the existing animate utilities. Honor reduced motion. A spinner is `Spinner`, not a custom keyframe.

## Theme and window

Support light and dark. The theme root is `data-theme` on `<html>` and the `dark` class. Re-specify custom properties on each theme root, including `.theme-preview` and `.print-sheet`. Check both themes at the 700×560 window. Copy is localized. Do not hardcode one language's string in a component.

## WebView

The Windows WebView2 content-security policy keeps `style-src-elem 'self'`. Do not inject a runtime `<style>` element or set a style attribute to sneak in a stylesheet. A dynamic width or percent may use an inline `style` only when a utility cannot express the value. The same restriction is the bar for the macOS and Linux webviews.

## Invariants

- No left vertical accent bar and no fingernail stripe on a row, card, or nav item.
- One Needs you location.
- The AI disclaimer sits only under the chat composer.
- English and further locales, light and dark, and the 700×560 window all remain usable.
- A control that other code queries keeps its hook class (`settings-row`, `data-connect-row`, and the same kind of marker). Add utilities beside the hook. Do not rename a hook to restyle it.

## Review

Before handing a screen over, walk the [UX review rubric](styleguide/ux-review-rubric.md). It checks alignment, token spacing, both themes, the 700×560 window, keyboard and Escape, the content-security policy, and the invariants above.

## Stylesheets the ratchet freezes

Exempt from the line ceiling: `src/styles/tokens.css`, `charts.css`, `print.css`, `reply-motion.css`, and `src/styles/vendor/*`. The names `prose.css` and `map-canvas.css` are also exempt. This tree does not contain those two files. Every other `.css` file under `apps/loupist/src/`, including the legacy `src/styles/*.css` sheets, `src/styles.css`, and `src/components/ui/panel-resize-handle.css`, has a ceiling in `LEGACY_CSS_CEILINGS`.
