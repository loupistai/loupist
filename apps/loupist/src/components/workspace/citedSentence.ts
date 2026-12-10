/** How long the sentence stays marked after "Show in answer". */
export const CITED_MARK_MS = 2400;
export const CITATION_SELECTOR = ":is(.loupist-citation,.number-chip)[data-evidence-id]";
const HIGHLIGHT = "cited-sentence";

type HighlightRegistry = { set: (name: string, value: unknown) => void; delete: (name: string) => void };
const registry = () => (globalThis.CSS as unknown as { highlights?: HighlightRegistry } | undefined)?.highlights;
const HighlightClass = () => (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;

/** The citation of this source that is in the conversation on screen, if any. */
export function citationInAnswer(evidenceId: string, root: ParentNode = document): HTMLElement | null {
  for (const chip of root.querySelectorAll<HTMLElement>(CITATION_SELECTOR)) {
    if (chip.dataset.evidenceId === evidenceId && (!chip.closest("#workspace-panel") || chip.closest(".artifact-markdown"))) return chip;
  }
  return null;
}

/**
 * The start and end, in the block's text, of the sentence that a citation at
 * `[chipStart, chipEnd)` belongs to. A citation written after the full stop
 * ("… grew 12%. [1]") belongs to the sentence before it.
 */
export function citedSentenceSpan(text: string, chipStart: number, chipEnd: number, locale?: string): { start: number; end: number } {
  const whole = { start: 0, end: text.length };
  if (typeof Intl.Segmenter !== "function") return whole;
  const segments = [...new Intl.Segmenter(locale, { granularity: "sentence" }).segment(text)];
  const at = segments.findIndex((item) => chipStart >= item.index && chipStart < item.index + item.segment.length);
  if (at < 0) return whole;
  const own = segments[at]!;
  const before = text.slice(own.index, chipStart);
  const use = !before.trim() && at > 0 ? segments[at - 1]! : own;
  return { start: use.index, end: Math.max(chipEnd, use === own ? own.index + own.segment.length : chipEnd) };
}

const BLOCKS = "p, li, td, th, blockquote, h1, h2, h3, h4, h5, h6";

/** A DOM range over `[start, end)` of the block's text. */
function textRange(block: HTMLElement, start: number, end: number): Range | null {
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0;
  let open = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (!open && start <= offset + length) { range.setStart(node, Math.max(0, start - offset)); open = true; }
    if (open && end <= offset + length) { range.setEnd(node, Math.max(0, end - offset)); return range; }
    offset += length;
  }
  return null;
}

let clearMark: (() => void) | undefined;

/**
 * Scrolls the conversation to the citation, moves focus to it and marks the
 * sentence that cites the source. The answer's markup is left as it is: the mark
 * is a CSS highlight over a range, or an attribute on the citation where the
 * highlight API is missing. Returns false when no citation is on screen.
 */
export function showCitedSentence(evidenceId: string, locale?: string, target?: HTMLElement): boolean {
  const chip = target ?? citationInAnswer(evidenceId);
  if (!chip) return false;
  clearMark?.();
  chip.scrollIntoView?.({ block: "center" });
  chip.focus({ preventScroll: true });
  const block = chip.closest<HTMLElement>(BLOCKS);
  const highlights = registry();
  const Highlight = HighlightClass();
  let range: Range | null = null;
  if (block && highlights && Highlight) {
    const lead = document.createRange();
    lead.selectNodeContents(block);
    lead.setEndBefore(chip);
    const chipStart = lead.toString().length;
    const span = citedSentenceSpan(block.textContent ?? "", chipStart, chipStart + (chip.textContent?.length ?? 0), locale);
    range = textRange(block, span.start, span.end);
  }
  if (range && highlights && Highlight) highlights.set(HIGHLIGHT, new Highlight(range));
  chip.setAttribute("data-cited-return", range ? "sentence" : "citation");
  const timer = window.setTimeout(() => clearMark?.(), CITED_MARK_MS);
  clearMark = () => {
    window.clearTimeout(timer);
    highlights?.delete(HIGHLIGHT);
    chip.removeAttribute("data-cited-return");
    clearMark = undefined;
  };
  return true;
}
