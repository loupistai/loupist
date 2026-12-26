import { z } from 'zod'
import { cryptoDataTools } from './crypto-data'
import { isResponseObject, VerificationError, type Context } from './types'

import { tool, type AdapterTool } from './adapter-tool'
import { filings, secHeaders, record } from './sec-filings'
export function dataTools(ctx: Context): AdapterTool[] {
  const limit = z.number().int().min(1).max(500).default(50)
  const cik = z.string().regex(/^\d{1,10}$/)
  const day = z.string().regex(/^\d{8}$/)
  const code = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
  switch (ctx.id) {
    case 'defillama-public':
    case 'binance-public':
      return cryptoDataTools(ctx)
    case 'sec':
      return [
        tool(
          'filings',
          'Recent SEC filings for a CIK, optionally filtered by form.',
          z.strictObject({ cik, form: z.string().max(32).optional(), limit }),
          (p) => filings(ctx, p.cik, p.form, p.limit)
        ),
        tool(
          'filings_13f',
          'Recent 13F-HR filings and amendments with links to holdings tables on each filing index.',
          z.strictObject({ cik, limit }),
          (p) => filings(ctx, p.cik, '13F', p.limit)
        ),
        tool(
          'xbrl_facts',
          'Company XBRL facts for a taxonomy concept such as us-gaap Assets.',
          z.strictObject({ cik, taxonomy: code.default('us-gaap'), concept: code, limit }),
          async (p) => {
            const data = record(
              await ctx.request(
                `https://data.sec.gov/api/xbrl/companyconcept/CIK${p.cik.padStart(10, '0')}/${
                  p.taxonomy
                }/${p.concept}.json`,
                secHeaders(ctx)
              )
            )
            const units = Object.fromEntries(
              Object.entries(record(data.units)).map(([unit, facts]) => [
                unit,
                Array.isArray(facts) ? facts.slice(-p.limit) : []
              ])
            )
            return { ...data, units }
          }
        )
      ]
    case 'fred':
      return [
        tool(
          'series_observations',
          'FRED observations, most recent first. Optional dates use YYYY-MM-DD.',
          z.strictObject({
            series_id: z.string().regex(/^[\w.-]{1,80}$/),
            observation_start: z.iso.date().optional(),
            observation_end: z.iso.date().optional(),
            limit
          }),
          async (p) => {
            const params = new URLSearchParams({
              file_type: 'json',
              api_key: ctx.fields.FRED_API_KEY,
              sort_order: 'desc'
            })
            for (const [key, value] of Object.entries(p)) {
              if (value !== undefined) {
                params.set(key, String(value))
              }
            }
            const data = record(
              await ctx.request(`https://api.stlouisfed.org/fred/series/observations?${params}`)
            )
            if (!Array.isArray(data.observations)) {
              throw new Error('Series unavailable.')
            }
            return data
          }
        )
      ]
    case 'dart':
      return [
        tool(
          'disclosures',
          'OpenDART filing search. Use YYYYMMDD dates and an optional eight-digit corporate code.',
          z.strictObject({
            corp_code: z
              .string()
              .regex(/^\d{8}$/)
              .optional(),
            bgn_de: day.optional(),
            end_de: day.optional(),
            page_no: z.number().int().min(1).default(1),
            page_count: z.number().int().min(1).max(100).default(20)
          }),
          async (p) => {
            const params = new URLSearchParams({ crtfc_key: ctx.fields.DART_API_KEY })
            for (const [key, value] of Object.entries(p)) {
              if (value !== undefined) {
                params.set(key, String(value))
              }
            }
            const data = record(
              await ctx.request(`https://opendart.fss.or.kr/api/list.json?${params}`)
            )
            switch (data.status) {
              case '000':
                if (Array.isArray(data.list)) {
                  ctx.hints?.(
                    data.list.flatMap((r) => {
                      if (
                        !isResponseObject(r) ||
                        typeof r.corp_name !== 'string' ||
                        typeof r.stock_code !== 'string' ||
                        typeof r.corp_code !== 'string'
                      ) {
                        return []
                      }
                      const mic =
                        r.corp_cls === 'Y' ? 'XKRX' : r.corp_cls === 'K' ? 'XKOS' : undefined
                      return mic
                        ? [
                            {
                              name: r.corp_name,
                              ticker: r.stock_code,
                              mic,
                              source: `dart:${r.corp_code}`
                            }
                          ]
                        : []
                    })
                  )
                }
                return data
              case '013':
                return data
              case '010':
              case '011':
              case '901':
                throw new VerificationError('AUTH')
              case '012':
              case '101':
                throw new VerificationError('ACCESS')
              case '800':
              case '900':
                throw new VerificationError('SERVICE')
              default:
                throw new Error('Disclosures unavailable.')
            }
          }
        )
      ]
    case 'ecos':
      return [
        tool(
          'statistics',
          'Bank of Korea ECOS time series by table, cycle and dates, e.g. 722Y001 M 202401 202412 0101000.',
          z.strictObject({
            table: code,
            cycle: z.enum(['A', 'S', 'Q', 'M', 'SM', 'D']),
            start: code,
            end: code,
            items: z.array(code).max(4).default([]),
            limit
          }),
          async (p) => {
            const path = [
              ctx.fields.ECOS_API_KEY,
              'json',
              'kr',
              1,
              p.limit,
              p.table,
              p.cycle,
              p.start,
              p.end,
              ...p.items
            ]
            const data = record(
              await ctx.request(`https://ecos.bok.or.kr/api/StatisticSearch/${path.join('/')}`)
            )
            if (!data.StatisticSearch) {
              const code = record(data.RESULT).CODE
              if (code === 'INFO-100') {
                throw new VerificationError('AUTH')
              }
              if (code !== 'INFO-200') {
                throw new Error('Series unavailable.')
              }
            }
            return data
          }
        )
      ]
    case 'krx':
      return [
        tool(
          'daily_stocks',
          'KRX daily stock data for KOSPI or KOSDAQ on YYYYMMDD. Optional six-character symbol.',
          z.strictObject({
            market: z.enum(['KOSPI', 'KOSDAQ']),
            date: day,
            symbol: z
              .string()
              .trim()
              .toUpperCase()
              .regex(/^[0-9A-Z]{6}$/)
              .optional(),
            limit,
            offset: z.number().int().nonnegative().default(0)
          }),
          async (p) => {
            const route = p.market === 'KOSPI' ? 'stk_bydd_trd' : 'ksq_bydd_trd'
            const data = record(
              await ctx.request(
                `https://data-dbg.krx.co.kr/svc/apis/sto/${route}?basDd=${p.date}`,
                { headers: { AUTH_KEY: ctx.fields.KRX_API_KEY } }
              )
            )
            if (!Array.isArray(data.OutBlock_1)) {
              throw new VerificationError('ACCESS')
            }
            const rows = data.OutBlock_1.filter(
              (row) => !p.symbol || record(row).ISU_CD === p.symbol
            )
            const selected = rows.slice(p.offset, p.offset + p.limit)
            ctx.hints?.(
              selected.flatMap((r) =>
                isResponseObject(r) && typeof r.ISU_NM === 'string' && typeof r.ISU_CD === 'string'
                  ? [
                      {
                        name: r.ISU_NM,
                        ticker: r.ISU_CD,
                        mic: p.market === 'KOSPI' ? 'XKRX' : 'XKOS',
                        source: 'krx'
                      }
                    ]
                  : []
              )
            )
            return { total: rows.length, rows: selected }
          }
        )
      ]
    default:
      throw new Error('Unknown data source.')
  }
}

