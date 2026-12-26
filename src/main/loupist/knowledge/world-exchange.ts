import { createHash } from 'node:crypto'
import { worldSourceUrl } from '../../../shared/loupist/public-source-url'
import { z } from 'zod'
import {
  decimalLiteral,
  entityRef,
  portableDimension,
  type WorldBindingStatus,
  type EntityRef
} from '../../../shared/loupist/lens-wiki'
import type { WorldHit } from '../../../shared/loupist/world-query'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { requireThat } from '../contract'
import { ProjectQueue } from '../project-queue'
import { profileStorage } from '../storage/client'
import type { Access } from '../workspace-access'
import { snapshotLifetime, worldReadLifetime } from '../world/lifetime'
import { label, source } from '../../../shared/loupist/world-fields'
import { WorldBindingAdapter } from './world-binding-adapter'
import type { IssuerLookup } from '../asset-cache/issuer-lookup'
import { projectWorld, worldHits, worldIssuerBatch } from './world-binding-snapshot'
import { portableText } from '../portable-bundle'
import { maxBytes, maxRecords, parseBundleJson } from './exchange-json'

function period(s: string) {
  return /^\d{4}(?:-Q[1-4]|-(?:0[1-9]|1[0-2]))?$/.test(s) || z.iso.date().safeParse(s).success
}

const bundlePayload = lazyZodSchema(() => {
  const ref = z.string().min(1).max(256)
  const evidence = {
    from: ref,
    title: label,
    url: worldSourceUrl.optional(),
    excerpt: source.refine((s) => !!s.trim()),
    recordedAt: z.iso.datetime({ offset: true })
  }
  const fact = z
    .strictObject({ ...evidence, relation: label, to: ref.optional(), object: label.optional() })
    .refine((row) => !!row.to !== !!row.object)
  const observation = z
    .strictObject({ ...evidence, dimension: portableDimension, value: decimalLiteral })
    .refine(
      ({ dimension: d, excerpt, value }) =>
        d.periodSelector.mode === 'exact' &&
        period(d.periodSelector.period) &&
        !!d.measurementScope &&
        !!d.basis &&
        excerpt.trim() === value
    )
  return z.strictObject({
    entities: z.array(entityRef).max(maxRecords),
    facts: z.array(fact).max(maxRecords),
    observations: z.array(observation).max(maxRecords)
  })
})

type WorldPayload = z.infer<typeof bundlePayload>
const bundle = lazyZodSchema(() =>
  z.strictObject({
    format: z.literal('loupist.world.v1'),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    payload: bundlePayload
  })
)

function validate(payload: WorldPayload) {
  const { entities, facts, observations } = payload
  requireThat(
    entities.length + facts.length + observations.length <= maxRecords,
    'too_many_records'
  )
  const ids = new Set(entities.map((e) => e.key))
  requireThat(ids.size === entities.length, 'duplicate_entity')
  for (const row of facts) {
    requireThat(ids.has(row.from) && (!row.to || ids.has(row.to)), 'unknown_entity')
  }
  for (const row of observations) {
    requireThat(ids.has(row.from), 'unknown_entity')
  }
  const encoded = JSON.stringify(payload, (name, value: unknown) => {
    const amount =
      (name === 'value' || name === 'excerpt') &&
      typeof value === 'string' &&
      decimalLiteral.safeParse(value).success
    requireThat(
      typeof value !== 'string' ||
        amount ||
        ((name === 'url' || portableText(value)) && !/(?:[a-f\d]{64}|loupist:)/i.test(value)),
      'private_world_content'
    )
    return value
  })
  return createHash('sha256').update(encoded).digest('hex')
}

export function encodeWorldBundle(data: WorldPayload) {
  const payload = bundlePayload.parse(data)
  const encoded = JSON.stringify({ format: 'loupist.world.v1', sha256: validate(payload), payload })
  requireThat(Buffer.byteLength(encoded) <= maxBytes, 'frame_too_large')
  return encoded
}

export function decodeWorldBundle(text: string) {
  // Canonical encoding rejects duplicate keys and lossy coercions, including nested escaped keys.
  const decoded = bundle.safeParse(parseBundleJson(text))
  requireThat(
    decoded.success && JSON.stringify(decoded.data) === text.trim(),
    'invalid_world_bundle'
  )
  const { sha256, payload } = decoded.data
  requireThat(validate(payload) === sha256, 'invalid_digest')
  return { sha256, ...payload, origin: 'imported_bundle' as const, authorityRank: 10 as const }
}
export type ImportedWorld = ReturnType<typeof decodeWorldBundle>

