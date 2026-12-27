import { expect, it } from 'vitest'
import { queueBatchTypist } from './bot-typed-in-orca'

it('keeps host attribution only for a wholly local queue batch', () => {
  const msg = { kind: 'message' as const, role: 'user' as const, blocks: [] }
  const host = { body: { ...msg, typedBy: { by: 'host' as const } } }
  const cli = { body: { ...msg, typedBy: { by: 'agent', localOwner: true } as const } }
  const paired = {
    body: { ...msg, typedBy: { by: 'device', deviceId: 'phone', own: true } as const }
  }
  expect(queueBatchTypist([host, host])).toEqual({ by: 'host' })
  expect(queueBatchTypist([cli, host])).toEqual({ by: 'agent', localOwner: true })
  expect(queueBatchTypist([host, paired])).toBeUndefined()
  expect(queueBatchTypist([host, { body: msg }])).toBeUndefined()
  expect(queueBatchTypist([paired, cli])).toEqual({ by: 'agent' })
  expect(queueBatchTypist([cli, { body: { ...msg, typedBy: { by: 'agent' } } }])).toEqual({
    by: 'agent'
  })
})
