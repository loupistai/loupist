import { workerPaths } from '../test-workers.test-fixture'
import { randomUUID } from 'node:crypto'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createOrcaSessionId } from '../../../shared/agent-session/identity/orca-session-address'
import { createDefaultLocalOrcaProfile } from '../../../shared/orca-profiles/orca-profiles'
import type { LensRequest } from '../../../shared/loupist/lens-request'
import {
  getActiveRpcAgentSessionId,
  runWithActiveRpcCaller
} from '../../runtime/rpc/callers/active-call'
import { profileStorage, retireStorage } from '../storage/client'
import { workerDirectory } from '../worker-directory.test-fixture'
import * as exchange from '../knowledge/world-exchange'
import { executeLens, onWorldCommit, type LensHost } from './service'
import { encodeWorldBundle, importWorldBundle } from '../knowledge/world-exchange'
import { resolveSuggestion, savePage } from './authoring'
import { readLensSnapshot, withLens } from './store'

const first = 'a'.repeat(64)
const other = 'b'.repeat(64)
const id = 'note/supply'
const create: LensRequest = {
  action: 'page.create',
  input: { id, kind: 'note', title: 'Supply', body: '## Updates\nInitial' }
}

const addCheck: LensRequest = {
  action: 'check.upsert',
  id,
  input: {
    id: 'volume',
    label: 'Supply',
    target: {
      kind: 'metric',
      entity: { key: 'issuer', name: 'Issuer' },
      dimension: { metric: 'Supply', unit: 'units', periodSelector: { mode: 'latest' } }
    },
    triggerWhen: { op: 'gt', decimal: '10' }
  }
}

let directory: string
const root = (project = first) => join(directory, 'loupist', 'lens', project)
function openStorage() {
  const worker = workerPaths.storage
  profileStorage(directory, () => new Worker(worker, { workerData: { directory } }))
}
beforeEach(() => {
  directory = workerDirectory('lens-queue-')
  openStorage()
})
afterEach(async () => {
  await retireStorage(directory)
  rmSync(directory, { recursive: true, force: true })
})

function fixtureAccess(
  project: string,
  direct: boolean,
  session = createOrcaSessionId(randomUUID),
  current = () => true
): LensHost['access'] {
  return {
    directory,
    current,
    session,
    direct,
    sessionAuthenticated: current,
    project,
    data: {
      projectId: project,
      lens: project,
      watch: project,
      imports: project,
      chart: project,
      chatDefaults: project,
      programs: project
    },
    projectName: project,
    projectId: project,
    installation: 'local',
    scope: session,
    workspace: `folder:${session}`,
    cwd: directory,
    instance: undefined,
    profile: createDefaultLocalOrcaProfile(1),
    owner: { id: project, createdAt: 1 }
  }
}

function chat(project = first, passive?: true, direct = true) {
  const session = createOrcaSessionId(randomUUID)
  const current = () => getActiveRpcAgentSessionId() === session
  const access = fixtureAccess(project, direct, session, current)
  return (request: LensRequest, signal = new AbortController().signal) =>
    runWithActiveRpcCaller(
      { kind: 'local-cli' },
      () =>
        executeLens(
          {
            access,
            current,
            signal,
            actor: 'agent',
            passive,
            scopeKey: project,
            profileDir: directory
          },
          request
        ),
      session
    )
}

