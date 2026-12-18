import { expect, test } from 'vitest'
import type { WorldEdit } from '../../../shared/world-editor'
import { evidence, replay } from './history'
import { decode, encode } from './upgrade-codec'
import { editSchema } from './validation'

const destination = 'a'.repeat(64)
const config = { scopeEpoch: '1', configRevision: '2' }
const author = 'b'.repeat(64)
const original = {
  op: 'save' as const,
  requestId: '025c1ed7-14c3-4aa9-91eb-b1c2ea610dce',
  reviewed: true as const,
  available: true,
  source: '🐋 앞 한글 한글 끝',
  title: 'Note',
  start: 8,
  end: 10,
  from: 'Origin',
  relation: 'supports',
  to: 'Destination'
}
const recordedAt = '2026-01-01T00:00:00.000Z'
function save(input: WorldEdit) {
  const edit = editSchema.parse(input)
  if (edit.op !== 'save') {
    throw new Error('invalid')
  }
  const pin = { ...evidence(destination, edit), binding: 'f'.repeat(64), grantEpoch: '1' }
  return { author, recordedAt, edit, pin }
}

test('a replayed withdrawal cannot resurrect a prior citation or substitute a draft', () => {
  const first = save(original)
  const id = first.pin.object.revision
  const draft = save({
    ...original,
    previousRevisionId: id,
    from: 'Revised',
    requestId: '3a3ec407-131d-4774-b818-5545d79856e0',
    available: false
  })
  const remove = {
    author,
    recordedAt,
    edit: {
      op: 'remove' as const,
      requestId: '1127f903-2992-4f49-a391-a68ae283c28d',
      revisionId: id
    }
  }
  const open = (bytes: Buffer) =>
    replay(destination, author, decode(bytes, destination, config).changes)
  const before = open(encode(destination, config, [first, draft], []))
  expect(before.records.get(id)?.revision).toMatchObject({
    current: false,
    available: true,
    from: 'Origin'
  })
  const encoded = encode(destination, config, [first, draft, remove], [])
  const after = open(encoded)
  expect(
    [...after.records.values()].map(({ revision: r }) => [r.from, r.current, r.available])
  ).toEqual([
    ['Origin', false, false],
    ['Revised', true, false]
  ])
  expect(() => open(Buffer.from(encoded.toString().replace('"schema":1', '"schema":2')))).toThrow()
  expect(() => decode(encoded, destination, { ...config, scopeEpoch: '2' })).toThrow()
})

test('equal excerpts at different offsets cannot exchange their author evidence', () => {
  const row = save(original)
  expect(row.pin.selection).toEqual({ start: 16, end: 22 })
  const moved = { ...row, edit: { ...row.edit, start: 5, end: 7 } }
  expect(() => replay(destination, author, [moved])).toThrow('invalid')
  expect(() => save({ ...original, start: 1 })).toThrow()
})

test('World journals reject decimal conditions from retired Lens clients', () => {
  const lens = { measurement: 'Rate', unit: '%', support: '>1', requires: [], when: 'supported' }
  const edit = { ...original, source: '2.00 %', start: 0, end: 4, lens }
  expect(editSchema.safeParse(edit).success).toBe(false)
  expect(() => encode(destination, config, [{ ...save(original), edit }], [])).toThrow()
})
