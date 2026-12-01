export type ComposerMentionKind = "skill" | "connection";

export type ComposerPromptPart =
  | { type: "text"; value: string }
  | { type: "mention"; kind: ComposerMentionKind; value: string };

export type ProtectedTextRange = { start: number; end: number };
export type ExplicitSkillMentionSpan = { name: string; start: number; end: number };

const MENTION_PATTERN = /(^|\s)([@$][\p{L}\p{N}._:@/-]*)/gu;
const MAX_SKILL_NAMES = 64;
const MAX_SKILL_NAME_BYTES = 64;
// Match Rust `char::is_whitespace` (Unicode White_Space: includes U+0085 NEL, excludes U+FEFF BOM)
// and `char::is_alphanumeric` (Unicode Alphabetic | Number: includes combining marks like U+05B0).
const RUST_WHITESPACE = /^\p{White_Space}$/u;
const RUST_ALPHANUMERIC = /^[\p{Alphabetic}\p{N}]$/u;
const ASCII_ALPHANUMERIC = /^[A-Za-z0-9]$/;
const ASCII_UPPERCASE = /^[A-Z]$/;

type Fence = { marker: "`" | "~"; width: number };
type ActiveSpan =
  | { kind: "quote"; close: string }
  | { kind: "code"; width: number }
  | { kind: "brackets"; depth: number }
  | { kind: "destination"; depth: number }
  | { kind: "angle" };
type LineChar = { ch: string; start: number; end: number };

const isWhitespace = (ch: string) => RUST_WHITESPACE.test(ch);
const isAlphanumeric = (ch: string) => RUST_ALPHANUMERIC.test(ch);
const isAsciiAlphanumeric = (ch: string) => ASCII_ALPHANUMERIC.test(ch);

function skipLeadingWhitespace(line: string, start = 0): number {
  let cursor = start;
  while (cursor < line.length) {
    const ch = String.fromCodePoint(line.codePointAt(cursor)!);
    if (!isWhitespace(ch)) break;
    cursor += ch.length;
  }
  return cursor;
}

function isAllWhitespace(line: string, start: number): boolean {
  return skipLeadingWhitespace(line, start) === line.length;
}

/** Trim leading and trailing Rust `White_Space` (includes U+0085 NEL, excludes U+FEFF BOM). */
export function rustTrim(text: string): string {
  const start = skipLeadingWhitespace(text, 0);
  if (start === text.length) return "";
  let end = text.length;
  while (end > start) {
    const prev = text.charCodeAt(end - 1);
    const cpStart = prev >= 0xdc00 && prev <= 0xdfff && end - 2 >= start && text.charCodeAt(end - 2) >= 0xd800 && text.charCodeAt(end - 2) <= 0xdbff
      ? end - 2
      : end - 1;
    const ch = String.fromCodePoint(text.codePointAt(cpStart)!);
    if (!isWhitespace(ch)) break;
    end = cpStart;
  }
  return text.slice(start, end);
}

function repeatedChar(chars: readonly LineChar[], start: number, marker: string): number {
  let count = 0;
  while (start + count < chars.length && chars[start + count]!.ch === marker) count += 1;
  return count;
}

function fenceMarkerAt(line: string, start: number): Fence | null {
  const first = line[start];
  if (first !== "`" && first !== "~") return null;
  let width = 0;
  while (start + width < line.length && line[start + width] === first) width += 1;
  return width >= 3 ? { marker: first, width } : null;
}

function openingFenceMarker(line: string, start = 0): Fence | null {
  let cursor = start;
  while (cursor < line.length) {
    const marker = fenceMarkerAt(line, cursor);
    if (marker) return marker;
    const ch = line[cursor]!;
    let markerEnd = cursor;
    if (ch === "-" || ch === "+" || ch === "*") {
      markerEnd = cursor + 1;
    } else {
      let digits = cursor;
      while (digits < line.length && line[digits]! >= "0" && line[digits]! <= "9") digits += 1;
      const punct = line[digits];
      if (digits === cursor || (punct !== "." && punct !== ")")) return null;
      markerEnd = digits + 1;
    }
    if (markerEnd >= line.length) return null;
    const first = String.fromCodePoint(line.codePointAt(markerEnd)!);
    if (!isWhitespace(first)) return null;
    cursor = skipLeadingWhitespace(line, markerEnd + first.length);
  }
  return null;
}