it('uses only a live direct owner turn for Lens edits and keeps notes private through resolution and archive', async () => {
  const owner = chat()
  const indirect = chat(first, undefined, false)
  const passive = chat(first, true)
  const notes = '## My Notes\nPRIVATE TEXT  \n\n'
  await owner(create)
  withLens(root(), (lib) => {
    savePage(lib, { ...lib.pages[0], body: `Owner edit\n${notes}` }, 1, [], 'user')
  })
  await expect(
    owner({ action: 'page.patch', id, expectedRevision: 1, input: { body: 'Conflict' } })
  ).resolves.toMatchObject({ status: 'staged_conflict' })
  const [suggestion] = readLensSnapshot(root()).suggestions
  const resolve: LensRequest = {
    action: 'suggestion.resolve',
    id: suggestion.id,
    expectedRevision: 2,
    input: { accept: true }
  }
  const archive: LensRequest = { action: 'page.archive', id, expectedRevision: 3 }
  const rules: LensRequest = {
    action: 'rules.set',
    input: { markdown: 'Use dates', expectedRevision: 0 }
  }
  const toggle: LensRequest = {
    action: 'rules.toggle',
    input: { enabled: true, expectedRevision: 1 }
  }
  const method: LensRequest = {
    action: 'page.create',
    input: { id: 'method/research', kind: 'method', title: 'Research', body: 'Check dates' }
  }
  for (const request of [
    rules,
    toggle,
    method,
    resolve,
    archive,
    { action: 'evolution.add', id, input: { summary: 'Edit' } },
    { action: 'check.remove', id: 'volume' }
  ] as const) {
    await expect(indirect(request)).rejects.toThrow('denied')
    await expect(passive(request)).rejects.toThrow('denied')
  }
  await expect(owner(rules)).resolves.toMatchObject({ revision: 1 })
  await expect(owner(rules)).rejects.toThrow('lens_revision_conflict')
  await expect(owner(toggle)).resolves.toMatchObject({ enabled: true })
  await expect(owner(method)).resolves.toMatchObject({ status: 'saved' })
  await expect(owner({ ...resolve, expectedRevision: 1 })).rejects.toThrow('lens_revision_conflict')
  await expect(owner(resolve)).resolves.toMatchObject({ status: 'saved' })
  const shown = await owner({ action: 'page.show', id, includeHistory: true })
  expect(shown).toMatchObject({ page: { updatedBy: 'agent' } })
  expect(JSON.stringify(shown)).not.toContain('PRIVATE')
  await expect(owner({ ...archive, expectedRevision: 2 })).rejects.toThrow('lens_revision_conflict')
  await expect(owner(archive)).resolves.toMatchObject({ revision: 4 })
  expect(readLensSnapshot(root()).pages.find((p) => p.id === id)).toMatchObject({
    archived: true,
    body: `Conflict\n${notes}`
  })
})

it('blocks private citation promotion before staging and on acceptance of a stored conflict', async () => {
  const owner = chat()
  const pageId = 'entity/aster'
  const notes = '## My Notes\nPrivate [^secret]'
  withLens(root(), (lib) => {
    savePage(
      lib,
      {
        id: pageId,
        kind: 'entity',
        title: 'Aster',
        body: `Public [^pub]\n${notes}`,
        aliases: [],
        tags: [],
        entities: [],
        peers: []
      },
      0,
      ['pub', 'secret'].map((key) => ({
        id: key,
        pageIds: [pageId],
        title: key,
        quote: key === 'secret' ? 'privatecanary' : 'Public quote',
        origin: 'user',
        sourceType: 'note',
        capturedAt: '2026-01-01T00:00:00Z'
      })),
      'user'
    )
  })
  const patch = (body: string) =>
    owner({ action: 'page.patch', id: pageId, expectedRevision: 1, input: { body } })
  const attack = 'Updated [^secret]'
  await expect(patch(attack)).rejects.toThrow('missing_citation')
  expect(readLensSnapshot(root()).suggestions).toHaveLength(0)
  await expect(patch('Updated')).resolves.toMatchObject({ status: 'staged_conflict' })
  const suggestionId = withLens(root(), (lib) => {
    const [stored] = lib.suggestions
    stored.draft.body = attack
    return stored.id
  })
  await expect(
    owner({
      action: 'suggestion.resolve',
      id: suggestionId,
      expectedRevision: 1,
      input: { accept: true }
    })
  ).rejects.toThrow('missing_citation')
  expect(() => withLens(root(), (lib) => resolveSuggestion(lib, suggestionId, true, 1))).toThrow(
    'missing_citation'
  )
  expect(await owner({ action: 'page.show', id: pageId })).toMatchObject({
    page: { revision: 1, body: 'Public [^pub]\n' },
    citations: [{ id: 'pub' }]
  })
  expect(await owner({ action: 'search', query: 'privatecanary' })).toEqual([])
})

it('lets another project commit while one Lens index is locked and preserves same-root write order', async () => {
  const a = chat()
  const b = chat()
  const independent = chat(other)
  await Promise.all([a(create), independent(create)])
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(join(root(), '.local', 'index.sqlite'))
  db.exec('BEGIN IMMEDIATE')
  const add = (summary: string): LensRequest => ({
    action: 'evolution.add',
    id,
    input: { summary }
  })
  const results = await Promise.allSettled([
    a(add('one')),
    b(add('two')),
    a(add('three')),
    independent(add('independent')).finally(() => db.close())
  ])
  expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'])
  expect(readLensSnapshot(root()).evolution.map((e) => e.summary)).toEqual([
    '',
    'one',
    'two',
    'three'
  ])
  expect(readLensSnapshot(root(other)).evolution.map((e) => e.summary)).toEqual(['', 'independent'])
})

