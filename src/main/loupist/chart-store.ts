import { LoupistDomainError } from '../../shared/loupist/domain-error'
import { BoundedMap } from '../../shared/collections/bounded-map'
import Database from '../sqlite/sync-database'
import { chartAndRecordTables, citationViews } from './storage/table-schema'
import {
  chartCoverage,
  scopeChartCitation,
  type CitationSnapshot,
  type ChartResult
} from '../../shared/chart'
import { supportsTimeframe } from '../../shared/chart-series-resolve'
import type { ChartRequest } from '../../shared/rpc-contract/chart-params'
import { compareObservations, studyPage } from './chart-observations'
import {
  checkLayout,
  normalizeLayout,
  readTemplates,
  writeTemplates,
  type Actor
} from './chart-layout'
import { isScriptCommand, isScriptWrite } from './chart-actions'
import { scriptCommand } from './chart-script'
import { retainScriptVersions, scriptHash, scriptVersion } from './chart-script-store'
import { chartStream } from './chart-receipt'
import { chartTail } from './chart-feed'
import {
  advanceChartSignals,
  prepareSignalSnapshot,
  needsSnapshot,
  type SignalRequest,
  type SignalReply
} from './chart-signals'
import { requireThat } from './contract'
import { chartSummary } from './chart-summary'
import { update, view } from './chart-commands'
import type { StoredChart } from './chart-drawings'
import {
  chartRows,
  saveChart,
  deleteChart,
  listCharts,
  readChart,
  chartSummaries
} from './chart-directory'

type CachedChart = ReturnType<typeof chartRows> & { state: StoredChart; version: unknown }

