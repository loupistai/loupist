import { units } from '../../../crates/loupist-knowledge/data/number_scales_units.v1.json'
// Keep in sync with crates/loupist-knowledge/data/number_scales_units.v1.json.
export type UnitKind = 'money' | 'percent' | 'shares' | 'per_share' | 'custom'
export type TokenUnit = 'percent' | 'bps' | 'shares' | 'per_share' | 'multiple'

export const SCALES_BY_LANG: Record<string, Record<string, number>> = {
  en: {
    thousand: 3,
    thousands: 3,
    million: 6,
    millions: 6,
    billion: 9,
    billions: 9,
    trillion: 12,
    trillions: 12
  },
  ko: { 백: 2, 천: 3, 만: 4, 백만: 6, 억: 8, 조: 12 },
  ja: { 百: 2, 千: 3, 万: 4, 百万: 6, 億: 8, 兆: 12 },
  'zh-Hans': { 佰: 2, 仟: 3, 百: 2, 千: 3, 万: 4, 百万: 6, 亿: 8 },
  'zh-Hant': { 佰: 2, 仟: 3, 百: 2, 千: 3, 萬: 4, 百萬: 6, 億: 8 },
  es: { mil: 3, millón: 6, millones: 6, 'mil millones': 9, billón: 12, billones: 12 },
  de: {
    tausend: 3,
    'mio.': 6,
    million: 6,
    millionen: 6,
    'mrd.': 9,
    milliarde: 9,
    milliarden: 9,
    billion: 12,
    billionen: 12,
    'bio.': 12
  },
  fr: { mille: 3, million: 6, millions: 6, milliard: 9, milliards: 9, billion: 12, billions: 12 }
}

export const SCALE_ABBR_ATTACHED: Record<string, number> = {
  k: 3,
  m: 6,
  b: 9,
  t: 12,
  mn: 6,
  mm: 6,
  bn: 9,
  tn: 12
}
export const SCALE_ABBR_SPACED: Record<string, number> = {
  k: 3,
  m: 6,
  b: 9,
  t: 12,
  mn: 6,
  mm: 6,
  bn: 9,
  tn: 12
}

export const UNIT_ALIASES = {
  money: new Set(units.money),
  percent: new Set(units.percent),
  shares: new Set(units.shares),
  per_share: new Set(['per_share', ...units.per_share])
}

export function figureLanguage(tag: string) {
  const lower = tag.trim().toLowerCase()
  if (/^zh-(?:hans(?:-[a-z]{2})?|cn|sg)$/.test(lower)) {
    return 'zh-Hans'
  }
  if (/^zh-(?:hant(?:-[a-z]{2})?|tw|hk|mo)$/.test(lower)) {
    return 'zh-Hant'
  }
  return /^(en|ko|ja|es|de|fr)(?:-[a-z]{2}|-[0-9]{3})?$/.exec(lower)?.[1] ?? tag
}

export const COMMA_DECIMAL_LANGS = new Set(['de', 'fr', 'es'])
export const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af\u1100-\u11ff]/
export const SYMBOL_PREFIX_CHARS = new Set(['$', '€', '£', '₩', '₹', '¥'])

