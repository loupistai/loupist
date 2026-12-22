import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createDefaultLocalOrcaProfile } from '../../../shared/orca-profiles/orca-profiles'
import type { ChartCommand } from '../../../shared/rpc-contract/chart-params'
import { createStore, closeTestStores, testState } from '../../persistence/persistence-test-harness'
import { openWritableProfileStateDatabase } from '../../persistence/profile-state/database/profile-state-database'
import { importProfileStateJson } from '../../persistence/profile-state/documents/profile-state-documents'
import { OrcaRuntimeService } from '../../runtime/orca-runtime'
import Database from '../../sqlite/sync-database'
import { accessWatchlist } from '../asset-watchlist'
import { addonPath, fixture, nativeTest, openStorage } from '../cold-profile.test-fixture'
import { key } from '../contract'
import { createChatKnowledgeStore } from '../context/chat-knowledge-settings'
import { runLens, type LensWork } from '../lens-wiki/worker'
import { projectData } from '../project-data'
import { localPrograms } from '../programs'
import { closeProfileReceipts } from '../receipt-client'
import { retireStorage } from '../storage/client'
import { resolveWatchOwner } from '../watchlist-owner'
import { workerDirectory } from '../worker-directory.test-fixture'
import { authorized, importWorld } from '../world/publisher'
import { maintainRoot } from './session'

const profile = createDefaultLocalOrcaProfile(1)
const installation = randomUUID()
const current = () => true

function registration(path: string, addedAt: number, provider?: string) {
  const repo = { id: randomUUID(), path, addedAt, kind: provider ? 'git' : 'folder' }
  const projectId = provider ?? `repo:${repo.id}`
  const workspace = `${repo.id}::${path}`
  const instance = randomUUID()
  const project = key(
    'desktop.watchlist',
    installation,
    profile.id,
    1,
    'local',
    'project',
    projectId,
    addedAt
  )
  const scope = key('workspace', project, workspace, instance, path)
  return {
    workspace,
    instance,
    scope,
    projectId,
    project,
    chart: key('chart', project, workspace, instance, path),
    catalog: {
      repos: [repo],
      projects: [{ id: projectId, createdAt: addedAt }],
      projectHostSetups: [
        { repoId: repo.id, projectId, hostId: 'local', path, setupState: 'ready' }
      ],
      worktreeMeta: { [workspace]: { instanceId: instance } }
    }
  }
}

function profileRoot() {
  const root = workerDirectory('persistent-')
  const directory = join(root, 'profiles', profile.id)
  const cwd = join(root, 'trading')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  mkdirSync(cwd)
  writeFileSync(
    join(root, 'host-installation.json'),
    JSON.stringify({ installationId: installation })
  )
  const index = JSON.stringify({
    schemaVersion: 2,
    generation: 1,
    activeProfileId: profile.id,
    profiles: [profile]
  })
  for (const suffix of ['', '.bak']) {
    writeFileSync(join(root, `orca-profile-index.json${suffix}`), index)
  }
  function save(catalog: unknown, file = 'profile-state.db') {
    const { db } = openWritableProfileStateDatabase(join(directory, file), profile.id)
    try {
      importProfileStateJson(db, JSON.stringify(catalog))
    } finally {
      db.close()
    }
  }
  const binding = { root: cwd, directory: cwd, current }
  return { root, directory, cwd, binding, save }
}

function predecessor(directory: string) {
  const db = new Database(join(directory, 'loupist.sqlite'))
  try {
    db.exec(
      "PRAGMA user_version=3; UPDATE imports SET digest='investment-v3' WHERE family='investment'"
    )
    db.exec(
      "UPDATE records SET body=CAST(json_remove(CAST(body AS TEXT),'$.grant','$.bindings') AS BLOB) WHERE family='programs'"
    )
  } finally {
    db.close()
  }
}

