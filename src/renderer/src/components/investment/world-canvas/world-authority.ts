import type { Translate } from '@/i18n/use-translate'
import { searchAssetCatalog } from '../../../../../shared/asset-catalog'
import type { WorldHit, WorldNode } from '../../../../../shared/loupist/world-query'
import type { Asset } from '../investment-state'
import { isRawFigi, lookupChartCatalogMeta, resolveWatchDisplay } from '../watch-display'

export type AuthorityRank = 10 | 15 | 20 | 30 | 40 | 50
export type OriginTaintFlags = {
  hasCustomConnector: boolean
  hasExternalText: boolean
  hasChatEvidence: boolean
}

type WatchedAssetEntry = { id: string; asset: Asset }

/** Picks the strongest authority rank in a non-empty summary rank array. */
export function highestAuthorityRank(ranks: readonly AuthorityRank[]): AuthorityRank {
  let best: AuthorityRank = 10
  for (const rank of ranks) {
    if (rank > best) {
      best = rank
    }
  }
  return best
}

/** Maps a stored authority tier number to a Badge variant. */
export function authorityBadgeVariant(
  rank: AuthorityRank,
  cited = false
): 'success' | 'secondary' | 'outline' | 'compactOutline' | 'compactMuted' | 'warning' {
  switch (rank) {
    case 50:
      return 'success'
    case 40:
      return 'secondary'
    case 30:
      return 'outline'
    case 20:
      return 'compactOutline'
    case 15:
      return 'compactMuted'
    case 10:
      return cited ? 'compactMuted' : 'warning'
  }
}

/** A link identifies a citation without elevating its stored authority. */
export function formatAuthorityLabel(rank: AuthorityRank, t: Translate, cited = false): string {
  switch (rank) {
    case 50:
      return t('investment.worldCanvas.authority50', 'Official filing')
    case 40:
      return t('investment.worldCanvas.authority40', 'Verified dataset')
    case 30:
      return t('investment.worldCanvas.authority30', 'Custom MCP')
    case 20:
      return t('investment.worldCanvas.authority20', 'Web source')
    case 15:
      return t('investment.worldCanvas.authority15', 'Low secondary')
    case 10:
      return cited
        ? t('investment.worldCanvas.citedSource', 'Cited source')
        : t('investment.worldCanvas.authority10', 'Unverified')
  }
}

/** Compact authority label sized for 2D canvas cards. */
export function formatCompactAuthority(rank: AuthorityRank, t: Translate): string {
  switch (rank) {
    case 50:
      return t('investment.worldCanvas.authorityShort50', 'Filing')
    case 40:
      return t('investment.worldCanvas.authorityShort40', 'Verified')
    case 30:
      return t('investment.worldCanvas.authorityShort30', 'MCP')
    case 20:
      return t('investment.worldCanvas.authorityShort20', 'Web')
    case 15:
      return t('investment.worldCanvas.authorityShort15', 'Low')
    case 10:
      return t('investment.worldCanvas.authorityShort10', 'Unverified')
  }
}

/** Summarizes origin flags without surfacing internal contract enum identifiers. */
export function classifyOriginTaint(
  origins: Readonly<WorldHit['originTaintJson']>
): OriginTaintFlags {
  return {
    hasCustomConnector: origins.includes('custom_connection'),
    hasChatEvidence: origins.includes('chat_authored'),
    hasExternalText: origins.includes('third_party_text')
  }
}

/** Formats arbitrary-precision integer digit string and scale into a decimal string. */
export function formatDecimalValue(value: string, scale: number): string {
  const trimmed = value.trim()
  if (!trimmed) {
    return ''
  }
  const negative = trimmed.startsWith('-')
  const digitsRaw = (negative || trimmed.startsWith('+') ? trimmed.slice(1) : trimmed).replace(
    /^0+(?=\d)/,
    ''
  )
  if (digitsRaw.includes('.')) {
    const [whole, fraction] = digitsRaw.split('.')
    return `${negative ? '-' : ''}${addThousandsSeparators(whole)}.${fraction}`
  }
  if (scale <= 0) {
    return `${negative ? '-' : ''}${addThousandsSeparators(digitsRaw)}`
  }
  const padded = digitsRaw.padStart(scale + 1, '0')
  const whole = addThousandsSeparators(padded.slice(0, padded.length - scale))
  const fraction = padded.slice(padded.length - scale).replace(/0+$/, '')
  return `${negative ? '-' : ''}${fraction ? `${whole}.${fraction}` : whole}`
}