function parseMentionAt(chars: readonly LineChar[], dollarIndex: number): { name: string; endIndex: number } | null {
  let cursor = dollarIndex + 1;
  if (
    cursor + 6 <= chars.length &&
    chars[cursor]!.ch === "s" &&
    chars[cursor + 1]!.ch === "k" &&
    chars[cursor + 2]!.ch === "i" &&
    chars[cursor + 3]!.ch === "l" &&
    chars[cursor + 4]!.ch === "l" &&
    chars[cursor + 5]!.ch === ":"
  ) {
    cursor += 6;
  }
  let endIndex = cursor;
  while (endIndex < chars.length && (isAsciiAlphanumeric(chars[endIndex]!.ch) || chars[endIndex]!.ch === "-")) {
    endIndex += 1;
  }
  const length = endIndex - cursor;
  if (
    length === 0 ||
    length > MAX_SKILL_NAME_BYTES ||
    !isAsciiAlphanumeric(chars[cursor]!.ch) ||
    !isAsciiAlphanumeric(chars[endIndex - 1]!.ch)
  ) {
    return null;
  }
  let name = "";
  for (let i = cursor; i < endIndex; i += 1) {
    const ch = chars[i]!.ch;
    if (ASCII_UPPERCASE.test(ch)) return null;
    name += ch;
  }
  const next = chars[endIndex];
  if (next) {
    if (isAlphanumeric(next.ch) || "_/\\$@".includes(next.ch)) return null;
    if (".:?#".includes(next.ch)) {
      const afterNext = chars[endIndex + 1];
      if (afterNext && !isWhitespace(afterNext.ch)) return null;
    }
  }
  return { name, endIndex };
}

export type ProtectedRangeContext = {
  openSpan: ActiveSpan | null;
  openFence: Fence | null;
  inSkippedLine: boolean;
};

type MentionScanResult = {
  spans: ExplicitSkillMentionSpan[];
  openSpan: ActiveSpan | null;
  openFence: Fence | null;
  linkTail: boolean;
  endsWithEscape: boolean;
  hasLineSkipper: boolean;
  contextByProtectedStart: Map<number, ProtectedRangeContext>;
};

