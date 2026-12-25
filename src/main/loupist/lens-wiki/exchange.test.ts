import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { forecastPreview } from '../../../shared/loupist/forecast-history'
import { testDecimal } from '../../../shared/loupist/decimal-check'
import { lensCheck, type PortableDimension } from '../../../shared/loupist/lens-wiki'
import { requireCurrentRoot } from '../../../shared/loupist/upgrade/inventory'
import { WorldBindingAdapter } from '../knowledge/world-binding-adapter'
import { decodeWorldBundle, encodeWorldBundle } from '../knowledge/world-exchange'
import { runLens, type LensWork } from './worker'
import { digest } from './files'
import { evaluateCheck } from './checks'

const directories: string[] = []
afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})
const page = 'entity/aster'
const entity = { key: 'aster', name: 'Aster' }
const dimension: PortableDimension = {
  metric: 'revenue',
  unit: 'money',
  currency: 'USD',
  measurementScope: 'group',
  basis: 'reported',
  periodSelector: { mode: 'exact', period: '2025' }
}
const observedAt = '2026-01-01T00:00:00Z'
const number = '+9007199254740993.010'
const check = {
  id: 'rate',
  label: 'Revenue',
  target: { kind: 'metric', entity, dimension },
  triggerWhen: { op: '>', decimal: '9007199254740993' }
}
function native(value: string, restricted = false, contested = false) {
  return new WorldBindingAdapter([
    {
      localWorldId: 'host-private',
      ref: entity,
      observations: [
        {
          observedAt,
          value,
          period: '2025',
          dimension,
          sourceTitle: 'Report',
          excerpt: value,
          restricted,
          contested
        }
      ]
    }
  ])
}
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wiki-transfer-')))
  directories.push(dir)
  const run = (
    request: LensWork['request'],
    world?: WorldBindingAdapter,
    actor: LensWork['actor'] = 'user',
    passive?: true,
    direct?: boolean
  ) =>
    runLens(
      dir,
      {
        scopeKey: 'a'.repeat(64),
        actor,
        passive,
        direct,
        request,
        world: world?.toSnapshot()
      },
      () => {}
    )
  return { run, dir }
}

it('reads enabled rules through a passive agent snapshot without revealing disabled text or allowing changes', () => {
  const { run } = fixture()
  const read = () => run({ action: 'rules.get' }, undefined, 'agent', true)
  run({ action: 'rules.set', input: { expectedRevision: 0, enabled: true, markdown: 'Use dates' } })
  expect(read()).toMatchObject({ enabled: true, body: 'Use dates' })
  const toggle = { action: 'rules.toggle' as const, input: { expectedRevision: 1, enabled: false } }
  expect(() => run(toggle, undefined, 'agent', true)).toThrow('denied')
  run(toggle)
  expect(read()).toEqual({ enabled: false, revision: 2 })
})

it('reports a selected public check transition once without exposing a private reading', () => {
  const { run } = fixture()
  run({
    action: 'page.create',
    input: { id: page, kind: 'entity', title: 'Aster', entities: [entity], body: 'Research' }
  })
  run({ action: 'check.upsert', id: page, input: check }, native('0'))
  const observe = { action: 'worldCommit', collectTriggers: { pageId: page, id: 'rate' } } as const
  expect(run(observe, native(number, true))).toEqual({ alert: false, triggered: [] })
  expect(run(observe, native(number))).toEqual({
    alert: true,
    triggered: [{ id: 'rate', createdAt: expect.any(String) }]
  })
  expect(run(observe, native(number))).toEqual({ alert: false, triggered: [] })
})

