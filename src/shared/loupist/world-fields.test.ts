import { expect, it } from 'vitest'
import { formatInputIssue } from './input-issue'
import { label, mentionsEndpoints } from './world-fields'
import { validateWorldProposal } from './world-relationship'

const edge = { from: 'Anthropic', relation: 'uses', to: 'Amazon' }

it('allows one self-reference only with a literal counterparty and matching source identity', () => {
  const text = 'We use Amazon.'
  expect(mentionsEndpoints(text, edge, { url: 'https://blog.anthropic.co.uk/post' })).toBe(true)
  expect(mentionsEndpoints('당사는 Amazon과 협력합니다.', edge, { publisher: 'Anthropic' })).toBe(
    true
  )
  expect(mentionsEndpoints('Amazon works with us.', edge, { title: 'Anthropic report' })).toBe(true)
  for (const passage of [
    'Amazon is used.',
    'Amazon in the US.',
    '당사국은 Amazon과 협의했다.',
    '동사무소는 Amazon과 협의했다.',
    '해당사항이 없는 Amazon.',
    'News about Amazon.',
    'We use it.',
    'We use Amazons.'
  ]) {
    expect(mentionsEndpoints(passage, edge, { publisher: 'Anthropic' })).toBe(false)
  }
  expect(mentionsEndpoints(text, edge, { url: 'https://anthropic.example.org' })).toBe(false)
  for (const [from, url] of [
    ['Reuters', 'https://reuters.com/news'],
    ['SEC', 'https://www.sec.gov'],
    ['Anthropic', 'https://anthropic.github.io']
  ]) {
    expect(mentionsEndpoints(text, { ...edge, from }, { url })).toBe(false)
  }
  const fact = {
    ...edge,
    title: 'News',
    source: text,
    start: 0,
    end: text.length,
    publisher: 'Anthropic'
  }
  expect(validateWorldProposal(fact)).toEqual(fact)
})

it('distinguishes a fab identifier from a multiple when validating an edge', () => {
  const source = 'M15X will increase HBM4 production.'
  const fact = {
    from: 'M15X',
    relation: 'produces',
    to: 'HBM4',
    title: 'SK hynix',
    source,
    start: 0,
    end: source.length
  }
  expect(validateWorldProposal(fact)).toEqual(fact)
  expect(() =>
    validateWorldProposal({ ...fact, from: '15x', source: source.replace('M15X', '15x ') })
  ).toThrow(/measurement/)
})

it('bounds World labels in UTF-8 bytes including the last CJK scalar', () => {
  const cjk = `${'가'.repeat(170)}a`
  expect(label.parse(cjk)).toBe(cjk)
  expect(label.parse(`${cjk}x`)).toBe(`${cjk}x`)
  const result = label.safeParse(`${cjk}xy`)
  expect(formatInputIssue(result.error).details).toMatchObject({
    reason: 'too_many_bytes',
    actualBytes: 513,
    maxBytes: 512
  })
})