function addThousandsSeparators(integerDigits: string): string {
  return integerDigits.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** Formats microsecond observation bounds into a concise UTC date or range. */
export function formatObservationPeriod(startUs: number, endUs: number): string {
  const startDate = new Date(Math.trunc(startUs / 1000))
  const endInclusiveMs = Math.trunc((endUs - 1) / 1000)
  const endDate = new Date(Math.max(Math.trunc(startUs / 1000), endInclusiveMs))
  const startIso = toUtcDateString(startDate)
  const endIso = toUtcDateString(endDate)
  return startIso === endIso ? startIso : `${startIso} ~ ${endIso}`
}

function toUtcDateString(date: Date): string {
  if (!Number.isFinite(date.getTime())) {
    return ''
  }
  return date.toISOString().slice(0, 10)
}

/** Formats an observation's numeric value with currency or unit. */
export function formatObservationAmount(observation: NonNullable<WorldHit['observation']>): string {
  const num = formatDecimalValue(observation.value.value, observation.value.scale)
  const { denomination, unit } = observation.measurement
  if (typeof denomination === 'object' && denomination.currency) {
    return `${num} ${denomination.currency}`
  }
  if (unit === 'percent' || unit === '%') {
    return `${num}%`
  }
  return unit && unit !== 'money' ? `${num} ${unit}` : num
}

/** Replaces raw security identifiers (e.g. bare FIGI strings) with investor-readable titles. */
export function sanitizeWorldLabel(
  rawLabel: string,
  nodeId: string,
  hits: readonly WorldHit[],
  watchedAssets: readonly WatchedAssetEntry[],
  locale: string,
  t: Translate
): string {
  const trimmed = rawLabel.trim()
  if (!trimmed) {
    return t('investment.worldCanvas.unlabeledEntity', 'Unnamed entity')
  }
  if (!isRawFigi(trimmed)) {
    if (/^[0-9A-Z][0-9A-Z._-]{0,11}$/.test(trimmed)) {
      for (const hit of hits) {
        const subject = hit.fromId === nodeId ? hit.citation?.cell?.subjectName?.trim() : undefined
        if (subject && !isRawFigi(subject) && subject.toLowerCase() !== trimmed.toLowerCase()) {
          return subject
        }
      }
    }
    return trimmed
  }
  const resolvedFromCatalog = lookupChartCatalogMeta(trimmed, locale)
  if (resolvedFromCatalog) {
    return resolvedFromCatalog.companyName
  }
  const watchMatch = watchedAssets.find(
    (entry) =>
      entry.asset.candidate?.figi.toUpperCase() === trimmed.toUpperCase() ||
      entry.asset.candidate?.compositeFIGI?.toUpperCase() === trimmed.toUpperCase()
  )
  if (watchMatch) {
    return resolveWatchDisplay(watchMatch.asset, locale).primaryName
  }
  for (const hit of hits) {
    if (hit.fromId === nodeId && hit.from && !isRawFigi(hit.from)) {
      return hit.from
    }
    if (hit.toId === nodeId && hit.to && !isRawFigi(hit.to)) {
      return hit.to
    }
    const assetId = hit.observation?.measurement.assetId
    if (hit.fromId === nodeId && assetId && !isRawFigi(assetId)) {
      return assetId
    }
  }
  return t('investment.worldCanvas.unlabeledSecurity', 'Unlabeled security')
}

function cleanSymbolCandidate(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || isRawFigi(trimmed)) {
    return null
  }
  const stripped = trimmed.includes(':') ? (trimmed.split(':').at(-1)?.trim() ?? '') : trimmed
  if (!stripped || isRawFigi(stripped)) {
    return null
  }
  if (/^[A-Z0-9][A-Z0-9._-]{0,15}$/.test(stripped)) {
    return stripped
  }
  return null
}

/** Resolves a listing/ticker symbol when the selected entity maps to a tradeable asset. */
export function resolveChartSymbolForNode(
  node: WorldNode | undefined,
  hits: readonly WorldHit[],
  watchedAssets: readonly WatchedAssetEntry[],
  locale: string
): string | null {
  if (!node || node.kind !== 'entity') {
    return null
  }
  for (const hit of hits) {
    if (hit.fromId !== node.id && hit.toId !== node.id) {
      continue
    }
    const assetId = hit.observation?.measurement.assetId
    if (assetId) {
      const fromCatalog = searchAssetCatalog(assetId, 3).find(
        (item) =>
          item.figi.toUpperCase() === assetId.toUpperCase() ||
          item.ticker.toUpperCase() === assetId.toUpperCase()
      )
      if (fromCatalog && fromCatalog.figi.toUpperCase() === assetId.toUpperCase()) {
        return fromCatalog.figi
      }
      const clean = cleanSymbolCandidate(assetId)
      if (clean) {
        return clean
      }
    }
  }
  const lowerLabel = node.label.trim().toLowerCase()
  const symbols = new Set<string>()
  for (const entry of watchedAssets) {
    const display = resolveWatchDisplay(entry.asset, locale, entry.id)
    const names = [
      entry.asset.name,
      display.primaryName,
      display.ticker,
      entry.asset.candidate?.name,
      entry.asset.candidate?.ticker
    ]
    if (names.some((candidate) => candidate && candidate.trim().toLowerCase() === lowerLabel)) {
      symbols.add(display.chartSymbol)
    }
  }
  if (symbols.size > 0) {
    return symbols.size === 1 ? [...symbols][0] : null
  }
  const catalogMatches = searchAssetCatalog(node.label, 3).filter(
    (item) =>
      item.ticker.toLowerCase() === lowerLabel ||
      item.name.toLowerCase() === lowerLabel ||
      item.figi.toLowerCase() === lowerLabel
  )
  if (catalogMatches.length) {
    return catalogMatches.length === 1 ? catalogMatches[0].figi : null
  }
  return cleanSymbolCandidate(node.label)
}