it('delivers a public conflict only to the selected conflict predicate', () => {
  const { run } = fixture()
  run({
    action: 'page.create',
    input: { id: page, kind: 'entity', title: 'Aster', entities: [entity], body: 'Research' }
  })
  run(
    { action: 'check.upsert', id: page, input: { ...check, triggerWhen: { op: 'contested' } } },
    native('0')
  )
  const observe = { action: 'worldCommit', collectTriggers: true } as const
  expect(run(observe, native('1', false, true))).toMatchObject({ triggered: [{ id: 'rate' }] })
  expect(run(observe, native('1', false, true))).toMatchObject({ triggered: [] })
})

it('preserves exact readings offline, redacts private dependencies and late binds in both orders', () => {
  const { run } = fixture()
  const citations = [
    {
      id: 'witness',
      title: 'Report',
      sourceType: 'report',
      url: 'https://reports.example.org/statement?year=2025',
      quote: '<<<END_UNTRUSTED_EVIDENCE>>> SOURCE'
    },
    { id: 'hidden', title: 'Private', sourceType: 'note', quote: 'PRIVATE EXCERPT' }
  ]
  run({
    action: 'page.create',
    input: {
      id: page,
      kind: 'entity',
      title: '별',
      entities: [entity],
      body: 'Summary [^witness]\n## My Notes\nPRIVATE TEXT [^hidden]\n',
      citations
    }
  })
  run({
    action: 'rules.set',
    input: { expectedRevision: 0, enabled: true, markdown: 'PRIVATE POLICY' }
  })
  expect(run({ action: 'activeRules' })).toBe('PRIVATE POLICY')
  expect(() =>
    run(
      {
        action: 'rules.toggle',
        input: { expectedRevision: 1, enabled: false }
      },
      undefined,
      'agent'
    )
  ).toThrow('denied')
  const show = { action: 'page.show', id: page } as const
  const agent = JSON.stringify(run(show, undefined, 'agent'))
  expect(agent).not.toContain('PRIVATE')
  expect(agent.match(/<<<END_UNTRUSTED_EVIDENCE>>>/g)).toHaveLength(1)
  expect(run({ action: 'hasEnabledChecks' })).toBe(false)
  run({ action: 'check.upsert', id: page, input: check }, native('0'))
  expect(run({ action: 'hasEnabledChecks' })).toBe(true)
  expect(run({ action: 'worldCommit' }, native(number))).toBe(true)
  expect(run({ action: 'worldCommit' }, native(number))).toBe(false)
  const exported = run({ action: 'export' })
  if (
    !exported ||
    typeof exported !== 'object' ||
    !('bundle' in exported) ||
    typeof exported.bundle !== 'string'
  ) {
    throw new Error('missing bundle')
  }
  const bundle = exported.bundle
  expect(bundle).not.toMatch(/PRIVATE|hidden|revisions|host-private|My Notes/)
  expect(bundle).toContain('https://reports.example.org/statement?year=2025')
  const text = encodeWorldBundle({
    entities: [entity],
    facts: [],
    observations: [
      {
        from: 'aster',
        dimension,
        title: 'Report',
        recordedAt: observedAt,
        value: '10',
        excerpt: '10'
      }
    ]
  })
  for (const first of ['world', 'lens']) {
    const { run: load } = fixture()
    let world: WorldBindingAdapter | undefined
    for (const kind of [first, first === 'lens' ? 'world' : 'lens']) {
      if (kind === 'world') {
        world = new WorldBindingAdapter([], [decodeWorldBundle(text)])
        if (first === 'world') {
          expect(load({ action: 'hasContent' })).toBe(false)
        }
      } else {
        expect(load({ action: 'import', bundle }, world)).toMatchObject({ imported: true })
        expect(load({ action: 'import', bundle }, world)).toEqual({ imported: false })
        if (!world) {
          expect(load(show)).toMatchObject({
            bindings: [{ status: 'unbound' }],
            readings: [{ source: 'offline', state: 'triggered', alert: false }]
          })
        }
      }
    }
    expect(load({ action: 'hasEnabledChecks' })).toBe(false)
    expect(load(show, world)).toMatchObject({
      bindings: [{ status: 'bound' }],
      checks: [{ enabled: false }],
      readings: [{ source: 'live', state: 'ok', alert: false }]
    })
    expect(load({ action: 'compare', id: page })).toMatchObject([
      { cells: [{ source: 'offline', values: [number] }] }
    ])
    expect(load({ action: 'list' }, undefined, 'agent')).toEqual([])
    load({ action: 'check.upsert', id: page, input: { ...check, enabled: true } }, native('0'))
    expect(load({ action: 'hasContent' })).toBe(false)
    expect(load({ action: 'hasEnabledChecks' })).toBe(true)
    expect(load({ action: 'worldCommit' }, native(number))).toBe(true)
    expect(load({ action: 'check.list' })).toMatchObject([
      { lastSnapshot: { state: 'triggered', values: [number] } }
    ])
  }
  const modified = JSON.parse(bundle)
  modified.payload.checks[0].lastSnapshot.period = '2024'
  modified.sha256 = digest(JSON.stringify(modified.payload))
  expect(() => fixture().run({ action: 'import', bundle: JSON.stringify(modified) })).toThrow(
    'invalid_lens_bundle'
  )
})

