import { PassThrough } from 'node:stream'
import { expect, it } from 'vitest'
import { programEvent } from './program-events'
import { readData } from './program-output'

it('accepts only fresh public event records even across split UTF-8 and oversized lines', () => {
  const input = new PassThrough()
  const now = 500000
  const event = { topic: 'filing', id: 'notice:1', text: '공시', at: now }
  const accepted: unknown[] = []
  readData(
    input,
    (packet) => {
      const record = programEvent(packet, now)
      if (record) {
        accepted.push(record)
      }
    },
    'LOUPIST_EVENT ',
    8192
  )
  const line = (patch: Record<string, unknown>) =>
    `LOUPIST_EVENT ${JSON.stringify({ ...event, ...patch })}\n`
  input.write(`LOUPIST_DATA ${JSON.stringify(event)}\n`)
  input.write('x'.repeat(8200) + line({}))
  for (const patch of [
    { recovery: true },
    { at: now - 120001 },
    { at: now + 1 },
    { command: 'run' },
    { text: 'a\nb' },
    { text: 'z'.repeat(1025) }
  ]) {
    input.write(line(patch))
  }
  const buffer = Buffer.from(line({}))
  const split = buffer.indexOf('공') + 1
  input.write(buffer.subarray(0, split))
  input.end(buffer.subarray(split))
  expect(accepted).toEqual([event])
})
