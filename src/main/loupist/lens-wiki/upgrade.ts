import { lensPage } from '../../../shared/loupist/lens-page'
import { sqlitePath } from '../../../shared/filesystem/sqlite-path'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { isReservedLensId } from '../../../shared/loupist/lens-id'
import { verify } from '../../../shared/loupist/upgrade/compatibility'
import { readProfileStateDomains } from '../../persistence/profile-state/documents/profile-state-domain-reader'
import { key } from '../contract'
import { watchlistScope } from '../investment-storage'
import { withLensKnowledge } from '../upgrade/lens-knowledge'
import type { LensAccess } from './access'
import { commit, lensRoot, readFile, prepareLensIndex, type FileTree } from './files'
import { ensureIndex } from './index'
import { omitUserSections } from './markdown'
import { projectLensHistory } from './migration'
import {
  accessFile,
  manifestText,
  manifestFields,
  manifestFile,
  probeLens,
  readManifest
} from './probe'
import { lensSource, type Generation, type LensSource } from './source'
import { decode, encode, readTree, type LensLibrary } from './store'

function owners(path: string, profile: Generation) {
  const state = readProfileStateDomains(path, profile.id, [
    'projects',
    'folderWorkspaces',
    'repos',
    'projectHostSetups'
  ])
  verify(state.kind === 'values')
  const rows = (domain: string) =>
    z.array(z.record(z.string(), z.unknown())).parse(state.values.get(domain) ?? [])
  const result: Generation[] = []
  function add(id: unknown, createdAt: unknown) {
    if (
      typeof id === 'string' &&
      typeof createdAt === 'number' &&
      Number.isSafeInteger(createdAt)
    ) {
      result.push({ id, createdAt })
    }
  }
  for (const p of rows('projects')) {
    if (!p.cloudTarget) {
      add(p.id, p.createdAt)
    }
  }
  for (const f of rows('folderWorkspaces')) {
    if (
      typeof f.id === 'string' &&
      !f.projectId &&
      !f.isArchived &&
      !f.botOwner &&
      !f.connectionId &&
      (f.executionHostId ?? 'local') === 'local'
    ) {
      add(JSON.stringify(['folder', f.id]), f.createdAt)
    }
  }
  const setups = new Set(
    rows('projectHostSetups')
      .filter((s) => s.hostId === 'local')
      .map((s) => s.repoId)
  )
  for (const r of rows('repos')) {
    if (typeof r.id === 'string' && !r.connectionId && !r.orcadRetained && !setups.has(r.id)) {
      add(JSON.stringify(['repo', r.id]), r.addedAt)
    }
  }
  return result
}

export function discoverLensSources(
  knowledgePath: string,
  profile: Generation,
  corePath?: string,
  history: Generation[] = []
) {
  const sources = new Map<string, LensSource>()
  if ((!history.length && (!corePath || !existsSync(corePath))) || !existsSync(knowledgePath)) {
    return sources
  }
  return withLensKnowledge(knowledgePath, (db) => {
    const hosts = new Set<string>()
    const heads = new Map<string, { scope: string; viewer: string }>()
    for (const row of db
      .prepare("SELECT destination,scope,viewer FROM world_head WHERE view='lens' AND seq>0")
      .iterate()) {
      verify(
        typeof row.scope === 'string' &&
          typeof row.viewer === 'string' &&
          typeof row.destination === 'string'
      )
      const installation = z
        .object({ hostId: z.string().optional() })
        .parse(JSON.parse(row.scope)).hostId
      if (typeof installation === 'string' && installation) {
        hosts.add(installation)
        heads.set(row.destination, { scope: row.scope, viewer: row.viewer })
      }
    }
    if (!hosts.size) {
      return sources
    }
    const active = corePath && existsSync(corePath) ? owners(corePath, profile) : []
    const projects = new Map(
      [...active, ...history].map((p) => [JSON.stringify([p.id, p.createdAt]), p])
    )
    const matches = new Map<string, LensSource | undefined>()
    for (const installation of hosts) {
      for (const project of projects.values()) {
        const scope = watchlistScope(installation, profile, 'project', project)
        const id = project.id.startsWith('[') ? key('workspace.project', scope) : project.id
        const source = lensSource(installation, profile, id, scope)
        const row = heads.get(source.destination)
        if (row?.scope === source.scope && row.viewer === source.viewer) {
          matches.set(source.destination, matches.has(source.destination) ? undefined : source)
        }
      }
    }
    for (const source of matches.values()) {
      if (source) {
        sources.set(source.scopeKey, source)
      }
    }
    return sources
  })
}

