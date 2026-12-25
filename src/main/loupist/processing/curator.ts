import { randomUUID } from 'node:crypto'
import type { WorldContext } from '../desktop-knowledge-graph'
import type {
  WorldProcessingRequest,
  WorldProcessingResult
} from '../../../shared/world-processing'
import type { binding } from './binding'
import type { ExtractionPlan } from './run'
import { key, requireThat } from '../contract'

export function createCurator(
  bind: (ctx: WorldContext) => ReturnType<typeof binding>,
  schedule: (
    context: WorldContext,
    request: WorldProcessingRequest,
    plan: ExtractionPlan<string>
  ) => Promise<WorldProcessingResult<string>>
) {
  return async function curate(
    context: WorldContext,
    revision: string,
    source: string,
    beforeSend: () => Promise<void>,
    commit: (text: string, check: () => void) => Promise<void>
  ) {
    const snapshot = await bind(context).access()
    requireThat(
      snapshot.mode === 'model' &&
        snapshot.backgroundGrant &&
        snapshot.preference &&
        snapshot.revision === revision,
      'denied'
    )
    return schedule(
      context,
      { source, start: 0, end: source.length, revision, requestId: randomUUID() },
      {
        background: { added: 0, origin: 'lens.curation', accepted() {} },
        preview: 'Lens',
        admissionRoute: snapshot.preference.route,
        beforeSend,
        prompt: () => source,
        parse(_run, text) {
          requireThat(Buffer.byteLength(text) <= 8192, 'invalid')
          return { draft: text, resultHash: key('lens.curation.proposal', text) }
        },
        commit: (text, _state, check) => commit(text, check)
      }
    )
  }
}
