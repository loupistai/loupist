import { isDeepStrictEqual } from 'node:util'
import { requireThat } from './contract'
import type { Owner } from './program-runtime'
import {
  detachProgram,
  readProgramLibrary,
  type StoredProgram,
  type ProgramBinding
} from './program-view'

type Saved = { binding: ProgramBinding; original: StoredProgram; view: StoredProgram }

export function programLibrary(body: Buffer | null, owner: Owner, bookkeeping: boolean) {
  const row = body && readProgramLibrary(body)
  const all = row?.items ?? []
  const previous = new Map<string, Saved>()
  const items: StoredProgram[] = []
  const binding = { workspace: owner.workspace, grant: owner.scope }
  for (const item of all) {
    const saved =
      row?.bindings && Object.hasOwn(row.bindings, item.id) ? row.bindings[item.id] : row
    if (owner.data && (saved?.grant !== owner.scope || saved.workspace !== owner.workspace)) {
      requireThat(saved?.workspace && saved.grant, 'invalid')
      const view = structuredClone(item)
      detachProgram(view)
      previous.set(item.id, {
        binding: { workspace: saved.workspace, grant: saved.grant },
        original: item,
        view: structuredClone(view)
      })
      if (!bookkeeping) {
        items.push(view)
      }
    } else {
      items.push(item)
    }
  }
  async function checkEdit(id: string) {
    const prior = previous.get(id)
    if (prior && prior.binding.workspace !== owner.workspace) {
      requireThat(
        owner.sibling && !(await owner.sibling(prior.binding)) && owner.current(),
        'stale'
      )
    }
    previous.delete(id)
  }
  function encode() {
    const bindings: Record<string, ProgramBinding> = Object.create(null)
    const stored = items.map((item) => {
      const prior = previous.get(item.id)
      if (prior && isDeepStrictEqual(item, prior.view)) {
        bindings[item.id] = prior.binding
        return prior.original
      }
      bindings[item.id] = binding
      return item
    })
    if (bookkeeping) {
      for (const [id, prior] of previous) {
        bindings[id] = prior.binding
        stored.push(prior.original)
      }
    }
    requireThat(stored.length <= 256, 'program_limit')
    return { schemaVersion: 2, ...binding, items: stored, bindings }
  }
  return { items, checkEdit, encode, priorLogin: all.some((p) => p.background && p.approvedDigest) }
}