for (const upgrade of [false, true]) {
  nativeTest(
    upgrade
      ? 'recovers the removed trading project from a retained profile backup before any new write'
      : 'keeps the trading project after removal, new project and workspace generations, and cold restart',
    async () => {
      const { root, cwd, directory, binding, save } = profileRoot()
      const old = registration(cwd, 10)
      const fresh = registration(cwd, 20)
      const world = fixture(directory, profile.id)
      const selector = `id:${old.workspace}`
      const body = 'Evidence\r\n## My Notes\r\n내 메모  🐋  '
      const id = 'entity/aster'
      const lens = (scopeKey: string, request: LensWork['request']) =>
        runLens(directory, { scopeKey, actor: 'user', request }, () => {})
      const context = (projectId: string, row: typeof old) => {
        const ctx = world.start()
        const { workspace, instance } = row
        ctx.scope = {
          ...ctx.scope,
          workspace,
          instance,
          owner: JSON.stringify(['project', projectId])
        }
        ctx.identity.storeWorkspaceId = key('knowledge.workspace', workspace, instance)
        ctx.identity.principal = {
          ...ctx.identity.principal,
          workspaceId: workspace,
          projectId,
          hostId: installation,
          viewerId: key('knowledge.local.viewer', profile.id, profile.createdAt, installation)
        }
        return ctx
      }
      try {
        save(old.catalog)
        await world.prepare()
        const storage = await openStorage(directory)
        const data = upgrade
          ? {
              lens: old.project,
              watch: old.project,
              projectId: old.projectId,
              programs: old.scope,
              chart: old.chart
            }
          : await projectData(directory, installation, profile, binding)
        const ctx = context(data.projectId, old)
        const desktop = { desktop: true, chat: false } as const
        await authorized(
          ctx,
          {
            scope: ctx.scope,
            purpose: 'editor',
            ...desktop,
            edit: {
              op: 'save',
              requestId: randomUUID(),
              available: true,
              reviewed: true,
              title: 'Supply',
              source: 'X makes Y',
              start: 0,
              end: 9,
              from: 'X',
              relation: 'makes',
              to: 'Y'
            }
          },
          ctx.signal
        )
        const input = {
          raw: 'symbol,period,metric,value,unit,currency,scope,basis\nGOOG,2024,revenue,11,USD,USD,group,reported'
        }
        const preview = await importWorld(ctx, { ...desktop, input })
        await importWorld(ctx, { ...desktop, input, review: preview.review })
        lens(data.lens, {
          action: 'page.create',
          input: { id, title: 'Aster', kind: 'entity', body }
        })
        lens(data.lens, {
          action: 'rules.set',
          input: { expectedRevision: 0, enabled: true, markdown: 'Use dates' }
        })
        const file = join(directory, 'loupist', 'lens', data.lens, 'pages', `${id}.md`)
        const original = readFileSync(file)
        await accessWatchlist(directory, data.watch, current, randomUUID(), (rows) =>
          rows.push({ id: randomUUID(), entry: { name: 'Aster', market: '', currency: 'USD' } })
        )
        const chart = (command: ChartCommand) =>
          storage.chart(data.chart, { selector, objectId: 'ASTER', command }, 'user', current)
        await chart({
          action: 'load',
          tf: '1m',
          source: 'Fixture',
          bars: [{ timestamp: 0, close: 7 }]
        })
        await chart({
          action: 'script-attach',
          slug: 'line',
          source: 'study("Line")\nplot(close, key="line")',
          layoutRevision: 1
        })
        writeFileSync(join(cwd, 'count.cjs'), 'console.log(1)')
        const jobs = localPrograms(storage, () => {})
        await jobs.request(
          { ...old, cwd, current, data },
          {
            program: 'register',
            selector,
            definition: {
              name: 'Count',
              command: process.execPath,
              args: ['count.cjs'],
              kind: 'daemon',
              cwd: '.'
            }
          }
        )
        await jobs.close()
        await retireStorage(directory)
        await closeProfileReceipts(directory)
        const db = new Database(join(directory, 'loupist.sqlite'))
        try {
          db.exec(`UPDATE records SET body=CAST(json_set(CAST(body AS TEXT),
            '$.items[0].approvedDigest', 'prior-approval', '$.items[0].background', json('true')) AS BLOB)
            WHERE family='programs'`)
        } finally {
          db.close()
        }
        if (upgrade) {
          const backup = `profile-state.db.backup.12-${randomUUID()}.db`
          save(old.catalog, backup)
          const previous = new Database(join(directory, backup))
          try {
            previous.exec(
              "DELETE FROM profile_state_meta WHERE key='root_generation'; PRAGMA user_version=3"
            )
          } finally {
            previous.close()
          }
        }
        save({ repos: [], projects: [], projectHostSetups: [], worktreeMeta: {} })
        save(fresh.catalog)
        if (upgrade) {
          await openStorage(directory)
          const blank = context(fresh.projectId, fresh)
          await authorized(blank, { scope: blank.scope, purpose: 'editor' }, blank.signal)
          await closeProfileReceipts(directory)
          await retireStorage(directory)
          predecessor(directory)
          const addon = {
            addonPath,
            addonSha256: createHash('sha256').update(readFileSync(addonPath)).digest('hex')
          }
          expect(await maintainRoot(root, { addon })).toMatchObject({ snapshots: 1 })
          expect(await maintainRoot(root, { addon })).toEqual({
            snapshots: 0,
            writes: 0,
            rebuilt: 0
          })
          expect(readdirSync(join(root, '.loupist-upgrades', 'backups'))).toHaveLength(1)
        }
        const reopened = await openStorage(directory)
        const next = await projectData(directory, installation, profile, binding)
        const after = context(next.projectId, fresh)
        const history = await authorized(
          after,
          { scope: after.scope, purpose: 'editor' },
          after.signal
        )
        expect(history.revisions.map((r) => r.from)).toEqual(['GOOG', 'X'])
        expect(history.revisions[0].source).toContain('11')
        expect(lens(next.lens, { action: 'page.show', id, includeHistory: true })).toMatchObject({
          page: { body },
          revisions: [{ revision: 1 }]
        })
        const restored = readFileSync(file)
        expect(restored.length).toBe(original.length)
        expect(restored.equals(original)).toBe(true)
        expect(lens(next.lens, { action: 'activeRules' })).toBe('Use dates')
        expect(
          (await accessWatchlist(directory, next.watch, current, randomUUID())).rows
        ).toMatchObject([{ entry: { name: 'Aster' } }])
        const request = (command: ChartCommand) =>
          reopened.chart(
            next.chart,
            { selector: `id:${fresh.workspace}`, objectId: 'ASTER', command },
            'user',
            current
          )
        expect((await request({ action: 'read-selection' })).state?.bars).toMatchObject([
          { close: 7 }
        ])
        expect((await request({ action: 'script-list' })).script?.scripts).toMatchObject([
          { slug: 'line' }
        ])
        const programs = localPrograms(reopened, () => {})
        expect(
          await programs.request(
            { ...fresh, cwd, current, data: next },
            { program: 'list', selector: `id:${fresh.workspace}` }
          )
        ).toMatchObject([{ name: 'Count', autoStart: false }])
        await programs.close()
      } finally {
        await retireStorage(directory)
        await world.close()
        rmSync(root, { recursive: true, force: true })
      }
    },
    60000
  )
}

