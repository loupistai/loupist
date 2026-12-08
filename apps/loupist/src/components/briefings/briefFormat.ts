/**
 * Pure presentation helpers for Agent Brief summaries, change deduplication, and
 * scannable Following row previews. Works immediately on existing saved World
 * descriptions (including legacy semicolon-packed dumps) without modifying stored data.
 */

export type BriefBullet = {
  lead?: string;
  text: string;
};

export type ParsedWorldSummary = {
  prose: string | null;
  bullets: BriefBullet[];
};

const COMPACT_NUMBER = /\b\d{1,3}(?:,\d{3}){2,}(?:\.\d+)?\b/gu;
const KRW_AMOUNT = /\b(\d{1,3}(?:,\d{3}){2,}(?:\.\d+)?)\s*(?:won\b|krw\b|원(?![\p{L}\p{N}]))/giu;
const USD_AMOUNT = /\$\s*(\d{1,3}(?:,\d{3}){2,}(?:\.\d+)?)/gu;
const FINANCIAL_CONTEXT = /(?:\$|₩|€|£|%|won|krw|usd|eur|equity|sales|revenue|income|profit|margin|capex|contract|order|vat|자본|부채|순이익|매출|영업이익|원)/iu;

// Preserve non-sentence periods (corporate suffixes, abbreviations, initials, decimals).
const ABBREVIATION_TAIL = /(?:inc|corp|co|ltd|plc|llc|consol|corr|incl|excl|approx|est|no|nos|fig|figs|vs|dr|mr|ms|prof|st|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|u\.s|u\.k)$/iu;

const PAREN_GROUP = "\\((?:[^()]|\\([^()]*\\))*\\)";
const ID_PARENS = new RegExp(`\\s*${PAREN_GROUP}`, "gu");
const EXCHANGE_CODE = /^(?:\d{6}:\s*(?:KS|KQ|KP|KR|KONEX|KRX)|[A-Z][A-Z0-9.-]{0,9}:\s*(?:US|UW|UN|UQ|NYSE|NASDAQ))$/u;
const REGISTRY_CODE = /^(?:0\d{7}|(?:DART\s+)?(?:corp(?:oration)?\s+code\s*:?\s*\d{8}|(?:filing|receipt)(?:\s+(?:no\.?|number))?\s*:?\s*\d{14}))$/iu;
const ISSUER_ALIAS = /^(?:\(주\)|㈜)?\s*[가-힣]+\s*(?:\(주\)|㈜)?$/u;
const COMPANY_NAME = /^(?:[\p{Lu}\d][\p{L}\d.'&-]*|[가-힣\d]+|&)(?:\s+(?:[\p{Lu}\d][\p{L}\d.'&-]*|[가-힣\d]+|&)){0,4}$/u;
const LEADING_BULLET = /^(?:[-•*]|\d+[.)])\s+/u;

