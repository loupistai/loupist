import { z } from 'zod'
import { isReservedLensId, pageId } from '../../../shared/loupist/lens-id'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { requireThat } from '../contract'
import { digest } from './files'
import type { LensSource } from './source'
import type { LensLibrary } from './store'

export const lensAccess = lazyZodSchema(() => {
  const hash = z.string().regex(/^[a-f0-9]{64}$/)
  return z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('held') }),
    z.strictObject({
      state: z.literal('ready'),
      owner: hash,
      epoch: z.int().positive(),
      configRevision: z.int().positive(),
      configHash: hash,
      contentHash: hash,
      aliases: z.array(z.tuple([hash, pageId.refine(isReservedLensId)])),
      proofs: z
        .array(
          z.strictObject({
            checksum: hash,
            pin: z
              .strictObject({
                route: z.string(),
                source: hash,
                object: z.string(),
                digest: hash
              })
              .optional()
          })
        )
        .min(1)
    })
  ])
})
export type LensAccess = z.infer<typeof lensAccess>
type Access = Extract<LensAccess, { state: 'ready' }>

export function protectedContentHash(lib: LensLibrary) {
  const rows = [
    lib.pages.filter((p) => isReservedLensId(p.id)),
    lib.revisions.filter((p) => isReservedLensId(p.id)),
    lib.citations.filter((c) => c.pageIds.some(isReservedLensId)),
    lib.checks.filter((c) => isReservedLensId(c.pageId)),
    lib.evolution.filter((e) => isReservedLensId(e.pageId))
  ]
  return digest(
    JSON.stringify(rows.map((group) => group.map((row) => digest(JSON.stringify(row))).sort()))
  )
}

export function sourceOwner({ scope, viewer, destination, scopeKey }: LensSource) {
  return digest(JSON.stringify([scope, viewer, destination, scopeKey]))
}

export type LensProof = Pick<Access, 'epoch' | 'configHash' | 'configRevision' | 'proofs'> &
  Omit<LensSource, 'scopeKey'>

export class LensChallenge extends Error {
  constructor(
    readonly hash: string,
    readonly proof: LensProof
  ) {
    super('Lens authorization required')
  }
}

export function authorizedPages(lib: LensLibrary, source: LensSource, approval?: string | null) {
  const { access } = lib
  if (
    approval === null ||
    access?.state !== 'ready' ||
    access.owner !== sourceOwner(source) ||
    access.contentHash !== protectedContentHash(lib)
  ) {
    return
  }
  const hash = digest(JSON.stringify(access))
  if (approval === undefined) {
    const { epoch, configRevision, configHash, proofs } = access
    const { scope, viewer, destination } = source
    throw new LensChallenge(hash, {
      scope,
      viewer,
      destination,
      epoch,
      configRevision,
      configHash,
      proofs
    })
  }
  requireThat(approval === hash, 'denied')
  return new Map(access.aliases)
}
