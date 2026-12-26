import { it, expect } from 'vitest'
import { pageDraft } from '../../../shared/loupist/lens-page'
import { decode, encode } from '../lens-wiki/store'
import { savePage, resolveSuggestion } from '../lens-wiki/authoring'
import {
  preparePacket,
  stageSuggestion,
  verifyChanges,
  reviewMetadata,
  type Topic
} from './provenance'
import { hygiene, recallIssues, repair } from './hygiene'
import { passages, topicFor } from './topic'
import { curate } from '../lens-wiki/curation'
import { readManifest, manifestFile } from '../lens-wiki/probe'

const pageId = 'entity/alpha'
const quote = 'Alpha cut its estimate for Sierra by 0.30% in Q1 2025.'
const notes = '## My Notes\nPRIVATE  \n### Child\n秘密\n'
const topic: Topic = {
  pageId,
  revision: 1,
  kind: 'stale_refresh',
  evidence: [
    {
      revisionId: 'a'.repeat(64),
      from: 'Alpha',
      to: 'Sierra',
      url: 'https://www.bea.gov/news/example',
      title: 'Synthetic first estimate',
      excerpt: quote,
      recordedAt: '2025-04-30T12:00:00.000Z',
      historical: false,
      contested: false
    }
  ]
}
function fixture() {
  const lib = decode(new Map())
  savePage(
    lib,
    pageDraft.parse({
      id: pageId,
      title: 'Alpha',
      kind: 'entity',
      body: `## Update\nInitial\n${notes}`
    }),
    0,
    [],
    'user'
  )
  return lib
}
const result = (text = quote, source = quote) =>
  JSON.stringify({ sentences: [{ handle: 0, text, quote: source }] })
it('excludes private sections, rejects circular or invented support, changed decimal tokens and citation loss before staging', () => {
  const lib = fixture()
  const raw = structuredClone(lib.pages)
  const packet = preparePacket(lib, topic)
  expect(packet).not.toContain('PRIVATE')
  for (const answer of [
    result('new', 'Fabricated source'),
    result('0.3%'),
    result('0.31%'),
    result('30%'),
    result('30% in Q1 2025.', '30% in Q1 2025.'),
    result('## My Notes'),
    result('A claim [^other]')
  ]) {
    expect(() => stageSuggestion(lib, topic, answer)).toThrow()
  }
  expect(() => verifyChanges('Known [^a]', 'Lost')).toThrow()
  expect(() => verifyChanges(lib.pages[0].body, '## My Notes\nInjected')).toThrow()
  expect(lib.pages).toEqual(raw)
  expect(lib.suggestions).toHaveLength(0)
  lib.revisions.push({ ...raw[0], body: quote, updatedBy: 'agent' })
  expect(() => preparePacket(lib, topic)).toThrow(
    expect.objectContaining({ code: 'wiki_is_not_primary_evidence' })
  )
  lib.pages[0].restricted = true
  expect(() => preparePacket(lib, topic)).toThrow()
})
it('stages without publishing and persists vetoes across reopen until the actual evidence changes', () => {
  const lib = fixture()
  const old = lib.pages[0].body
  expect(stageSuggestion(lib, topic, result())).toBe(true)
  expect(lib.pages[0].body).toBe(old)
  expect(JSON.stringify(lib.suggestions)).not.toContain('PRIVATE')
  const files = encode(lib, new Map(), new Map())
  expect(readManifest(files.get(manifestFile)).receipts.length).toBeGreaterThan(0)
  const next = decode(files)
  expect(reviewMetadata(next, next.suggestions[0])?.kind).toBe('stale_refresh')
  resolveSuggestion(next, next.suggestions[0].id, false, 1)
  const reopened = decode(encode(next, new Map(), new Map()))
  expect(() => stageSuggestion(reopened, topic, result('Different wording'))).toThrow()
  expect(() =>
    preparePacket(reopened, {
      ...topic,
      evidence: [{ ...topic.evidence[0], revisionId: 'b'.repeat(64) }]
    })
  ).toThrow()
  const changed = {
    ...topic,
    evidence: [
      { ...topic.evidence[0], revisionId: 'b'.repeat(64), excerpt: `${quote}\nRevised release.` }
    ]
  }
  expect(stageSuggestion(reopened, changed, result())).toBe(true)
  resolveSuggestion(reopened, reopened.suggestions[0].id, true, 1)
  expect(reopened.pages[0].body).toContain('0.30%')
  expect(reopened.pages[0].body).not.toContain('\n\n\n')
  expect(reopened.pages[0].body.endsWith(notes)).toBe(true)
})
it('retains structural dismissals independent of evidence and stops after five pending reviews', () => {
  const lib = fixture()
  const structural = { ...topic, kind: 'split_proposal' as const }
  stageSuggestion(lib, structural, result())
  const suggestion = lib.suggestions[0]
  resolveSuggestion(lib, suggestion.id, false, 1)
  expect(() =>
    preparePacket(lib, {
      ...structural,
      evidence: [{ ...topic.evidence[0], excerpt: 'Another release.' }]
    })
  ).toThrow()
  lib.suggestions = Array.from({ length: 5 }, (_, i) => ({ ...suggestion, pageId: `entity/p${i}` }))
  expect(() => preparePacket(lib, topic)).toThrow()
})
it('follows an exact archived merge receipt and never redirects private text', () => {
  const lib = fixture()
  const add = (id: string, body: string) =>
    savePage(lib, pageDraft.parse({ id, kind: 'theme', title: id, body }), 0, [], 'agent')
  add('theme/one', 'One')
  add('theme/two', 'Two')
  add('theme/three', 'Public [[theme/two]]')
  const p = lib.pages.find((x) => x.id === 'theme/three')!
  p.body += '\n## My Notes\n[[theme/two]]  \n'
  curate(
    lib,
    {
      action: 'page.merge',
      id: 'theme/one',
      expectedRevision: 1,
      input: { source: 'theme/two', sourceRevision: 1 }
    },
    'user'
  )
  const scan = hygiene(lib, 0, [])
  expect(scan.fix?.to).toBe('theme/one')
  repair(lib, scan.fix!)
  expect(lib.pages.find((x) => x.id === p.id)?.body).toBe(
    'Public [[theme/one]]\n## My Notes\n[[theme/two]]  \n'
  )
  expect(() => repair(lib, scan.fix!)).toThrow()
})