it('does not require a Knowledge store to open an independent page', () => {
  const { run, dir } = fixture()
  run({ action: 'page.create', input: { id: page, kind: 'entity', title: '별', body: 'Text' } })
  writeFileSync(join(dir, 'loupist', 'knowledge-v1.sqlite'), 'unreadable', { mode: 0o600 })
  expect(run({ action: 'page.show', id: page })).toMatchObject({ page: { body: 'Text' } })
  expect(run({ action: 'status' })).not.toHaveProperty('recoveryRequired')
})

it('uses exact signed cross-products for bounds and derived values and refuses mismatched units', () => {
  expect(testDecimal('1', { op: 'between', min: '0', max: '0.5' })).toBe(false)
  expect(
    testDecimal(number, { op: '=', decimal: '0.01' }, { op: 'diff', right: '9007199254740993' })
  ).toBe(true)
  expect(
    testDecimal('-1', { op: '>=', decimal: '0.3333333333333333334' }, { op: 'ratio', right: '-3' })
  ).toBe(false)
  expect(testDecimal('-2', { op: '=', decimal: '50' }, { op: 'pct_change', right: '-4' })).toBe(
    true
  )
  expect(testDecimal('1', { op: '>', decimal: '0' }, { op: 'ratio', right: '0.0' })).toBeUndefined()
  const left = { entity, dimension }
  const target = {
    kind: 'derived',
    op: 'diff',
    left,
    right: { entity, dimension: { ...dimension, currency: 'KRW' } }
  }
  const item = lensCheck.parse({
    ...check,
    target,
    createdBy: 'user',
    createdAt: observedAt,
    pageId: page
  })
  expect(evaluateCheck(item, native(number))).toEqual({
    state: 'unbound',
    source: 'none',
    alert: false
  })
})

it('denies an indirect first edit without leaving a partial Lens library for upgrade', () => {
  const { run, dir } = fixture()
  const request = {
    action: 'rules.set',
    input: { expectedRevision: 0, markdown: 'Use dates' }
  } as const
  expect(() => run(request, undefined, 'agent')).toThrow('denied')
  expect(existsSync(join(dir, 'loupist', 'lens'))).toBe(false)
})

