import { diffArrays } from "diff";

type Edit = { start: number; end: number; text: string; side: "mine" | "latest" };
export type Passage = string | { original: string; mine: string; latest: string };

// Diff lossless tokens so that whitespace, Markdown punctuation and Korean words survive.
const tokens = (text: string) => text.match(/[\p{L}\p{M}]+|\p{N}+|[^\S\n]+|./gsu) ?? [];

function edits(original: string[], next: string, side: Edit["side"]) {
  let offset = 0;
  let pending: Edit | undefined;
  const result: Edit[] = [];
  const diff = diffArrays(original, tokens(next), { timeout: 100 });
  if (!diff) return null;
  for (const part of diff) {
    const text = part.value.join("");
    if (part.added || part.removed) {
      if (!pending) {
        pending = { start: offset, end: offset, text: "", side };
        result.push(pending);
      }
      if (part.added) pending.text += text;
      else { offset += text.length; pending.end = offset; }
    } else { offset += text.length; pending = undefined; }
  }
  return result;
}

/** Group only intersecting replacements or insertions at the same offset in the original. */
export function mergeSectionText(original: string, mine: string, latest: string): Passage[] | null {
  if (mine === original || mine === latest) return [latest];
  if (latest === original) return [mine];
  const base = tokens(original);
  const ours = edits(base, mine, "mine");
  const theirs = edits(base, latest, "latest");
  if (!ours || !theirs) return null;
  const changes = [...ours, ...theirs].sort((a, b) => a.start - b.start || a.end - b.end);
  const result: Passage[] = [];
  let offset = 0;
  for (let i = 0; i < changes.length;) {
    const first = changes[i++]!;
    const group = [first];
    const start = first.start;
    let end = first.end;
    while (i < changes.length) {
      const next = changes[i]!;
      if (!(next.start < end || (start === end && next.start === start && next.end === end))) break;
      group.push(next);
      end = Math.max(end, next.end);
      i++;
    }
    const version = (side: Edit["side"]) => {
      let text = "";
      let pos = start;
      for (const edit of group) {
        if (edit.side !== side) continue;
        text += original.slice(pos, edit.start) + edit.text;
        pos = edit.end;
      }
      return text + original.slice(pos, end);
    };
    const a = version("mine");
    const b = version("latest");
    const before = original.slice(start, end);
    result.push(original.slice(offset, start), a === before ? b : b === before || a === b ? a : { original: before, mine: a, latest: b });
    offset = end;
  }
  return [...result, original.slice(offset)];
}
