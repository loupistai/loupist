import { maxChartStudies } from '../../shared/rpc-contract/chart-params'
import { randomUUID } from 'node:crypto'
import type { ChartState } from '../../shared/chart'
import { createStudy, patchStudy, type StudyInstance } from '../../shared/chart-compute'
import { compileScript, createScriptKernel, scriptDiagnostic } from '../../shared/chart-script'
import type { ScriptRecord, ScriptResult } from '../../shared/chart-script/contracts'
import { ScriptOriginSchema } from '../../shared/chart-script/schema'
import type { ScriptCommand } from './chart-actions'
import type Database from '../sqlite/sync-database'
import { view } from './chart-commands'
import { remapLayout, type Actor } from './chart-layout'
import { previewKey, runTrial } from './chart-script-run'
import { readScripts, scriptHash, scriptRecord } from './chart-script-store'
import { requireThat } from './contract'

type Edit = Extract<ScriptCommand, { action: 'script-attach' | 'script-revise' }>
type Result = { script: ScriptResult; state?: ChartState }

function definition(source: string, slug: string, author: Actor): ScriptRecord {
  const { manifest } = compileScript(source)
  const versionHash = scriptHash(source)
  ScriptOriginSchema.parse({
    kind: 'script',
    type: 'SCRIPT',
    version: 1,
    slug,
    versionHash,
    manifest,
    source
  })
  return { source, slug, author, versionHash, manifest }
}

function revised(study: StudyInstance, prior: StudyInstance, actor: Actor) {
  let next: StudyInstance = {
    ...study,
    adoptedByUser: actor === 'user' || prior.adoptedByUser,
    author: prior.author,
    visible: prior.visible,
    label: prior.label,
    timeframes: prior.timeframes
  }
  if (study.origin.kind === 'script' && prior.origin.kind === 'script') {
    const old = prior.origin.manifest
    for (const def of study.origin.manifest.inputs) {
      if (old.inputs.some((input) => input.key === def.key && input.type === def.type)) {
        try {
          next = patchStudy(next, { params: { [def.key]: prior.params[def.key] } })
        } catch {
          // A narrower range or new list of choices can invalidate a former value.
        }
      }
    }
    for (const plot of study.origin.manifest.plots) {
      if (
        old.plots.some((p) => p.key === plot.key && p.kind === plot.kind) &&
        prior.styles[plot.key]
      ) {
        next.styles[plot.key] = prior.styles[plot.key]
      }
    }
  }
  return next
}

function editScript(db: Database, scope: string, state: ChartState, c: Edit, actor: Actor): Result {
  const { slug, expectedHash } = c
  const library = readScripts(db, scope)
  const copyId = c.action === 'script-attach' ? c.copyId : undefined
  const prior = c.action === 'script-revise' ? state.studies.find((s) => s.id === c.id) : undefined
  if (c.action === 'script-revise') {
    requireThat(prior, 'Unknown study')
    requireThat(
      prior.origin.kind === 'script' &&
        prior.origin.slug === slug &&
        prior.origin.versionHash === expectedHash,
      'Script changed'
    )
  } else {
    requireThat(!copyId || !c.source, 'Invalid study: choose source or an attached script')
    requireThat(state.studies.length < maxChartStudies, 'Study limit reached')
  }
  let record: ScriptRecord
  if (c.source !== undefined) {
    try {
      record = definition(c.source, slug, actor)
    } catch (error) {
      return { script: { ok: false, diagnostic: scriptDiagnostic(error) } }
    }
  } else {
    record = copyId ? scriptRecord(state.studies.find((s) => s.id === copyId)) : library.get(slug)
    requireThat(record.slug === slug && record.versionHash === expectedHash, 'Script changed')
  }
  const { versionHash, manifest, source } = record
  const origin = {
    kind: 'script',
    type: 'SCRIPT',
    version: 1,
    slug,
    versionHash,
    manifest,
    source
  } as const
  const fresh = createStudy(origin, prior?.id ?? randomUUID(), actor)
  const base = prior ? revised(fresh, prior, actor) : fresh
  const study = c.patch ? patchStudy(base, c.patch) : base
  const studies = prior
    ? state.studies.map((s) => (s === prior ? study : s))
    : [...state.studies, study]
  const custom = studies.flatMap((s) => (s.origin.kind === 'script' ? [s.origin.manifest] : []))
  requireThat(
    custom.length <= 24 && custom.reduce((sum, m) => sum + m.plots.length, 0) <= 128,
    'Script chart limit reached'
  )
  const display = view(state, state.tf)
  if (c.preview) {
    requireThat(
      previewKey(scope, display, versionHash, study.params) === c.preview,
      'Script preview changed'
    )
  }
  requireThat(display.bars.length, 'Invalid study: load bars before attaching a script')
  try {
    createScriptKernel(source, study.params).reset(display.bars)
  } catch (error) {
    return { script: { ok: false, versionHash, diagnostic: scriptDiagnostic(error) } }
  }
  if (c.source) {
    const saved = prior && library.find(slug)
    record =
      saved?.versionHash === versionHash
        ? saved
        : (library.write(slug, expectedHash, record) ?? record)
  }
  return {
    state: { ...state, studies, layout: state.layout && remapLayout(state.layout, studies) },
    script: {
      ok: true,
      script: record,
      study,
      versionHash,
      layoutRevision: state.layoutRevision + 1,
      revision: state.revision,
      tf: state.tf
    }
  }
}