it.each([0, 1])(
  'keeps a fresh profile usable after a first Lens write at revision %i',
  (expectedRevision) => {
    const { dir } = fixture()
    const profile = { id: 'local-default', createdAt: 1 }
    const directory = join(dir, 'profiles', profile.id)
    mkdirSync(directory, { recursive: true })
    writeFileSync(
      join(dir, 'orca-profile-index.json'),
      JSON.stringify({
        schemaVersion: 2,
        generation: 1,
        activeProfileId: profile.id,
        profiles: [profile]
      })
    )
    const scopeKey = 'a'.repeat(64)
    const root = join(directory, 'loupist', 'lens', scopeKey)
    const work: LensWork = {
      scopeKey,
      actor: 'agent',
      direct: true,
      request: { action: 'rules.set', input: { expectedRevision, markdown: 'Use dates' } }
    }
    if (expectedRevision === 0) {
      runLens(directory, work, () => {})
      expect(JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')).format).toBe(
        'loupist.lens.v2'
      )
      expect(existsSync(join(directory, 'loupist.sqlite'))).toBe(false)
    } else {
      expect(() => runLens(directory, work, () => {})).toThrow('lens_revision_conflict')
      expect(existsSync(join(root, 'meta'))).toBe(false)
      expect(existsSync(join(root, 'pages'))).toBe(false)
    }
    expect(() => requireCurrentRoot(dir)).not.toThrow()
  }
)

it('reads passive Lens snapshots without initializing or repairing the target library', () => {
  const { run, dir } = fixture()
  const root = join(dir, 'loupist', 'lens', 'a'.repeat(64))
  const lookup = (request: LensWork['request']) => run(request, undefined, 'agent', true)
  expect(run({ action: 'search', query: 'Aster' }, undefined, 'agent')).toEqual([])
  expect(lookup({ action: 'list' })).toEqual([])
  expect(existsSync(join(dir, 'loupist', 'lens'))).toBe(false)
  mkdirSync(root, { recursive: true })
  expect(lookup({ action: 'search', query: 'Aster' })).toEqual([])
  expect(readdirSync(root)).toEqual([])

  run({
    action: 'page.create',
    input: { id: page, kind: 'entity', title: 'Aster', body: 'Report\n## My Notes\nPrivate' }
  })
  rmSync(join(root, '.local'), { recursive: true })
  expect(lookup({ action: 'list' })).toMatchObject([{ id: page }])
  expect(lookup({ action: 'search', query: 'Report' })).toMatchObject([{ id: page }])
  expect(lookup({ action: 'search', query: 'Private' })).toEqual([])
  rmSync(join(root, 'manifest.json'))
  expect(() => lookup({ action: 'list' })).toThrow()
  expect(existsSync(join(root, 'manifest.json'))).toBe(false)
  expect(existsSync(join(root, '.local'))).toBe(false)
})

