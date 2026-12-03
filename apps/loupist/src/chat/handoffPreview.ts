// Matches the Rust briefing summary used for completed hand-offs.
const HOST_PREVIEW_LIMIT = 280;
const TRAILING_ELLIPSIS = /(\.{3}|…)\s*$/u;
const CLOSING_PUNCT = /^[”’"'」』)］】]+/u;
const LATIN_ABBREVIATION = /(?:^|[\s([{"'“‘])(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|Inc|Corp|Ltd|Co|No|U\.S|U\.K|[A-Z])\.$/iu;
const DANGLING_TAIL_PUNCT = /[,;:\-–—·/(\[{'"“‘「『\s]+$/u;
const TERMINAL_SENTENCE_PUNCT = /[.!?。！？][”’"'」』)］】]*$/u;

function findLastSentenceBoundary(body: string): number {
  let lastEnd = -1;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    const isCjkEnd = ch === "。" || ch === "！" || ch === "？";
    const isAsciiEnd = ch === "." || ch === "!" || ch === "?";
    if (!isCjkEnd && !isAsciiEnd) continue;

    // Advance past any immediately attached closing quotes or brackets.
    const rest = body.slice(i + 1);
    const closingMatch = rest.match(CLOSING_PUNCT);
    const end = i + 1 + (closingMatch ? closingMatch[0].length : 0);

    if (isAsciiEnd) {
      // Must be followed by whitespace or end-of-string (rules out decimals like 3.14 and URLs).
      if (end < body.length && !/\s/u.test(body[end]!)) continue;
      if (ch === ".") {
        const prefix = body.slice(0, i + 1);
        if (LATIN_ABBREVIATION.test(prefix)) continue;
      }
    }
    lastEnd = end;
  }
  return lastEnd;
}

export function cleanHandoffPreview(raw: string): string {
  const text = raw.trim();
  const ellipsisMatch = text.match(TRAILING_ELLIPSIS);
  if (!ellipsisMatch || ellipsisMatch.index === undefined) return text;

  const beforeEllipsis = text.slice(0, ellipsisMatch.index);
  // The host already shortens at a whole word or grapheme and appends a Unicode ellipsis.
  if (ellipsisMatch[0] === "…" && [...text].length <= HOST_PREVIEW_LIMIT) {
    const body = beforeEllipsis.trimEnd();
    return body ? `${body}…` : "";
  }
  return cleanTruncatedPreview(beforeEllipsis, /\s$/u.test(beforeEllipsis));
}

function cleanTruncatedPreview(beforeEllipsis: string, endsOnWordBoundary: boolean): string {
  const body = beforeEllipsis.trimEnd();
  if (!body) return "";

  const sentenceEnd = findLastSentenceBoundary(body);
  if (sentenceEnd > 0) {
    const danglingAfterSentence = body.slice(sentenceEnd).trim();
    const shortDanglingFragment = danglingAfterSentence.length <= 24 && sentenceEnd >= 12;
    const substantialSentence = sentenceEnd >= 40 && sentenceEnd >= body.length * 0.35;
    if (shortDanglingFragment || substantialSentence) {
      return body.slice(0, sentenceEnd).trimEnd();
    }
  }

  // No suitable sentence boundary: trim cleanly at the last word (or compound separator)
  // boundary so we never keep a sliced trailing word regardless of where the boundary falls.
  let trimmed = body;
  if (!endsOnWordBoundary) {
    const lastSpace = body.search(/\s+\S*$/u);
    if (lastSpace > 0) {
      trimmed = body.slice(0, lastSpace);
    } else {
      const lastSeparator = body.search(/[,;·/—–-][^,;·/—–-]*$/u);
      if (lastSeparator > 0) {
        trimmed = body.slice(0, lastSeparator);
      }
    }
  }
  trimmed = trimmed.replace(DANGLING_TAIL_PUNCT, "").trimEnd();
  if (!trimmed) return `${body}…`;
  if (TERMINAL_SENTENCE_PUNCT.test(trimmed)) return trimmed;
  return `${trimmed}…`;
}

/**
 * Truncates arbitrary card preview prose to at most `maxChars` characters at a clean
 * sentence or word boundary, never leaving a trailing comma or sliced word before an ellipsis.
 */
export function cleanExcerpt(raw: string, maxChars: number): string {
  const normalized = raw.trim().replace(/\s+/gu, " ");
  if (!normalized) return "";
  const chars = [...normalized];
  if (chars.length <= maxChars) return normalized;
  const cut = Math.max(1, maxChars);
  const sliced = chars.slice(0, cut).join("");
  const endsOnWordBoundary = sliced.endsWith(" ") || chars[cut] === " ";
  return cleanTruncatedPreview(sliced, endsOnWordBoundary);
}