function scanSkillMentions(
  prompt: string,
  protectedRanges: readonly ProtectedTextRange[] = [],
): MentionScanResult {
  const ranges = protectedRanges
    .filter((range) => range.end > range.start)
    .slice()
    .sort((a, b) => a.start - b.start);
  const overlapsProtected = (start: number, end: number) =>
    ranges.some((range) => start < range.end && end > range.start);
  const coveringProtected = (offset: number) =>
    ranges.find((range) => offset >= range.start && offset < range.end);

  const spans: ExplicitSkillMentionSpan[] = [];
  const contextByProtectedStart = new Map<number, ProtectedRangeContext>();
  const uniqueNames = new Set<string>();
  let fence: Fence | null = null;
  let span: ActiveSpan | null = null;
  let linkTail = false;
  let endsWithEscape = false;
  let hasLineSkipper = false;

  const recordSkippedLineRanges = (lineStart: number, nextLineStart: number, activeFence: Fence | null) => {
    for (const range of ranges) {
      if (range.start >= lineStart && range.start < nextLineStart && !contextByProtectedStart.has(range.start)) {
        contextByProtectedStart.set(range.start, { openSpan: span, openFence: activeFence, inSkippedLine: true });
      }
    }
  };

  let lineStart = 0;
  while (lineStart < prompt.length) {
    const newline = prompt.indexOf("\n", lineStart);
    const nextLineStart = newline === -1 ? prompt.length : newline + 1;
    const rawEnd = newline === -1 ? prompt.length : newline;
    const contentEnd = rawEnd > lineStart && prompt[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
    const line = prompt.slice(lineStart, contentEnd);
    const trimmedStart = skipLeadingWhitespace(line, 0);
    endsWithEscape = false;

    if (fence) {
      recordSkippedLineRanges(lineStart, nextLineStart, fence);
      const closing = fenceMarkerAt(line, trimmedStart);
      if (closing && closing.marker === fence.marker && closing.width >= fence.width && isAllWhitespace(line, trimmedStart + closing.width)) {
        fence = null;
      }
      lineStart = nextLineStart;
      continue;
    }
    if (line[trimmedStart] === ">" || line.startsWith("    ") || line.startsWith("\t")) {
      hasLineSkipper = true;
      recordSkippedLineRanges(lineStart, nextLineStart, null);
      lineStart = nextLineStart;
      continue;
    }
    const opening = openingFenceMarker(line, trimmedStart);
    if (opening) {
      hasLineSkipper = true;
      fence = opening;
      recordSkippedLineRanges(lineStart, nextLineStart, fence);
      lineStart = nextLineStart;
      continue;
    }

    const chars: LineChar[] = [];
    let pos = lineStart;
    for (const ch of line) {
      chars.push({ ch, start: pos, end: pos + ch.length });
      pos += ch.length;
    }

    let index = 0;
    while (index < chars.length) {
      const entry = chars[index]!;
      const protectedRange = coveringProtected(entry.start);
      if (protectedRange) {
        if (!contextByProtectedStart.has(protectedRange.start)) {
          contextByProtectedStart.set(protectedRange.start, { openSpan: span, openFence: null, inSkippedLine: false });
        }
        while (index < chars.length && chars[index]!.start < protectedRange.end) index += 1;
        continue;
      }

      const current = entry.ch;

      if (span?.kind === "code") {
        if (current === "`") {
          const count = repeatedChar(chars, index, "`");
          if (count === span.width) span = null;
          index += count;
        } else {
          index += 1;
        }
        continue;
      }
      if (current === "\\") {
        if (index + 1 >= chars.length) endsWithEscape = true;
        index += 2;
        continue;
      }
      if (span) {
        if (span.kind === "quote") {
          const isContraction =
            (span.close === "'" || span.close === "’") &&
            index > 0 &&
            isAlphanumeric(chars[index - 1]!.ch) &&
            index + 1 < chars.length &&
            isAlphanumeric(chars[index + 1]!.ch);
          if (current === span.close && !isContraction) span = null;
        } else if (span.kind === "brackets") {
          if (current === "[") span = { kind: "brackets", depth: span.depth + 1 };
          else if (current === "]") {
            if (span.depth === 1) {
              linkTail = true;
              span = null;
            } else {
              span = { kind: "brackets", depth: span.depth - 1 };
            }
          }
        } else if (span.kind === "destination") {
          if (current === "(") span = { kind: "destination", depth: span.depth + 1 };
          else if (current === ")") {
            span = span.depth === 1 ? null : { kind: "destination", depth: span.depth - 1 };
          }
        } else if (span.kind === "angle" && current === ">") {
          span = null;
        }
        index += 1;
        continue;
      }
      if (linkTail) {
        if (isWhitespace(current)) {
          index += 1;
          continue;
        }
        linkTail = false;
        if (current === "(") {
          span = { kind: "destination", depth: 1 };
          index += 1;
          continue;
        }
        if (current === ":") break;
      }

      if (current === "`") {
        const width = repeatedChar(chars, index, "`");
        span = { kind: "code", width };
        index += width;
        continue;
      }
      if (current === "[") {
        span = { kind: "brackets", depth: 1 };
      } else if (current === "<") {
        span = { kind: "angle" };
      } else if (current === '"') {
        span = { kind: "quote", close: '"' };
      } else if (current === "“") {
        span = { kind: "quote", close: "”" };
      } else if ((current === "'" || current === "‘") && (index === 0 || !isAlphanumeric(chars[index - 1]!.ch))) {
        span = { kind: "quote", close: current === "‘" ? "’" : "'" };
      } else if (current === "$" && (index === 0 || isWhitespace(chars[index - 1]!.ch))) {
        const parsed = parseMentionAt(chars, index);
        if (parsed) {
          const mentionStart = entry.start;
          const mentionEnd = chars[parsed.endIndex - 1]!.end;
          if (!overlapsProtected(mentionStart, mentionEnd) && (uniqueNames.has(parsed.name) || uniqueNames.size < MAX_SKILL_NAMES)) {
            uniqueNames.add(parsed.name);
            spans.push({ name: parsed.name, start: mentionStart, end: mentionEnd });
          }
          index = parsed.endIndex;
          continue;
        }
      }
      index += 1;
    }

    lineStart = nextLineStart;
  }

  return { spans, openSpan: span, openFence: fence, linkTail, endsWithEscape, hasLineSkipper, contextByProtectedStart };
}

/** Return the surrounding editable Markdown state immediately before each protected range. */
export function protectedRangeContexts(
  prompt: string,
  protectedRanges: readonly ProtectedTextRange[],
): Map<number, ProtectedRangeContext> {
  return scanSkillMentions(prompt, protectedRanges).contextByProtectedStart;
}

/**
 * Extract exact UTF-16 source spans for effective explicit `$name` / `$skill:name`
 * skill mentions, matching `src-tauri/src/agent_harness/skill_mentions.rs`.
 * Skips Markdown blockquotes, indented/fenced/inline code, quotes, links and
 * protected inline reference ranges so display, removal, serialization and host
 * admission agree on one source of truth.
 */
export function explicitSkillMentionSpans(
  prompt: string,
  protectedRanges: readonly ProtectedTextRange[] = [],
): ExplicitSkillMentionSpan[] {
  return scanSkillMentions(prompt, protectedRanges).spans;
}

export function hasExplicitSkillMention(
  prompt: string,
  skillId: string,
  protectedRanges?: readonly ProtectedTextRange[],
): boolean {
  return explicitSkillMentionSpans(prompt, protectedRanges).some((span) => span.name === skillId);
}

/**
 * Whether splicing `text` verbatim into prose neither creates a host skill mention
 * nor leaks an unclosed Markdown delimiter/escape/blockquote into adjacent prose.
 */
export function isHostMentionNeutral(text: string): boolean {
  if (!text) return true;
  const standalone = scanSkillMentions(text);
  if (
    standalone.spans.length > 0 ||
    standalone.openSpan !== null ||
    standalone.openFence !== null ||
    standalone.linkTail ||
    standalone.endsWithEscape ||
    standalone.hasLineSkipper
  ) {
    return false;
  }
  return explicitSkillMentionSpans(`x ${text}`).length === 0;
}

function longestBacktickRun(text: string): number {
  let longest = 0;
  let current = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "`") {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  return longest;
}

/**
 * Wrap protected prose/title/quote content in `“...”` so Rust's `Span::Quote('”')`
 * ignores any `$skill` mentions or unmatched delimiters inside it and closes cleanly
 * before adjacent editable prose.
 */
export function wrapMentionSafeCurlyQuote(inner: string): string {
  const needsLineEscape = inner.split(/\r?\n/u).some((line) => openingFenceMarker(line, skipLeadingWhitespace(line, 0)) !== null);
  if (!inner.includes("”") && !inner.endsWith("\\") && !needsLineEscape) {
    return `“${inner}”`;
  }
  let safe = inner
    .replace(/(\\*)(”)/gu, (_, bs: string, quote: string) => `${bs}${bs}\\${quote}`)
    .replace(/\\+$/u, (bs: string) => `${bs}${bs}`);
  if (needsLineEscape) {
    safe = safe
      .split("\n")
      .map((line) => {
        const trimmedStart = skipLeadingWhitespace(line, 0);
        return openingFenceMarker(line, trimmedStart)
          ? `${line.slice(0, trimmedStart)}\\${line.slice(trimmedStart)}`
          : line;
      })
      .join("\n");
  }
  return `“${safe}”`;
}

/**
 * Keep ordinary workspace paths verbatim, and wrap paths that contain spaces,
 * skill-shaped tokens or unmatched delimiters in an inline code span (or curly
 * quotes if an inline code span would need 3+ backticks).
 */
export function wrapMentionSafeFilePath(path: string): string {
  if (isHostMentionNeutral(path)) return path;
  const maxRun = longestBacktickRun(path);
  if (!path.includes("\n") && !path.includes("\r") && maxRun < 2) {
    const ticks = "`".repeat(maxRun + 1);
    const pad = path.startsWith("`") || path.endsWith("`") ? " " : "";
    return `${ticks}${pad}${path}${pad}${ticks}`;
  }
  return wrapMentionSafeCurlyQuote(path);
}

function escapeDelimiterInsideSpan(text: string, charsToEscape: string): string {
  const escaped = charsToEscape.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(\\\\*)([${escaped}])`, "gu");
  const needsFenceEscape = text.split(/\r?\n/u).some((line) => openingFenceMarker(line, skipLeadingWhitespace(line, 0)) !== null);
  let safe = text
    .replace(pattern, (_, bs: string, ch: string) => `${bs}${bs}\\${ch}`)
    .replace(/\\+$/u, (bs: string) => `${bs}${bs}`);
  if (needsFenceEscape) {
    safe = safe
      .split("\n")
      .map((line) => {
        const trimmedStart = skipLeadingWhitespace(line, 0);
        return openingFenceMarker(line, trimmedStart)
          ? `${line.slice(0, trimmedStart)}\\${line.slice(trimmedStart)}`
          : line;
      })
      .join("\n");
  }
  return safe;
}

/**
 * Serialize a protected inline reference according to its surrounding editable
 * Markdown context so wrapper delimiters never prematurely close an enclosing
 * inline-code span, quote, link, or fence, while top-level prose still neutralizes
 * hazardous mentions or unmatched delimiters.
 */
export function serializeProtectedInContext(
  kind: "file" | "connection" | "quote" | "label",
  rawText: string,
  context: ProtectedRangeContext | undefined,
): string {
  const plain = kind === "quote" ? `“${rawText}”` : rawText;
  if (!context || (!context.openSpan && !context.openFence && !context.inSkippedLine)) {
    if (kind === "quote") return wrapMentionSafeCurlyQuote(rawText);
    if (kind === "file") return wrapMentionSafeFilePath(rawText);
    if (kind === "connection") return isHostMentionNeutral(rawText) ? rawText : wrapMentionSafeFilePath(rawText);
    return isHostMentionNeutral(rawText) ? rawText : wrapMentionSafeCurlyQuote(rawText);
  }
  if (context.openFence || context.inSkippedLine) {
    if (!context.openFence) return plain;
    const { marker, width } = context.openFence;
    return plain
      .split("\n")
      .map((line) => {
        const trimmedStart = skipLeadingWhitespace(line, 0);
        const closing = fenceMarkerAt(line, trimmedStart);
        return closing && closing.marker === marker && closing.width >= width && isAllWhitespace(line, trimmedStart + closing.width)
          ? `${line.slice(0, trimmedStart)}\\${line.slice(trimmedStart)}`
          : line;
      })
      .join("\n");
  }
  const active = context.openSpan!;
  if (active.kind === "code") {
    // Inside inline code, never emit wrapper backticks; avoid exact-width backtick runs that would close the span.
    return plain.replace(/`+/gu, (run) => (run.length === active.width ? "′".repeat(run.length) : run));
  }
  if (active.kind === "quote") return escapeDelimiterInsideSpan(plain, active.close);
  if (active.kind === "brackets") return escapeDelimiterInsideSpan(plain, "[]");
  if (active.kind === "destination") return escapeDelimiterInsideSpan(plain, "()");
  return escapeDelimiterInsideSpan(plain, ">");
}

