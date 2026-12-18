import { z } from 'zod'
import { exactDecimal } from '../../../shared/loupist/decimal-check'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { requireThat } from '../contract'
import { label } from '../../../shared/loupist/world-fields'
import { journalPage, replay } from '../world/history'
import { editSchema } from '../world/validation'

// Only the v5 read adapter accepts the old condition and provenance fields.
export const legacyChange = lazyZodSchema(() => {
  const [save, remove] = editSchema.options
  const revisionId = remove.shape.revisionId
  const comparison = z
    .string()
    .max(131)
    .refine((value) => /^[=<>]/.test(value) && exactDecimal(value.slice(1)))
  const lens = z
    .strictObject({
      measurement: label,
      unit: label,
      support: comparison,
      counter: comparison.optional(),
      requires: z
        .array(revisionId)
        .max(15)
        .refine((ids) => new Set(ids).size === ids.length),
      when: z.enum(['supported', 'unmet', 'contradicted'])
    })
    .refine((value) => value.when !== 'contradicted' || !!value.counter)
  const draft = save
    .safeExtend({ lens })
    .refine(
      ({ source, start, end }) =>
        exactDecimal(source.slice(start, end)) &&
        !/[\d.+−-]$|\d(?:[eE][+-]?|[,_'])$/.test(source.slice(0, start)) &&
        !/^[\d.]|^[eE][+-]?\d|^[,_']\d/.test(source.slice(end))
    )
  return journalPage
    .unwrap()
    .shape.changes.element.omit({ trace: true })
    .extend({
      edit: z.discriminatedUnion('op', [draft, remove]),
      provenance: z
        .strictObject({
          origin: z.literal('user-entered'),
          unitBasis: z.literal('user-declared-literal')
        })
        .optional()
    })
    .refine((change) => !change.provenance || change.edit.op === 'save')
})
export type LegacyChange = z.infer<typeof legacyChange>

export function replayLegacy(destination: string, viewer: string, changes: LegacyChange[]) {
  const history = replay(destination, viewer, [])
  const parents = new Map<string, string[]>()
  for (const change of changes) {
    const { edit, pin } = change
    if (edit.op === 'save') {
      const replaced = edit.previousRevisionId && history.records.get(edit.previousRevisionId)?.root
      const pending = [...edit.lens.requires]
      const checked = new Set<string>()
      while (pending.length) {
        const id = pending.pop()!
        if (checked.has(id)) {
          continue
        }
        const row = history.records.get(id)
        const dependencies = parents.get(id)
        requireThat(row?.revision.available && row.root !== replaced && dependencies, 'stale')
        checked.add(id)
        pending.push(...dependencies)
      }
      if (pin && edit.lens.when === 'supported') {
        parents.set(pin.object.revision, edit.lens.requires)
      }
    }
    history.apply(change)
  }
  return history.records
}
