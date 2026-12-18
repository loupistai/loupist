import { expect, it, vi, afterEach } from 'vitest'
import { formatCliError } from '../output/cli-error'
import { RuntimeClient } from '../runtime/client'
import { RuntimeClientError, RuntimeRpcFailureError } from '../runtime/connection/types'
import { recordResearch } from './research-record'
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
    lens: { status: 'saved' },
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
