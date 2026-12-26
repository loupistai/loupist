import { plainChartBars } from '../../shared/chart-buffer'
import { chartLink } from '../../shared/loupist/object-link'
import {
  chartCoverage,
  type ChartResult,
  type ChartView,
  type ChartStream,
  type ChartState,
  type ChartCoverage,
  type CitationSnapshot
} from '../../shared/chart'
import { catalog } from '../../shared/chart-compute/catalog'
import { supportsStudy, hasVisiblePlots, studyVisible } from '../../shared/chart-compute/instances'
import type { StudyInstance } from '../../shared/chart-compute/model'
import { isChartReplay } from '../../shared/chart-sample'
import type { ChartCommand } from '../../shared/rpc-contract/chart-params'

export type ChartReply = ChartResult & { receipt?: ReturnType<typeof chartReceipt> }

export function omitScriptSource(study: StudyInstance): StudyInstance {
  if (study.origin.kind !== 'script') {
    return study
  }
  const { source: _, ...origin } = study.origin
  return { ...study, origin }
}

export function chartReply(
  result: ChartResult,
  command: ChartCommand,
  author: 'user' | 'agent'
): ChartReply {
  if (result.stream) {
    return { objects: [], stream: result.stream, summary: result.summary, signals: result.signals }
  }
  if (
    author === 'agent' &&
    ['study-list', 'study-values', 'read-selection'].includes(command.action)
  ) {
    return { objects: [], receipt: chartReceipt(result, command) }
  }
  if (result.state || result.current) {
    const plain = (state: ChartState) => ({ ...state, bars: plainChartBars(state.bars) })
    return {
      ...result,
      state: result.state && plain(result.state),
      current: result.current && plain(result.current)
    }
  }
  return result
}

function legacyName(study: StudyInstance) {
  if (study.origin.kind === 'script') {
    return study.origin.slug
  }
  const { type } = study.origin
  return type === 'MA_RIBBON' ? 'MA' : type === 'BB' ? 'BOLL' : type
}
function studyNames(view: ChartView, coverage: ChartCoverage) {
  return {
    studies: view.studies.map(legacyName),
    visibleStudies: view.bars.length
      ? view.studies
          .filter(
            (s) => studyVisible(s, view.tf) && supportsStudy(s, coverage) && hasVisiblePlots(s)
          )
          .map(legacyName)
      : []
  }
}

export function chartStream(
  state: ChartState,
  coverage: ChartCoverage,
  tail?: ChartStream['tail']
): ChartStream {
  return {
    mode: state.mode,
    resolutions: state.resolutions,
    feedResolution: state.feedResolution,
    objectRef: state.objectRef,
    cursor: state.cursor,
    revision: state.revision,
    layoutRevision: state.layoutRevision,
    tf: state.tf,
    resolution: state.resolution,
    source: state.source,
    sample: state.sample,
    synthetic: state.synthetic,
    feed: state.feed,
    headline: state.headline,
    sessionTimezone: state.sessionTimezone,
    count: state.bars.length,
    last: state.bars.at(-1),
    coverage,
    ...studyNames(state, coverage),
    selectionId: state.selection?.id,
    tail
  }
}

function evidence(selection?: CitationSnapshot) {
  if (
    !selection?.studyValues ||
    Buffer.byteLength(JSON.stringify(selection.studyValues)) < 512 * 1024
  ) {
    return selection
  }
  const { studyValues, ...summary } = selection
  return {
    ...summary,
    studyValuesPaged: true,
    lastStudyValues: Object.fromEntries(
      Object.entries(studyValues).map(([id, rows]) => [id, rows.at(-1)])
    )
  }
}

export function chartReceipt(
  {
    objects,
    placement,
    summaries,
    deleted,
    state,
    templates,
    templateVersion,
    stream,
    page,
    comparison,
    script
  }: ChartResult,
  command: ChartCommand
) {
  if (script) {
    const { script: record, study, ...details } = script
    const { source, ...metadata } = record ?? {}
    return {
      ...details,
      ...(record
        ? { script: command.action === 'script-get' ? { ...metadata, source } : metadata }
        : {}),
      ...(study ? { study: omitScriptSource(study) } : {}),
      ...(state
        ? { link: chartLink(state.objectRef.id), signalLinks: state.signalLinks ?? [] }
        : {})
    }
  }
  if (command.action === 'study-catalog') {
    return { catalog }
  }
  if (templates) {
    return {
      templates: templates.map((t) => ({ ...t, studies: t.studies.map(omitScriptSource) })),
      templateVersion
    }
  }
  if (comparison) {
    return { comparison }
  }
  if (stream) {
    const { tail: _, ...summary } = stream
    return {
      ...summary,
      link: chartLink(stream.objectRef.id),
      selectionLink: stream.selectionId && chartLink(stream.objectRef.id, stream.selectionId)
    }
  }
  if (!state) {
    return { objects, summaries, deleted }
  }
  const cited =
    'revision' in command && typeof command.revision === 'string' ? command.revision : undefined
  const view = cited && state.selection ? state.selection : state
  const { objectRef, cursor, revision, layoutRevision, source, tf, resolution, studies, bars } =
    view
  const instances = studies.map(omitScriptSource)
  const coverage = view.coverage ?? chartCoverage(bars)
  return {
    objectRef,
    placement,
    name: view.name ?? objectRef.id,
    symbol: view.symbol,
    mode: view.mode,
    resolutions: view.resolutions,
    feedResolution: view.feedResolution,
    updatedAt: view.updatedAt,
    ...(!cited && state.signalLinks?.length
      ? {
          signals: state.signalLinks.map((link) => ({
            studyId: link.studyId,
            key: link.key,
            tf: link.tf,
            through: link.through,
            missed: link.missed,
            lastMissed: link.lastMissed,
            unresolvedThrough: link.unresolvedThrough,
            blocked: link.blocked,
            lastWake: link.lastWake,
            earlierWakes: link.earlierWakes
          }))
        }
      : {}),
    link: chartLink(objectRef.id, cited),
    selectionLink: state.selection && chartLink(objectRef.id, state.selection.id),
    cursor,
    revision,
    layoutRevision,
    source,
    tf,
    resolution,
    ...studyNames(view, coverage),
    instances,
    layout: view.layout,
    ...(command.action === 'study-add' ? { study: instances.at(-1) } : {}),
    ...(command.action === 'study-update'
      ? { study: instances.find((s) => s.id === command.id) }
      : {}),
    ...(page ? { ...page, study: omitScriptSource(page.study) } : {}),
    ...(command.action.startsWith('template-')
      ? {
          templateVersion: state.templateVersion,
          templates: state.templates?.map((t) => ({
            ...t,
            studies: t.studies.map(omitScriptSource)
          }))
        }
      : {}),
    sample: view.sample || isChartReplay(view),
    synthetic: view.synthetic,
    headline: cited ? undefined : state.headline,
    sessionTimezone: view.sessionTimezone,
    coverage,
    feed: cited ? undefined : state.feed,
    count: bars.length,
    last: bars.at(-1),
    selectionId: state.selection?.id,
    ...(command.action === 'read-selection'
      ? {
          previous: bars.at(-2),
          selection: evidence(state.selection),
          drawings: view.drawings,
          events: view.events,
          eventsScope: cited ? 'selection' : 'chart'
        }
      : {})
  }
}
