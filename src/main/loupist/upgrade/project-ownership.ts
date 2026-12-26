import { join } from 'node:path'
import { entry, list, metadata } from '../../../shared/loupist/upgrade/inventory'
import { verify } from '../../../shared/loupist/upgrade/compatibility'
import Database from '../../sqlite/sync-database'
import { watchlist } from '../asset-watchlist'
import { key } from '../contract'
import { decodeRecord } from '../context/chat-knowledge-record'
import { chartScope, watchlistScope } from '../investment-storage'
import { withLensKnowledge } from '../lens-wiki/access'
import { lensSource, type Generation } from '../lens-wiki/source'
import {
  locations as projectLocations,
  projectAddress,
  workspaceAddress,
  type Locations
} from '../project-data'
import {
  detachProgram,
  readProgramLibrary,
  type StoredProgram,
  type ProgramBinding
} from '../program-view'
import { attachCharts, restoreCharts } from './project-charts'
import type { Catalog } from './project-catalog'
import { verifyInvestmentSource } from './investment'

function record(db: Database, family: string, scope: string) {
  const row = db.prepare('SELECT body FROM records WHERE family=? AND scope=?').get(family, scope)
  if (!row) {
    return
  }
  verify(row.body instanceof Uint8Array)
  return Buffer.from(row.body)
}

function insert(db: Database, family: string, scope: string, value: unknown) {
  const body = Buffer.from(JSON.stringify(value))
  verify(body.length <= 32 * 1024 * 1024)
  db.prepare('INSERT INTO records VALUES(?,?,1,?)').run(family, scope, body)
}

function attachWatch(db: Database, address: string, sources: string[]) {
  const books = sources.flatMap((scope) => {
    const bytes = record(db, 'watch', scope)
    if (!bytes) {
      return []
    }
    const book = watchlist.parse(JSON.parse(bytes.toString()))
    verify(book.scope === scope)
    return [book]
  })
  const [first, ...rest] = books
  if (!first) {
    return
  }
  const target = { ...first, scope: address }
  const ids = new Set(first.rows.map((r) => r.id))
  for (const book of rest) {
    const rows = book.rows.filter((r) => !ids.has(r.id)).slice(0, 256 - target.rows.length)
    if (!rows.length) {
      continue
    }
    const merged = { ...target, revision: target.revision + 1, rows: [...target.rows, ...rows] }
    if (Buffer.byteLength(JSON.stringify(merged)) > 1024 * 1024) {
      continue
    }
    Object.assign(target, merged)
    for (const row of rows) {
      ids.add(row.id)
    }
  }
  insert(db, 'watch', address, watchlist.parse(target))
}

type Checkout = { workspace: string; grant: string; live: boolean; chart: string; legacy: string }
function attachPrograms(db: Database, address: string, sources: Checkout[]) {
  const [primary] = sources
  const items = new Map<string, StoredProgram>()
  const bindings: Record<string, ProgramBinding> = Object.create(null)
  for (const source of sources) {
    const body = record(db, 'programs', source.grant)
    if (!body) {
      continue
    }
    const library = readProgramLibrary(body)
    verify(library.workspace === source.workspace)
    for (const item of library.items) {
      if (items.has(item.id) || items.size >= 64) {
        continue
      }
      if (!source.live) {
        detachProgram(item)
      }
      const owner = source.live ? source : primary
      bindings[item.id] = { workspace: owner.workspace, grant: owner.grant }
      items.set(item.id, item)
    }
    // Keep the original bytes out of the automatic launch index.
    db.prepare(
      "UPDATE records SET family='archived_programs' WHERE family='programs' AND scope=?"
    ).run(source.grant)
  }
  if (items.size) {
    insert(db, 'programs', address, {
      schemaVersion: 2,
      workspace: primary.workspace,
      grant: primary.grant,
      bindings,
      items: [...items.values()]
    })
  }
}

function hasLens(root: string) {
  const info = metadata(join(root, 'manifest.json'))
  if (!info) {
    return !!entry(join(root, '.transaction.json'))
  }
  return Boolean(
    info.hasContent ||
    info.revision ||
    info.accessHash ||
    entry(join(root, '.transaction.json')) ||
    list(join(root, 'meta')).some((name) =>
      name === 'rules.md'
        ? entry(join(root, 'meta', name))?.size
        : name === 'revisions' || name === 'suggestions'
          ? list(join(root, 'meta', name)).length
          : false
    )
  )
}

