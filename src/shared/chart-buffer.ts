import type { ChartBar } from './rpc-contract/chart-params'

const size = 256
type Pages = { chunks: ChartBar[][]; offset: number }
const pages = new WeakMap<ChartBar[], Pages>()

function split(bars: ChartBar[]): Pages {
  const chunks: ChartBar[][] = []
  for (let i = 0; i < bars.length; i += size) {
    chunks.push(bars.slice(i, i + size))
  }
  const result = { chunks, offset: 0 }
  pages.set(bars, result)
  return result
}

// Keep indexed reads and array methods local. Only plain slices cross worker boundaries.
function view({ chunks, offset }: Pages, length: number): ChartBar[] {
  const get = (index: number) =>
    chunks[Math.floor((index + offset) / size)][(index + offset) % size]
  const indexOf = (key: PropertyKey) => {
    if (typeof key !== 'string') {
      return -1
    }
    const i = Number(key)
    return Number.isInteger(i) && i >= 0 && i < length && String(i) === key ? i : -1
  }
  function slice(start = 0, end = length) {
    const bound = (i: number) => Math.max(0, Math.min(length, i < 0 ? length + i : i))
    const result: ChartBar[] = []
    const limit = bound(Math.trunc(end)) + offset
    for (let i = bound(Math.trunc(start)) + offset; i < limit;) {
      const chunk = chunks[Math.floor(i / size)]
      const at = i % size
      const n = Math.min(size - at, limit - i)
      for (let j = at; j < at + n; j++) {
        result.push(chunk[j])
      }
      i += n
    }
    return result
  }
  function* iterate() {
    for (let i = 0; i < length; i++) {
      yield get(i)
    }
  }
  const bars = new Proxy<ChartBar[]>([], {
    get(target, key, receiver) {
      if (key === 'length') {
        return length
      }
      if (key === 'slice') {
        return slice
      }
      if (key === Symbol.iterator) {
        return iterate
      }
      const index = indexOf(key)
      return index < 0 ? Reflect.get(target, key, receiver) : get(index)
    },
    has: (target, key) => indexOf(key) >= 0 || Reflect.has(target, key),
    ownKeys: () => [...Array.from({ length }, (_, i) => String(i)), 'length'],
    getOwnPropertyDescriptor(target, key) {
      const index = indexOf(key)
      return index < 0
        ? Reflect.getOwnPropertyDescriptor(target, key)
        : { value: get(index), configurable: true, enumerable: true }
    },
    set: () => false,
    deleteProperty: () => false
  })
  pages.set(bars, { chunks, offset })
  return bars
}

export function replaceChartTail(
  bars: ChartBar[],
  from: number,
  incoming: ChartBar[],
  drop = 0,
  first?: ChartBar
): ChartBar[] {
  if (!drop && !first && !incoming.length && from === bars.length) {
    return bars
  }
  if (from < 4096) {
    const result = bars.slice(drop, drop + from).concat(incoming)
    if (from && first) {
      result[0] = first
    }
    return result
  }
  const prior = pages.get(bars) ?? split(bars)
  const start = prior.offset + drop
  const offset = start % size
  const end = start + from
  const chunks = prior.chunks.slice(Math.floor(start / size), Math.floor(end / size))
  const tail = bars.slice(drop + from - (end % size), drop + from).concat(incoming)
  for (let i = 0; i < tail.length; i += size) {
    chunks.push(tail.slice(i, i + size))
  }
  if (first) {
    chunks[0] = chunks[0].slice()
    chunks[0][offset] = first
  }
  return view({ chunks, offset }, from + incoming.length)
}

export function plainChartBars(bars: ChartBar[]) {
  return pages.has(bars) ? bars.slice() : bars
}
