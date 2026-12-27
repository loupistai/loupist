import { assert, expect, it } from 'vitest'
import { pageDraft } from '../../../shared/loupist/lens-page'
import type { WorldHit } from '../../../shared/loupist/world-query'
import { savePage, resolveSuggestion } from '../lens-wiki/authoring'
import { decode, encode } from '../lens-wiki/store'
import { hygiene, recallIssues } from './hygiene'
import { preparePacket, stageSuggestion } from './provenance'
import { selectSubject, topicFor } from './topic'

function source(n: number, excerpt: string): WorldHit {
  const revisionId = n.toString(16).padStart(64, '0')
  return {
    revisionId,
    excerpt,
    title: 'Juniper',
    url: `https://example.org/${n}`,
    recordedAt: '2026-03-03T00:00:00Z',
    historical: false,
    contested: false,
    authorityRank: 50,
    originTaintJson: ['clean'],
    observation: null,
    from: 'Aster',
    fromId: 'a'.repeat(64),
    to: 'Juniper',
    toId: 'b'.repeat(64),
    relation: 'supplies',
    score: 1,
    citation: {
      revisionId,
      byteStart: 0,
      byteEnd: Buffer.byteLength(excerpt),
      selectedDigest: 'c'.repeat(64)
    }
  }
}

function observation() {
  const figure = source(3, '9.10')
  figure.observation = {
    version: 1,
    complete: true,
    value: { value: '9.10', scale: 2 },
    measurement: {
      metric: 'margin',
      unit: 'ratio',
      assetId: 'aster',
      measurementScope: 'group',
      basis: 'reported',
      startUs: 1,
      endUs: 2,
      denomination: 'nonMonetary'
    }
  }
  figure.citation.cell = {
    sourceDigest: 'd'.repeat(64),
    byteStart: 0,
    byteEnd: 4,
    row: 1,
    pointer: '/margin'
  }
  return figure
}

it('stages a dated replacement and an exact observation in the affected public section of a large page', () => {
  const lib = decode(new Map())
  const notes = '## My Notes\n連絡先  \n### Private\n[[entity/secret]]\n'
  const body = `## Lead\n${'보관 '.repeat(2200)}\n## Juniper\nOriginal plan.\n${'背景 '.repeat(2500)}\n${notes}## Closing\nLatest review.\n`
  const id = 'entity/aster'
  savePage(lib, pageDraft.parse({ id, kind: 'entity', title: 'Aster', body }), 0, [], 'user')
  const { candidates, issues } = hygiene(lib, 0, [])
  const prior = { ...source(1, 'Obsolete commitment.'), historical: true }
  const current = source(2, 'The Juniper commitment was withdrawn.')
  const figure = observation()
  const noise = Array.from({ length: 100 }, (_, i) => source(10 + i, 'Background '.repeat(160)))
  const topic = topicFor(candidates[0], [...noise, prior, figure, current], issues, [
    [prior.revisionId, current.revisionId, '2025-01-01', '2026-02-01']
  ])
  assert(topic)
  expect(topic.kind).toBe('stale_refresh')
  const packet = preparePacket(lib, topic)
  expect(Buffer.byteLength(packet)).toBeLessThanOrEqual(24576)
  expect(packet).toContain('Original plan.')
  expect(packet).toContain('Latest review.')
  expect(packet).not.toMatch(/連絡先|secret|Obsolete commitment/)
  expect(JSON.parse(packet).sources.slice(0, 2)).toMatchObject([
    {
      supersedes: { priorDate: '2025-01-01', effectiveDate: '2026-02-01' },
      excerpt: current.excerpt
    },
    { metric: 'margin', excerpt: '9.10' }
  ])
  const proposal = (heading: string, text: string) =>
    JSON.stringify({
      heading,
      sentences: [
        { handle: 0, quote: current.excerpt, text: current.excerpt },
        { handle: 1, quote: '9.10', text }
      ]
    })
  expect(() => stageSuggestion(lib, topic, proposal('My Notes', '9.10'))).toThrow()
  expect(() => stageSuggestion(lib, topic, proposal('Juniper', '9.1'))).toThrow()
  expect(stageSuggestion(lib, topic, proposal('Juniper', '9.10'))).toBe(true)
  expect(lib.pages[0].body).toBe(body)
  resolveSuggestion(lib, lib.suggestions[0].id, true, 1)
  const reopened = decode(encode(lib, new Map(), new Map()))
  expect(reopened.pages[0].body).toContain(`## Juniper\n- ${current.excerpt}`)
  expect(reopened.pages[0].body).toContain(notes)
  expect(reopened.citations.map((c) => c.quote)).toEqual([current.excerpt, '9.10'])
})

