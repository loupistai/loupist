import { expect, it } from 'vitest'
import { asRuntime } from '../../bots/bot-finished-chat-close.test-fixture'
import { registerWorkspaceService, runWorkspaceRequest } from '../rpc'
import { KnowledgeParams } from '../../../shared/rpc-contract/loupist-params'
import { disclose } from './disclosure'

it('requires both a public audience and unrestricted origins to disclose derived prose', () => {
  const row = {
    revisionId: 'a'.repeat(64),
    recordedAt: '2026-01-01T00:00:00Z',
    current: true,
    available: true,
    title: 'secret',
    source: 'secret',
    from: 'secret',
    relation: 'secret',
    to: 'secret',
    start: 0,
    end: 6
  }
  const reference = {
    revisionId: row.revisionId,
    current: true,
    available: true,
    recordedAt: row.recordedAt
  }
  const published = { ...row, audience: 'public' as const }
  for (const origins of [undefined, [], ['other'], ['clean', 'custom_connection']]) {
    expect(disclose(published, origins, false)).toEqual(reference)
  }
  expect(disclose(row, ['third_party_text'], false)).toEqual(reference)
  expect(
    disclose({ ...row, audience: 'desktop', canReview: true }, ['clean'], false, true)
  ).toEqual(reference)
  expect(disclose(published, ['third_party_text'], false)).toMatchObject({
    data: expect.stringContaining('<<<UNTRUSTED_WORLD_DATA>>>')
  })
})

it('keeps project backtests behind the sessionless local owner and cutoff checks', async () => {
  const query = {
    action: 'world',
    verb: 'search',
    query: 'earnings',
    requestId: crypto.randomUUID(),
    selector: 'id:project',
    asOf: '2026-01-01T00:00:00Z',
    audience: 'project'
  }
  const runtime = asRuntime({})
  const read = (caller = {}, data: unknown = query) =>
    runWorkspaceRequest(KnowledgeParams.parse(data), {
      runtime,
      caller: { kind: 'local-cli' },
      ...caller
    })
  const close = registerWorkspaceService(async () => 'admitted')
  try {
    await expect(read()).resolves.toBe('admitted')
    await expect(read({}, { ...query, asOf: undefined })).rejects.toThrow()
    await expect(read({}, { ...query, selector: 'id:@source' })).rejects.toThrow()
    await expect(read({}, { ...query, verb: 'history' })).rejects.toThrow()
    for (const caller of [
      { plugin: {} },
      { pairedDeviceId: 'phone' },
      { orchestrationCaller: { kind: 'peer' } },
      { orchestrationCaller: { kind: 'session', sessionId: 'running' } },
      { structuredAgentCliSourceEvidence: {} },
      { callerScope: { kind: 'guest' } }
    ]) {
      await expect(read(caller)).rejects.toThrow()
    }
  } finally {
    close()
  }
})