it('keeps active watch entries and adds only matching local history across an interrupted upgrade', async () => {
  const { root, directory, cwd, binding, save } = profileRoot()
  const alias = join(root, 'prior-directory')
  symlinkSync(cwd, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const old = registration(alias, 10)
  const active = registration(cwd, 20, 'github:acme/trading')
  const archived = { id: randomUUID(), folderPath: cwd, createdAt: 5, isArchived: true }
  const superseded = registration(cwd, 5, JSON.stringify(['folder', archived.id]))
  const sharedId = randomUUID()
  const remote = registration(cwd, 30)
  try {
    const storage = await openStorage(directory)
    save({ ...active.catalog, folderWorkspaces: [archived] })
    const settings = createChatKnowledgeStore(storage)
    const session = randomUUID()
    await settings.setWorkspaceDefault(old.workspace, false)
    await settings.setSessionOverride(old.workspace, session, true)
    writeFileSync(
      join(directory, 'orca-data.json.sqlite-export.1.json'),
      JSON.stringify(old.catalog)
    )
    writeFileSync(
      join(directory, 'orca-data.json'),
      JSON.stringify({
        ...remote.catalog,
        repos: remote.catalog.repos.map((r) => ({ ...r, connectionId: 'ssh' }))
      })
    )
    for (const [scope, name] of [
      [active.project, 'new'],
      [superseded.project, 'archived'],
      [old.project, 'old'],
      [registration(cwd, 40).project, 'unmatched'],
      [remote.project, 'remote']
    ]) {
      await accessWatchlist(directory, scope, current, randomUUID(), (rows) =>
        rows.push({
          id: name === 'archived' || name === 'new' ? sharedId : randomUUID(),
          entry: { name, market: '', currency: '' }
        })
      )
    }
    for (const [row, slug, close] of [
      [active, 'current', 8],
      [old, 'original', 7]
    ] as const) {
      const chart = (command: ChartCommand) =>
        storage.chart(
          row.chart,
          { selector: `id:${row.workspace}`, objectId: slug, command },
          'user',
          current
        )
      await chart({ action: 'load', tf: '1m', source: 'Fixture', bars: [{ timestamp: 0, close }] })
      await chart({
        action: 'script-attach',
        slug,
        source: `study("${slug}")\nplot(close, key="line")`,
        layoutRevision: 1
      })
    }
    await retireStorage(directory)
    predecessor(directory)
    await expect(
      maintainRoot(root, {
        progress(phase) {
          if (phase === 'converted') {
            throw new Error('stop')
          }
        }
      })
    ).rejects.toMatchObject({ code: 'recovery_required' })
    expect(await maintainRoot(root)).toMatchObject({ snapshots: 0 })
    const reopened = await openStorage(directory)
    const data = await projectData(directory, installation, profile, binding)
    const restored = createChatKnowledgeStore(reopened, {
      defaults: async () => ({ scope: data.chatDefaults, current })
    })
    expect(await restored.getState(active.workspace, session)).toEqual({
      workspaceDefault: false,
      sessionOverride: null,
      effective: false
    })
    await restored.setWorkspaceDefault(active.workspace, true)
    const replacement = registration(cwd, 50)
    expect(await restored.isEnabled(replacement.workspace)).toBe(true)
    await restored.setWorkspaceDefault(active.workspace, false)
    expect(restored.isEnabledCached(replacement.workspace)).toBe(false)
    const rows = (await accessWatchlist(directory, data.watch, current, randomUUID())).rows
    expect(rows.map((r) => r.entry.name)).toEqual(['new', 'old'])
    const chart = (objectId: string, command: ChartCommand) =>
      reopened.chart(
        data.chart,
        { selector: `id:${active.workspace}`, objectId, command },
        'user',
        current
      )
    expect((await chart('current', { action: 'read-selection' })).state?.bars).toMatchObject([
      { close: 8 }
    ])
    expect((await chart('original', { action: 'read-selection' })).state?.bars).toMatchObject([
      { close: 7 }
    ])
    expect(
      (await chart('current', { action: 'script-list' })).script?.scripts?.map((s) => s.slug).sort()
    ).toEqual(['current', 'original'])
    const bot = join(root, 'bots')
    mkdirSync(bot)
    await expect(
      projectData(directory, installation, profile, { root: bot, directory: bot, current })
    ).rejects.toThrow('denied')
    expect((await projectData(directory, randomUUID(), profile, binding)).watch).not.toBe(
      data.watch
    )
    expect(
      (await projectData(directory, installation, { ...profile, createdAt: 2 }, binding)).watch
    ).not.toBe(data.watch)
  } finally {
    await retireStorage(directory)
    rmSync(root, { recursive: true, force: true })
  }
})

// This creates a real Store and bundles a fresh storage worker before checking revocation.
it('revokes a removed folder grant while its replacement inherits only the local data address', async () => {
  const { root, directory, cwd } = profileRoot()
  testState.dir = root
  try {
    await openStorage(directory)
    const store = createStore()
    const runtime = new OrcaRuntimeService(store)
    const group = store.createProjectGroup({
      name: 'Local',
      parentPath: root,
      connectionId: null,
      parentGroupId: null,
      createdFrom: 'manual'
    })
    const open = async () => {
      const folder = store.createFolderWorkspace({ projectGroupId: group.id, folderPath: cwd })
      const owner = await resolveWatchOwner(runtime, store, `id:folder:${folder.id}`)
      const data = await projectData(directory, installation, profile, owner)
      return { folder, owner, data }
    }
    const before = await open()
    expect(before.owner.current()).toBe(true)
    expect(store.removeFolderWorkspace(before.folder.id)).toBe(true)
    expect(before.owner.current()).toBe(false)
    const after = await open()
    expect(after.owner.fingerprint).not.toBe(before.owner.fingerprint)
    expect(after.owner.current()).toBe(true)
    expect(after.data).toEqual(before.data)
    const checkout = join(root, 'second')
    mkdirSync(checkout)
    const second = await projectData(directory, installation, profile, {
      root: cwd,
      directory: checkout,
      current
    })
    expect(second.watch).toBe(after.data.watch)
    expect(second.chart).not.toBe(after.data.chart)
    expect(second.programs).not.toBe(after.data.programs)
  } finally {
    await closeTestStores()
    await retireStorage(directory)
    rmSync(root, { recursive: true, force: true })
  }
}, 60000)

it('moves only approved, nonconflicting v4 charts with their citation views after a sealed restart', async () => {
  const { root, directory, cwd, binding, save } = profileRoot()
  const active = registration(cwd, 10)
  const legacy = key('chart', 'removed-project', 'removed-workspace')
  const currentLegacy = key('chart', active.project, active.workspace)
  try {
    save(active.catalog)
    await openStorage(directory)
    const data = await projectData(directory, installation, profile, binding)
    await retireStorage(directory)
    const path = join(directory, 'loupist.sqlite')
    const db = new Database(path)
    try {
      db.exec(
        "PRAGMA user_version=4; UPDATE imports SET digest='investment-v4' WHERE family='investment'"
      )
      db.prepare("INSERT INTO records VALUES('project_data',?,1,?)").run(
        data.programs,
        Buffer.from(JSON.stringify({ chart: active.chart, legacyChart: legacy }))
      )
      db.prepare(
        "INSERT INTO charts VALUES(?,'keep','current'),(?,'keep','old'),(?,'move','saved')"
      ).run(active.chart, legacy, legacy)
      db.prepare("INSERT INTO charts VALUES(?,'recent','recent')").run(currentLegacy)
      db.prepare("INSERT INTO citations VALUES(?,'move','1','citation')").run(legacy)
      db.prepare("INSERT INTO citation_views VALUES(?,'move','1','view')").run(legacy)
    } finally {
      db.close()
    }
    await expect(maintainRoot(root)).rejects.toMatchObject({ code: 'recovery_required' })
    const deferred = new Database(path, { readonly: true })
    try {
      expect(deferred.pragma('user_version', { simple: true })).toBe(4)
      expect(
        deferred
          .prepare(
            "SELECT json_extract(CAST(body AS TEXT),'$.legacyChart') AS legacy FROM records WHERE family='project_data' AND scope=?"
          )
          .get(data.programs)?.legacy
      ).toBe(legacy)
    } finally {
      deferred.close()
    }
    const prompts: string[] = []
    expect(
      await maintainRoot(root, {
        approveCharts: (_, path) => {
          prompts.push(path)
          return path === cwd
        }
      })
    ).toMatchObject({ snapshots: 0 })
    expect(prompts).toEqual([cwd])
    const after = new Database(path, { readonly: true })
    try {
      expect(
        after.prepare('SELECT data FROM charts WHERE scope=? ORDER BY id').all(active.chart)
      ).toEqual([{ data: 'current' }, { data: 'saved' }, { data: 'recent' }])
      expect(after.prepare('SELECT data FROM charts WHERE scope=?').all(legacy)).toEqual([
        { data: 'old' }
      ])
      expect(after.prepare('SELECT scope FROM citation_views').get()?.scope).toBe(active.chart)
      expect(after.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      after.close()
    }
    await openStorage(directory)
    expect((await projectData(directory, installation, profile, binding)).chart).toBe(active.chart)
  } finally {
    await retireStorage(directory)
    rmSync(root, { recursive: true, force: true })
  }
})
