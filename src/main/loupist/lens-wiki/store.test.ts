import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { pageDraft, type CitationSnapshot } from '../../../shared/loupist/lens-page'
import { savePage, saveRules } from './authoring'
import { digest } from './files'
import { searchPages, backlinks } from './index'
import { omitUserSections } from './markdown'
import { readRules, withLens } from './store'

const profiles: string[] = []
function setup() {
  const profile = mkdtempSync(join(tmpdir(), 'lens-roundtrip-'))
  profiles.push(profile)
  return join(profile, 'loupist', 'lens', 'scope')
}
afterEach(() => {
  for (const profile of profiles.splice(0)) {
    rmSync(profile, { recursive: true, force: true })
  }
})

const draft = pageDraft.parse({
  id: 'theme/ship',
  kind: 'theme',
  title: '납품 검토',
  body: '## Schedule\nEarly\n## Source\nInitial\n'
})

it('retains human edits across stale and current agent revisions and stages overlapping changes', () => {
  const root = setup()
  const pageFile = join(root, 'pages/theme/ship.md')
  withLens(root, (library) => savePage(library, draft, 0, [], 'agent'))
  const external = `${readFileSync(pageFile, 'utf8').replace('Early', 'Reviewed')}## My Notes\nprivate\n### Follow-up\nmore\n`
  writeFileSync(pageFile, external)
  for (const capturedAt of ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z']) {
    const staged = withLens(root, (library) =>
      savePage(
        library,
        { ...draft, body: draft.body.replace('Early', 'Changed[^a]') },
        1,
        [
          {
            id: 'a',
            pageIds: [draft.id],
            title: 'Filing',
            quote: 'Delivery moved',
            sourceType: 'filing',
            origin: 'external_source',
            capturedAt
          }
        ],
        'agent'
      )
    )
    expect(staged.status).toBe('staged_conflict')
  }
  expect(readFileSync(pageFile, 'utf8')).toBe(external)
  const revised = { ...draft, body: draft.body.replace('Initial', 'Later') }
  const receipt = withLens(root, (library) => savePage(library, revised, 1, [], 'agent'))
  expect(receipt).toMatchObject({ status: 'saved', revision: 3, merged: true })
  const protectedPage = readFileSync(pageFile, 'utf8')
  expect(protectedPage).toContain(
    '## Schedule\nReviewed\n## Source\nLater\n## My Notes\nprivate\n### Follow-up\nmore\n'
  )
  for (const revision of [1, 3]) {
    const conflict = withLens(root, (library) =>
      savePage(
        library,
        { ...revised, body: revised.body.replace('Early', 'Late') },
        revision,
        [],
        'agent'
      )
    )
    expect(conflict.status).toBe('staged_conflict')
    expect(readFileSync(pageFile, 'utf8')).toBe(protectedPage)
  }
  withLens(root, (library) => {
    expect(library.suggestions).toHaveLength(3)
    expect(library.revisions).toHaveLength(3)
    expect(() =>
      savePage(library, { ...revised, body: '## My Notes\nredacted' }, 3, [], 'agent')
    ).toThrow('user_owned_section_protected')
    savePage(library, { ...draft, body: '## Schedule\nReviewed\n' }, 3, [], 'user')
  })
  expect(
    withLens(root, (library) =>
      savePage(
        library,
        { ...draft, body: '## Schedule\nReviewed\n## Source\nLater\n' },
        4,
        [],
        'agent'
      )
    ).status
  ).toBe('staged_conflict')
})

it('rebuilds the multilingual index without exposing marked text, nested private notes or backlinks', () => {
  const root = setup()
  const body =
    '北京觀察\n~~~\n## My Notes\n~~~\n## Private\n<!-- loupist:user-owned -->\n[[납품 검토]]\n## Public\n内容\n## My Notes\n### Plan\nprivate\n'
  expect(omitUserSections(body)).toBe('北京觀察\n~~~\n## My Notes\n~~~\n## Public\n内容\n')
  withLens(root, (library) => {
    savePage(library, draft, 0, [], 'agent')
    savePage(library, { ...draft, id: 'theme/china', title: 'China', body }, 0, [], 'user')
  })
  rmSync(join(root, '.local'), { recursive: true })
  withLens(root, (_, db) => {
    expect(searchPages(db, '北京觀')).toEqual(['theme/china'])
    expect(searchPages(db, '납품')).toEqual(['theme/ship'])
    expect(searchPages(db, 'private')).toEqual([])
    expect(backlinks(db, 'theme/ship')).toEqual([])
    expect(backlinks(db, 'theme/ship', true)).toEqual(['theme/china'])
  })
})

