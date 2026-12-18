import { randomUUID } from 'node:crypto'
import type { Family } from './storage/protocol'
import type Database from '../sqlite/sync-database'
import {
  chartCoverage,
  type ChartState,
  type ChartTemplate,
  type ChartView
} from '../../shared/chart'
import {
  hasVisiblePlots,
  supportsStudy,
  studyVisible,
  createStudy,
  normalizeStudies,
  savedStudies,
  patchStudy,
  studySpec,
  type StudyInstance
} from '../../shared/chart-compute'
import {
  ChartLayoutSchema,
  type ChartCommand,
  type ChartLayout
} from '../../shared/rpc-contract/chart-params'
import { checkedScriptRows } from './chart-script-run'
import { scriptRecord } from './chart-script-store'
import { requireThat } from './contract'

export type Actor = 'agent' | 'user'
type Edit = Extract<
  ChartCommand,
  {
    action:
      | 'indicator'
      | 'study-add'
      | 'study-update'
      | 'study-remove'
      | 'study-move'
      | 'template-apply'
  }
>
type Templates = { templates: ChartTemplate[]; templateVersion: number }

// Study order is authoritative. Template copies allocate new pane IDs at the same indices.
export function remapLayout(
  layout: ChartLayout,
  studies: StudyInstance[],
  source = studies
): ChartLayout {
  const ids = new Map([['candle_pane', 'candle_pane']])
  for (const [i, study] of studies.entries()) {
    ids.set(source[i].paneId, study.paneId)
  }
  const placements = new Map(layout.panes?.map((pane) => [pane.id, pane]))
  const panes =
    layout.panes &&
    [...ids].flatMap(([from, id]) => {
      const placement = placements.get(from)
      return placement ? [{ ...placement, id }] : []
    })
  return {
    ...layout,
    panes,
    maximized: layout.maximized && ids.get(layout.maximized),
    leftAxis: layout.leftAxis && ids.get(layout.leftAxis)
  }
}

export function paneLayout(input: ChartLayout, studies: StudyInstance[]): ChartLayout {
  const layout = ChartLayoutSchema.parse(input)
  const mapped = remapLayout(layout, studies)
  requireThat(
    mapped.panes?.length === layout.panes?.length &&
      !mapped.panes?.some((pane) => pane.id === 'candle_pane') &&
      mapped.maximized === layout.maximized &&
      mapped.leftAxis === layout.leftAxis &&
      mapped.leftAxis !== 'candle_pane' &&
      (!mapped.leftAxis || mapped.leftAxis !== mapped.maximized),
    'Invalid pane'
  )
  return mapped
}

export function normalizeLayout<T extends ChartView>(view: T): T {
  const layoutRevision = view.layoutRevision
  requireThat(Number.isSafeInteger(layoutRevision) && layoutRevision >= 0, 'Invalid chart layout')
  const studies = savedStudies(view.studies)
  return {
    ...view,
    layoutRevision,
    studies,
    layout: view.layout && paneLayout(view.layout, studies)
  }
}

export function checkLayout(state: ChartState, command: ChartCommand) {
  if ('layoutRevision' in command && command.layoutRevision !== undefined) {
    requireThat(state.layoutRevision === command.layoutRevision, 'Chart layout changed')
  }
}

export function canEdit(study: StudyInstance, author: Actor) {
  return author === 'user' || (study.author !== 'user' && !study.adoptedByUser)
}
export function editable(
  study: StudyInstance | undefined,
  author: Actor
): asserts study is StudyInstance {
  requireThat(study, 'Unknown study')
  requireThat(canEdit(study, author), 'User study is protected')
}

