import { maxBars } from '../../../../shared/rpc-contract/chart-params'
import {
  parseLocalPriceSeries,
  type LocalPriceSeries,
  type ParsedPriceSeriesResult
} from './local-price-series-parser'

async function parse(file: File): Promise<ParsedPriceSeriesResult> {
  const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader()
  let pending = '',
    header = '',
    quoted = false,
    start = 0
  let result: LocalPriceSeries | undefined
  for (;;) {
    const { done, value } = await reader.read()
    pending += value ?? ''
    if (!header && /^\s*[[{]/.test(pending)) {
      return parseLocalPriceSeries(file.name, await file.text())
    }
    let end = 0
    for (let i = start; i < pending.length; i++) {
      const c = pending[i]
      if (c === '"') {
        quoted = !quoted
      }
      if (!quoted && (c === '\n' || c === '\r')) {
        if (!header && pending.slice(0, i).trim()) {
          header = pending.slice(0, i).concat('\n')
        }
        end = i + 1
      }
    }
    if (done) {
      end = pending.length
    }
    if (!done && (!header || end < 256 * 1024)) {
      start = pending.length
      continue
    }
    const text = pending.slice(0, end).trim()
    if (text) {
      const part = parseLocalPriceSeries(file.name, (result ? header : '') + text)
      if (!part.ok) {
        return { ...part, row: part.row && part.row + (result?.bars.length ?? 0) }
      }
      if (!result) {
        result = part
      } else {
        if (result.bars.length + part.bars.length > maxBars) {
          return { ok: false, code: 'expected' }
        }
        if (result.bars.at(-1)!.timestamp >= part.bars[0].timestamp) {
          return { ok: false, code: 'invalid', row: result.bars.length + 1 }
        }
        for (const bar of part.bars) {
          result.bars.push(bar)
        }
      }
    }
    pending = pending.slice(end)
    start = pending.length
    if (done) {
      return result ? { ...result, ok: true } : { ok: false, code: 'expected' }
    }
  }
}
self.onmessage = ({ data }: MessageEvent<File>) => {
  void parse(data).then(
    (result) => self.postMessage(result),
    () => self.postMessage({ ok: false, code: 'bad' })
  )
}