const CURRENCY_MARKERS: readonly [string, readonly string[]][] = [
  ['US$', ['USD']],
  ['HK$', ['HKD']],
  ['NT$', ['TWD']],
  ['CA$', ['CAD']],
  ['AU$', ['AUD']],
  ['SG$', ['SGD']],
  ['NZ$', ['NZD']],
  ['C$', ['CAD']],
  ['A$', ['AUD']],
  ['S$', ['SGD']],
  ['R$', ['BRL']],
  ['$', ['USD', 'CAD', 'AUD', 'HKD', 'SGD', 'TWD', 'NZD', 'MXN', 'ARS', 'CLP', 'COP', 'BRL']],
  ['€', ['EUR']],
  ['£', ['GBP']],
  ['₩', ['KRW']],
  ['₹', ['INR']],
  ['¥', ['JPY', 'CNY', 'CNH']],
  ['USD', ['USD']],
  ['EUR', ['EUR']],
  ['GBP', ['GBP']],
  ['KRW', ['KRW']],
  ['JPY', ['JPY']],
  ['CNY', ['CNY', 'CNH']],
  ['RMB', ['CNY', 'CNH']],
  ['CNH', ['CNY', 'CNH']],
  ['HKD', ['HKD']],
  ['TWD', ['TWD']],
  ['CAD', ['CAD']],
  ['AUD', ['AUD']],
  ['SGD', ['SGD']],
  ['NZD', ['NZD']],
  ['CHF', ['CHF']],
  ['INR', ['INR']],
  ['BRL', ['BRL']],
  ['SEK', ['SEK']],
  ['NOK', ['NOK']],
  ['DKK', ['DKK']],
  ['PLN', ['PLN']],
  ['MXN', ['MXN']],
  ['ZAR', ['ZAR']],
  ['TRY', ['TRY']],
  ['ILS', ['ILS']],
  ['SAR', ['SAR']],
  ['AED', ['AED']],
  ['THB', ['THB']],
  ['IDR', ['IDR']],
  ['MYR', ['MYR']],
  ['VND', ['VND']],
  ['PHP', ['PHP']],
  ['USDT', ['USDT']],
  ['USDC', ['USDC']],
  ['BTC', ['BTC']],
  ['ETH', ['ETH']],
  ['SOL', ['SOL']],
  ['united states dollars', ['USD']],
  ['united states dollar', ['USD']],
  ['u.s. dollars', ['USD']],
  ['u.s. dollar', ['USD']],
  ['us dollars', ['USD']],
  ['us dollar', ['USD']],
  ['canadian dollars', ['CAD']],
  ['canadian dollar', ['CAD']],
  ['australian dollars', ['AUD']],
  ['australian dollar', ['AUD']],
  ['hong kong dollars', ['HKD']],
  ['hong kong dollar', ['HKD']],
  ['singapore dollars', ['SGD']],
  ['singapore dollar', ['SGD']],
  ['new zealand dollars', ['NZD']],
  ['new zealand dollar', ['NZD']],
  ['new taiwan dollars', ['TWD']],
  ['new taiwan dollar', ['TWD']],
  ['taiwan dollars', ['TWD']],
  ['taiwan dollar', ['TWD']],
  ['british pounds', ['GBP']],
  ['british pound', ['GBP']],
  ['pounds sterling', ['GBP']],
  ['pound sterling', ['GBP']],
  ['south korean won', ['KRW']],
  ['korean won', ['KRW']],
  ['japanese yen', ['JPY']],
  ['chinese yuan', ['CNY', 'CNH']],
  ['chinese renminbi', ['CNY', 'CNH']],
  ['swiss francs', ['CHF']],
  ['swiss franc', ['CHF']],
  ['francs', ['CHF']],
  ['franc', ['CHF']],
  ['indian rupees', ['INR']],
  ['indian rupee', ['INR']],
  ['brazilian reais', ['BRL']],
  ['brazilian real', ['BRL']],
  ['미국 달러', ['USD']],
  ['미 달러', ['USD']],
  ['米ドル', ['USD']],
  ['홍콩 달러', ['HKD']],
  ['香港ドル', ['HKD']],
  ['dollars', ['USD']],
  ['dollar', ['USD']],
  ['euros', ['EUR']],
  ['euro', ['EUR']],
  ['pounds', ['GBP']],
  ['pound', ['GBP']],
  ['won', ['KRW']],
  ['yen', ['JPY']],
  ['yuan', ['CNY', 'CNH']],
  ['renminbi', ['CNY', 'CNH']],
  ['rupees', ['INR']],
  ['rupee', ['INR']],
  ['달러', ['USD']],
  ['ドル', ['USD']],
  ['美元', ['USD']],
  ['美金', ['USD']],
  ['유로', ['EUR']],
  ['ユーロ', ['EUR']],
  ['欧元', ['EUR']],
  ['歐元', ['EUR']],
  ['파운드', ['GBP']],
  ['ポンド', ['GBP']],
  ['英镑', ['GBP']],
  ['원', ['KRW']],
  ['엔', ['JPY']],
  ['円', ['JPY']],
  ['日元', ['JPY']],
  ['위안', ['CNY', 'CNH']],
  ['人民元', ['CNY', 'CNH']],
  ['人民币', ['CNY', 'CNH']],
  ['人民幣', ['CNY', 'CNH']],
  ['港元', ['HKD']],
  ['港幣', ['HKD']],
  ['台幣', ['TWD']],
  ['新台幣', ['TWD']],
  ['台币', ['TWD']],
  ['元', ['CNY', 'CNH', 'TWD', 'HKD']]
]

export const SORTED_CURRENCY_MARKERS = [...CURRENCY_MARKERS].sort(
  (a, b) => b[0].length - a[0].length
)

export const TOKEN_UNIT_PATTERNS: readonly [RegExp, TokenUnit][] = [
  [
    /^ *(?:%|percent\b|pct\.?(?![a-z])|per cent\b|퍼센트|백분율|パーセント|百分比|porcentaje\b|prozent\b|pourcentage\b)/i,
    'percent'
  ],
  [
    /^ *(?:basis points?\b|bps\.?(?![a-z])|b\.p\.s\.?(?![a-z])|bp\.?(?![a-z])|베이시스\s*포인트)/i,
    'bps'
  ],
  [
    /^ *(?:per[- ]share\b|\/ *share\b|\/ *sh\b|a share\b|\/ *주|\/ *株|\/ *股|주당|一株当たり|1株当たり|一株あたり|1株あたり|每股|por acción\b|je aktie\b|par action\b)/i,
    'per_share'
  ],
  [/^ *(?:shares?\b|주(?!당)|株|股|acciones\b|aktien\b|actions\b)/i, 'shares'],
  [/^(?:x|×)(?![a-z])/i, 'multiple']
]

export function canonicalDecimal(
  raw: string
): { negative: boolean; magnitude: string } | undefined {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw)
  if (!match) {
    return undefined
  }
  const intPart = match[2].replace(/^0+(?=\d)/, '')
  const fracPart = (match[3] ?? '').replace(/0+$/, '')
  const magnitude = fracPart ? `${intPart}.${fracPart}` : intPart
  return { negative: match[1] === '-' && magnitude !== '0', magnitude }
}

export function resolveScalePower(lang: string, token: string | undefined): number | undefined {
  if (!token) {
    return 0
  }
  const norm = token.normalize('NFKC').trim().toLowerCase()
  if (!norm || norm === '1') {
    return 0
  }
  const dict = SCALES_BY_LANG[figureLanguage(lang)]
  return dict && Object.hasOwn(dict, norm) ? dict[norm] : undefined
}

export function resolveUnitKind(unit: string, currency: string | undefined): UnitKind {
  const trimmed = unit.trim()
  if (currency && trimmed === currency.trim()) {
    return 'money'
  }
  const norm = trimmed.normalize('NFKC').toLowerCase()
  for (const kind of ['money', 'percent', 'shares', 'per_share'] as const) {
    if (UNIT_ALIASES[kind].has(norm)) {
      return kind
    }
  }
  return 'custom'
}

export function isRateTokenUnit(unit: TokenUnit | undefined): boolean {
  return unit === 'percent' || unit === 'bps'
}
