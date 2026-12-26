type CitationMeta = {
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

function citationsCompatibleOnUrl(existing: CitationMeta, incoming: CitationMeta): boolean {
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

const normPub = (m: CitationMeta) => (m.publisher ? normField(m.publisher) : '')
const normDate = (m: CitationMeta) => m.publishedAt?.trim().slice(0, 10) ?? ''
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function exactMetaKey(m: CitationMeta): string {
  return JSON.stringify([
    m.sourceType ?? '',
    normTitleWords(m.title),
    [...extractMarkers(m.title, STRICT_MARKER_RE)].sort(cmpStr),
    normPub(m),
    normDate(m)
  ])
}

function titleContained(shorterNorm: string, longerNorm: string): boolean {
  return (
    !shorterNorm || shorterNorm === longerNorm || ` ${longerNorm} `.includes(` ${shorterNorm} `)
  )
}

function subsumes(sup: CitationMeta, sub: CitationMeta): boolean {
  return (
    (!sub.sourceType || sup.sourceType === sub.sourceType) &&
    (!normPub(sub) || normPub(sup) === normPub(sub)) &&
    (!normDate(sub) || normDate(sup) === normDate(sub)) &&
    titleContained(normTitleWords(sub.title), normTitleWords(sup.title))
  )
}

function strictlySubsumes(sup: CitationMeta, sub: CitationMeta): boolean {
  return citationsCompatibleOnUrl(sup, sub) && subsumes(sup, sub) && !subsumes(sub, sup)
}

type Profile = { key: string; meta: CitationMeta }
type DocGroup = { groupKey: string; members: Profile[]; meta: CitationMeta }

function pickCanonicalMeta(a: CitationMeta, b: CitationMeta): CitationMeta {
  const diff = b.title.trim().length - a.title.trim().length
  return diff > 0 || (diff === 0 && b.title < a.title) ? { ...b } : a
}

function mergeGroupMeta(members: readonly Profile[]): CitationMeta {
  const merged: CitationMeta = { ...members[0].meta }
  for (let i = 1; i < members.length; i++) {
    const incoming = members[i].meta
    const tie = incoming.title.trim().length === merged.title.trim().length
    mergeCompatibleSourceMeta(merged, incoming)
    if (tie && incoming.title < merged.title) {
      merged.title = incoming.title
    }
  }
  return merged
}

function hasConflictingRichGroup(
  docGroups: readonly DocGroup[],
  candidate: DocGroup,
  s: CitationMeta,
  missingField: 'date' | 'pub'
): boolean {
  const sPub = normPub(s)
  const sDate = normDate(s)
  const targetVal = missingField === 'date' ? normDate(candidate.meta) : normPub(candidate.meta)
  if ((missingField === 'date' ? sDate : sPub) || !targetVal) {
    return false
  }
  const sNormTitle = normTitleWords(s.title)
  return docGroups.some((g) => {
    if (g === candidate) {
      return false
    }
    const gDate = normDate(g.meta)
    const gPub = normPub(g.meta)
    const gVal = missingField === 'date' ? gDate : gPub
    const otherOk =
      missingField === 'date'
        ? !sPub || !gPub || sPub === gPub
        : !sDate || !gDate || sDate === gDate
    return (
      (!s.sourceType || !g.meta.sourceType || s.sourceType === g.meta.sourceType) &&
      otherOk &&
      Boolean(gVal) &&
      gVal !== targetVal &&
      titleContained(sNormTitle, normTitleWords(g.meta.title))
    )
  })
}

export function assignUrlCitationGroups<T extends CitationMeta>(
  items: readonly T[]
): { groupKey: string; meta: CitationMeta }[] {
  const profileMap = new Map<string, Profile>()
  const itemKeys = items.map((item) => {
    const key = exactMetaKey(item)
    const existing = profileMap.get(key)
    profileMap.set(key, {
      key,
      meta: existing ? pickCanonicalMeta(existing.meta, item) : { ...item }
    })
    return key
  })
  const profiles = [...profileMap.values()].sort((a, b) => cmpStr(a.key, b.key))
  const maximal: Profile[] = []
  const sparse: Profile[] = []
  for (const profile of profiles) {
    const isSparse = profiles.some(
      (other) => other.key !== profile.key && strictlySubsumes(other.meta, profile.meta)
    )
    ;(isSparse ? sparse : maximal).push(profile)
  }
  const maxCompat = new Map<string, Profile[]>(
    maximal.map((m) => [
      m.key,
      maximal.filter((o) => o.key !== m.key && citationsCompatibleOnUrl(m.meta, o.meta))
    ])
  )
  const ambiguousMaximal = new Set(
    maximal
      .filter((m) => {
        const n = maxCompat.get(m.key) ?? []
        return n.some((a, i) =>
          n.slice(i + 1).some((b) => !citationsCompatibleOnUrl(a.meta, b.meta))
        )
      })
      .map((m) => m.key)
  )
  const docGroups: DocGroup[] = []
  const visited = new Set<string>()
  for (const m of maximal) {
    if (visited.has(m.key)) {
      continue
    }
    visited.add(m.key)
    if (ambiguousMaximal.has(m.key)) {
      docGroups.push({ groupKey: m.key, members: [m], meta: { ...m.meta } })
      continue
    }
    const members: Profile[] = []
    const queue: Profile[] = [m]
    for (const curr of queue) {
      members.push(curr)
      for (const next of maxCompat.get(curr.key) ?? []) {
        if (!ambiguousMaximal.has(next.key) && !visited.has(next.key)) {
          visited.add(next.key)
          queue.push(next)
        }
      }
    }
    members.sort((a, b) => cmpStr(a.key, b.key))
    docGroups.push({ groupKey: members[0].key, members, meta: mergeGroupMeta(members) })
  }
  const assigned = new Map<string, { groupKey: string; meta: CitationMeta }>()
  for (const group of docGroups) {
    for (const member of group.members) {
      assigned.set(member.key, { groupKey: group.groupKey, meta: group.meta })
    }
  }
  for (const s of sparse) {
    const matches = docGroups.filter(
      (g) =>
        g.members.every((m) => citationsCompatibleOnUrl(m.meta, s.meta)) &&
        citationsCompatibleOnUrl(g.meta, s.meta)
    )
    const target =
      matches.length === 1 &&
      !hasConflictingRichGroup(docGroups, matches[0], s.meta, 'date') &&
      !hasConflictingRichGroup(docGroups, matches[0], s.meta, 'pub')
        ? matches[0]
        : undefined
    assigned.set(
      s.key,
      target
        ? { groupKey: target.groupKey, meta: target.meta }
        : { groupKey: s.key, meta: { ...s.meta } }
    )
  }
  return itemKeys.map((key) => {
    const group = assigned.get(key)
    if (!group) {
      throw new Error('Unassigned citation')
    }
    return group
  })
}
