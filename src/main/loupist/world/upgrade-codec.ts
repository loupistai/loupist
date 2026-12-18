import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { requireThat } from '../contract'
import { legacyChange, replayLegacy } from '../lens-wiki/legacy-history'
import { header, journalEntry, replay, reservations } from './history'

const payload = lazyZodSchema(() =>
  z.strictObject({
    schema: z.literal(1),
    destination: z.string().regex(/^[a-f0-9]{64}$/),
    config: header,
    pending: reservations,
    changes: z.array(journalEntry).max(128)
  })
)

function seal(body: object) {
  const checksum = createHash('sha256').update(JSON.stringify(body)).digest('hex')
  return Buffer.from(JSON.stringify({ ...body, checksum }))
}

type State = z.infer<typeof payload>

export function encode(
  destination: string,
  config: State['config'],
  changes: State['changes'],
  pending: State['pending']
) {
  return seal(payload.parse({ schema: 1, destination, config, pending, changes }))
}

export function decode(bytes: Buffer, destination: string, config: State['config'], lens = false) {
  const codec = lens ? payload.extend({ changes: z.array(legacyChange).max(128) }) : payload
  const { checksum: _, ...stored } = codec
    .extend({ checksum: z.string() })
    .parse(JSON.parse(bytes.toString('utf8')))
  requireThat(
    stored.destination === destination &&
      isDeepStrictEqual(stored.config, config) &&
      bytes.equals(seal(stored)),
    'unsupported'
  )
  const ids = new Set(stored.pending.map(({ requestId }) => requestId))
  requireThat(
    ids.size === stored.pending.length &&
      !stored.changes.some(({ edit }) => ids.has(edit.requestId)) &&
      (stored.changes.length || stored.pending.length),
    'invalid'
  )
  return stored
}

export function verifyJournal(
  bytes: Buffer,
  destination: string,
  config: State['config'],
  view: 'world' | 'lens',
  viewer: string
) {
  const journal = decode(bytes, destination, config, view === 'lens')
  if (view === 'lens') {
    replayLegacy(destination, viewer, z.array(legacyChange).parse(journal.changes))
  } else {
    replay(destination, viewer, journal.changes)
  }
  return journal.changes.length
}