function compactFormat(value: number, language: string, currency?: "KRW" | "USD"): string {
  try {
    return new Intl.NumberFormat(language || "en", {
      ...(currency ? { style: "currency", currency } : {}),
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(value);
  } catch {
    return String(value);
  }
}

/**
 * Compacts huge comma-grouped monetary/financial amounts (>= 100,000,000) into
 * locale-appropriate readable figures (e.g. `44,555,485,000 won` -> `₩445.6억` in KO
 * or `₩44.6B` in EN) while leaving ungrouped IDs, dates, and stock codes untouched.
 */
export function formatLargeAmountsInText(text: string, language = "en"): string {
  if (!text) return text;
  let result = text.replace(KRW_AMOUNT, (match, digits: string) => {
    const value = Number(digits.replace(/,/gu, ""));
    if (!Number.isFinite(value) || value < 100_000_000) return match;
    return compactFormat(value, language, "KRW");
  });
  result = result.replace(USD_AMOUNT, (match, digits: string) => {
    const value = Number(digits.replace(/,/gu, ""));
    if (!Number.isFinite(value) || value < 100_000_000) return match;
    return compactFormat(value, language, "USD");
  });
  if (FINANCIAL_CONTEXT.test(text)) {
    result = result.replace(COMPACT_NUMBER, (match) => {
      const value = Number(match.replace(/,/gu, ""));
      if (!Number.isFinite(value) || value < 100_000_000) return match;
      return compactFormat(value, language);
    });
  }
  return result;
}

function splitSentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== "." && ch !== "!" && ch !== "?") continue;
    const next = text[i + 1];
    if (next && !/\s/u.test(next)) continue;
    const prev = text[i - 1] ?? "";
    const after = text.slice(i + 1).trimStart();
    if (ch === "." && /\d/u.test(prev) && /^\d/u.test(after)) continue;
    const before = text.slice(start, i);
    if (ch === "." && ABBREVIATION_TAIL.test(before.trim())) continue;
    if (ch === "." && /(?:^|\s)[A-Za-z]$/u.test(before.trim())) continue;
    const segment = text.slice(start, i + 1).trim();
    if (segment) out.push(segment);
    start = i + 1;
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function isIdentifierGroup(group: string): boolean {
  const fields = group.trim().slice(1, -1).split(",").map(field => field.trim());
  const hasRegistry = fields.some(field => REGISTRY_CODE.test(field));
  const hasExchange = fields.some(field => EXCHANGE_CODE.test(field));
  return (hasRegistry || hasExchange) && fields.every((field, index) =>
    EXCHANGE_CODE.test(field) || REGISTRY_CODE.test(field)
    || (hasRegistry && /^0\d{5}$/u.test(field))
    || (index === 0 && fields.length > 1 && ISSUER_ALIAS.test(field)));
}

function isPureIdentitySentence(sentence: string): boolean {
  const groups = [...sentence.matchAll(ID_PARENS)];
  if (groups.length !== 1) return false;
  const group = groups[0]!;
  const prefix = sentence.slice(0, group.index).trim();
  return isIdentifierGroup(group[0])
    && /^\.?$/u.test(sentence.slice(group.index + group[0].length))
    && COMPANY_NAME.test(prefix)
    && !FINANCIAL_CONTEXT.test(prefix)
    && !EVENT_MARKERS.some(marker => marker.test(prefix));
}

function splitTopLevelColon(sentence: string): { lead?: string; body: string } {
  let depth = 0;
  for (let i = 0; i < sentence.length; i += 1) {
    const ch = sentence[i];
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === ":" && depth === 0) {
      const next = sentence[i + 1];
      // Skip `042700:KS` or URL `https://`
      if (next !== " " && next !== "\t") continue;
      const lead = sentence.slice(0, i).trim();
      const body = sentence.slice(i + 1).trim();
      if (lead.length >= 2 && lead.length <= 54 && body) {
        return { lead, body };
      }
      break;
    }
  }
  return { body: sentence };
}

function splitSemicolonClauses(text: string): string[] {
  const parts: string[] = [];
  const url = /https?:\/\/(?:[^\s<>"()]|\([^\s<>"()]*\))+/iyu;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    url.lastIndex = i;
    const match = url.exec(text)?.[0];
    // A terminal semicolon can be part of the URL. Split it only before another clause.
    const link = match && (text.slice(url.lastIndex).trim() ? match.replace(/;+$/u, "") : match);
    if (link) {
      i += link.length - 1;
      continue;
    }
    const ch = text[i];
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === ";" && depth === 0) {
      const chunk = text.slice(start, i).trim();
      if (chunk) parts.push(chunk);
      start = i + 1;
    }
  }
  const rest = text.slice(start).trim();
  if (rest) parts.push(rest);
  return parts;
}

function cleanBulletText(text: string, language: string): string {
  const cleaned = text.replace(/\.$/u, "").replace(/\s+/gu, " ").trim();
  return formatLargeAmountsInText(cleaned, language);
}

/**
 * Turns a stored World entity description into either a single concise prose block
 * or scannable structured bullets (handling both newline-bulleted summaries and legacy
 * semicolon-packed raw dumps).
 */