it('covers all six contested witnesses and reuses an accepted full quote when evidence changes', () => {
  const lib = fixture()
  stageSuggestion(lib, topic, result())
  resolveSuggestion(lib, lib.suggestions[0].id, true, 1)
  const evidence = Array.from({ length: 6 }, (_, i) => ({
    ...topic.evidence[0],
    contested: true,
    ...(i
      ? {
          revisionId: String(i).repeat(64),
          excerpt: `Witness ${i} disputes the estimate.`,
          url: `https://www.bea.gov/news/test-${i}`
        }
      : {})
  }))
  const next = { ...topic, kind: 'contradiction_review' as const, revision: 2, evidence }
  expect(preparePacket(lib, next)).not.toContain('PRIVATE')
  const sentences = evidence.map(({ excerpt }, handle) => ({
    handle,
    text: excerpt,
    quote: excerpt
  }))
  expect(() =>
    stageSuggestion(lib, next, JSON.stringify({ sentences: sentences.slice(1) }))
  ).toThrow()
  expect(stageSuggestion(lib, next, JSON.stringify({ sentences }))).toBe(true)
  expect(lib.suggestions[0].citations).toHaveLength(5)
  resolveSuggestion(lib, lib.suggestions[0].id, true, 2)
  expect(lib.citations).toHaveLength(6)
  expect(lib.pages[0].body.endsWith(notes)).toBe(true)
})
it('rejects clipped accounting negatives, currency, units and magnitude even with a matching substring', () => {
  const lib = fixture()
  const excerpt = 'EPS was ($4.20) on revenue of $1.50B, margin +25 bps.'
  const next = { ...topic, evidence: [{ ...topic.evidence[0], excerpt }] }
  for (const text of ['4.20', '$4.20', '$1.50', '1.50', '+25', '25 bps', 'margin +25']) {
    expect(() => stageSuggestion(lib, next, result(text, excerpt))).toThrow()
  }
  expect(() => stageSuggestion(lib, next, result('margin +25', 'margin +25'))).toThrow()
  expect(() => stageSuggestion(lib, next, result('EPS rose.', 'on revenue'))).toThrow()
  expect(stageSuggestion(lib, next, result('EPS rose.', excerpt))).toBe(true)
  expect(lib.suggestions[0].summary).toBe(excerpt)
  expect(lib.suggestions[0].draft.body).toContain(excerpt)
})
it('allocates a new public citation after an accepted bullet is removed or moved to private notes', () => {
  for (const moved of [false, true]) {
    const lib = fixture()
    stageSuggestion(lib, topic, result())
    resolveSuggestion(lib, lib.suggestions[0].id, true, 1)
    const old = structuredClone(lib.citations[0])
    const privateText = moved ? `${notes}- ${quote} [^${old.id}]  \n` : notes
    const edited = pageDraft.parse({
      id: pageId,
      kind: 'entity',
      title: 'Alpha',
      body: `Edited\n${privateText}`
    })
    savePage(lib, edited, 2, [], 'user')
    const reopened = decode(encode(lib, new Map(), new Map()))
    const source = topic.evidence[0]
    const next = {
      ...topic,
      revision: 3,
      evidence: [
        { ...source, excerpt: moved ? quote : `${quote}\nOther text.` },
        { ...source, revisionId: 'e'.repeat(64), excerpt: 'New public information.' }
      ]
    }
    const packet = preparePacket(reopened, next)
    expect(packet).not.toContain('PRIVATE')
    expect(packet).not.toContain(old.id)
    expect(stageSuggestion(reopened, next, result())).toBe(true)
    expect(JSON.stringify(reopened.suggestions)).not.toContain(old.id)
    expect(reopened.suggestions[0].citations).toHaveLength(1)
    const fresh = reopened.suggestions[0].citations[0]
    expect(fresh.id).not.toBe(old.id)
    expect(fresh.quote).toBe(quote)
    resolveSuggestion(reopened, reopened.suggestions[0].id, true, 3)
    expect(reopened.citations).toEqual([old, fresh])
    expect(reopened.pages[0].body.endsWith(privateText)).toBe(true)
    expect(reopened.pages[0].body).toContain(`[^${fresh.id}]`)
  }
})

