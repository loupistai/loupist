import { randomUUID } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createOrcaSessionId } from '../../../shared/agent-session/identity/orca-session-address'
import { createDefaultLocalOrcaProfile } from '../../../shared/orca-profiles/orca-profiles'
import type { LensRequest } from '../../../shared/loupist/lens-request'
import {
  getActiveRpcAgentSessionId,
  runWithActiveRpcCaller
} from '../../runtime/rpc/callers/active-call'
import { profileStorage, retireStorage } from '../storage/client'
import { buildWorker, workerDirectory } from '../worker-directory.test-fixture'
import { executeLens, type LensHost } from './service'
import { savePage } from './authoring'
import { readLensSnapshot, withLens } from './store'

const first = 'a'.repeat(64)
const other = 'b'.repeat(64)
const id = 'note/supply'
const create: LensRequest = {
  action: 'page.create',
  input: { id, kind: 'note', title: 'Supply', body: '## Updates\nInitial' }
}

let directory: string
const root = (project = first) => join(directory, 'loupist', 'lens', project)
function openStorage() {
  const worker = join(directory, 'worker.cjs')
  profileStorage(directory, () => new Worker(worker, { workerData: { directory } }))
}
beforeEach(async () => {
  directory = workerDirectory('lens-queue-')
  await buildWorker('storage/loupist-worker-entry.ts', join(directory, 'worker.cjs'))
  openStorage()
})
afterEach(async () => {
  await retireStorage(directory)
  rmSync(directory, { recursive: true, force: true })
})

function chat(project = first, passive?: true) {
  const session = createOrcaSessionId(randomUUID)
  const current = () => getActiveRpcAgentSessionId() === session
  const access: LensHost['access'] = {
    directory,
    current,
    session,
    sessionAuthenticated: current,
    project,
    data: {
      projectId: project,
      lens: project,
      watch: project,
      imports: project,
      chart: project,
      chatDefaults: project,
      programs: project,
      legacyChart: undefined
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
  const add = a({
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
  })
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
  rmSync(index, { recursive: true })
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