it('stages only the complete bound split target even when a paraphrase omits its suffix', () => {
  const lib = decode(new Map())
  const id = 'entity/aster'
  const notes = '## My Notes\n秘密  \n'
  const body = `## Juniper\nDetails\n${notes}`
  savePage(lib, pageDraft.parse({ id, kind: 'entity', title: 'Aster', body }), 0, [], 'user')
  const line = 'Aster disclosed revenue for Juniper ３.'
  const other = 'Aster disclosed revenue for Juniper ３０.'
  const hit = { ...source(1, `${other}\n${line}`), to: 'Juniper ３' }
  const topic = topicFor(
    hygiene(lib, 0, []).candidates[0],
    [
      observation(),
      ...Array.from({ length: 6 }, (_, n) => source(10 + n, 'Aster expanded its business.')),
      hit
    ],
    [{ kind: 'long_page', pageId: id }]
  )
  assert(topic)
  expect(topic.kind).toBe('split_proposal')
  expect(JSON.parse(preparePacket(lib, topic)).sources[0].excerpt).toBe(hit.excerpt)
  const select = (quote: string) =>
    JSON.stringify({ sentences: [{ handle: 0, text: 'Split Juniper?', quote }] })
  expect(() => stageSuggestion(lib, topic, select(other))).toThrow()
  expect(() => stageSuggestion(lib, topic, select('Aster disclosed revenue for Juniper'))).toThrow()
  expect(stageSuggestion(lib, topic, select(line))).toBe(true)
  const [suggestion] = lib.suggestions
  expect(suggestion.summary).toBe(line)
  resolveSuggestion(lib, suggestion.id, true, 1)
  expect(lib.pages[0].body).toContain(line)
  expect(lib.pages[0].body.endsWith(notes)).toBe(true)
})

it('binds a duplicate review to the scanned sibling revision and keeps invented targets out', () => {
  const lib = decode(new Map())
  for (const id of ['entity/aster', 'entity/other']) {
    const draft = pageDraft.parse({ id, kind: 'entity', title: 'Aster', body: 'Profile' })
    savePage(lib, draft, 0, [], 'user')
  }
  const { candidates, issues } = hygiene(lib, 0, [])
  const quote = 'Aster operates the Juniper facility.'
  expect(topicFor(candidates[0], [observation()], issues)).toBeUndefined()
  const topic = topicFor(candidates[0], [observation(), source(1, quote)], issues)
  assert(topic)
  expect(topic.kind).toBe('duplicate_merge')
  expect(JSON.parse(preparePacket(lib, topic)).sources[0].excerpt).toBe(quote)
  const answer = JSON.stringify({
    sentences: [{ handle: 0, text: 'Merge the facility profile?', quote }]
  })
  const changed = structuredClone(lib)
  changed.pages[1].revision++
  expect(() => stageSuggestion(changed, topic, answer)).toThrow()
  expect(stageSuggestion(lib, topic, answer)).toBe(true)
  expect(lib.suggestions[0].summary).toBe(quote)
  expect(lib.suggestions[0].draft.body).not.toContain('facility profile')
})

it('covers every subject despite a persistent issue and an out-of-slice manual review', () => {
  const lib = decode(new Map())
  const draft = pageDraft.parse({ id: 'entity/a', kind: 'entity', title: 'Aster', body: 'Public' })
  savePage(lib, draft, 0, [], 'user')
  const head = lib.pages[0]
  lib.pages = Array.from({ length: 600 }, (_, n) => ({
    ...head,
    id: `entity/p${n}`,
    title: `Entity ${n}`
  }))
  const target = lib.pages[599]
  target.body = `${'Text '.repeat(2000)} [[entity/absent]]`
  expect(recallIssues(lib.pages, target, [])).toContain('broken_link')
  const scan = hygiene(lib, 0, [target.id])
  expect(scan.candidates.map((c) => c.pageId)).toEqual([
    target.id,
    'entity/p0',
    'entity/p1',
    'entity/p2',
    'entity/p3',
    'entity/p4'
  ])
  expect(scan.next).toBe(5)
  const batch = hygiene(lib, 0, []).candidates
  const visited = Array.from(
    { length: 10 },
    (_, turn) =>
      selectSubject(batch, [{ pageId: 'entity/p0', kind: 'long_page' }], [], turn, 0)?.pageId
  )
  expect([...new Set(visited)]).toEqual([
    'entity/p0',
    'entity/p1',
    'entity/p2',
    'entity/p3',
    'entity/p4'
  ])
})

it('retires only the dated predecessor verbatim with both citations still resolvable', () => {
  const lib = decode(new Map())
  const id = 'entity/aster'
  savePage(
    lib,
    pageDraft.parse({ id, kind: 'entity', title: 'Aster', body: '## Update\nOriginal context.\n' }),
    0,
    [],
    'user'
  )
  const before = source(1, 'The supply contract remains active.')
  const after = source(2, 'The supply contract was cancelled.')
  const initial = topicFor(
    hygiene(lib, 0, []).candidates[0],
    [before],
    [{ kind: 'stale_claim', pageId: id }]
  )
  assert(initial)
  const answer = (quote: string) =>
    JSON.stringify({ heading: 'Update', sentences: [{ handle: 0, text: quote, quote }] })
  stageSuggestion(lib, initial, answer(before.excerpt))
  resolveSuggestion(lib, lib.suggestions[0].id, true, 1)
  const replacement = topicFor(
    hygiene(lib, 0, []).candidates[0],
    [{ ...before, historical: true }, after],
    [],
    [[before.revisionId, after.revisionId, '2024-04-20', '2025-04-30']]
  )
  assert(replacement)
  stageSuggestion(lib, replacement, answer(after.excerpt))
  resolveSuggestion(lib, lib.suggestions[0].id, true, 2)
  const reopened = decode(encode(lib, new Map(), new Map()))
  expect(reopened.pages[0].body).toBe(
    `## Update\n- ${after.excerpt} [^${lib.citations[1].id}]\n  - ~~${before.excerpt}~~ [^${lib.citations[0].id}]\nOriginal context.\n`
  )
})
