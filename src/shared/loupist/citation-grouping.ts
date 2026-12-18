export type CitationMeta = {
  title: string
  publisher?: string
  publishedAt?: string
  sourceType?: string
}

const normField = (value: string) =>
  value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')

const normTitleWords = (value: string) =>
  value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

// Match on raw NFKC-lowercased titles so dotted versions (v1.2) and filings (10-K/A) stay intact.
const STRICT_MARKER_RE =
  /\bv\d+(?:\.\d+)*\b|\brev(?:ision)?\s*\d*\b|\/a(?![a-z0-9])|\b(?:amended|amendment|restated|revised|corrected|errata|addendum|supplement(?:al)?|preliminary|update|final|draft)\b|정정|수정|개정|보완|訂正|修正|改正|修订|修訂|berichtigung|nachtrag|modifié|rectificatif|corregido|enmendado/gi
const PERIOD_MARKER_RE = /\b(?:q[1-4]|h[12]|fy\s*\d{2,4}|(?:19|20)\d{2})\b/gi

function extractMarkers(raw: string, re: RegExp): Set<string> {
  const markers = new Set<string>()
  const normalized = raw.normalize('NFKC').toLowerCase()
  for (const match of normalized.matchAll(re)) {
    markers.add(match[0].replace(/\s+/g, ' '))
  }
  return markers
}

function sameMarkerSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) {
    return false
  }
  for (const item of a) {
    if (!b.has(item)) {
      return false
    }
  }
  return true
}

function titlesCompatible(
  a: string,
  b: string,
  undatedSide: 'none' | 'a' | 'b',
  undatedHasPub: boolean
): boolean {
  const normA = normTitleWords(a)
  const normB = normTitleWords(b)
  if (!normA || !normB) {
    return true
  }
  const strictA = extractMarkers(a, STRICT_MARKER_RE)
  const strictB = extractMarkers(b, STRICT_MARKER_RE)
  if (!sameMarkerSet(strictA, strictB)) {
    return false
  }
  if (normA === normB) {
    return undatedSide === 'none'
  }
  const [shorter, longer] = normA.length <= normB.length ? [normA, normB] : [normB, normA]
  if (!` ${longer} `.includes(` ${shorter} `)) {
    return false
  }
  const periodA = extractMarkers(a, PERIOD_MARKER_RE)
  const periodB = extractMarkers(b, PERIOD_MARKER_RE)
  if (undatedSide !== 'none') {
    const [undatedNorm, datedNorm, undatedPeriods] =
      undatedSide === 'a' ? [normA, normB, periodA] : [normB, normA, periodB]
    // Allow enriching a sparse placeholder (no date, no publisher, no period/version marker, shorter title) only when neither side has strict markers.
    return (
      !undatedHasPub &&
      undatedPeriods.size === 0 &&
      strictA.size === 0 &&
      strictB.size === 0 &&
      undatedNorm.length < datedNorm.length
    )
  }
  return sameMarkerSet(periodA, periodB)
}

export function citationsCompatibleOnUrl(existing: CitationMeta, incoming: CitationMeta): boolean {
  if (existing.sourceType && incoming.sourceType && existing.sourceType !== incoming.sourceType) {
    return false
  }
  const pubA = existing.publisher ? normField(existing.publisher) : ''
  const pubB = incoming.publisher ? normField(incoming.publisher) : ''
  if (pubA && pubB && pubA !== pubB) {
    return false
  }
  const dateA = existing.publishedAt?.trim().slice(0, 10) ?? ''
  const dateB = incoming.publishedAt?.trim().slice(0, 10) ?? ''
  if (dateA && dateB && dateA !== dateB) {
    return false
  }
  const undatedSide = !dateA && dateB ? 'a' : dateA && !dateB ? 'b' : 'none'
  const undatedHasPub =
    undatedSide === 'a' ? Boolean(pubA) : undatedSide === 'b' ? Boolean(pubB) : false
  return titlesCompatible(existing.title, incoming.title, undatedSide, undatedHasPub)
}

export function mergeCompatibleSourceMeta<T extends CitationMeta>(
  target: T,
  incoming: CitationMeta
): void {
  if (!target.publisher && incoming.publisher) {
    target.publisher = incoming.publisher
  }
  if (!target.publishedAt && incoming.publishedAt) {
    target.publishedAt = incoming.publishedAt
  }
  if (incoming.title.trim().length > target.title.trim().length) {
    target.title = incoming.title
  }
}