it('detects broken links above 64 pages and prioritizes contested evidence over long_page', () => {
  const lib = fixture()
  const basePage = lib.pages[0]
  const many = Array.from({ length: 70 }, (_, i) => ({
    ...basePage,
    id: `entity/p-${i}`,
    body: i === 0 ? 'Broken [[entity/missing-target]]' : 'Clean'
  }))
  expect(recallIssues(many, many[0], [])).toContain('broken_link')
  const baseHit = {
    revisionId: '1'.repeat(64),
    recordedAt: '2026-01-01T00:00:00.000Z',
    citation: {
      revisionId: '1'.repeat(64),
      byteStart: 0,
      byteEnd: 10,
      selectedDigest: '2'.repeat(64)
    },
    fromId: '3'.repeat(64),
    toId: null,
    from: 'Alpha',
    relation: 'reports',
    to: 'Beta',
    title: 'Primary Filing',
    url: 'https://www.bea.gov/news/older',
    excerpt: 'Older uncontested background filing statement.',
    contested: false,
    historical: false,
    authorityRank: 50 as const,
    originTaintJson: ['clean' as const],
    score: 1,
    observation: null
  }
  const contestedHit = {
    ...baseHit,
    revisionId: '4'.repeat(64),
    recordedAt: '2025-12-01T00:00:00.000Z',
    url: 'https://www.bea.gov/news/contested',
    excerpt: 'Contested margin figure 19.5% vs 14.8%.',
    contested: true
  }
  const selected = passages([baseHit, contestedHit])
  expect(selected[0].contested).toBe(true)
  const picked = topicFor(
    {
      pageId,
      duplicate: 'entity/dup',
      pending: false,
      revision: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      ref: { key: 'alpha', name: 'Alpha' }
    },
    [baseHit, contestedHit],
    [{ pageId, kind: 'long_page' }]
  )
  expect(picked?.kind).toBe('contradiction_review')
})
