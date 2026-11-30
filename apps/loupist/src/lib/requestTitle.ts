import { bundledSkillById } from "./agentSkills";

/**
 * Bundled Skills the host ships that have no settings catalog entry. They are still
 * composer chips (`$learning`, `$triggers`). A mention-only request has no localized
 * name here, so the session list keeps the untitled label.
 */
const HOST_ONLY_BUNDLED_SKILL_IDS = new Set(["learning", "triggers"]);

function isBundledSkillId(id: string): boolean {
  return bundledSkillById(id) !== undefined || HOST_ONLY_BUNDLED_SKILL_IDS.has(id);
}

/**
 * The title the host derives from a request (`fallback_chat_title`): its first line with the
 * spacing collapsed, cut to 40 characters with an ellipsis, at a word where it can and never
 * inside a grapheme. Leading bundled Skill mentions (`$id` or `$skill:id`, as the composer
 * writes a chip) are not the question. `$100` and `$NVDA` stay. A request that is only those
 * mentions yields an empty title; the session list then shows the Skill's name.
 * A file name uses the same shortening and keeps a `$skill` mention (`fallback_file_title`).
 * Keep this walk in step with `title_prompt` in `commands.rs`.
 *
 * Rust `trim_start` and `split_whitespace` use Unicode `White_Space`, which includes
 * U+0085 NEXT LINE. JavaScript `\s` does not, so the class below adds it.
 */
const RUST_WHITESPACE = /[\s\u0085]/u;

function trimStartRust(text: string): string {
  return text.replace(/^[\s\u0085]+/u, "");
}

function titleLine(text: string): string {
  const line = text.split("\n", 1)[0] ?? "";
  return line.replace(/^[\s\u0085]+|[\s\u0085]+$/gu, "").replace(/[\s\u0085]+/gu, " ");
}

export function splitLeadingSkillMentions(prompt: string): { ids: string[]; rest: string } {
  const ids: string[] = [];
  let rest = prompt;
  while (rest.length) {
    const trimmed = trimStartRust(rest);
    const next = takeLeadingSkillMention(trimmed);
    if (!next) return { ids, rest: trimmed };
    ids.push(next.id);
    rest = next.rest;
  }
  return { ids, rest: "" };
}

const LEADING_SKILL = /^(?:\$skill:|\$)([a-z0-9-]{1,64})/u;

function takeLeadingSkillMention(text: string): { id: string; rest: string } | null {
  const match = LEADING_SKILL.exec(text);
  if (!match?.[1] || !isBundledSkillId(match[1])) return null;
  const rest = text.slice(match[0].length);
  return skillMentionBoundary(rest) ? { id: match[1], rest } : null;
}

/** `mention_name` refuses a prefix of an identifier, path, or ticker. The first scalar, not a UTF-16 unit. */
function skillMentionBoundary(rest: string): boolean {
  const nextCode = rest.codePointAt(0);
  if (nextCode === undefined) return true;
  const next = String.fromCodePoint(nextCode);
  if (/^[\p{L}\p{N}_/\\$@]$/u.test(next)) return false;
  if (/^[.:?#]$/u.test(next)) {
    const followingCode = rest.codePointAt(next.length);
    if (followingCode !== undefined && !RUST_WHITESPACE.test(String.fromCodePoint(followingCode))) return false;
  }
  return true;
}

function shortenTitle(title: string): string {
  const characters = Array.from(title);
  if (characters.length <= 40) return title;

  // Rust reserves the 40th code point for the ellipsis and keeps whole graphemes.
  const budget = characters.slice(0, 39).join("").length;
  let wordEnd: number | undefined;
  let graphemeEnd = 0;
  for (const { index, segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(title)) {
    if (index > budget) break;
    graphemeEnd = index;
    if (segment.startsWith(" ")) wordEnd = index;
  }
  return title.slice(0, wordEnd ?? graphemeEnd) + "…";
}

export function requestTitle(prompt: string): string {
  return shortenTitle(titleLine(splitLeadingSkillMentions(prompt).rest));
}

/** A file name is not a prompt. Shorten it, and keep a `$skill` mention in the name. */
export function attachmentTitle(filename: string): string {
  return shortenTitle(titleLine(filename));
}
