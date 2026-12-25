import { isResponseObject, type Context } from './types'
export function record(value: unknown) {
  if (!isResponseObject(value)) {
    throw new Error('Invalid response.')
  }
  return value
}

export async function filings(ctx: Context, cik: string, form: string | undefined, limit: number) {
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
  const name = data.name,
    exchanges = data.exchanges
  if (
    typeof name === 'string' &&
    Array.isArray(data.tickers) &&
    Array.isArray(exchanges) &&
    data.tickers.length === exchanges.length
  ) {
    ctx.hints?.(
      data.tickers.flatMap((ticker, i) => {
        const mic = new Map([
          ['Nasdaq', 'XNAS'],
          ['NYSE', 'XNYS'],
          ['NYSE American', 'XASE']
        ]).get(exchanges[i])
        return typeof ticker === 'string' && mic
          ? [{ ticker, name, mic, source: `sec:${cik}` }]
          : []
      })
    )
  }
  return { cik, name: data.name, filings: results }
}
export function secHeaders(ctx: Context) {
  return { headers: { 'User-Agent': `Loupist Desktop ${ctx.fields.SEC_CONTACT}` } }
}