export function editStudies(
  state: ChartState,
  c: Edit,
  author: Actor,
  saved: ChartTemplate[],
  display: ChartView = state
): ChartState {
  const studies = state.studies.slice()
  switch (c.action) {
    case 'indicator': {
      const matches = studies.filter((s) => s.origin.type === studySpec(c.study).type)
      if (c.enabled) {
        if (matches.length) {
          return state
        }
        const [legacy] = normalizeStudies([c.study])
        studies.push(createStudy(c.study, randomUUID(), author, { params: legacy.params }))
      } else {
        if (!matches.length) {
          return state
        }
        requireThat(matches.length === 1, 'Multiple studies match. Use study remove with an ID.')
        editable(matches[0], author)
        studies.splice(studies.indexOf(matches[0]), 1)
      }
      break
    }
    case 'study-add': {
      const added = createStudy(c.type, randomUUID(), author, c.patch)
      const { type } = added.origin
      if (['EMA', 'SMA', 'WMA', 'HMA'].includes(type)) {
        const key = type.toLowerCase()
        const used = new Set(
          studies
            .filter((s) => s.origin.type === type)
            .map((s) => s.styles[key]?.color ?? 'chart-2')
        )
        const color = [
          'chart-2',
          'status-warning',
          'status-success',
          'destructive',
          'foreground'
        ].find((candidate) => !used.has(candidate))
        if (color && color !== 'chart-2' && !added.styles[key]?.color) {
          added.styles[key] = { ...added.styles[key], color }
        }
      }
      studies.push(added)
      break
    }
    case 'study-update':
    case 'study-remove':
    case 'study-move': {
      const i = studies.findIndex((s) => s.id === c.id)
      const current = studies[i]
      editable(current, author)
      if (c.action === 'study-remove') {
        studies.splice(i, 1)
      } else {
        const edited = c.action === 'study-update' ? patchStudy(current, c.patch) : { ...current }
        if (
          edited.origin.kind === 'script' &&
          Object.keys(edited.params).some((key) => edited.params[key] !== current.params[key])
        ) {
          checkedScriptRows(edited, display.bars)
        }
        if (author === 'user') {
          edited.adoptedByUser = true
        }
        studies[i] = edited
        if (c.action === 'study-move') {
          const coverage = chartCoverage(display.bars)
          const hasPane = (s: StudyInstance) =>
            s.paneId !== 'candle_pane' &&
            s.paneId !== state.layout?.leftAxis &&
            studyVisible(s, display.tf) &&
            supportsStudy(s, coverage) &&
            hasVisiblePlots(s)
          requireThat(hasPane(current), 'Invalid pane')
          const step = c.direction === 'up' ? -1 : 1
          let target = i + step
          while (studies[target] && !hasPane(studies[target])) {
            target += step
          }
          editable(studies[target], author)
          studies[i] = studies[target]
          studies[target] = edited
        }
      }
      break
    }
    case 'template-apply': {
      requireThat(
        studies.every((s) => canEdit(s, author)),
        'User study is protected'
      )
      const template = saved.find((t) => t.name === c.name)
      requireThat(template, 'Unknown template')
      const applied = template.studies.map((s) => {
        if (s.origin.kind === 'script') {
          scriptRecord(s)
        }
        const { origin, params, styles, timeframes, visible, label } = s
        const type = origin.kind === 'script' ? origin : origin.type
        const owner = author === 'user' && s.author === 'agent' ? 'agent' : author
        const patch = { params, styles, timeframes, visible, label }
        const study = createStudy(type, randomUUID(), owner, patch)
        return { ...study, adoptedByUser: author === 'user' }
      })
      if (author === 'user' && template.layout) {
        const layout = remapLayout(template.layout, applied, template.studies)
        return { ...state, studies: applied, layout }
      }
      // Study-only replacements retain user placements, matching repeated studies in order.
      const source = applied.map((s) => {
        const index = studies.findIndex((old) =>
          s.origin.kind === 'script'
            ? old.origin.kind === 'script' &&
              old.origin.slug === s.origin.slug &&
              old.paneId !== 'candle_pane' &&
              s.paneId !== 'candle_pane'
            : old.origin.type === s.origin.type
        )
        return index === -1 ? s : studies.splice(index, 1)[0]
      })
      const layout = state.layout && remapLayout(state.layout, applied, source)
      return { ...state, studies: applied, layout }
    }
  }
  requireThat(studies.length <= 24, 'Study limit reached')
  return { ...state, studies, layout: state.layout && remapLayout(state.layout, studies) }
}

const family = 'chart_templates' satisfies Family
export function readTemplates(db: Database, scope: string): Templates {
  const row = db
    .prepare('SELECT version,body FROM records WHERE family=? AND scope=?')
    .get(family, scope)
  if (!row) {
    return { templates: [], templateVersion: 0 }
  }
  requireThat(row.body instanceof Uint8Array, 'Invalid chart layout')
  const data: ChartTemplate[] = JSON.parse(Buffer.from(row.body).toString())
  requireThat(Array.isArray(data) && data.length <= 32, 'Invalid chart layout')
  const templates = data.map(({ name, author, studies, layout }) => {
    requireThat(
      typeof name === 'string' && name.length <= 64 && (author === 'agent' || author === 'user'),
      'Invalid chart layout'
    )
    const normalized = savedStudies(studies)
    return { name, author, studies: normalized, layout: layout && paneLayout(layout, normalized) }
  })
  return { templates, templateVersion: Number(row.version) }
}

export function writeTemplates(
  db: Database,
  scope: string,
  state: ChartState,
  author: Actor,
  c: Extract<ChartCommand, { action: 'template-save' | 'template-delete' }>,
  prior: Templates
): Templates {
  const templates = prior.templates.slice()
  const index = templates.findIndex((t) => t.name === c.name)
  if (c.action === 'template-save') {
    requireThat(index === -1, 'Template already exists')
    requireThat(templates.length < 32, 'Template limit reached')
    requireThat(!c.legacyStudies || author === 'user', 'denied')
    templates.push({
      name: c.name,
      author,
      studies: c.legacyStudies ? normalizeStudies(c.legacyStudies) : state.studies,
      layout: c.legacyStudies ? undefined : (state.layout ?? {})
    })
  } else {
    requireThat(index !== -1, 'Unknown template')
    requireThat(
      author === 'user' || templates[index].author === 'agent',
      'User template is protected'
    )
    templates.splice(index, 1)
  }
  const templateVersion = prior.templateVersion + 1
  db.prepare('INSERT OR REPLACE INTO records VALUES (?,?,?,?)').run(
    family,
    scope,
    templateVersion,
    Buffer.from(JSON.stringify(templates))
  )
  db.prepare('INSERT INTO changes(family,scope,version) VALUES (?,?,?)').run(
    family,
    scope,
    templateVersion
  )
  return { templates, templateVersion }
}
