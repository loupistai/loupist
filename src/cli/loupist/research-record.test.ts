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
