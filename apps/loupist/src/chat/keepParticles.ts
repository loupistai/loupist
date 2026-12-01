import type { Element, ElementContent, Root, Text } from "hast";

/**
 * What belongs to the link it follows: a Korean particle or ending ("8.4%였고") and
 * closing punctuation ("[price quote](#evidence-…).", "…)", "。"), in any order.
 */
const TRAILING = /^(?:\p{Script=Hangul}|\p{Pe}|\p{Pf}|[.,;:!?…、。，．：；！？])+/u;
/** An opening bracket or quote right before a link: it never ends a line apart from it. */
const LEADING = /(?:\p{Ps}|\p{Pi})+$/u;

const linkHref = (node: Element) => String(node.properties?.href ?? "");

const isEvidenceLink = (node: ElementContent): node is Element =>
  node.type === "element" && node.tagName === "a" && linkHref(node).startsWith("#evidence-");

/** A lens: link is inline prose too: the period after it stays on its line. */
const keepsTrailingPunctuation = (node: ElementContent): node is Element => {
  if (node.type !== "element" || node.tagName !== "a") return false;
  const href = linkHref(node);
  return href.startsWith("#evidence-") || href.startsWith("lens:");
};

/** A numbered citation ("[3]"), as opposed to a number chip whose text is the figure. */
const isCitation = (node: Element) =>
  node.children.length === 1 && node.children[0]!.type === "text" && /^\d{1,3}$/u.test(node.children[0]!.value);

const text = (value: string): Text => ({ type: "text", value });

const MAX_CITATION_RUN = 3;
const MAX_LEAD_GRAPHEMES = 2;

const graphemeSegmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

function elementPlainText(node: ElementContent): string {
  if (node.type === "text") return node.value;
  if (node.type === "element") return node.children.map(elementPlainText).join("");
  return "";
}

function graphemeLength(value: string): number {
  return graphemeSegmenter ? [...graphemeSegmenter.segment(value)].length : [...value].length;
}

function splitTrailingGraphemes(word: string, maxGraphemes: number): { head: string; tail: string } {
  const segments = graphemeSegmenter
    ? [...graphemeSegmenter.segment(word)].map((part) => part.segment)
    : [...word];
  if (segments.length <= maxGraphemes) return { head: "", tail: word };
  const cut = segments.length - maxGraphemes;
  return { head: segments.slice(0, cut).join(""), tail: segments.slice(cut).join("") };
}

/**
 * Move up to 2 trailing graphemes of the preceding word (plus punctuation/spacing)
 * into a short citation cluster's non-breaking span. Leave long links or inline-code
 * spans outside the nowrap cluster so multiword interactive/code runs wrap normally
 * while preserving a single focus target per link.
 */
function takeCitationLead(nodes: ElementContent[], end: number): ElementContent[] {
  const lead: ElementContent[] = [];
  while (end > 0) {
    const node = nodes[end - 1]!;
    if (node.type === "text") {
      const match = node.value.match(/(\S+)(\s*)$|(\s+)$/u);
      if (!match) break;
      if (match[3]) {
        const spaces = match[3];
        node.value = node.value.slice(0, -spaces.length);
        if (!node.value) nodes.splice(--end, 1);
        lead.unshift(text(spaces));
        continue;
      }
      const word = match[1]!;
      const trailingSpace = match[2] ?? "";
      const { head, tail } = splitTrailingGraphemes(word, MAX_LEAD_GRAPHEMES);
      const taken = `${tail}${trailingSpace}`;
      const prefix = node.value.slice(0, node.value.length - word.length - trailingSpace.length) + head;
      node.value = prefix;
      if (!node.value) nodes.splice(--end, 1);
      lead.unshift(text(taken));
      if (/[^\s\p{P}]/u.test(tail)) break;
    } else if (node.type === "element" && ["strong", "em", "del"].includes(node.tagName)) {
      const tail = takeCitationLead(node.children, node.children.length);
      if (!tail.length) break;
      lead.unshift({ ...node, children: tail });
      if (!node.children.length) nodes.splice(--end, 1);
      break;
    } else {
      // Only include a compact, single-token interactive/code node within the 2-grapheme lead bound
      // (or a compact single-token numeric chip <= 8 graphemes). Long multiword links and inline code
      // stay outside the nowrap cluster so narrow chat/reader columns never overflow.
      if (node.type === "element") {
        const isNumberChip = node.tagName === "span"
          && node.properties.className?.toString() === "number-keep"
          && node.children.some((part) => isEvidenceLink(part) && !isCitation(part));
        const isInlineInteractive = node.tagName === "a" || node.tagName === "code";
        if (isNumberChip || isInlineInteractive) {
          const content = elementPlainText(node).trim();
          const maxLen = isNumberChip ? 8 : MAX_LEAD_GRAPHEMES;
          if (content && !/\s/u.test(content) && graphemeLength(content) <= maxLen) {
            lead.unshift(node);
            nodes.splice(end - 1, 1);
          }
        }
      }
      break;
    }
  }
  return lead;
}

