import { expect, test } from 'vitest'
import failures from '../../../crates/loupist-knowledge/tests/native-failures.json'
import { decodeKnowledgeReply } from './knowledge-addon'
import { KnowledgeFailure, nativeFailureCode } from './knowledge-boundary'

test('the host recognizes exactly the failures serialized by the knowledge store', () => {
  expect(nativeFailureCode.options.toSorted()).toEqual(failures.map(({ Err }) => Err).sort())
  for (const failure of failures) {
    expect(() => decodeKnowledgeReply(JSON.stringify(failure))).toThrow(
      expect.objectContaining({ message: failure.Err, constructor: KnowledgeFailure })
    )
  }
})

test('malformed or mixed native replies never acknowledge a successful write or expose diagnostics', () => {
  expect(decodeKnowledgeReply('{"Ok":null}')).toBeNull()
  for (const reply of [
    '{',
    '{}',
    '{"Ok":1,"Err":"conflict"}',
    '{"Err":"private bytes"}',
    '{"Err":"disabled"}'
  ]) {
    expect(() => decodeKnowledgeReply(reply)).toThrow(new KnowledgeFailure('unavailable'))
  }
})