export class ChartStore {
  private db: Database
  private hot = new BoundedMap<string, CachedChart>({ maxEntries: 32 })
  constructor(path: string | Database) {
    this.db = typeof path === 'string' ? new Database(path) : path
    if (typeof path !== 'string') {
      return
    }
    this.db.pragma('journal_mode = WAL')
    this.db.exec('PRAGMA foreign_keys=ON')
    if (this.db.pragma('schema_version', { simple: true }) === 0) {
      for (const sql of [...Object.values(chartAndRecordTables), citationViews]) {
        this.db.exec(sql)
      }
    }
  }
  close() {
    this.db.close()
  }
  watchCharts(scope: string, ids: string[]) {
    return chartSummaries(this.db, scope, ids).filter(
      (chart) => !chart.sample && chart.barCount > 0
    )
  }
  run(
    scope: string,
    { objectId: id, command: c, signalWork }: ChartRequest & SignalRequest,
    author: Actor,
    check?: () => void
  ): SignalReply {
    if (c.action === 'list') {
      return listCharts(this.db, scope, author === 'user')
    }
    if (c.action === 'study-catalog') {
      return { objects: [] }
    }
    if (c.action === 'template-list') {
      return { objects: [], ...readTemplates(this.db, scope) }
    }
    const read =
      ['read-selection', 'study-list', 'study-values', 'compare', 'open'].includes(c.action) ||
      (isScriptCommand(c) && !isScriptWrite(c))
    const cacheKey = JSON.stringify([scope, id])
    let loaded: CachedChart | undefined
    this.db.exec(read ? 'BEGIN' : 'BEGIN IMMEDIATE')
    try {
      const version = this.db.pragma('data_version', { simple: true })
      const cached = this.hot.get(cacheKey)
      let rows = cached && cached.version === version ? cached : chartRows(this.db, scope, id)
      let state =
        cached && rows.chartRaw === cached.chartRaw && rows.tailRaw === cached.tailRaw
          ? cached.state
          : undefined
      let isNew = false
      const citation = (revision: string) => {
        const row = this.db
          .prepare(`SELECT coalesce(v.data,c.data) AS data FROM citations c LEFT JOIN citation_views v
             USING(scope,id,revision) WHERE scope=? AND id=? AND revision=?`)
          .get(scope, id, revision)
        requireThat(row, 'Unknown citation revision')
        const snapshot: CitationSnapshot = JSON.parse(String(row.data))
        return scopeChartCitation(normalizeLayout(snapshot))
      }
      const selection =
        'revision' in c && typeof c.revision === 'string' ? citation(c.revision) : undefined
      if (selection && (c.action === 'study-values' || c.action === 'study-list')) {
        const pinned = { ...selection, selection }
        return {
          objects: [],
          state: pinned,
          ...(c.action === 'study-values' ? { page: studyPage(pinned, c) } : {})
        }
      }
      if (!state) {
        const chart = readChart(this.db, scope, id, citation, rows)
        isNew = chart.isNew
        state = chart.stored
        const valid = state.studies.every(
          ({ origin }) =>
            origin.kind !== 'script' ||
            (origin.source && scriptHash(origin.source) === origin.versionHash)
        )
        if (!valid && selection && c.action !== 'compare') {
          return { objects: [], state: { ...selection, selection } }
        }
        requireThat(valid, 'Invalid script version')
        if (isNew && state.cursor && c.action === 'stream') {
          throw new LoupistDomainError('Load a new snapshot before streaming to a deleted chart')
        }
      }
      if (read && !isNew && cached?.version !== version) {
        loaded = { ...rows, state, version }
      }
      if (selection) {
        const pinned = { ...selection, selection }
        if (c.action === 'compare') {
          return {
            objects: [],
            comparison: compareObservations(selection, view(state, selection.tf), (origin) =>
              scriptVersion(this.db, scope, origin)
            )
          }
        }
        return {
          objects: [],
          state: pinned,
          ...(!isNew && (c.action === 'read-selection' || c.action === 'open')
            ? { current: view(state, selection.tf, author) }
            : {})
        }
      }
      if (c.action === 'open' || (c.action === 'read-selection' && author === 'agent')) {
        requireThat(!isNew, 'Unknown chart')
      }
      if (['open', 'study-list', 'study-values', 'read-selection'].includes(c.action)) {
        const tf =
          c.action === 'read-selection' && c.tf && supportsTimeframe(state, c.tf) ? c.tf : state.tf
        const display = view(state, tf, author)
        if (c.action === 'open') {
          return { objects: [], state: display, summary: chartSummary(display) }
        }
        if (c.action === 'read-selection') {
          return {
            objects: [],
            deleted: isNew && state.cursor ? { id, cursor: state.cursor } : undefined,
            state: { ...display, ...readTemplates(this.db, scope) }
          }
        }
        return {
          objects: [],
          state: display,
          ...(c.action === 'study-values' ? { page: studyPage(display, c) } : {})
        }
      }
      if (
        isNew &&
        state.cursor > 0 &&
        c.action !== 'load' &&
        c.action !== 'template-delete' &&
        !(isScriptCommand(c) && c.action !== 'script-attach' && c.action !== 'script-revise')
      ) {
        throw new LoupistDomainError('Unknown chart')
      }
      if (c.action === 'delete' || c.action === 'mode' || c.action === 'rename') {
        requireThat(!isNew, 'Unknown chart')
      }
      if (c.action === 'delete') {
        requireThat(c.expectedCursor === state.cursor, 'Chart changed before deletion')
        const deleted = deleteChart(this.db, scope, state)
        check?.()
        this.db.exec('COMMIT')
        this.hot.delete(cacheKey)
        return { objects: [], deleted }
      }
      checkLayout(state, c)
      const saved =
        c.action === 'stream' ||
        (isScriptCommand(c) && c.action !== 'script-attach' && c.action !== 'script-revise')
          ? undefined
          : readTemplates(this.db, scope)
      if ('templateVersion' in c && c.templateVersion !== undefined) {
        requireThat(c.templateVersion === saved?.templateVersion, 'Templates changed')
      }
      if (saved && (c.action === 'template-save' || c.action === 'template-delete')) {
        const templates = writeTemplates(this.db, scope, state, author, c, saved)
        check?.()
        this.db.exec('COMMIT')
        return { objects: [], state: { ...view(state, state.tf, author), ...templates } }
      }
      let changed: StoredChart
      let script: ChartResult['script']
      if (isScriptCommand(c)) {
        const result = scriptCommand(this.db, scope, state, c, author)
        script = result.script
        if (!result.state) {
          if (script.ok && !read) {
            check?.()
            this.db.exec('COMMIT')
          }
          return { objects: [], script }
        }
        changed = result.state
      } else {
        const command =
          isNew && c.action === 'load' && c.expectedCursor === 0
            ? { ...c, expectedCursor: undefined, replace: undefined }
            : c
        changed = update(state, command, author, saved?.templates ?? [])
      }
      const next = changed === state && isNew ? { ...state } : changed
      let signals: ChartResult['signals']
      if (signalWork === 'prepare' && needsSnapshot(state, next, c)) {
        return { objects: [], snapshot: prepareSignalSnapshot(state, next, c) }
      }
      if (signalWork && signalWork !== 'prepare') {
        requireThat(state.cursor === signalWork.commit.cursor, 'Chart changed before signal commit')
        next.signalLinks = signalWork.commit.links
        signals = signalWork.commit.signals
      } else {
        signals = advanceChartSignals(scope, state, next, c)
      }
      if (next !== state) {
        next.cursor = state.cursor + 1
        if (c.action !== 'timeframe') {
          next.updatedAt = Date.now()
        }
        if (changed !== state && !['select', 'stream', 'timeframe'].includes(c.action)) {
          next.layoutRevision++
        }
        if (c.action === 'select' && next.selection) {
          retainScriptVersions(this.db, scope, next.studies)
          this.db
            .prepare('INSERT INTO citations VALUES (?,?,?,?)')
            .run(scope, id, next.selection.id, JSON.stringify(next.selection))
        }
      }
      const result = view(next, next.tf, author)
      const summary = chartSummary(result)
      if (next !== state) {
        rows = saveChart(this.db, scope, next, summary, state, c, rows.chartRaw)
        check?.()
      }
      this.db.exec('COMMIT')
      this.hot.set(cacheKey, { ...rows, state: next, version })
      if (c.action === 'stream') {
        const before = state.resolution === next.resolution ? view(state, result.tf) : undefined
        const evicted =
          result.resolution !== next.resolution &&
          state.bars.length > 0 &&
          next.bars.length > 0 &&
          next.bars[0].timestamp > state.bars[0].timestamp
        const full = evicted || c.frames.some((f) => f.type === 'correct')
        const coverage = chartCoverage(result.bars, full ? undefined : before?.bars)
        const tail = !full && before ? chartTail(before, result, c, coverage) : undefined
        return {
          objects: [],
          state: result,
          signals,
          summary,
          stream: chartStream(result, coverage, tail)
        }
      }
      return { objects: [], state: { ...result, ...saved }, script, summary, signals }
    } finally {
      if (loaded) {
        this.db.exec('COMMIT')
        this.hot.set(cacheKey, loaded)
      } else if (this.db.isTransaction) {
        this.db.exec('ROLLBACK')
      }
    }
  }
}
