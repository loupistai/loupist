import { expect, it } from 'vitest'
import { capToolOutput, pageOfText } from './tool-output-limits'

it('never splits an astral character at a page or truncation boundary', () => {
  const text = `${'a'.repeat(15_999)}\u{1f600}z`
  expect(pageOfText(text).nextOffset).toBe(15_999)
  expect(pageOfText(text, 15_999)).toEqual({
    text: '\u{1f600}z',
    from: 15_999,
    total: 16_002
  })
  const [kept, note] = capToolOutput('ab\u{1f600}z', 'Read a smaller page.', 3).split('\n')
  expect(kept).toBe('ab')
  expect(note).toContain('2 of 5')
  expect(pageOfText(text, 16_000)).toEqual({ text: 'z', from: 16_001, total: 16_002 })
})