function attach(
  db: Database,
  knowledge: Database | undefined,
  profile: Generation,
  installation: string,
  catalog: Catalog,
  lens: (scope: string) => string,
  previousCharts: ReadonlyMap<string, string> | undefined,
  approve?: (path: string) => boolean
) {
  const projects = new Map<string, Map<string, string>>()
  const paths = new Map<string, string>()
  const checkouts = new Map<string, Map<string, Checkout>>()
  for (const { owner, projectRoot, cwd, workspace, instance, directory, live } of catalog) {
    const address = projectAddress(installation, profile, projectRoot)
    const scope = watchlistScope(installation, profile, 'project', owner)
    const projectId = owner.id.startsWith('[') ? key('workspace.project', scope) : owner.id
    const sources = projects.get(address) ?? new Map<string, string>()
    sources.set(scope, projectId)
    projects.set(address, sources)
    const checkout = workspaceAddress(address, cwd)
    if (!paths.has(checkout)) {
      paths.set(checkout, directory)
    }
    const entries = checkouts.get(checkout) ?? new Map<string, Checkout>()
    const grant = key('workspace', scope, workspace, instance, directory)
    if (!entries.has(grant)) {
      entries.set(grant, {
        workspace,
        grant,
        live,
        chart: chartScope(scope, workspace, instance, directory),
        legacy: key('chart', scope, workspace)
      })
    }
    checkouts.set(checkout, entries)
  }
  const status = knowledge?.prepare(`SELECT a.enabled,a.epoch,
    EXISTS(SELECT 1 FROM world_head h WHERE h.scope=a.scope AND h.viewer=a.viewer AND h.seq>0) AS content,
    (SELECT MAX(revision) FROM config c WHERE c.scope=a.scope) AS revision
    FROM scope_access a WHERE a.scope=? AND a.viewer=?`)
  if (!previousCharts) {
    for (const [address, projectsByScope] of projects) {
      const sources = [...projectsByScope.keys()]
      attachWatch(db, address, sources)
      const locations: Locations = {}
      let empty: string | undefined
      for (const [scope, projectId] of projectsByScope) {
        const source = lensSource(installation, profile, projectId, scope)
        const world = status?.get(source.scope, source.viewer)
        if (world) {
          empty ??= projectId
          if (world.content || !world.enabled || world.epoch !== 1 || world.revision !== 1) {
            locations.projectId ??= projectId
          }
        }
        if (!locations.lens && hasLens(lens(scope))) {
          locations.lens = scope
        }
        if (!locations.imports && record(db, 'world_imports', scope)) {
          locations.imports = scope
        }
      }
      locations.projectId ??= empty
      if (locations.projectId || locations.lens || locations.imports) {
        insert(db, 'project_data', address, projectLocations.parse(locations))
      }
    }
  }
  for (const [address, entries] of checkouts) {
    const sources = [...entries.values()]
    if (!previousCharts) {
      for (const workspace of new Set(sources.map((source) => source.workspace))) {
        const preferences = record(db, 'chat_knowledge', workspace)
        if (preferences) {
          const defaultEnabled = decodeRecord(preferences)?.defaultEnabled ?? false
          insert(db, 'chat_knowledge', address, { defaultEnabled, sessions: {} })
          break
        }
      }
      attachPrograms(db, address, sources)
      const locations = attachCharts(db, address, sources)
      if (locations.chart) {
        insert(db, 'project_data', address, projectLocations.parse(locations))
      }
    }
    const stored = record(db, 'project_data', address)
    const target = stored ? projectLocations.parse(JSON.parse(stored.toString())).chart : undefined
    const saved = previousCharts?.get(address)
    const legacy = new Set(saved ? [saved] : [])
    for (const source of sources) {
      legacy.add(source.legacy)
    }
    let decision: boolean | undefined
    for (const source of legacy) {
      restoreCharts(db, target ?? key('local.chart', address), source, () => {
        verify(approve)
        const path = paths.get(address)
        verify(path)
        decision ??= approve(path)
        return decision
      })
    }
  }
}

export function attachProjectData(
  dir: string,
  profile: Generation,
  installation: string,
  catalog: Catalog,
  lens: (scope: string) => string,
  previousCharts?: ReadonlyMap<string, string>,
  approve?: (path: string) => boolean
) {
  const db = new Database(join(dir, 'loupist.sqlite'), { fileMustExist: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
    verifyInvestmentSource(db)
    if (!previousCharts) {
      verify(!db.prepare("SELECT 1 FROM records WHERE family='project_data' LIMIT 1").get())
    }
    const path = join(dir, 'loupist', 'knowledge-v1.sqlite')
    if (!previousCharts && entry(path)) {
      withLensKnowledge(path, (knowledge) =>
        attach(db, knowledge, profile, installation, catalog, lens, previousCharts, approve)
      )
    } else {
      attach(db, undefined, profile, installation, catalog, lens, previousCharts, approve)
    }
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}
