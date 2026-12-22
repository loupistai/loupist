import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils'
import { parseCsv } from '../editor/csv/document/csv-parse'
import {
  ChartBarSchema,
  maxBars,
  type ChartBar
} from '../../../../shared/rpc-contract/chart-params'

export type LocalPriceSeries = { objectId: string; source: string; bars: ChartBar[] }
export type ParsedPriceSeriesResult =
  | ({ ok: true } & LocalPriceSeries)
  | { ok: false; code: 'expected' | 'invalid' | 'bad'; row?: number }

function csv(text: string) {
  const { rows } = parseCsv(text, ',', {
    maxCells: 1_000_000,
    maxColumns: 4096,
    onField(start, end) {
      // The editor tolerates unfinished quotes; imports must never join or shift numeric columns.
      const field = text.slice(start, end)
      if (field.includes('"') && !/^"(?:[^"]|"")*"$/.test(field)) {
        throw new Error('Invalid CSV quoting')
      }
    }
  })
  const [header, ...records] = rows.filter((fields) => fields.length > 1 || fields[0].trim())
  const keys = header.map((name) => name.trim().toLowerCase())
  if (keys.includes('') || new Set(keys).size !== keys.length) {
    throw new Error('Ambiguous CSV header')
  }
  return records.map((fields) => {
    if (fields.length !== keys.length) {
      throw new Error('CSV row width mismatch')
    }
    return Object.fromEntries(keys.map((key, index) => [key, fields[index].trim()]))
  })
}

function chartFileId(name: string) {
  if (name.length <= 106 && /\.(csv|json)$/iu.test(name)) {
    return name
  }
  const digest = bytesToHex(sha256(utf8ToBytes(name))).slice(0, 16)
  return `${Array.from(name).slice(0, 40).join('')}… ${digest}`
}

export function parseLocalPriceSeries(fileName: string, text: string): ParsedPriceSeriesResult {
  try {
    const trimmed = text.trim()
    const parsed: unknown =
      trimmed.startsWith('[') || trimmed.startsWith('{') ? JSON.parse(trimmed) : csv(trimmed)
    const rows = parsed && typeof parsed === 'object' && 'bars' in parsed ? parsed.bars : parsed
    if (!Array.isArray(rows) || !rows.length || rows.length > maxBars) {
      return {
        ok: false,
        code: 'expected'
      }
    }
    const bars: ChartBar[] = []
    for (const row of rows) {
      const date = row?.date
      const timestamp =
        typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(date) : Number.NaN
      const value = (key: string) => {
        const n: unknown = row?.[key]
        if (n == null || n === '') {
          return undefined
        }
        return typeof n === 'string' &&
          /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(n.trim())
          ? Number(n)
          : n
      }
      const result = ChartBarSchema.safeParse({
        timestamp,
        open: value('open'),
        high: value('high'),
        low: value('low'),
        close: value('close'),
        volume: value('volume')
      })
      if (
        !result.success ||
        new Date(timestamp).toISOString().slice(0, 10) !== date ||
        timestamp <= (bars.at(-1)?.timestamp ?? -1)
      ) {
        return {
          ok: false,
          code: 'invalid',
          row: bars.length + 1
        }
      }
      bars.push(result.data)
    }
    const source = fileName
      .normalize()
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
      .trim()
    if (!source || source.length > 512) {
      throw new Error('Invalid filename')
    }
    return { ok: true, objectId: chartFileId(source), source, bars }
  } catch {
    return { ok: false, code: 'bad' }
  }
}
