import { describe, expect, it } from 'vitest'
import { journalSubmission, ORCA_SEND, PERSON_SEND } from './bot-journal-submission.test-fixture'
import { personSendsOf, queueBatchTypist } from './bot-typed-in-orca'

// Hardcoded: `orca:q` is the journal item a send with client id `q` echoes as.
describe('a send read for the item it became', () => {
  it('is the earliest send naming it, by provider id or client key alike', () => {
    const adopted = { clientMessageId: 'a', providerItemId: 'orca:q' }
    const keyed = { clientMessageId: 'q' }
    expect(
      personSendsOf([
        journalSubmission({ ...adopted, ...ORCA_SEND }),
        journalSubmission({ ...keyed, ...PERSON_SEND })
      ])('orca:q')
    ).toBe(false)
    expect(
      personSendsOf([
        journalSubmission({ ...adopted, ...PERSON_SEND, queuedMessageId: 'card-1' }),
        journalSubmission({ ...keyed, ...PERSON_SEND })
      ])('orca:q')
    ).toBe(false)
    expect(
      personSendsOf([
        journalSubmission({ ...adopted, ...PERSON_SEND }),
        journalSubmission({ ...keyed, ...PERSON_SEND, queuedMessageId: 'card-1' })
      ])('orca:q')
    ).toBe(true)
  })

  it('finds a send by the item its client id echoes as, before any provider id names it', () => {
    expect(
      personSendsOf([journalSubmission({ clientMessageId: 'q', ...PERSON_SEND })])('orca:q')
    ).toBe(true)
    expect(
      personSendsOf([
        journalSubmission({ clientMessageId: 'q', ...ORCA_SEND }),
        journalSubmission({ clientMessageId: 'a', providerItemId: 'orca:q', ...PERSON_SEND })
      ])('orca:q')
    ).toBe(false)
  })

  it('reads a send from an older host that named no sender by who sent it there', () => {
    expect(
      personSendsOf([journalSubmission({ clientMessageId: 'q', origin: 'client' })])('orca:q')
    ).toBe(true)
    expect(
      personSendsOf([
        journalSubmission({ clientMessageId: 'q', origin: 'client', source: { kind: 'agent' } })
      ])('orca:q')
    ).toBe(false)
  })

  it('takes an empty provider id as an id', () => {
    const sends = personSendsOf([
      journalSubmission({ clientMessageId: 'a', providerItemId: '', ...PERSON_SEND }),
      journalSubmission({ clientMessageId: 'b', providerItemId: '', ...ORCA_SEND })
    ])
    expect(sends('')).toBe(true)
  })
})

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
