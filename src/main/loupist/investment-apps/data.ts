import { z } from 'zod'
import { isResponseObject, type Context } from './types'

import { tool, type AdapterTool } from './adapter-tool'
function record(value: unknown) {
  if (!isResponseObject(value)) {
    throw new Error('Invalid response.')
  }
  return value
}

async function filings(ctx: Context, cik: string, form: string | undefined, limit: number) {
  const data = record(
    await ctx.request(
      `https://data.sec.gov/submissions/CIK${cik.padStart(10, '0')}.json`,
      secHeaders(ctx)
    )
  )
  const recent = record(record(data.filings).recent)
  const column = (key: string): unknown[] => {
    const values = recent[key]
    if (!Array.isArray(values)) {
      throw new Error('Missing filings.')
    }
    return values
  }
  const results: Record<string, unknown>[] = []
  for (const [i, type] of column('form').entries()) {
    if (form && (form === '13F' ? !/^13F-HR(?:\/A)?$/.test(String(type)) : form !== type)) {
      continue
    }
    const accession = column('accessionNumber')[i]
    const document = column('primaryDocument')[i]
    if (typeof accession !== 'string' || typeof document !== 'string') {
      throw new Error('Invalid filing.')
    }
    const directory = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replaceAll('-', '')}/`
    results.push({
      form: type,
      accession,
      filingDate: column('filingDate')[i],
      reportDate: column('reportDate')[i],
      primaryDocument: directory + document,
      index: `${directory + accession}-index.html`
    })
    if (results.length === limit) {
      break
    }
  }
  return { cik, name: data.name, filings: results }
}
function secHeaders(ctx: Context) {
  return { headers: { 'User-Agent': `Loupist Desktop ${ctx.fields.SEC_CONTACT}` } }
}

export function dataTools(ctx: Context): AdapterTool[] {
  const limit = z.number().int().min(1).max(500).default(50)
  const cik = z.string().regex(/^\d{1,10}$/)
  const day = z.string().regex(/^\d{8}$/)
  const code = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
  switch (ctx.id) {
    case 'defillama-public':
      return [
        tool(
          'protocol_tvl',
          'Latest total value locked in USD by protocol slug. No observation timestamp supplied.',
          z.strictObject({ protocol: z.string().regex(/^[a-z0-9-]{1,80}$/) }),
          async ({ protocol }) => {
            const usd = z
              .number()
              .nonnegative()
              .parse(await ctx.request(`https://api.llama.fi/tvl/${protocol}`))
            return { protocol, usd, retrievedAt: new Date().toISOString() }
          }
        )
      ]
    case 'binance-public':
      return [
        tool(
          'spot_ticker',
          'Rolling 24-hour spot ticker for one Binance pair, e.g. BTCUSDT. Times in milliseconds.',
          z.strictObject({ symbol: z.string().regex(/^[A-Z0-9]{3,24}$/) }),
          async ({ symbol }) =>
            z
              .object({
                symbol: z.literal(symbol),
                lastPrice: z.string(),
                openPrice: z.string(),
                highPrice: z.string(),
                lowPrice: z.string(),
                volume: z.string(),
                openTime: z.number(),
                closeTime: z.number()
              })
              .parse(
                await ctx.request(
                  `https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${symbol}`
                )
              )
        )
      ]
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
            if (data.status !== '000' && data.status !== '013') {
              throw new Error('Disclosures unavailable.')
            }
            return data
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
            if (!data.StatisticSearch && record(data.RESULT).CODE !== 'INFO-200') {
              throw new Error('Series unavailable.')
            }
            return data
          }
        )
      ]
    case 'krx':
      return [
        tool(
          'daily_stocks',
          'KRX daily stock data for KOSPI or KOSDAQ on YYYYMMDD. Optional six-digit symbol.',
          z.strictObject({
            market: z.enum(['KOSPI', 'KOSDAQ']),
            date: day,
            symbol: z
              .string()
              .regex(/^\d{6}$/)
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
              throw new Error('Stocks unavailable.')
            }
            const rows = data.OutBlock_1.filter(
              (row) => !p.symbol || record(row).ISU_CD === p.symbol
            )
            return { total: rows.length, rows: rows.slice(p.offset, p.offset + p.limit) }
          }
        )
      ]
    default:
      throw new Error('Unknown data source.')
  }
}

export async function verifyData(ctx: Context) {
  const samples: Record<string, Record<string, unknown>> = {
    'defillama-public': { protocol: 'aave' },
    'binance-public': { symbol: 'BTCUSDT' },
    sec: { cik: '320193', limit: 1 },
    fred: { series_id: 'GDP', limit: 1 },
    dart: { page_count: 1 },
    ecos: {
      table: '722Y001',
      cycle: 'M',
      start: '202401',
      end: '202402',
      items: ['0101000'],
      limit: 1
    },
    krx: { date: '20240102', market: 'KOSPI', limit: 1 }
  }
  await dataTools(ctx)[0]!.run(samples[ctx.id])
}