it('orders World-backed check creation before removal and withdraws a cancelled queued write', async () => {
  const a = chat()
  const b = chat()
  await a(create)
  const stop = new AbortController()
  const add = a(addCheck)
  const cancelled = b({ action: 'page.archive', id, expectedRevision: 1 }, stop.signal)
  const remove = b({ action: 'check.remove', id: 'volume' })
  stop.abort(new Error('cancelled'))
  await expect(cancelled).rejects.toThrow('cancelled')
  await expect(Promise.all([add, remove])).resolves.toMatchObject([
    { check: { id: 'volume' } },
    { removed: true }
  ])
  const saved = readLensSnapshot(root())
  expect(saved.checks).toEqual([])
  expect(saved.pages[0].archived).toBe(false)
})

it('keeps passive lookups side-effect free before and after a queued write', async () => {
  const read = chat(first, true)
  await expect(read({ action: 'list' })).resolves.toEqual([])
  await expect(read({ action: 'world.import' })).rejects.toThrow('denied')
  expect(existsSync(root())).toBe(false)
  await expect(
    Promise.all([chat()(create), read({ action: 'page.show', id })])
  ).resolves.toMatchObject([{ status: 'saved' }, { page: { revision: 1 } }])
  const index = join(root(), '.local')
  await retireStorage(directory)
  rmSync(index, { recursive: true })
  openStorage()
  await expect(read({ action: 'search', query: 'Initial' })).resolves.toMatchObject([{ id }])
  expect(existsSync(index)).toBe(false)
})

it('combines concurrent agent appends to one revision without duplicating retried claims', async () => {
  const a = chat()
  const b = chat()
  await a(create)
  const append = (claim: string): LensRequest => ({
    action: 'page.patch',
    id,
    expectedRevision: 1,
    input: {
      sections: [
        {
          op: 'append',
          heading: 'Updates',
          markdown: `${claim}[^${claim}]${claim === 'First' ? '\n' : ''}`
        }
      ],
      citations: [
        { id: claim, title: 'Report', quote: `Evidence for ${claim}`, sourceType: 'report' }
      ]
    }
  })
  const receipts = await Promise.all([a(append('First')), b(append('Second')), a(append('First'))])
  expect(receipts).toMatchObject([
    { status: 'saved', revision: 2 },
    { status: 'saved', revision: 3, merged: true },
    { status: 'unchanged', revision: 3 }
  ])
  const stored = readLensSnapshot(root())
  expect(stored.pages[0].body).toBe('## Updates\nInitial\nFirst[^First]\nSecond[^Second]')
  expect(stored.citations.map((c) => c.id)).toEqual(['First', 'Second'])
  withLens(root(), (lib) => {
    const page = lib.pages[0]
    savePage(lib, { ...page, body: `${page.body}\nReviewed` }, 3, [], 'user')
  })
  await expect(a({ ...append('Third'), expectedRevision: 3 })).resolves.toMatchObject({
    status: 'staged_conflict'
  })
  expect(readLensSnapshot(root()).pages[0].body).toBe(
    '## Updates\nInitial\nFirst[^First]\nSecond[^Second]\nReviewed'
  )
})

it('drains pending work on profile retirement before reopening the same root', async () => {
  const a = chat()
  const b = chat()
  await a(create)
  const results = Promise.allSettled([
    a({ action: 'page.show', id }),
    b({ action: 'page.archive', id, expectedRevision: 1 })
  ])
  await retireStorage(directory)
  expect((await results).map((r) => r.status)).toEqual(['rejected', 'rejected'])
  openStorage()
  await expect(b({ action: 'page.show', id })).resolves.toMatchObject({ page: { archived: false } })
})

it('pages long histories without serializing private notes or the entire revision chain', async () => {
  const owner = chat()
  await owner(create)
  withLens(root(), (lib) => {
    const head = lib.pages[0]
    for (let revision = 2; revision <= 64; revision++) {
      const next = {
        ...head,
        revision,
        body: `## Updates\n${revision} ${'x'.repeat(128 * 1024)}\n## My Notes\nSECRET\n`
      }
      lib.pages[0] = next
      lib.revisions.push(next)
    }
  })
  const head = { action: 'page.show', id } as const
  const list = z
    .object({ historyCount: z.number(), revisions: z.array(z.unknown()) })
    .parse(await owner({ ...head, includeHistory: true }))
  expect(list.historyCount).toBe(64)
  expect(list.revisions).toHaveLength(50)
  expect(list.revisions[0]).not.toHaveProperty('body')
  const revisionBodies = z.looseObject({
    revisions: z.array(z.looseObject({ revision: z.number(), body: z.string() }))
  })
  const prior = revisionBodies.parse(
    await owner({
      ...head,
      includeHistory: true,
      historyBodies: true,
      offset: 6,
      limit: 1
    })
  )
  expect(prior.revisions[0]).toMatchObject({ revision: 7 })
  expect(prior.revisions[0].body).toContain('7 xxx')
  expect(JSON.stringify(prior)).not.toContain('SECRET')
  const legacy = revisionBodies.extend({ revisionMetadata: z.array(z.unknown()) }).parse(
    await profileStorage(directory).lens(
      {
        scopeKey: first,
        actor: 'user',
        legacyHistory: true,
        request: { ...head, includeHistory: true }
      },
      () => true,
      new AbortController().signal
    )
  )
  expect(legacy.revisionMetadata).toHaveLength(50)
  expect(legacy.revisions.at(-2)).toMatchObject({ revision: 63 })
  expect(legacy.revisions.at(-2)?.body).toContain('63 xxx')
  expect(Buffer.byteLength(JSON.stringify(legacy))).toBeLessThanOrEqual(8 * 1024 * 1024)
  const row = revisionBodies.parse(await owner({ ...head, historyRevision: 7 }))
  expect(row.revisions).toHaveLength(1)
  expect(row.revisions[0].body).toContain('7 xxx')
  expect(JSON.stringify(row)).not.toContain('SECRET')
})

