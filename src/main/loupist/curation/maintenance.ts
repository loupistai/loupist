import { readLens, writeLens } from '../lens-wiki/store'
import { hygiene, repair, type Redirect } from './hygiene'
import type { IdentityReviews } from '../knowledge/world-binding-adapter'
import { preparePacket, stageSuggestion, type Topic } from './provenance'

export type Maintenance =
  | { op: 'scan'; cursor: number; priority: string[]; reviews: IdentityReviews }
  | { op: 'repair'; change: Redirect }
  | { op: 'prepare'; topic: Topic }
  | { op: 'stage'; topic: Topic; answer: string; packet: string }

export function maintenance(root: string, work: Maintenance, live: () => void) {
  live()
  switch (work.op) {
    case 'scan':
      return readLens(root, (lib) => hygiene(lib, work.cursor, work.priority, work.reviews), {
        history: false,
        search: false,
        passive: true
      })
    case 'prepare':
      return readLens(root, (lib) => preparePacket(lib, work.topic), {
        history: true,
        search: false,
        passive: true
      })
    case 'repair':
      return writeLens(root, (lib) => repair(lib, work.change), live)
    case 'stage':
      return writeLens(
        root,
        (lib) =>
          preparePacket(lib, work.topic) === work.packet &&
          stageSuggestion(lib, work.topic, work.answer),
        live
      )
  }
}