export function parseWorldSummary(raw: string | null | undefined, language = "en"): ParsedWorldSummary {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return { prose: null, bullets: [] };

  const lines = trimmed
    .split(/\r?\n+/u)
    .map(line => line.trim())
    .filter(Boolean);

  // Explicit multi-line summaries (including `- ` bullet points from the updated prompt).
  if (lines.length >= 2) {
    const bullets: BriefBullet[] = [];
    const seen = new Set<string>();
    for (const rawLine of lines) {
      const stripped = rawLine.replace(LEADING_BULLET, "").trim();
      if (!stripped) continue;
      const { lead, body } = splitTopLevelColon(stripped);
      const formattedLead = lead ? formatLargeAmountsInText(lead, language) : undefined;
      const formattedBody = formatLargeAmountsInText(splitSemicolonClauses(body).join(" · "), language);
      const key = `${formattedLead ?? ""}|${formattedBody}`.toLowerCase();
      if (!formattedBody || seen.has(key)) continue;
      seen.add(key);
      bullets.push(formattedLead ? { lead: formattedLead, text: formattedBody } : { text: formattedBody });
    }
    if (bullets.length >= 2) return { prose: null, bullets };
  }

  // Keep short single-paragraph summaries untouched (only compacting huge raw integers if any).
  if (!trimmed.includes(";") && trimmed.length <= 220) {
    return { prose: formatLargeAmountsInText(trimmed, language), bullets: [] };
  }

  const sentences = splitSentences(trimmed);
  const bullets: BriefBullet[] = [];
  const seen = new Set<string>();
  const pushBullet = (lead: string | undefined, text: string) => {
    const formattedLead = lead ? formatLargeAmountsInText(lead, language) : undefined;
    const formattedText = cleanBulletText(text, language);
    if (!formattedText) return;
    const key = `${formattedLead ?? ""}|${formattedText}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    bullets.push(formattedLead ? { lead: formattedLead, text: formattedText } : { text: formattedText });
  };

  const meaningful = sentences.length > 1 && isPureIdentitySentence(sentences[0]!)
    ? sentences.slice(1)
    : sentences;

  for (const sentence of meaningful) {
    const { lead, body } = splitTopLevelColon(sentence);
    const clauses = splitSemicolonClauses(body);
    if (lead) {
      pushBullet(lead, clauses.join(" · "));
    } else if (clauses.length > 1) {
      for (const clause of clauses) {
        const inner = splitTopLevelColon(clause);
        pushBullet(inner.lead, inner.body);
      }
    } else {
      pushBullet(undefined, body);
    }
  }

  if (bullets.length <= 1) {
    return { prose: bullets[0]?.lead ? `${bullets[0].lead}: ${bullets[0].text}` : bullets[0]?.text ?? formatLargeAmountsInText(trimmed, language), bullets: [] };
  }
  return { prose: null, bullets };
}

const SCALE_MULT: Record<string, number> = {
  thousand: 1e3,
  k: 1e3,
  million: 1e6,
  mn: 1e6,
  m: 1e6,
  billion: 1e9,
  bn: 1e9,
  b: 1e9,
  trillion: 1e12,
  tn: 1e12,
  만: 1e4,
  억: 1e8,
  조: 1e12,
};

const SUMMARY_BOILERPLATE = new Set([
  "with", "that", "this", "from", "have", "been", "were", "will", "into", "over", "under",
  "single", "other", "also", "such", "about", "for", "and", "the", "concluded", "entered",
  "signed", "contract", "agreement", "supply", "counterparty", "order", "amount", "value",
  "excluding", "including", "billion", "million", "thousand", "trillion", "won", "krw", "usd",
  "company", "corp", "corporation", "inc", "ltd",
]);

function significantNumTokens(text: string): string[] {
  const tokens: string[] = [];
  const pattern = /(\d[\d,]*(?:\.\d+)?)\s*(thousand|million|billion|trillion|bn|mn|tn|k|m|b|만|억|조)?/giu;
  for (const match of text.matchAll(pattern)) {
    const rawNum = Number((match[1] ?? "").replace(/,/gu, ""));
    if (!Number.isFinite(rawNum) || rawNum === 0) continue;
    const unit = match[2]?.toLowerCase() ?? "";
    const scaled = rawNum * (SCALE_MULT[unit] ?? 1);
    if (scaled < 100 && !unit) continue;
    const digits = scaled.toExponential(2).replace(/[^\d]/gu, "").slice(0, 3);
    if (digits.length >= 2) tokens.push(`n:${digits}`);
  }
  return tokens;
}

function distinctiveTokens(text: string): { all: Set<string>; anchors: Set<string> } {
  const all = new Set<string>();
  const anchors = new Set<string>();
  for (const num of significantNumTokens(text)) {
    all.add(num);
    anchors.add(num);
  }
  // Capture uppercase product/model codes & capitalized proper nouns before lowercasing.
  for (const raw of text.split(/[^\p{L}\p{N}]+/u)) {
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (SUMMARY_BOILERPLATE.has(lower) || /^\d{4}$/u.test(lower)) continue;
    const isCode = /[A-Za-z]\d|\d[A-Za-z]/u.test(raw) || (raw.length >= 4 && raw === raw.toUpperCase() && /[A-Z]/u.test(raw));
    if (isCode && raw.length >= 3) {
      all.add(lower);
      anchors.add(lower);
    } else if (lower.length >= 4) {
      all.add(lower);
    }
  }
  return { all, anchors };
}

// Keep the decisive parts of an event even when they are short or rare enough to miss token overlap.
const EVENT_MARKERS = [
  /\b(?:not|no|never|without|\w+n['’]t)\b|않|아니|없/iu,
  /\b(?:approv\w*|authoriz\w*|greenlit)\b|승인|허가/iu,
  /\b(?:cancel\w*|scrap\w*|terminat\w*|withdraw\w*|withdrew|rescind\w*|revok\w*|abandon\w*|call(?:ed|ing)? off)\b|취소|철회|해지|중단/iu,
  /\b(?:reject\w*|denied|denies|refus\w*)\b|거절|불허|반려/iu,
  /\b(?:delay\w*|postpon\w*|suspend\w*|defer\w*|paus\w*|pending)\b|연기|보류|지연/iu,
  /\b(?:propos\w*|plan(?:ned|ning|s)?|expect\w*|forecast\w*)\b|예정|계획|전망/iu,
  /\b(?:complet\w*|finish\w*|settled)\b|완료|완공/iu,
  /\b(?:cut\w*|reduc\w*|lower\w*|declin\w*|fell|fall\w*|decreas\w*|drop\w*|downgrad\w*)\b|인하|감소|하락|하향/iu,
  /\b(?:rais\w*|increas\w*|grew|grow\w*|rose|ris(?:e|es|ing)|upgrad\w*|hik\w*)\b|인상|증가|상승|상향/iu,
];
const EVENT_DATE = /\b(?:\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|(?:jan\w*|feb\w*|mar(?:ch)?|apr\w*|may|jun\w*|jul\w*|aug\w*|sep\w*|oct\w*|nov\w*|dec\w*)\.?\s+\d{1,2}(?:,?\s+\d{4})?)\b|\d{4}년\s*\d{1,2}월(?:\s*\d{1,2}일)?/giu;
const EVENT_PERIOD = /\b(?:20\d{2}|[1-4]Q|Q[1-4])\b|(?:20\d{2}년|[1-4]분기)/giu;

function sameEventMarkers(text: string, candidate: string): boolean {
  if (EVENT_MARKERS.some(marker => marker.test(text) !== marker.test(candidate))) return false;
  const dates = new Set(text.toLowerCase().match(EVENT_DATE));
  const candidateDates = new Set(candidate.toLowerCase().match(EVENT_DATE));
  if (dates.size && (dates.size !== candidateDates.size || [...dates].some(date => !candidateDates.has(date)))) return false;
  const periods = text.toLowerCase().match(EVENT_PERIOD) ?? [];
  const candidatePeriods = new Set(candidate.toLowerCase().match(EVENT_PERIOD));
  return periods.every(period => candidatePeriods.has(period));
}

function hasBriefOverlap(item: ReturnType<typeof distinctiveTokens>, candidate: string): boolean {
  const summaryTokens = distinctiveTokens(candidate);
  let overlap = 0;
  for (const token of item.all) {
    if (summaryTokens.all.has(token)) overlap += 1;
  }
  if (overlap >= 4 && overlap / item.all.size >= 0.45) return true;
  let anchorOverlap = 0;
  let hasNumAnchor = false;
  for (const anchor of item.anchors) {
    if (summaryTokens.anchors.has(anchor)) {
      anchorOverlap += 1;
      if (anchor.startsWith("n:")) hasNumAnchor = true;
    }
  }
  return hasNumAnchor && anchorOverlap >= 3 && overlap >= 5;
}

/**
 * True when an added/active fact repeats material already covered in `worldDescription`
 * (e.g. a raw English contract sentence mirroring the same order already summarized above).
 */
export function isRedundantBriefItem(itemText: string, worldDescription: string | null | undefined): boolean {
  const summary = worldDescription?.trim();
  const text = itemText.trim();
  if (!summary || !text) return false;
  const item = distinctiveTokens(text);
  if (item.all.size < 4) return false;
  return summary.split(/\r?\n/u).flatMap(splitSentences).flatMap(splitSemicolonClauses)
    .some(candidate => sameEventMarkers(text, candidate) && hasBriefOverlap(item, candidate));
}

/**
 * Cleans noisy identifier dumps (`(000660, 00164770)`, huge raw integers) from the
 * Following row's 3rd-line preview so the limited single-line slot conveys signal.
 */
export function formatRowPreview(
  text: string | null | undefined,
  options?: { assetNames?: readonly string[]; language?: string },
): string | null {
  const raw = text?.trim();
  if (!raw) return null;
  let cleaned = raw.replace(ID_PARENS, group => isIdentifierGroup(group) ? "" : group).replace(/\s+/gu, " ").trim();
  if (!cleaned) return null;
  cleaned = formatLargeAmountsInText(cleaned, options?.language ?? "en");
  // Drop pure code/punctuation remnants that carry no human words.
  if (!/[\p{L}]{2,}/u.test(cleaned)) return null;
  // Drop purely echoing asset name with no predicate (e.g. "SK Hynix Inc.").
  const strippedDot = cleaned.replace(/\.$/u, "").trim().toLowerCase();
  if (options?.assetNames?.some(name => name.trim().toLowerCase() === strippedDot)) return null;
  return cleaned;
}