const samples = new Map<
  string,
  { input: Record<string, unknown>; alternate?: Record<string, unknown> }
>([
  ['defillama-public', { input: { protocol: 'aave' } }],
  ['binance-public', { input: { symbol: 'BTCUSDT' } }],
  ['sec', { input: { cik: '320193', limit: 1 } }],
  ['fred', { input: { series_id: 'GDP', limit: 1 } }],
  ['dart', { input: { page_count: 1 } }],
  [
    'ecos',
    {
      input: {
        table: '722Y001',
        cycle: 'M',
        start: '202401',
        end: '202402',
        items: ['0101000'],
        limit: 1
      }
    }
  ],
  // KRX approves access to each market separately.
  [
    'krx',
    { input: { date: '20240102', market: 'KOSPI', limit: 1 }, alternate: { market: 'KOSDAQ' } }
  ]
])

export async function verifyData(ctx: Context) {
  const sample = samples.get(ctx.id)
  const [probe] = dataTools(ctx)
  if (!sample || !probe) {
    throw new Error('Missing data source probe.')
  }
  try {
    await probe.run(sample.input)
  } catch (error) {
    if (
      !sample.alternate ||
      !(
        (error instanceof VerificationError && error.reason === 'ACCESS') ||
        (error instanceof Error && error.message === 'Unauthorized')
      )
    ) {
      throw error
    }
    await probe.run({ ...sample.input, ...sample.alternate })
  }
}
