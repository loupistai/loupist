import type { ComposerInlineReference } from "../contracts/workspace";
export type { ComposerInlineReference } from "../contracts/workspace";

export function validInlineReferences(prompt: string, references: readonly ComposerInlineReference[]) {
  let end = 0;
  return [...references].sort((a, b) => a.start - b.start).filter(reference => {
    const valid = reference.start >= end && reference.end > reference.start && reference.end <= prompt.length
      && prompt.slice(reference.start, reference.end) === reference.text;
    if (valid) end = reference.end;
    return valid;
  });
}

/** Rebase one ordinary textarea edit; editing inside a reference detaches its structured context. */
export function rebaseInlineReferences(previous: string, next: string, references: readonly ComposerInlineReference[]) {
  if (previous === next) return [...references];
  let start = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start]) start++;
  let oldEnd = previous.length, newEnd = next.length;
  while (oldEnd > start && newEnd > start && previous[oldEnd - 1] === next[newEnd - 1]) { oldEnd--; newEnd--; }
  const delta = newEnd - oldEnd;
  return references.flatMap(reference => {
    if (reference.end <= start) return [reference];
    if (reference.start >= oldEnd) return [{ ...reference, start: reference.start + delta, end: reference.end + delta }];
    return [];
  });
}

export type TextSpan = { start: number; end: number };

/**
 * Remove disjoint text spans from right to left while rebasing inline references
 * on each individual deletion, so references between removed spans keep their identity.
 */
export function removeTextSpans(
  prompt: string,
  spans: readonly TextSpan[],
  references: readonly ComposerInlineReference[],
  { collapseSpace = false }: { collapseSpace?: boolean } = {},
): { prompt: string; references: ComposerInlineReference[]; deletions: TextSpan[] } {
  const ordered = spans
    .filter((span) => span.start >= 0 && span.end > span.start && span.end <= prompt.length)
    .slice()
    .sort((a, b) => b.start - a.start);
  let next = prompt;
  let rebased = [...references];
  const deletions: TextSpan[] = [];
  const overlapsReference = (start: number, end: number) =>
    rebased.some((reference) => start < reference.end && end > reference.start);

  for (const span of ordered) {
    if (span.end > next.length || overlapsReference(span.start, span.end)) continue;
    let deleteStart = span.start;
    let deleteEnd = span.end;
    if (collapseSpace) {
      const prevChar = deleteStart > 0 ? next[deleteStart - 1] : "";
      const nextChar = deleteEnd < next.length ? next[deleteEnd] : "";
      const prevSpace = (prevChar === " " || prevChar === "\t") && !overlapsReference(deleteStart - 1, deleteStart);
      const nextSpace = (nextChar === " " || nextChar === "\t") && !overlapsReference(deleteEnd, deleteEnd + 1);
      if (nextSpace) deleteEnd += 1;
      else if (prevSpace) deleteStart -= 1;
    }
    const removed = next.slice(0, deleteStart) + next.slice(deleteEnd);
    rebased = rebaseInlineReferences(next, removed, rebased);
    deletions.push({ start: deleteStart, end: deleteEnd });
    next = removed;
  }

  return { prompt: next, references: rebased, deletions };
}

/** Only an exact, still-owned editor range can substitute serialization text. */
export function serializeInlineReferences(
  prompt: string,
  references: readonly ComposerInlineReference[],
  textFor: (key: string, reference?: ComposerInlineReference) => string | undefined,
) {
  let result = "", cursor = 0;
  for (const reference of validInlineReferences(prompt, references)) {
    result += prompt.slice(cursor, reference.start) + (textFor(reference.key, reference) ?? reference.text);
    cursor = reference.end;
  }
  return result + prompt.slice(cursor);
}