/**
 * Preserve a leading Markdown indented code block (`    ` or `\t`) across Rust/JS
 * `trim()` normalization whenever trimming leading Rust `White_Space` would turn
 * a literal code example into an effective skill mention.
 */
export function preserveIndentedCodeBeforeTrim(text: string): string {
  if (!text) return text;
  const beforeNames = explicitSkillMentionSpans(text).map((span) => span.name);
  const afterNames = explicitSkillMentionSpans(rustTrim(text)).map((span) => span.name);
  if (
    beforeNames.length === afterNames.length &&
    beforeNames.every((name, index) => name === afterNames[index])
  ) {
    return text;
  }
  const lines = text.split(/\r?\n/u);
  let firstNonBlank = 0;
  while (firstNonBlank < lines.length && isAllWhitespace(lines[firstNonBlank]!, 0)) {
    firstNonBlank += 1;
  }
  if (firstNonBlank >= lines.length) return text;
  const isIndented = (line: string) => line.startsWith("    ") || line.startsWith("\t");
  if (!isIndented(lines[firstNonBlank]!)) return text;

  let blockEnd = firstNonBlank;
  while (blockEnd < lines.length && isIndented(lines[blockEnd]!)) {
    blockEnd += 1;
  }
  const dedented = lines.slice(firstNonBlank, blockEnd).map((line) => (
    line.startsWith("\t") ? line.slice(1) : line.slice(4)
  ));
  const fenceWidth = Math.max(3, longestBacktickRun(dedented.join("\n")) + 1);
  const fence = "`".repeat(fenceWidth);
  return [
    ...lines.slice(0, firstNonBlank),
    fence,
    ...dedented,
    fence,
    ...lines.slice(blockEnd),
  ].join("\n");
}

