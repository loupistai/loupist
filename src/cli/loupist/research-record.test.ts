import { expect, it, vi, afterEach } from 'vitest'
import { formatCliError } from '../output/cli-error'
import { RuntimeClient } from '../runtime/client'
import { RuntimeClientError, RuntimeRpcFailureError } from '../runtime/connection/types'
import { recordResearch } from './research-record'
import { prepareResearch } from './research-record-input'
import { workspaceHandlers } from './workspace'

const input = JSON.stringify({
  title: 'Report',
  quotes: ['Aster supplies Beryl'],
  world: [{ from: 'Aster', relation: 'supplies', to: 'Beryl', quote: 1 }],
  lens: {
    id: 'note/aster',
    title: 'Aster',
    revision: 0,
    heading: 'Supply',
    claims: [{ text: 'Supply', quotes: [1] }]
  }
})
const disabled = new RuntimeRpcFailureError({
  id: 'test',
  ok: false,
  _meta: { runtimeId: 'test' },
  error: { code: 'internal_error', message: 'Knowledge is turned off for this chat.' }
})

it('preserves definitive refusals and the distinction between unsent and interrupted writes', async () => {
  const record = (error: Error) =>
    recordResearch(
      {
        call: async () => {
          throw error
        }
      },
      'id:test',
      'req',
      input
    )
  for (const reason of [
    disabled,
    new RuntimeClientError('runtime_unavailable', 'offline', { requestSent: false }),
    new Error('setup-required')
  ]) {
    await expect(record(reason)).rejects.toBe(reason)
  }
  for (const reason of [
    new RuntimeClientError('runtime_unavailable', 'disconnect'),
    new RuntimeRpcFailureError({
      id: 'test',
      ok: false,
      _meta: { runtimeId: 'test' },
      error: { code: 'runtime_error', message: 'Storage timeout' }
    })
  ]) {
    await expect(record(reason)).resolves.toEqual({
      status: 'failed',
      requestId: 'req',
      lens: { status: 'error', error: 'unconfirmed' },
      world: [{ status: 'skipped' }],
      worldOmitted: false,
      summary: {
        requested: { lens: true, world: 1 },
        committed: { lens: false, world: 0 },
        failed: { lens: 1, world: 0 },
        skipped: { world: 1 }
      }
    })
  }
})

it('keeps confirmed receipts and a subsequent refusal recoverable by request ID', async () => {
  const client = new RuntimeClient('unused', 1000, null, null)
  vi.spyOn(client, 'call')
    .mockResolvedValueOnce({
      id: 'one',
      ok: true,
      result: { status: 'saved' },
      _meta: { runtimeId: 'test' }
    })
    .mockRejectedValueOnce(disabled)
  const result = await recordResearch(client, 'id:test', 'req-1', input)
  expect(result).toEqual({
    requestId: 'req-1',
    status: 'partial',
    lens: {
      status: 'saved',
      citationIds: [expect.stringMatching(/^q-[a-f0-9]{32}$/)]
    },
    world: [{ status: 'error', error: 'Knowledge is turned off for this chat.' }],
    worldOmitted: false,
    summary: {
      requested: { lens: true, world: 1 },
      committed: { lens: true, world: 0 },
      failed: { lens: 0, world: 1 },
      skipped: { world: 0 }
    }
  })
  const message = formatCliError(
    new RuntimeClientError('knowledge_record_incomplete', 'Partial', result)
  )
  expect(JSON.parse(message.slice(message.indexOf('{')))).toEqual(result)
})

afterEach(() => vi.unstubAllEnvs())

it.each([
  ['record', 'request-id'],
  ['recall', 'library']
])('rejects explicitly empty %s flags before doing work', async (action, flag) => {
  for (const key of [
    'ORCA_STRUCTURED_SESSION',
    'ORCA_AGENT_SESSION_ID',
    'ORCA_AGENT_SESSION_CALLER_TOKEN',
    'ORCA_AGENT_SESSION_SPAWN_TOKEN'
  ]) {
    vi.stubEnv(key, undefined)
  }
  const flags = new Map<string, string | boolean>([
    [flag, ''],
    ['query', 'Aster'],
    ['stdin', true]
  ])
  const client = new RuntimeClient('unused', 1000, null, null)
  await expect(
    workspaceHandlers[`knowledge ${action}`]({ client, flags, cwd: '.', json: true })
  ).rejects.toMatchObject({
    code: 'invalid_argument',
    message: expect.stringContaining(`--${flag}`)
  })
})