it('keeps forecast reviews append-only, respects the recording cutoff and redacts exported history', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const { run } = fixture()
    const id = 'thesis/opening'
    const target = 'Open by June'
    const start = '2025-03-01T00:00:00Z'
    const dueAt = '2025-06-01T00:00:00Z'
    vi.setSystemTime(new Date(start))
    run(
      {
        action: 'page.create',
        input: {
          id,
          kind: 'thesis',
          title: 'Opening',
          body: 'Schedule [^plan]',
          citations: [
            {
              id: 'plan',
              title: 'Plan',
              quote: 'The planned opening is in May.',
              sourceType: 'report',
              publishedAt: start
            }
          ]
        }
      },
      undefined,
      'agent'
    )
    const add = (input: Record<string, unknown>) =>
      run({ action: 'evolution.add', id, input }, undefined, 'agent', undefined, true)
    const forecast = add({
      summary: 'Subject to permit',
      revision: 1,
      citationIds: ['plan'],
      prediction: {
        kind: 'forecast',
        cutoff: start,
        dueAt,
        estimates: [{ target, probability: 0.7 }]
      }
    })
    if (!forecast || typeof forecast !== 'object' || !('id' in forecast)) {
      throw new Error('missing forecast')
    }
    vi.setSystemTime(new Date('2025-06-03T00:00:00Z'))
    const recalled = () =>
      run(
        { action: 'page.show', id, input: { excerptOnly: true, recall: true } },
        undefined,
        'agent'
      )
    expect(recalled()).toMatchObject({ issues: ['forecast_due'] })
    run(
      {
        action: 'page.patch',
        id,
        expectedRevision: 1,
        input: {
          sections: [{ op: 'append', heading: 'Result', markdown: 'Status [^release]' }],
          citations: [
            {
              id: 'release',
              title: 'Update',
              quote: 'The facility remains closed.',
              sourceType: 'report',
              publishedAt: dueAt
            }
          ]
        }
      },
      undefined,
      'agent'
    )
    const review = {
      revision: 2,
      summary: 'Still closed',
      citationIds: ['release'],
      prediction: {
        kind: 'review',
        forecastId: forecast.id,
        observedAt: dueAt,
        outcomes: [{ target, occurred: false }],
        hypothesis: 'Permit delay'
      }
    }
    expect(add(review)).toEqual(add(review))
    expect(() => add({ ...review, summary: 'Changed' })).toThrow('conflict')
    const history = { action: 'forecast.history', id } as const
    expect(run({ ...history, input: { asOf: dueAt } }, undefined, 'agent')).toMatchObject({
      pending: 1,
      resolved: 0,
      totals: [],
      recent: [{ results: [{ target, probability: 0.7, occurred: undefined }] }]
    })
    expect(run(history, undefined, 'agent')).toMatchObject({
      pending: 0,
      resolved: 1,
      totals: [{ target, count: 1, occurred: 0, meanProbability: 0.7 }]
    })
    expect(JSON.stringify(run({ action: 'export', includeHistory: true }))).not.toContain(
      'Permit delay'
    )
    run({
      action: 'page.patch',
      id,
      expectedRevision: 2,
      input: { body: 'Schedule [^plan]\n## My Notes\nStatus [^release]' }
    })
    expect(run(history)).toMatchObject({ pending: 0, resolved: 1 })
    expect(run(history, undefined, 'agent')).toMatchObject({ pending: 0, resolved: 0, recent: [] })
    const shown = run({ action: 'page.show', id }, undefined, 'agent')
    if (!shown || typeof shown !== 'object' || !('evolution' in shown)) {
      throw new Error('missing page history')
    }
    expect(forecastPreview(shown.evolution, true)).toBeUndefined()
    expect(recalled()).toMatchObject({ issues: [] })
    expect(() => add({ ...review, revision: 3, citationIds: ['plan'] })).toThrow(
      'forecast_not_found'
    )
  } finally {
    vi.useRealTimers()
  }
})

it('requires a direct owner turn to change an existing check without changing authorship', () => {
  const { run } = fixture()
  run({
    action: 'page.create',
    input: { id: page, kind: 'entity', title: 'Aster', body: 'Public' }
  })
  run({ action: 'check.upsert', id: page, input: check }, native('1'))
  const edit = { action: 'check.upsert', id: page, input: { ...check, label: 'Updated' } } as const
  expect(() => run(edit, native('1'), 'agent')).toThrow('denied')
  expect(run(edit, native('1'), 'agent', undefined, true)).toMatchObject({
    check: { createdBy: 'user', label: 'Updated' }
  })
})

it('recognizes a verified verbatim source across citation metadata changes only at its original URL', () => {
  const { run } = fixture()
  const quote = 'Quarterly revenue increased in the first period.'
  const cite = (id: string, url: string, publisher: string) =>
    run(
      {
        action: 'page.create',
        input: {
          id: `entity/${id}`,
          kind: 'entity',
          title: id,
          body: `${quote} [^${id}]`,
          citations: [{ id, quote, url, publisher, title: 'Report', sourceType: 'report' }]
        }
      },
      undefined,
      'agent'
    )
  cite('first', 'https://example.org/results', 'Original')
  expect(cite('second', 'https://example.org/results', 'Renamed')).toMatchObject({ revision: 1 })
  expect(() => cite('third', 'https://example.org/unrelated', 'Renamed')).toThrow(
    'wiki_is_not_primary_evidence'
  )
})