export async function exportWorld(access: Access, upstream: AbortSignal) {
  const signal = worldReadLifetime(upstream, access.projectId)
  const hits = await worldHits(access, signal, false)
  requireThat(access.current() && !signal.aborted, 'denied')
  const lookup = await worldIssuerBatch(profileStorage(access.directory), signal, hits, false)
  requireThat(access.current() && !signal.aborted, 'denied')
  return encodeWorldHits(hits, lookup)
}

export function encodeWorldHits(hits: readonly WorldHit[], lookup?: IssuerLookup) {
  const { subjects, facts } = projectWorld(hits, false, lookup)
  return encodeWorldBundle({
    entities: subjects.map((row) => row.ref),
    facts,
    observations: subjects.flatMap(({ ref, observations }) =>
      observations.map((o) => ({
        from: ref.key,
        title: o.sourceTitle,
        url: o.url,
        recordedAt: o.observedAt,
        excerpt: o.excerpt,
        value: o.value,
        dimension: o.dimension
      }))
    )
  })
}

type Owner = Pick<Access, 'directory' | 'project' | 'current'> & Partial<Pick<Access, 'data'>>
async function collections(access: Owner, signal: AbortSignal) {
  const current = () => !signal.aborted && access.current()
  requireThat(current(), 'denied')
  const storage = profileStorage(access.directory)
  const key = { family: 'world_imports' as const, scope: access.data?.imports ?? access.project }
  const { body, version } = await storage.read(key, current)
  const texts = body ? z.array(z.string()).parse(JSON.parse(body.toString())) : []
  const worlds = texts.map(decodeWorldBundle)
  return {
    worlds,
    async add(text: string) {
      const data = Buffer.from(JSON.stringify([...texts, text]))
      requireThat(data.byteLength <= 128 * 1024 * 1024, 'frame_too_large')
      await storage.write(key, version, data, current, { signal })
    }
  }
}

export async function listWorldImports(access: Owner, signal: AbortSignal) {
  return (await collections(access, signal)).worlds
}

const imports = new ProjectQueue(64)

export async function importWorldBundle(access: Owner, signal: AbortSignal, text: string) {
  const { sha256 } = decodeWorldBundle(text)
  const owner = JSON.stringify([access.directory, access.data?.imports ?? access.project])
  return imports.run(owner, signal, async () => {
    const { worlds, add } = await collections(access, signal)
    if (worlds.some((w) => w.sha256 === sha256)) {
      return { imported: false }
    }
    try {
      await add(text.trim())
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'conflict' &&
        (await listWorldImports(access, signal)).some((w) => w.sha256 === sha256)
      ) {
        return { imported: false }
      }
      throw error
    }
    return { imported: true }
  })
}

export async function openWorldBinding(
  access: Access,
  upstream: AbortSignal,
  desktop: boolean,
  refs: EntityRef[]
) {
  const signal = snapshotLifetime(upstream, JSON.stringify(['project', access.projectId]))
  const imports = desktop ? await listWorldImports(access, signal) : []
  const chat = !desktop && access.sessionAuthenticated()
  let worldBindingStatus: WorldBindingStatus = { status: 'ok' }
  let native: ReturnType<typeof projectWorld>['subjects'] = []
  try {
    if (refs.length) {
      const hits = await worldHits(access, signal, desktop, chat, refs)
      const lookup = await worldIssuerBatch(profileStorage(access.directory), signal, hits, true)
      native = projectWorld(hits, true, lookup).subjects
    }
  } catch (error) {
    signal.throwIfAborted()
    requireThat(access.current(), 'denied')
    if (error instanceof Error && error.message === 'denied') {
      throw error
    }
    const reason =
      error instanceof Error &&
      ['missing-binary', 'setup-required', 'disabled', 'stale'].includes(error.message)
        ? error.message
        : 'unavailable'
    worldBindingStatus = { status: 'degraded', reason }
  }
  requireThat(!signal.aborted && access.current(), 'denied')
  return { world: new WorldBindingAdapter(native, imports).toSnapshot(), worldBindingStatus }
}