export const knownComposerMentions = (
  skills: ReadonlyArray<{ id: string }>,
  plugins: ReadonlyArray<{ id: string }>,
): ReadonlySet<string> => {
  const known = new Set<string>();
  for (const skill of skills) {
    known.add(`$${skill.id}`);
  }
  for (const plugin of plugins) {
    known.add(`@${plugin.id}`);
  }
  return known;
};

/** Plain `@entry_id` tokens from the prompt; host intersects with enabled bindings. */
export const extractMentionedConnectionIds = (prompt: string): string[] => {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const match of prompt.matchAll(MENTION_PATTERN)) {
    const token = match[2] ?? "";
    if (!token.startsWith("@") || token.length < 2) continue;
    const id = token.slice(1);
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
};

export const splitComposerMentions = (
  prompt: string,
  knownMentions: ReadonlySet<string>,
): ComposerPromptPart[] => {
  const parts: ComposerPromptPart[] = [];
  const pushText = (value: string) => {
    if (!value) return;
    const last = parts.at(-1);
    if (last?.type === "text") {
      last.value += value;
      return;
    }
    parts.push({ type: "text", value });
  };

  let lastIndex = 0;
  for (const match of prompt.matchAll(MENTION_PATTERN)) {
    const lead = match[1] ?? "";
    const token = match[2] ?? "";
    const tokenStart = (match.index ?? 0) + lead.length;
    if (tokenStart > lastIndex) {
      pushText(prompt.slice(lastIndex, tokenStart));
    }
    if (token) {
      if (knownMentions.has(token)) {
        parts.push({
          type: "mention",
          kind: token.startsWith("@") ? "connection" : "skill",
          value: token,
        });
      } else {
        pushText(token);
      }
    }
    lastIndex = tokenStart + token.length;
  }
  if (lastIndex < prompt.length) {
    pushText(prompt.slice(lastIndex));
  }
  return parts;
};
