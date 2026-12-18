import metrics from '../../../../crates/loupist-knowledge/data/financial_metrics.v1.json' with { type: 'json' }
import issuers from '../../../../crates/loupist-knowledge/data/global_issuers.v1.json' with { type: 'json' }
import units from '../../../../crates/loupist-knowledge/data/number_scales_units.v1.json' with { type: 'json' }
import terms from '../../../../crates/loupist-knowledge/data/world_literals.v1.json' with { type: 'json' }
import { normalize, type Relationship } from '../../../shared/loupist/world-fields'
export { mentionsEndpoints } from '../../../shared/loupist/world-fields'

const numericTickers = new Set(
  issuers.flatMap((i) => i.listings.map((l) => l.ticker)).filter((s) => /^\d+$/.test(s))
)
const words = new Set(
  [
    ...Object.values(terms),
    ...Object.values(units.scales).flatMap((scales) => Object.keys(scales)),
    ...Object.values(units.units).flat()
  ].flatMap((s) => s.split(/[^\p{Alphabetic}]+/u))
)
const metricNames = new Set(
  Object.values(metrics)
    .flat()
    .map((s) => subjectWords(normalize(s)))
)

function subjectWords(name: string) {
  // East Asian magnitudes join the unit without a space, e.g. 조원, 億円 or 万股.
  return name
    .split(/[^\p{Alphabetic}]+/u)
    .map((part) => part.replace(/^[백천만억조佰仟百千万萬亿億兆]+/u, ''))
    .filter((word) => word && !words.has(word) && !name.includes(`${word}$`))
    .join(' ')
}

function entity(name: string) {
  if (!/\p{N}/u.test(name)) {
    return /\p{L}/u.test(name)
  }
  if (
    name === '3m' ||
    /^[bkm]\d+$/.test(name) ||
    /^0\d{3,5}$/.test(name) ||
    numericTickers.has(name)
  ) {
    return true
  }
  const subject = subjectWords(name)
  return !!subject && !metricNames.has(subject)
}

export function validRelationship(labels: Relationship) {
  const from = normalize(labels.from)
  const to = normalize(labels.to)
  const relation = normalize(labels.relation)
  return from !== to && entity(from) && entity(to) && /\p{L}/u.test(relation) && entity(relation)
}