it('validates grounded figures, scale language, and lens.markdown replacement', () => {
  expect(() =>
    prepareResearch(
      'id:test',
      'req-bad-fig',
      JSON.stringify({
        title: 'Earnings',
        quotes: ['Revenue rose to $42.5 billion.'],
        figures: [
          {
            entity: 'Aster',
            period: '2025-Q1',
            metric: 'revenue',
            value: '99.1',
            unit: 'USD',
            currency: 'USD',
            scope: 'group',
            basis: 'reported',
            lang: 'en',
            scale: 'billion',
            quote: 1
          }
        ]
      })
    )
  ).toThrowError(
    expect.objectContaining({ data: expect.objectContaining({ reason: 'ungrounded_figure' }) })
  )

  expect(() =>
    prepareResearch(
      'id:test',
      'req-bad-scale',
      JSON.stringify({
        title: 'Earnings',
        quotes: ['Revenue rose to $42.5 billion.'],
        figures: [
          {
            entity: 'Aster',
            period: '2025-Q1',
            metric: 'revenue',
            value: '42.5',
            unit: 'USD',
            currency: 'USD',
            scope: 'group',
            basis: 'reported',
            scale: 'billion',
            quote: 1
          }
        ]
      })
    )
  ).toThrowError(
    expect.objectContaining({
      data: expect.objectContaining({ reason: 'ambiguous_scale_language' })
    })
  )

  const prepared = prepareResearch(
    'id:test',
    'req-ok',
    JSON.stringify({
      title: 'Aster Q1',
      url: 'https://example.org/aster-q1',
      publisher: 'Aster',
      quotes: ['Revenue rose to $42.5 billion in Q1.'],
      figures: [
        {
          entity: 'Aster',
          period: '2025-Q1',
          metric: 'revenue',
          value: '42.5',
          unit: 'USD',
          currency: 'USD',
          scope: 'group',
          basis: 'reported',
          lang: 'en',
          scale: 'billion',
          quote: 1
        }
      ],
      lens: {
        id: 'entity/aster',
        title: 'Aster',
        revision: 2,
        op: 'replace',
        heading: 'Q1 takeaway',
        summary: 'Updated Q1 revenue synthesis.',
        markdown:
          'Top line expanded sharply.[^q-existing][^1]\n\n### Watchpoint\nCheck Q2 margin guide.[^1]'
      }
    })
  )
  expect(prepared.proposals).toEqual([])
  expect(prepared.ingestRequest).toMatchObject({
    action: 'ingest',
    title: 'Aster Q1',
    url: 'https://example.org/aster-q1',
    publisher: 'Aster'
  })
  expect(prepared.citationIds).toHaveLength(1)
  const citationId = prepared.citationIds![0]
  expect(prepared.page?.lens).toMatchObject({
    action: 'page.patch',
    id: 'entity/aster',
    expectedRevision: 2,
    input: {
      summary: 'Updated Q1 revenue synthesis.',
      sections: [
        {
          op: 'replace',
          heading: 'Q1 takeaway',
          markdown: `Top line expanded sharply.[^q-existing][^${citationId}]\n\n### Watchpoint\nCheck Q2 margin guide.[^${citationId}]`
        }
      ]
    }
  })

  expect(() =>
    prepareResearch(
      'id:test',
      'req-bad-ref-on-create',
      JSON.stringify({
        title: 'Aster Q1',
        quotes: ['Revenue rose to $42.5 billion in Q1.'],
        lens: {
          id: 'entity/aster',
          title: 'Aster',
          revision: 0,
          heading: 'Q1 takeaway',
          markdown: 'Top line expanded sharply.[^q-existing][^1]'
        }
      })
    )
  ).toThrowError(
    expect.objectContaining({ data: expect.objectContaining({ reason: 'invalid_quote' }) })
  )

  for (const [quote, value] of [
    ['Revenue rose to $42.5 billion in Q1.', '-42.5'],
    ['Filed for fiscal year 2010 results.', '10.0']
  ]) {
    expect(() =>
      prepareResearch(
        'id:test',
        'req-bad-num',
        JSON.stringify({
          title: 'Boundary',
          quotes: [quote],
          figures: [
            {
              entity: 'Aster',
              period: '2025-Q1',
              metric: 'revenue',
              value,
              unit: 'USD',
              currency: 'USD',
              scope: 'group',
              basis: 'reported',
              quote: 1
            }
          ]
        })
      )
    ).toThrowError(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'ungrounded_figure' }) })
    )
  }

  expect(() =>
    prepareResearch(
      'id:test',
      'req-hex-url',
      JSON.stringify({
        title: 'Hex URL',
        url: `https://example.org/doc/${'a'.repeat(64)}`,
        quotes: ['Revenue rose to $42.5 billion in Q1.'],
        figures: [
          {
            entity: 'Aster',
            period: '2025-Q1',
            metric: 'revenue',
            value: '42.5',
            unit: 'USD',
            currency: 'USD',
            scope: 'group',
            basis: 'reported',
            lang: 'en',
            scale: 'billion',
            quote: 1
          }
        ]
      })
    )
  ).toThrowError(
    expect.objectContaining({ data: expect.objectContaining({ reason: 'invalid_world_url' }) })
  )
})