const isCodeContainer = (node: Element) => node.tagName === "code" || node.tagName === "pre";

function wrapOneEvidenceLink(children: ElementContent[], index: number): { group: Element; start: number } {
  const child = children[index] as Element;
  const previous = children[index - 1];
  const next = children[index + 1];
  const opening = previous?.type === "text" ? previous.value.match(LEADING)?.[0] : undefined;
  const closing = next?.type === "text" ? next.value.match(TRAILING)?.[0] : undefined;
  // Every evidence link has its group, so the period that streams in after it joins the group
  // and the chip keeps its place in the tree: it is never mounted again, open card and all.
  const group: Element = {
    type: "element",
    tagName: "span",
    properties: { className: ["number-keep"] },
    children: [...(opening ? [text(opening)] : []), child, ...(closing ? [text(closing)] : [])],
  };
  let start = index;
  let count = 1;
  const after: Text[] = [];
  if (closing && next?.type === "text") {
    count += 1;
    const rest = next.value.slice(closing.length);
    if (rest) after.push(text(rest));
  }
  if (opening && previous?.type === "text") {
    previous.value = previous.value.slice(0, -opening.length);
    if (!previous.value) { start -= 1; count += 1; }
  }
  children.splice(start, count, group, ...after);
  return { group, start };
}

function keep(parent: Root | Element) {
  const children = parent.children as ElementContent[];
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]!;
    if (child.type !== "element") continue;
    if (isCodeContainer(child)) continue;
    if (!keepsTrailingPunctuation(child)) {
      keep(child);
      continue;
    }
    const citationFirst = isCitation(child);
    const { group, start: initialStart } = wrapOneEvidenceLink(children, index);
    let start = initialStart;
    if (citationFirst) {
      // Collect up to MAX_CITATION_RUN adjacent numbered citations separated only by whitespace.
      // Additional citations past the run cap stay outside so overwide clusters break cleanly.
      const runItems: ElementContent[] = [group];
      let citationCount = 1;
      let cursor = start + 1;
      while (citationCount < MAX_CITATION_RUN && cursor < children.length) {
        const maybeSpace = children[cursor];
        const nextIdx = maybeSpace?.type === "text" && /^[ \t]+$/u.test(maybeSpace.value) ? cursor + 1 : cursor;
        const candidate = children[nextIdx];
        if (!candidate || !keepsTrailingPunctuation(candidate) || !isCitation(candidate)) break;
        const wrapped = wrapOneEvidenceLink(children, nextIdx);
        const spaceGap = nextIdx > cursor ? children[cursor]! : null;
        if (spaceGap) runItems.push(spaceGap);
        runItems.push(wrapped.group);
        const removeCount = (spaceGap ? 1 : 0) + 1;
        children.splice(cursor, removeCount);
        citationCount += 1;
      }
      const lead = takeCitationLead(children, start);
      start = children.indexOf(group);
      const onlyWhitespaceLead = lead.length > 0 && lead.every(part => part.type === "text" && !part.value.trim());
      if (onlyWhitespaceLead) {
        children.splice(start, 0, ...lead);
        start += lead.length;
        if (runItems.length > 1) {
          children[start] = { type: "element", tagName: "span", properties: { className: ["citation-keep"] }, children: runItems };
        }
      } else if (lead.length || runItems.length > 1) {
        children[start] = { type: "element", tagName: "span", properties: { className: ["citation-keep"] }, children: [...lead, ...runItems] };
      }
    }
    index = start;
  }
}

/**
 * A rehype step for answers: what follows a number or citation stays on its line.
 * A number chip or citation is an inline button, so the browser may otherwise break
 * the line between "8.4%" and "였고", or leave the sentence's period alone at the start
 * of the next line. A numbered citation also keeps the word before it, and an opening
 * bracket stays with the link it opens.
 */
export function keepNumberParticles() {
  return (tree: Root) => keep(tree);
}
