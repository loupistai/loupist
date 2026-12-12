# UX review rubric

Use this list on a rendered screen before handoff. A source reading is not a review. Capture the renderer without raising the OS window.

## Layout

- Rows, labels, and actions share one left edge and one right edge inside the section.
- A control sits on the text baseline of its label. A toolbar does not wrap a single action onto its own line at 700px.
- Nothing overlaps the window controls, the sidebar, or the composer.
- One primary action is visible. The rest are quiet.

## Spacing and tokens

- Gaps and padding are the standard scale (`gap-2`, `gap-3`, `p-4`, `px-3`, `py-2`), not an arbitrary pixel value.
- Surfaces use `bg-background`, `bg-card`, `bg-muted`, and `hover:bg-accent`. Text uses `text-foreground` and `text-muted-foreground`.
- The brand action uses `bg-primary`. Status stays `--gg-color-positive`, `--gg-color-negative`, or `--gg-color-warning`. A rising price uses `--gg-color-price-up` or `--gg-color-price-down`.
- Radius comes from the Tailwind scale backed by `--gg-radius-*`. A new screen does not add a stylesheet, and a ceilinged legacy sheet does not grow.

## Themes and the narrow window

- Light and dark both keep body text and controls readable against their surface. A border remains visible in both.
- The same screen works at 700×560. A long localized label wraps inside its control. A fixed tab is not clipped.
- Check a long catalog, not only English.

## Keyboard and Escape

- Every control is reachable in tab order and shows the primitive focus ring. There is no second outline.
- Escape closes the topmost dialog, sheet, or menu and returns focus to the control that opened it.
- A resize handle and a switch expose their name and value to assistive technology.

## Content security and invariants

- No runtime `<style>` element. WebView2 stays `style-src-elem 'self'`.
- No left vertical accent bar and no fingernail stripe.
- Needs you appears in one place.
- The AI disclaimer appears only under the chat composer.