it('rejects ungrounded signs, scales, currencies, units, and split numbers while accepting valid figures', () => {
  const baseRow = {
    entity: 'Aster',
    period: '2025-Q1',
    metric: 'operating_income',
    value: '42.5',
    unit: 'USD',
    currency: 'USD',
    scope: 'group',
    basis: 'reported',
    lang: 'en',
    scale: 'million',
    quote: 1
  }
  const rate = (extra: Partial<typeof baseRow> = {}): Partial<typeof baseRow> => ({
    metric: 'revenue_growth',
    unit: '%',
    currency: undefined,
    scale: undefined,
    ...extra
  })
  const rejectCases: [string, Partial<typeof baseRow>][] = [
    ['Operating income was \u221242.5 million USD.', {}],
    ['Operating income was \u2212\u00a042.5 million USD.', {}],
    ['Operating income was -42.5 million USD.', {}],
    ['Operating income was - 42.5 million USD.', {}],
    ['Operating income was \uff0d 42.5 million USD.', {}],
    ['Operating income was \u201342.5 million USD.', {}],
    ['Operating income was ($42.5 million).', {}],
    ['Operating income was (USD 42.5 million, restated).', {}],
    ['Operating income was +42.5 million USD.', { value: '-42.5' }],
    ['Operating income was USD 42.5 million.', { scale: 'billion' }],
    ['Operating income was USD 42.5 million.', { scale: undefined }],
    ['Operating income was 42.5 B USD.', { scale: undefined }],
    ['(in millions) Operating income was 42.5.', { scale: undefined }],
    ['영업이익은 42.5억원이었다.', { scale: undefined }],
    ['Operating income was 42.5 billion USD.', { lang: 'ko', scale: undefined }],
    ['Operating income was EUR 42.5 million.', {}],
    ['Operating income was EUR\u00a042.5\u00a0million.', { scale: undefined }],
    ['Operating income was EUR\n42.5 million.', {}],
    ['Operating income was EUR -42.5 million.', { value: '-42.5' }],
    ['Gross margin was 42.5%.', {}],
    ['Gross margin was 42.5\u00a0%.', { scale: undefined }],
    ['The values were 4, 2.5 and 9.', {}],
    ['The value was 4,2.5.', {}],
    [
      'Betriebsergebnis war 42.500 Mio. EUR.',
      { unit: 'EUR', currency: 'EUR', lang: 'de', scale: 'mio.' }
    ],
    [
      'Betriebsergebnis war 42,500 Mio. EUR.',
      { value: '42500', unit: 'EUR', currency: 'EUR', lang: 'de', scale: 'mio.' }
    ],
    ['Operating income was \u22121\u202f042.5 million USD.', {}],
    ['Operating income was \u2212.5 million USD.', { value: '5' }],
    ['Operating income was \u2212.5 million USD.', { value: '0.5' }],
    ['Operating income was USD 1\u00a0234.5 million.', { value: '234.5' }],
    ['Operating income was 1\u00a042.5 million USD.', {}],
    ['Operating income was 42.5 million US dollars.', { unit: 'EUR', currency: 'EUR' }],
    ['Operating income was 42.5 in €.', { scale: undefined }],
    ['Operating income was 42.5 in US$.', { scale: undefined, unit: 'EUR', currency: 'EUR' }],
    ['Operating income was 42.5 in C$.', { scale: undefined }],
    [
      '단위: 백만 US dollars, 영업이익 42.5',
      { unit: 'EUR', currency: 'EUR', lang: 'ko', scale: '백만' }
    ],
    [
      '단위: 백만 미 달러, 영업이익 42.5',
      { unit: 'EUR', currency: 'EUR', lang: 'ko', scale: '백만' }
    ],
    [
      '단위: 주당 원, 영업이익 42.5',
      { scale: undefined, unit: 'per share', currency: 'EUR', lang: 'ko' }
    ],
    ['Operating income was 1.5e\u22123 USD.', { scale: undefined, value: '1.5' }],
    ['Operating income was 1.5e\u22123 USD.', { scale: undefined, value: '-3' }],
    ['Gross margin (%) 42.5', { scale: undefined }],
    ['Gross margin (2025, %) was 42.5.', { scale: undefined }],
    ['Gross margin (Q1 %) was 42.5', { scale: undefined }],
    ['Spread (Q1, bps) was 42.5.', { scale: undefined }],
    ['주당 42.5원', { scale: undefined, unit: 'KRW', currency: 'KRW', lang: 'ko' }],
    [
      '주당순이익은 42.5% 증가했다.',
      { scale: undefined, metric: 'eps', unit: 'per share', currency: 'KRW', lang: 'ko' }
    ],
    [
      '주당순이익은 42.5% 증가한 123원이다.',
      { scale: undefined, metric: 'eps', unit: 'per share', currency: 'KRW', lang: 'ko' }
    ],
    [
      '주당순이익은 42.5 (%) 증가했다.',
      { scale: undefined, metric: 'eps', unit: 'per share', currency: 'KRW', lang: 'ko' }
    ],
    [
      '一株当たり利益は42.5%増加した。',
      { scale: undefined, metric: 'eps', unit: 'per share', currency: 'JPY', lang: 'ja' }
    ],
    [
      '每股收益同比增长42.5%。',
      { scale: undefined, metric: 'eps', unit: 'per share', currency: 'CNY', lang: 'zh-Hans' }
    ],
    ['Operating loss: (1\u202f042.5 million in USD).', { value: '1042.5' }],
    ['Operating loss: (.5 million in US dollars).', { value: '0.5' }],
    ['Operating loss: (1042.5 million in USD).', { value: '1042.5' }],
    ['Operating loss: (42.5 in USD).', { scale: undefined }],
    ['영업이익 3천만 원', { value: '3', scale: '천', unit: 'KRW', currency: 'KRW', lang: 'ko' }],
    ['영업손실 (3천 원)', { value: '3', scale: '천', unit: 'KRW', currency: 'KRW', lang: 'ko' }],
    [
      'Revenue grew 42.5% in USD.',
      { metric: 'revenue_growth', scale: undefined, unit: '%', currency: 'EUR' }
    ],
    [
      'Revenue grew 42.5% in USD.',
      { metric: 'revenue', scale: undefined, unit: 'USD', currency: 'USD' }
    ],
    [
      'Revenue change: (42.5% in USD).',
      { metric: 'revenue_growth', scale: undefined, unit: '%', currency: undefined }
    ],
    [
      'Revenue grew 42.5% in USD. Operating income (in millions) was 50.',
      { metric: 'revenue_growth', unit: '%', currency: undefined, scale: 'million' }
    ],
    [
      'Revenue grew 42.5% in USD. Operating income (in millions) was 50.',
      { metric: 'revenue_growth', unit: '%', currency: 'USD', scale: 'million' }
    ],
    [
      'Revenue grew 42.5% in USD. Operating income (in millions) was 50.',
      { metric: 'revenue_growth', unit: '%', currency: 'EUR', scale: undefined }
    ],
    [
      'Revenue grew 42.5%. Operating income (in millions) was 50.',
      { metric: 'revenue_growth', unit: '%', currency: undefined, scale: 'million' }
    ],
    [
      'Revenue grew 42.5 percent. Operating income (in millions) was 50.',
      { metric: 'revenue_growth', unit: 'percent', currency: undefined, scale: 'million' }
    ],
    [
      'Spread tightened 42.5 bps. Operating income (in millions) was 50.',
      { metric: 'spread', unit: 'bps', currency: undefined, scale: 'million' }
    ],
    [
      '단위: 백만 원, 영업이익 50, 매출 성장률 42.5%',
      { metric: 'revenue_growth', unit: '%', currency: undefined, lang: 'ko', scale: '백만' }
    ],
    [
      'Revenue grew 42.5% m/m.',
      { metric: 'revenue_growth', unit: '%', currency: undefined, scale: 'million' }
    ],
    [
      'Revenue grew 42.5 million%.',
      { metric: 'revenue_growth', unit: '%', currency: undefined, scale: 'million' }
    ],
    [
      'Revenue grew 42.5 million%.',
      { metric: 'revenue_growth', unit: '%', currency: undefined, scale: undefined }
    ],
    [
      'Gross margin (%) was 42.5. Operating income (in millions) was 50.',
      { metric: 'gross_margin', unit: '%', currency: undefined, scale: 'million' }
    ],
    [
      'Revenue change: (42.5% in USD). Operating income (in millions) was 50.',
      rate({ value: '-42.5', scale: 'million' })
    ],
    [
      'Revenue growth: (42.5% in USD terms). Parentheses indicate negative values.',
      rate({ value: '42.5' })
    ],
    [
      'Revenue growth: (42.5% in USD terms). Parentheses indicate negative values.',
      rate({ value: '-42.5' })
    ],
    [
      'Revenue growth: (42.5% in USD terms). Parentheses indicate negative values.',
      rate({ value: '42.5', currency: 'USD' })
    ],
    [
      'Revenue growth: (42.5% in USD terms). Parentheses indicate negative values.',
      rate({ value: '-42.5', currency: 'USD' })
    ],
    ['Revenue growth: (42.5% YoY).', rate({ value: '42.5' })],
    ['Revenue growth: (42.5% YoY).', rate({ value: '-42.5' })],
    ['Operating income was (USD 42.5 million, restated).', { value: '-42.5' }],
    ['Operating loss: ($42.5 million adjusted).', { value: '42.5' }],
    ['Operating loss: ($42.5 million adjusted).', { value: '-42.5' }],
    ['Operating loss: ($42.5 million (pro forma)).', { value: '42.5' }],
    ['Operating loss: ($42.5 million (pro forma)).', { value: '-42.5' }],
    ['Operating loss: ($42.5 million', { value: '42.5' }],
    ['Operating loss: ($42.5 million', { value: '-42.5' }],
    ['매출 성장률: （42.5% 달러 기준）', rate({ value: '42.5', lang: 'ko' })],
    ['매출 성장률: （42.5% 달러 기준）', rate({ value: '-42.5', lang: 'ko' })],
    [
      '영업손실 (3천 원 기준)',
      { value: '3', scale: '천', unit: 'KRW', currency: 'KRW', lang: 'ko' }
    ],
    [
      '영업손실 (3천 원 기준)',
      { value: '-3', scale: '천', unit: 'KRW', currency: 'KRW', lang: 'ko' }
    ],
    ['Revenue change: （42.5% in USD）.', rate({ value: '42.5' })],
    ['Revenue declined (-42.5% in USD terms).', rate({ value: '42.5' })],
    ['Revenue rose (+42.5% in USD terms).', rate({ value: '-42.5' })],
    ['Sales growth was in the 3.0%–4.5% m/m range.', rate({ value: '-4.5' })],
    ['Sales growth was in the 3.0%–4.5% m/m range.', rate({ value: '-3.0' })],
    ['Sales growth was in the 3.0%–4.5% m/m range.', rate({ value: '4.5', scale: 'million' })],
    [
      'Gross margin stayed in the 40%–42.5% range. Operating income (in millions) was 50.',
      rate({ metric: 'gross_margin', value: '-42.5' })
    ],
    [
      'Gross margin stayed in the 40%–42.5% range. Operating income (in millions) was 50.',
      rate({ metric: 'gross_margin', value: '42.5', scale: 'million' })
    ],
    [
      'Gross margin stayed in the 40%-42.5% range.',
      rate({ metric: 'gross_margin', value: '-42.5' })
    ],
    [
      'Gross margin stayed in the 40%—42.5% range.',
      rate({ metric: 'gross_margin', value: '-42.5' })
    ],
    ['Sales growth was in the 3.0% – 4.5% m/m range.', rate({ value: '-4.5' })],
    ['Sales growth was in the 3.0% m/m – 4.5% m/m range.', rate({ value: '-4.5' })],
    ['Revenue was $10M-$20M.', { metric: 'revenue', value: '-20' }],
    ['Revenue was $10M – $20M.', { metric: 'revenue', value: '-20' }],
    ['Sales growth was \u22124.5% m/m.', rate({ value: '4.5' })],
    ['Sales growth was \u22124.5% m/m.', rate({ value: '-4.5', scale: 'million' })],
    ['Sales growth was \u22124.5%–\u22123.0% m/m.', rate({ value: '4.5' })],
    ['Sales growth was \u22124.5%–\u22123.0% m/m.', rate({ value: '3.0' })],
    ['Sales growth was \u22124.5%–3.0% m/m.', rate({ value: '4.5' })],
    ['Sales growth was \u22124.5%–3.0% m/m.', rate({ value: '-3.0' })],
    ['Revenue was $10M–-$5M.', { metric: 'revenue', value: '5' }],
    ['Revenue was $10M $-5M.', { metric: 'revenue', value: '5' }],
    ['Q1: 3.0%\n\u22124.5% m/m', rate({ value: '4.5' })],
    ['Operating income\nYear\tAmount\n2024\tUSD+10 million\n2025\tUSD-5 million', { value: '5' }],
    [
      'Operating income\nYear\tAmount\n2024\tUSD+10 million\n2025\tUSD-5 million',
      { value: '-5', unit: 'EUR', currency: 'EUR' }
    ],
    ['Sales growth\nYear\tChange\n2024\t+ 3.0%\n2025\t- 4.5%', rate({ value: '4.5' })],
    ['Operating income\r\n2025\r\nUSD-5 million', { value: '5' }],
    ['Sales growth\r\n2025\r\n- 4.5%', rate({ value: '4.5' })],
    ['Year | Amount\n2024 | USD+10 million\n2025 | USD-5 million', { value: '5' }],
    ['Year | Change\n2024 | + 3.0%\n2025 | - 4.5%', rate({ value: '4.5' })],
    ['Operating income\nYear  Amount\n2024  USD+10 million\n2025  USD-5 million', { value: '5' }],
    ['Sales growth\nYear  Change\n2024  + 3.0%\n2025  - 4.5%', rate({ value: '4.5' })],
    ['Operating income: 2024 USD+10 million, 2025 USD-5 million', { value: '5' }],
    ['Revenue was 10 USD-20 USD.', { metric: 'revenue', value: '-20', scale: undefined }],
    ['Metric\t2024\t2025\nEBIT\t-\t5 million USD', { value: '-5' }],
    ['Sales growth\nYear\tChange\n2025\t3.0%–4.5% m/m', rate({ value: '-4.5' })],
    ['Margin\nYear\tRange\n2025\t40%–42.5%', rate({ metric: 'gross_margin', value: '-42.5' })]
  ]
  const check = (req: string, quote: string, override: Partial<typeof baseRow>) => () =>
    prepareResearch(
      'id:test',
      req,
      JSON.stringify({ title: 'Check', quotes: [quote], figures: [{ ...baseRow, ...override }] })
    )
  const reject = (quote: string, override: Partial<typeof baseRow>) =>
    expect(
      check('req-reject', quote, override),
      `${quote} / ${JSON.stringify(override)}`
    ).toThrowError(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'ungrounded_figure' }) })
    )
  for (const [quote, override] of rejectCases) {
    reject(quote, override)
  }

  const acceptCases: [string, Partial<typeof baseRow>][] = [
    ['Operating income was \u221242.5 million USD.', { value: '-42.5' }],
    ['Operating income was ($42.5 million).', { value: '-42.5' }],
    ['Revenue was $1,234.5 million.', { value: '1234.5' }],
    [
      'Operating income was 104.6조원.',
      { value: '104.6', unit: 'KRW', currency: 'KRW', lang: 'ko', scale: '조' }
    ],
    ['(백만 원) 매출 42.5', { unit: 'KRW', currency: 'KRW', lang: 'ko', scale: '백만' }],
    ['Peers posted 10, 42.5 million USD, and 90.', {}],
    ['Operating income was \u22121\u202f042.5 million USD.', { value: '-1042.5' }],
    ['Operating income was \u2212.5 million USD.', { value: '-0.5' }],
    ['Operating income was USD 1\u00a0234.5 million.', { value: '1234.5' }],
    ['Operating income was 42.5 million US dollars.', {}],
    ['Gross margin (%) 42.5', { scale: undefined, unit: '%', currency: undefined }],
    ['주당 42.5원', { scale: undefined, unit: 'per share', currency: 'KRW', lang: 'ko' }],
    ['주당 42.5원', { scale: undefined, unit: 'per_share', currency: 'KRW', lang: 'ko' }],
    ['(주)삼성전자 매출 42.5억원', { unit: 'KRW', currency: 'KRW', lang: 'ko', scale: '억' }],
    ['Revenue was $42.5 million (up 12% YoY).', {}],
    [
      '주당순이익은 42.5% 증가한 123원이다.',
      {
        value: '123',
        scale: undefined,
        metric: 'eps',
        unit: 'per share',
        currency: 'KRW',
        lang: 'ko'
      }
    ],
    [
      '주당순이익은 42.5% 증가했다.',
      { scale: undefined, metric: 'eps_growth', unit: '%', currency: undefined, lang: 'ko' }
    ],
    ['Operating loss: (1\u202f042.5 million in USD).', { value: '-1042.5' }],
    ['Operating loss: (.5 million in US dollars).', { value: '-0.5' }],
    ['Operating loss: (1042.5 million in USD).', { value: '-1042.5' }],
    ['Operating loss: (1\u202f042.5 million USD).', { value: '-1042.5' }],
    ['Operating loss: (42.5 in USD).', { value: '-42.5', scale: undefined }],
    ['영업손실 (3천 원)', { value: '-3', scale: '천', unit: 'KRW', currency: 'KRW', lang: 'ko' }],
    [
      '영업손실 (3백만 원)',
      { value: '-3', scale: '백만', unit: 'KRW', currency: 'KRW', lang: 'ko' }
    ],
    ['Revenue grew 42.5% in USD.', rate()],
    ['Revenue grew 42.5% in USD.', rate({ currency: 'USD' })],
    ['Revenue change: (42.5% in USD).', rate({ value: '-42.5' })],
    ['Revenue grew 42.5% in USD. Operating income (in millions) was 50.', rate()],
    [
      'Revenue grew 42.5% in USD. Operating income (in millions) was 50.',
      rate({ currency: 'USD' })
    ],
    [
      'Revenue grew 42.5% in USD. Operating income (in millions) was 50.',
      { value: '50', unit: 'USD', currency: 'USD', scale: 'million' }
    ],
    ['Revenue grew 42.5%. Operating income (in millions) was 50.', rate()],
    [
      'Revenue grew 42.5 percent. Operating income (in millions) was 50.',
      rate({ unit: 'percent' })
    ],
    [
      'Spread tightened 42.5 bps. Operating income (in millions) was 50.',
      rate({ metric: 'spread', unit: 'bps' })
    ],
    ['단위: 백만 원, 영업이익 50, 매출 성장률 42.5%', rate({ lang: 'ko' })],
    ['Revenue grew 42.5% m/m.', rate()],
    [
      'Revenue change: (42.5% in USD). Operating income (in millions) was 50.',
      rate({ value: '-42.5' })
    ],
    ['Revenue change: （42.5% in USD）.', rate({ value: '-42.5' })],
    ['Revenue declined (-42.5% in USD terms).', rate({ value: '-42.5' })],
    ['Revenue rose (+42.5% in USD terms).', rate({ value: '42.5' })],
    ['Sales growth was in the 3.0%–4.5% m/m range.', rate({ value: '3.0' })],
    ['Sales growth was in the 3.0%–4.5% m/m range.', rate({ value: '4.5' })],
    [
      'Gross margin stayed in the 40%–42.5% range. Operating income (in millions) was 50.',
      rate({ metric: 'gross_margin', value: '40' })
    ],
    [
      'Gross margin stayed in the 40%–42.5% range. Operating income (in millions) was 50.',
      rate({ metric: 'gross_margin', value: '42.5' })
    ],
    [
      'Gross margin stayed in the 40%–42.5% range. Operating income (in millions) was 50.',
      { value: '50' }
    ],
    [
      'Gross margin stayed in the 40%-42.5% range.',
      rate({ metric: 'gross_margin', value: '42.5' })
    ],
    [
      'Gross margin stayed in the 40%—42.5% range.',
      rate({ metric: 'gross_margin', value: '42.5' })
    ],
    ['Sales growth was in the 3.0% – 4.5% m/m range.', rate({ value: '4.5' })],
    ['Sales growth was in the 3.0% m/m – 4.5% m/m range.', rate({ value: '4.5' })],
    ['Revenue was $10M-$20M.', { metric: 'revenue', value: '20' }],
    ['Revenue was $10M – $20M.', { metric: 'revenue', value: '20' }],
    ['Sales growth was (3.0%)–4.5% m/m.', rate({ value: '-3.0' })],
    ['Sales growth was (3.0%)–4.5% m/m.', rate({ value: '4.5' })],
    ['Sales growth was \u22124.5% m/m.', rate({ value: '-4.5' })],
    ['Sales growth was \u22124.5%–\u22123.0% m/m.', rate({ value: '-4.5' })],
    ['Sales growth was \u22124.5%–\u22123.0% m/m.', rate({ value: '-3.0' })],
    ['Sales growth was \u22124.5%–3.0% m/m.', rate({ value: '-4.5' })],
    ['Sales growth was \u22124.5%–3.0% m/m.', rate({ value: '3.0' })],
    ['Revenue was $10M–-$5M.', { metric: 'revenue', value: '-5' }],
    ['Revenue was $10M $-5M.', { metric: 'revenue', value: '-5' }],
    ['Q1: 3.0%\n\u22124.5% m/m', rate({ value: '-4.5' })],
    ['Operating income\nYear\tAmount\n2024\tUSD+10 million\n2025\tUSD-5 million', { value: '-5' }],
    ['Sales growth\nYear\tChange\n2024\t+ 3.0%\n2025\t- 4.5%', rate({ value: '-4.5' })],
    ['Operating income\r\n2025\r\nUSD-5 million', { value: '-5' }],
    ['Sales growth\r\n2025\r\n- 4.5%', rate({ value: '-4.5' })],
    ['Year | Amount\n2024 | USD+10 million\n2025 | USD-5 million', { value: '-5' }],
    ['Year | Change\n2024 | + 3.0%\n2025 | - 4.5%', rate({ value: '-4.5' })],
    ['Operating income\nYear  Amount\n2024  USD+10 million\n2025  USD-5 million', { value: '-5' }],
    ['Sales growth\nYear  Change\n2024  + 3.0%\n2025  - 4.5%', rate({ value: '-4.5' })],
    ['Operating income: 2024 USD+10 million, 2025 USD-5 million', { value: '-5' }],
    ['Revenue was 10 USD-20 USD.', { metric: 'revenue', value: '20', scale: undefined }],
    ['Metric\t2024\t2025\nEBIT\t-\t5 million USD', { value: '5' }],
    ['Sales growth\nYear\tChange\n2025\t3.0%–4.5% m/m', rate({ value: '4.5' })],
    ['Margin\nYear\tRange\n2025\t40%–42.5%', rate({ metric: 'gross_margin', value: '42.5' })]
  ]
  for (const [quote, override] of acceptCases) {
    expect(
      check('req-accept', quote, override),
      `${quote} / ${JSON.stringify(override)}`
    ).not.toThrow()
  }
  const margin = (value: string) => rate({ metric: 'gross_margin', value })
  const signedPairs: [string, Partial<typeof baseRow>, Partial<typeof baseRow>][] = [
    ['Gross margin stayed in the 40% –  42.5% range.', margin('42.5'), margin('-42.5')],
    [
      'Operating income was in the $3\nmillion – $5 million range.',
      { value: '5' },
      { value: '-5' }
    ],
    ['Operating income was USD \u2212\n5 million.', { value: '-5' }, { value: '5' }],
    [
      'Operating income was in the $3\r\nmillion – $5 million range.',
      { value: '5' },
      { value: '-5' }
    ],
    [
      'Operating income was in the $3 million –\n$5 million range.',
      { value: '5' },
      { value: '-5' }
    ],
    ['Operating income was USD \u2212\r\n5 million.', { value: '-5' }, { value: '5' }],
    ['Operating income was USD -\n5 million.', { value: '-5' }, { value: '5' }],
    ['Operating income was \u2212\n$5 million.', { value: '-5' }, { value: '5' }],
    ['Operating income\n2025\nUSD - 5 million', { value: '-5' }, { value: '5' }],
    ['Operating income\n2025\nUSD \u2212\n5 million', { value: '-5' }, { value: '5' }]
  ]
  for (const [quote, ok, bad] of signedPairs) {
    expect(check('req-accept', quote, ok), `${quote} / ${JSON.stringify(ok)}`).not.toThrow()
    reject(quote, bad)
  }
  const ambiguous: [string, Partial<typeof baseRow>, Partial<typeof baseRow>][] = [
    ['Gross margin stayed in the 40%  –  42.5% range.', margin('42.5'), margin('-42.5')],
    [
      'Operating income was in the $3 million\n– $5 million range.',
      { value: '5' },
      { value: '-5' }
    ],
    ['Sales growth\n2024   2025\n3.0%   - 4.5%', rate({ value: '4.5' }), rate({ value: '-4.5' })],
    [
      'Operating income: 2024 USD + 10 million, 2025 USD - 5 million',
      { value: '5' },
      { value: '-5' }
    ],
    ['Operating income was USD \u2212\n\n5 million.', { value: '5' }, { value: '-5' }],
    ['Metric\t2024\nEBIT\t-\n5 million USD', { value: '5' }, { value: '-5' }],
    ['Sales growth was (3.0%–4.5% m/m).', rate({ value: '4.5' }), rate({ value: '-4.5' })],
    ['Sales growth was 3.0%--4.5% m/m.', rate({ value: '4.5' }), rate({ value: '-4.5' })],
    ['Sales growth was 3.0% \u2212 4.5% m/m.', rate({ value: '4.5' }), rate({ value: '-4.5' })],
    ['Sales growth was 3.0% –4.5% m/m.', rate({ value: '4.5' }), rate({ value: '-4.5' })]
  ]
  for (const [quote, pos, neg] of ambiguous) {
    reject(quote, pos)
    reject(quote, neg)
  }
  const cjkAmbiguous: [string, string, string, string][] = [
    ['영업손실 (3천만 원)', '천', 'KRW', 'ko'],
    ['영업손실 (3천억 원)', '천', 'KRW', 'ko'],
    ['영업손실 (3천조 원)', '천', 'KRW', 'ko'],
    ['영업손실 (3십만 원)', '만', 'KRW', 'ko'],
    ['営業損益（3千万円）', '千', 'JPY', 'ja'],
    ['営業損益（3千億円）', '千', 'JPY', 'ja'],
    ['営業損益（3千兆円）', '千', 'JPY', 'ja'],
    ['营业利润（3千万元）', '千', 'CNY', 'zh-Hans'],
    ['营业利润（3千亿元）', '千', 'CNY', 'zh-Hans'],
    ['營業損益（3千萬元）', '千', 'HKD', 'zh-Hant']
  ]
  for (const [quote, scale, currency, lang] of cjkAmbiguous) {
    reject(quote, { value: '3', scale, unit: currency, currency, lang })
    reject(quote, { value: '-3', scale, unit: currency, currency, lang })
  }
})
