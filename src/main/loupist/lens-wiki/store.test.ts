import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { pageDraft, type CitationSnapshot } from '../../../shared/loupist/lens-page'
import { savePage, saveRules } from './authoring'
import { digest } from './files'
import { searchPages, backlinks } from './index'
import { omitUserSections } from './markdown'
import { readRules, withLens } from './store'
import { upgradeLens } from './upgrade'
import { curate } from './curation'
import { prepareIssuers } from '../asset-cache/issuers'
import { bindingLinks } from '../knowledge/identity-policy'
import { author } from './page-input'
import { probeLens } from './probe'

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

it('stages overlapping edits and lets a current agent edit human prose without changing private bytes', () => {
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
  withLens(root, (library) => {
    expect(library.suggestions).toHaveLength(1)
    expect(() =>
      savePage(library, { ...revised, body: '## My Notes\nredacted' }, 3, [], 'agent')
    ).toThrow('user_owned_section_protected')
    expect(
      savePage(library, { ...revised, body: revised.body.replace('Early', 'Late') }, 3, [], 'agent')
        .status
    ).toBe('saved')
  })
  expect(readFileSync(pageFile, 'utf8')).toContain(
    '## Schedule\nLate\n## Source\nLater\n## My Notes\nprivate\n### Follow-up\nmore\n'
  )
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

it('checks lightly edited evidence against historical public prose without blocking fresh figures or private notes', () => {
  const root = setup()
  const prior = '部分原材料供应紧张可能导致新生产线投产时间进一步延后'
  const figure = 'Orders for the new shipyard in January grew by 16 percent despite uncertainty.'
  const overview =
    '## Overview\nAster Fund expects strong inflows after redemption windows open.\n\n## Company Notes\nSee other company filings.'
  const brief = '海外原材料供应紧张或导致新生产线延期'
  const privateText = '해외 공장 신규 설비 공급 지연 여파로 올해 수출 물량이 줄어들 것으로 예상된다'
  withLens(root, (library) => {
    savePage(library, { ...draft, body: `Public\n## My Notes\n${privateText}` }, 0, [], 'user')
    savePage(
      library,
      { ...draft, body: `${prior}\n${figure}\n${overview}\n${brief}\nOrders grew sharply.\n` },
      1,
      [],
      'agent'
    )
    savePage(library, { ...draft, body: 'Revised\n' }, 2, [], 'agent')
  })
  withLens(root, (library) => {
    const method = pageDraft.parse({
      id: 'method/review',
      kind: 'method',
      title: 'Review',
      body: 'Claim[^source][^other]',
      entities: [
        { key: 'a', name: 'Aster' },
        { key: 'b', name: 'Beryl' }
      ]
    })
    const source = (id: string, quote: string): CitationSnapshot => ({
      id,
      pageIds: [method.id],
      title: id,
      quote,
      sourceType: 'report',
      publisher: id,
      origin: 'external_source',
      capturedAt: '2026-01-01T00:00:00Z'
    })
    const other = source('other', privateText.replace('올해', '금년'))
    const save = (quote: string) =>
      savePage(library, method, 0, [source('source', quote), other], 'agent')
    expect(() => save(prior.replace('可能', '或许'))).toThrow('wiki_is_not_primary_evidence')
    for (const edited of [
      'Company expects strong inflows after redemption windows open.',
      brief.replace('或', '将'),
      'Orders grow sharply.'
    ]) {
      expect(() => save(edited)).toThrow('wiki_is_not_primary_evidence')
    }
    expect(save(figure.replace('16', '14')).status).toBe('saved')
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

it('finishes a v1 journal once, preserving authored bytes, restricted search and alert state', () => {
  const root = setup()
  const path = (file: string) => join(root, file)
  const body =
    'Source\r\n## My Notes\r\n비공개 🐳  \r\n### Detail\r\nsecret\r\n## End\r\n~~~\r\n## My Notes\r\n~~~\r\n## Final\r\n<!-- loupist:user-owned -->\r\nconfidential  '
  withLens(root, (lib, db) => {
    savePage(lib, { ...draft, body }, 0, [], 'user')
    saveRules(lib, 'User text', true, 0)
    db.exec(`CREATE TABLE lens_alerts(id TEXT PRIMARY KEY,state TEXT NOT NULL);
      INSERT INTO lens_alerts VALUES('limit','triggered');
      CREATE VIRTUAL TABLE public_pages USING fts5(id UNINDEXED,title,content,tokenize='trigram')`)
  })
  const file = path('.local/index.sqlite')
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const previous = new DatabaseSync(file)
  try {
    previous.exec("UPDATE wiki_index SET fingerprint='earlier'")
  } finally {
    previous.close()
  }
  const page = path('pages/theme/ship.md')
  function expectBytes(path: string, expected: Buffer) {
    const actual = readFileSync(path)
    expect(actual.length).toBe(expected.length)
    expect(actual.equals(expected)).toBe(true)
  }
  const bytes = readFileSync(page)
  const history = path(`meta/revisions/${digest('theme/ship')}.jsonl`)
  const historyBytes = readFileSync(history)
  const manifest = path('manifest.json')
  writeFileSync(
    manifest,
    JSON.stringify({
      format: 'loupist.lens.v1',
      receipts: ['example'],
      enabled: true,
      revision: 1,
      ruleHash: digest('User text'),
      hasContent: true
    })
  )
  const transaction = path('.transaction.json')
  writeFileSync(
    transaction,
    JSON.stringify([{ path: 'meta/rules.md', before: digest('User text'), after: 'Changed\r\n' }])
  )
  expect(() => withLens(root, () => {})).toThrow(
    expect.objectContaining({ code: 'upgrade_required' })
  )
  expect(probeLens(root)).toBe(1)
  expect(upgradeLens(root, 1)).toEqual({ rebuilt: true })
  const index = readFileSync(file)
  expect(probeLens(root)).toBe(2)
  expect(upgradeLens(root, 1)).toEqual({ rebuilt: false })
  expectBytes(file, index)
  expectBytes(page, bytes)
  expectBytes(history, historyBytes)
  expect(existsSync(transaction)).toBe(false)
  withLens(root, (library, db) => {
    expect(library.rules).toEqual({ body: 'Changed\r\n', enabled: false, revision: 2 })
    expect(library.receipts).toEqual(['example'])
    expect(library.pages[0].body).toBe(body)
    expect(library.revisions).toHaveLength(1)
    expect(searchPages(db, 'secret')).toEqual([])
    expect(searchPages(db, 'confidential')).toEqual([])
    expect(searchPages(db, '비공개', true)).toEqual(['theme/ship'])
    expect(db.prepare('SELECT id,state FROM lens_alerts').all()).toEqual([
      { id: 'limit', state: 'triggered' }
    ])
    expect(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='public_pages'").get()
    ).toBeUndefined()
  })
  expectBytes(page, bytes)
  writeFileSync(manifest, JSON.stringify({ format: 'loupist.lens.v3' }))
  expect(() => withLens(root, () => {})).toThrow(expect.objectContaining({ code: 'newer_data' }))
})

it('reopens compound receipts and preserves separate private sections across merge, split and Undo', () => {
  const root = setup()
  const other = { ...draft, id: 'theme/port', title: 'Port', body: '## Port\nArrival\n' }
  const secret = (id: string) => `## My Notes\n${id}  \n### Private\n별도\n`
  for (const page of [draft, other]) {
    withLens(root, (lib) => savePage(lib, page, 0, [], 'user'))
    const file = join(root, 'pages', `${page.id}.md`)
    writeFileSync(file, readFileSync(file, 'utf8') + secret(page.id))
  }
  const tx = withLens(root, (lib) =>
    curate(
      lib,
      {
        action: 'page.merge',
        id: draft.id,
        expectedRevision: 2,
        input: { source: other.id, sourceRevision: 2 }
      },
      'agent'
    )
  )
  const assertNotes = () => {
    for (const page of [draft, other]) {
      const file = readFileSync(join(root, 'pages', `${page.id}.md`), 'utf8')
      expect(file.slice(file.indexOf('## My Notes'))).toEqual(secret(page.id))
    }
  }
  assertNotes()
  expect(() =>
    withLens(root, (lib) =>
      curate(lib, { action: 'page.undo', id: draft.id, expectedRevision: 3 }, 'agent')
    )
  ).toThrow(expect.objectContaining({ code: 'lens_revision_conflict' }))
  const undo = withLens(root, (lib) => curate(lib, { action: 'tx.undo', id: tx.tx }, 'agent'))
  expect(undo.pages).toHaveLength(2)
  assertNotes()
  const split = withLens(root, (lib) =>
    curate(
      lib,
      {
        action: 'page.split',
        id: draft.id,
        expectedRevision: 4,
        input: { id: 'theme/new', title: 'New', heading: 'Schedule' }
      },
      'agent'
    )
  )
  assertNotes()
  withLens(root, (lib) => curate(lib, { action: 'tx.undo', id: split.tx }, 'agent'))
  assertNotes()
})

it('respects explicit splits when a legacy page is rediscovered by a different script', async () => {
  await prepareIssuers()
  const root = setup()
  const original = { ...draft, id: 'entity/original', kind: 'entity' as const, title: 'SK hynix' }
  withLens(root, (lib) => savePage(lib, original, 0, [], 'user'))
  const create = {
    action: 'page.create' as const,
    input: { ...original, id: 'entity/new', title: '에스케이하이닉스' }
  }
  expect(withLens(root, (lib) => author(lib, create, 'agent', true))).toMatchObject({
    status: 'duplicate',
    id: original.id
  })
  expect(
    withLens(root, (lib) =>
      author(
        lib,
        create,
        'agent',
        true,
        undefined,
        bindingLinks([['SK hynix', create.input.title, 'split']])
      )
    )
  ).toMatchObject({ status: 'saved' })
})