it('rejects disguised wiki excerpts and duplicate cases or primary sources without blocking instructed methods', () => {
  const root = setup()
  const method = pageDraft.parse({
    id: 'method/lead',
    kind: 'method',
    title: 'Lead',
    body: 'Finding[^a][^b]',
    entities: [
      { key: 'x', name: 'Aster' },
      { key: 'y', name: 'Beryl' }
    ]
  })
  function source(id: string, title: string, quote: string): CitationSnapshot {
    return {
      id,
      pageIds: [method.id],
      title,
      quote,
      sourceType: 'filing',
      publisher: title,
      origin: 'external_source',
      capturedAt: '2026-01-01T00:00:00Z'
    }
  }
  const a = source('a', 'One', 'First filing text')
  const b = source('b', 'Two', 'Second filing text')
  withLens(root, (library) => {
    savePage(library, draft, 0, [], 'agent')
    savePage(library, { ...draft, body: 'Updated schedule' }, 1, [], 'agent')
    const thesis = { ...draft, id: 'thesis/aster', kind: 'thesis' as const, body: 'Claim[^a]' }
    const copied = {
      ...a,
      pageIds: [thesis.id],
      publishedAt: '2025-12-31',
      quote: 'Updated schedule'
    }
    expect(() => savePage(library, thesis, 0, [copied], 'agent')).toThrow(
      'wiki_is_not_primary_evidence'
    )
    expect(() =>
      savePage(library, method, 0, [a, { ...b, quote: 'Schedule Early' }], 'agent')
    ).toThrow('wiki_is_not_primary_evidence')
    expect(() => savePage(library, method, 0, [a, { ...b, quote: a.quote }], 'agent')).toThrow(
      'insufficient_independent_evidence'
    )
    const duplicate = {
      ...method,
      entities: [method.entities[0], { key: 'y', name: 'Ｂ', aliases: ['ASTER'] }]
    }
    expect(() => savePage(library, duplicate, 0, [a, b], 'agent')).toThrow(
      'insufficient_independent_evidence'
    )
    savePage(library, method, 0, [a, b], 'agent')
    expect(() => savePage(library, duplicate, 1, [], 'agent')).toThrow(
      'insufficient_independent_evidence'
    )
    expect(
      savePage(library, { ...duplicate, body: 'Explicit user rule' }, 1, [], 'agent', true).status
    ).toBe('saved')
  })
})

it('recovers incomplete transactions and requires reactivation after external rules changes', () => {
  const root = setup()
  withLens(root, (library) => saveRules(library, 'First rule', true, 0))
  expect(readRules(root)?.enabled).toBe(true)
  const file = join(root, '.transaction.json')
  writeFileSync(
    file,
    JSON.stringify([{ path: 'meta/rules.md', before: digest('First rule'), after: 'Another' }])
  )
  expect(readRules(root)).toBeUndefined()
  withLens(root, (library) =>
    expect(library.rules).toEqual({ body: 'Another', enabled: false, revision: 2 })
  )
  expect(readRules(root)?.enabled).toBe(false)
  writeFileSync(file, JSON.stringify([{ path: '../../outside', before: null, after: 'unsafe' }]))
  expect(() => withLens(root, () => {})).toThrow('invalid_lens_journal')
})

it.skipIf(process.platform === 'win32')('never follows a substituted page symlink', () => {
  const root = setup()
  withLens(root, (library) => savePage(library, draft, 0, [], 'agent'))
  symlinkSync(join(root, 'meta/rules.md'), join(root, 'pages/theme/other.md'))
  expect(() => withLens(root, () => {})).toThrow('unsafe_lens_file')
})

it('aborts the entire save on a late editor change or lost permission', () => {
  const root = setup()
  withLens(root, (lib) => savePage(lib, draft, 0, [], 'agent'))
  const page = join(root, 'pages/theme/ship.md')
  const external = readFileSync(page, 'utf8').replace('Early', 'Updated by hand')
  const write = (beforeCommit: () => void) =>
    withLens(
      root,
      (lib) => {
        saveRules(lib, 'Never publish', true, 0)
        savePage(lib, { ...draft, body: 'Another view' }, 1, [], 'agent')
      },
      beforeCommit
    )
  expect(() =>
    write(() => {
      throw new Error('revoked')
    })
  ).toThrow('revoked')
  expect(() => write(() => writeFileSync(page, external))).toThrow('lens_file_changed')
  expect(readRules(root)).toEqual({ enabled: false, revision: 0, body: '' })
  expect(readFileSync(page, 'utf8')).toBe(external)
})

it('cannot promote a private citation by copying its marker into agent prose', () => {
  const root = setup()
  withLens(root, (lib) =>
    savePage(
      lib,
      { ...draft, body: `${draft.body}## My Notes\nprivate [^secret]` },
      0,
      [
        {
          id: 'secret',
          pageIds: [draft.id],
          title: 'Private',
          quote: 'Private excerpt',
          origin: 'user',
          sourceType: 'note',
          capturedAt: '2026-01-01T00:00:00Z'
        }
      ],
      'user'
    )
  )
  expect(() =>
    withLens(root, (lib) =>
      savePage(lib, { ...draft, body: `${draft.body}[^secret]` }, 1, [], 'agent')
    )
  ).toThrow('missing_citation')
})
