import { expect, it } from 'vitest'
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