it('reports unavailable World bindings independently of the current page', async () => {
  const owner = chat()
  await owner({
    ...create,
    input: { ...create.input, entities: [{ key: 'aster', name: 'Aster' }] }
  })
  writeFileSync(join(directory, 'loupist', 'knowledge-v1.sqlite'), 'invalid')
  await expect(owner({ action: 'page.show', id })).resolves.toMatchObject({
    worldBindingStatus: { status: 'degraded' }
  })
})

it('keeps imported World bindings available when the native store cannot be read', async () => {
  const owner = chat()
  const ref = { key: 'aster', name: 'Aster' }
  await owner({ ...create, input: { ...create.input, entities: [ref] } })
  const access = fixtureAccess(first, true)
  const signal = new AbortController().signal
  const host: LensHost = {
    access,
    profileDir: directory,
    scopeKey: first,
    actor: 'user',
    signal,
    current: access.current
  }
  await importWorldBundle(
    access,
    signal,
    encodeWorldBundle({ entities: [ref], facts: [], observations: [] })
  )
  writeFileSync(join(directory, 'loupist', 'knowledge-v1.sqlite'), 'invalid')
  await expect(executeLens(host, { action: 'page.show', id })).resolves.toMatchObject({
    worldBindingStatus: { status: 'degraded' },
    bindings: [{ status: 'bound', key: 'aster' }]
  })
  await expect(
    executeLens(host, { action: 'check.evaluate', input: { alertsOnly: true } })
  ).resolves.toEqual([])
  await expect(owner({ action: 'page.show', id })).resolves.toMatchObject({
    bindings: [{ status: 'unbound' }]
  })
})

it('lets excerpts and edits pass a pending World lookup and rebinds the edited page', async () => {
  const owner = chat()
  await owner({
    ...create,
    input: { ...create.input, entities: [{ key: 'aster', name: 'Aster' }] }
  })
  const access = fixtureAccess(first, true)
  const host: LensHost = {
    access,
    profileDir: directory,
    scopeKey: first,
    actor: 'user',
    signal: new AbortController().signal,
    current: access.current
  }
  await expect(onWorldCommit(host)).resolves.toBe(false)
  await owner(addCheck)
  const checking = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const binding = vi
    .spyOn(exchange, 'openWorldBinding')
    .mockImplementation(async (_access, signal, _desktop, refs) => {
      signal.addEventListener('abort', () => resume.resolve(), { once: true })
      if (refs.some((ref) => ref.key === 'aster')) {
        started.resolve()
      } else {
        checking.resolve()
      }
      await resume.promise
      return {
        world: [refs.map((ref) => ({ ref, localWorldId: ref.key, observations: [] }))],
        worldBindingStatus: { status: 'ok' }
      }
    })
  try {
    const page = executeLens(host, { action: 'page.show', id })
    await Promise.race([started.promise, page])
    const commit = onWorldCommit(host)
    await Promise.race([checking.promise, page, commit])
    await expect(
      owner({ action: 'page.show', id, input: { excerptOnly: true } })
    ).resolves.toMatchObject({ page: { revision: 1 } })
    await executeLens(host, {
      action: 'page.patch',
      id,
      expectedRevision: 1,
      input: { entities: [{ key: 'cedar', name: 'Cedar' }] }
    })
    resume.resolve()
    await expect(commit).resolves.toBe(false)
    await expect(page).resolves.toMatchObject({
      page: { revision: 2 },
      bindings: [{ key: 'cedar', status: 'bound' }]
    })
  } finally {
    resume.resolve()
    binding.mockRestore()
  }
})
