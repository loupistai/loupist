import registry from '../../../crates/loupist-knowledge/data/venues.json'

const exchanges = new Map(Object.entries(registry.venues))
const suffixes = new Map(Object.entries(registry.suffixes))
const segments = new Map(Object.entries(registry.segments))
const operating = new Map(
  [...segments].flatMap(([parent, children]) => children.map((mic) => [mic, parent] as const))
)
// OpenFIGI exchange codes and ticker suffixes occupy separate namespaces.
const locations = new Map(Object.entries(registry.openFigi))
const scoped = new Map(Object.entries(registry.scopedOpenFigi))
const mics = new Set([
  ...exchanges.values(),
  ...suffixes.values(),
  ...locations.values(),
  ...scoped.values(),
  ...segments.keys(),
  ...operating.keys()
])

export function marketMic(value: string) {
  const code = value.replace(/[a-z]/g, (letter) => letter.toUpperCase())
  return exchanges.get(code) ?? (/^[A-Z0-9]{4}$/.test(code) ? code : undefined)
}

export function suffixMic(suffix: string) {
  return suffixes.get(suffix)
}

export function knownMic(code: string) {
  return mics.has(code)
}

export function secMic(exchange: unknown) {
  return typeof exchange === 'string' && registry.sec.includes(exchange)
    ? exchanges.get(exchange.toUpperCase())
    : undefined
}

export function openFigiTicker(value: string, mic?: string) {
  return mic && registry.unpaddedTickers.includes(mic) && /^0+[1-9]\d*$/.test(value)
    ? value.replace(/^0+/, '')
    : value
}

export function segmentMics(mic?: string): readonly string[] | undefined {
  return mic ? segments.get(mic) : undefined
}

export function operatingMic(mic?: string) {
  return mic ? (operating.get(mic) ?? mic) : undefined
}

export function verifiedMic(
  candidate: { micCode?: string; exchCode?: string | null },
  requested?: string
) {
  const { micCode, exchCode } = candidate
  // Country composites are evidence only for the corresponding scoped request.
  if (!micCode && requested && exchCode && scoped.get(exchCode) === requested) {
    return requested
  }
  const mapped = exchCode ? locations.get(exchCode) : undefined
  const parent = mapped && operating.get(mapped)
  if (parent) {
    if (micCode && micCode !== mapped && micCode !== parent) {
      return
    }
    return requested === mapped ? mapped : parent
  }
  const mic = mapped ?? (exchCode && knownMic(exchCode) ? exchCode : undefined)
  if (micCode && mic && micCode !== mic) {
    return
  }
  return micCode || mic || undefined
}