function upgradeTree(
  root: string,
  original: FileTree,
  generation: number,
  path?: string,
  source?: LensSource,
  scope = basename(root)
) {
  const next = new Map(original)
  const text = original.get(manifestFile)
  const fields =
    text === undefined
      ? readManifest()
      : manifestFields.extend({ format: z.literal('loupist.lens.v1') }).parse(JSON.parse(text))
  next.set(manifestFile, manifestText(generation, fields))
  const library = decode(next)
  const prior = readFile(join(root, 'meta/legacy.jsonl'))
  let access: LensAccess | undefined
  if (source || (prior && prior !== '\n') || library.pages.some((p) => isReservedLensId(p.id))) {
    access = { state: 'held' }
    if (path && source && source.scopeKey === scope) {
      const projection = verifiedProjection(path, source, library, prior ?? '', next)
      if (projection) {
        access = projection.access
        for (const [file, value] of projection.changed) {
          next.set(file, value)
        }
      }
    }
    const body = `${JSON.stringify(access)}\n`
    next.set(accessFile, body)
    next.set(manifestFile, manifestText(generation, fields, body))
    return { next, library: decode(next) }
  }
  return { next, library }
}

function verifiedProjection(
  path: string,
  source: LensSource,
  library: LensLibrary,
  prior: string,
  tree: FileTree
) {
  try {
    const { lib, access } = projectLensHistory(path, source, library, prior)
    const observed = new Map(library.pages.map((p) => [p.id, p]))
    const encoded = encode(lib, tree, observed)
    const changed: FileTree = new Map()
    for (const [file, value] of encoded) {
      if (
        file === manifestFile ||
        (file === 'meta/rules.md' && tree.has(file)) ||
        file.startsWith('meta/suggestions/')
      ) {
        continue
      }
      if (tree.get(file) === value) {
        continue
      }
      if (file.startsWith('pages/') && tree.has(file)) {
        const previous = observed.get(file.slice('pages/'.length, -3))
        verify(
          previous &&
            previous.updatedBy === 'legacy' &&
            isReservedLensId(previous.id) &&
            previous.body === omitUserSections(previous.body)
        )
      }
      if (file.startsWith('meta/revisions/') && tree.has(file)) {
        const old = tree.get(file)
        verify(old !== undefined)
        if (value.length <= old.length || !value.startsWith(old)) {
          verify(
            isDeepStrictEqual(
              old
                .trim()
                .split('\n')
                .map((row) => lensPage.parse(JSON.parse(row))),
              value
                .trim()
                .split('\n')
                .map((row) => lensPage.parse(JSON.parse(row)))
            )
          )
          continue
        }
      }
      changed.set(file, value)
    }
    return { access, changed }
  } catch {
    return undefined
  }
}

export function upgradeLens(
  root: string,
  generation: number,
  knowledgePath?: string,
  source?: LensSource,
  staging?: { scope: string; deleted: Set<string> }
) {
  if (lensRoot(root, false) && readFile(join(root, '.transaction.json')) !== undefined) {
    prepareLensIndex(root)
    const deleted = commit(root)
    if (staging) {
      staging.deleted.add('.transaction.json')
      for (const file of deleted) {
        staging.deleted.add(file)
      }
    }
  }
  if (probeLens(root) === 2) {
    return { rebuilt: false }
  }
  const path = prepareLensIndex(root)
  const original = readTree(root)
  verify(!original.size || original.has(manifestFile))
  const { next, library } = upgradeTree(
    root,
    original,
    generation,
    knowledgePath,
    source,
    staging?.scope
  )
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(sqlitePath(path))
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
    verify(db.prepare('PRAGMA application_id').get()?.application_id === 0)
    verify(db.prepare('PRAGMA user_version').get()?.user_version === 0)
    verify(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view')").get())
    for (const name of ['public_pages', 'local_pages']) {
      const previous = db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(name)
      if (previous) {
        verify(typeof previous.sql === 'string' && previous.sql.includes(' USING fts5('))
        db.exec(`DROP TABLE ${name}`)
      }
    }
    const rebuilt = ensureIndex(db, library)
    verify(db.prepare('PRAGMA quick_check').get()?.quick_check === 'ok')
    db.exec('COMMIT')
    commit(root, original, next)
    return { rebuilt }
  } finally {
    db.close()
  }
}