export function scriptCommand(
  db: Database,
  scope: string,
  state: ChartState,
  c: ScriptCommand,
  actor: Actor
): Result {
  switch (c.action) {
    case 'script-list':
      return { script: { ok: true, scripts: readScripts(db, scope).list() } }
    case 'script-history':
      return { script: { ok: true, history: readScripts(db, scope).history(c.slug) } }
    case 'script-get': {
      if (c.versionHash) {
        requireThat(c.slug && !c.id, 'Invalid study: specify a script slug for history')
        const library = readScripts(db, scope)
        const current = library.find(c.slug)
        if (current?.versionHash !== c.versionHash) {
          const archived = library.archived(c.slug, c.versionHash)
          return {
            script: { ok: true, script: definition(archived.source, c.slug, archived.author) }
          }
        }
      }
      requireThat(!!c.id !== !!c.slug, 'Invalid study: specify one script slug or instance ID')
      const script = c.slug
        ? readScripts(db, scope).get(c.slug)
        : scriptRecord(state.studies.find((s) => s.id === c.id))
      return { script: { ok: true, script } }
    }
    case 'script-check':
      try {
        const kernel = createScriptKernel(c.source, c.params ?? {})
        return {
          script: { ok: true, versionHash: scriptHash(c.source), manifest: kernel.manifest }
        }
      } catch (error) {
        return { script: { ok: false, diagnostic: scriptDiagnostic(error) } }
      }
    case 'script-restore':
    case 'script-put': {
      const library = readScripts(db, scope)
      const archived =
        c.action === 'script-restore' ? library.archived(c.slug, c.versionHash) : undefined
      let draft: ScriptRecord
      try {
        draft =
          c.action === 'script-put'
            ? definition(c.source, c.slug, actor)
            : definition(archived!.source, c.slug, archived!.author)
      } catch (error) {
        return { script: { ok: false, diagnostic: scriptDiagnostic(error) } }
      }
      const script = library.write(c.slug, c.expectedHash, draft)
      return { script: { ok: true, script, versionHash: draft.versionHash } }
    }
    case 'script-delete':
      readScripts(db, scope).write(c.slug, c.expectedHash)
      return { script: { ok: true, versionHash: c.expectedHash } }
    case 'script-test':
    case 'script-preview': {
      requireThat(!!c.slug !== !!c.source, 'Invalid study: specify one script slug or source')
      const source = c.source ?? readScripts(db, scope).get(c.slug!).source
      return { script: runTrial(scope, view(state, state.tf), source, c) }
    }
    case 'script-attach':
    case 'script-revise':
      return editScript(db, scope, state, c, actor)
  }
}
