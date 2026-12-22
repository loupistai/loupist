import { querySchema } from './asset-cache/openfigi'
import { isValidWatchField, isWatchTicker } from '../../shared/watch-listing'
import { ProjectQueue } from './project-queue'
import { profileStorage } from './storage/client'
import { isAbsolute } from 'node:path'
import * as z from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
const updates = new ProjectQueue(512)
const maxBytes = 8 * 1024 * 1024
export const assetText = lazyZodSchema(() => z.string().refine(isValidWatchField))
export const assetFields = lazyZodSchema(() =>
  z.strictObject({
    name: assetText.refine((value) => !!value.trim()),
    ticker: assetText.refine(isWatchTicker).optional(),
    market: assetText,
    currency: assetText
  })
)

export const watchlist = lazyZodSchema(() => {
  const digest = z.string().regex(/^[a-f0-9]{64}$/)
  const row = z.strictObject({
    id: z.uuid(),
    entry: assetFields,
    reference: z
      .strictObject({
        figi: z.string().regex(/^[A-Z0-9]{12}$/),
        query: querySchema.optional(),
        digest
      })
      .optional()
  })
  return z.strictObject({
    formatVersion: z.literal(1),
    scope: digest,
    revision: z.int().nonnegative(),
    requestId: z.uuid().optional(),
    rows: z
      .array(row)
      .max(2048)
      .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length)
  })
})
export type SavedAsset = z.infer<typeof watchlist>['rows'][number]

export class StaleRevision extends Error {}

export async function accessWatchlist(
  directory: string,
  scope: string,
  current: () => boolean,
  requestId: string,
  update?: (rows: SavedAsset[]) => void,
  expectedRevision?: number,
  signal = new AbortController().signal
) {
  if (!current() || !isAbsolute(directory) || !/^[a-f0-9]{64}$/.test(scope)) {
    throw new Error('Denied')
  }
  return updates.run(
    JSON.stringify([directory, scope]),
    signal,
    async () => {
      const storage = profileStorage(directory)
      const record = { family: 'watch' as const, scope }
      const { body: bytes, version } = await storage.read(record, current, signal)
      const book = watchlist.parse(
        bytes === null
          ? { formatVersion: 1, scope, revision: 0, rows: [] }
          : JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      )
      if (!current() || book.scope !== scope) {
        throw new Error('Denied')
      }
      if (update) {
        if (expectedRevision !== undefined && expectedRevision !== book.revision) {
          throw new StaleRevision()
        }
        update(book.rows)
        book.revision++
        book.requestId = requestId
        const contents = JSON.stringify(watchlist.parse(book))
        if (Buffer.byteLength(contents) > maxBytes) {
          throw new Error('Watchlist unavailable')
        }
        try {
          await storage.write(record, version, Buffer.from(contents), current, { signal })
        } catch (error) {
          if (error instanceof Error && error.message === 'conflict') {
            throw new StaleRevision()
          }
          throw error
        }
      }
      return book
    },
    undefined
  )
}
