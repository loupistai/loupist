import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { z } from 'zod'
import { readJson } from '../persisted-json'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import knowledgeManifest from '../../../../crates/loupist-knowledge/schema-manifest.json'
import formats from '../../../shared/loupist/upgrade/formats.json'
import {
  indexFile,
  profileKey,
  sessionKey,
  scopeKey,
  verify
} from '../../../shared/loupist/upgrade/compatibility'
import {
  databases,
  entry,
  list,
  type Inventory,
  stores
} from '../../../shared/loupist/upgrade/inventory'

type Edge<T> = { from: number; to: number; apply(value: T): T; dirty?: string[] }

export function compose<T>(version: number, target: number, edges: Edge<T>[]) {
  const steps: Edge<T>[] = []
  const dirty = new Set<string>()
  while (version < target) {
    const next = edges.filter((edge) => edge.from === version)
    verify(next.length === 1 && next[0].to > version && next[0].to <= target)
    steps.push(next[0])
    for (const group of next[0].dirty ?? []) {
      dirty.add(group)
    }
    version = next[0].to
  }
  verify(version === target)
  return { dirty, transform: (value: T) => steps.reduce((v, step) => step.apply(v), value) }
}

export function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

const hash = lazyZodSchema(() => z.string().regex(/^[a-f0-9]{64}$/))
const count = lazyZodSchema(() => z.int().nonnegative())
export const fenceSchema = lazyZodSchema(() =>
  z
    .object({
      id: z.string().regex(sessionKey),
      planDigest: hash,
      protocol: count,
      seal: hash.optional(),
      publication: hash.optional(),
      restoring: z.boolean().optional(),
      touched: count.optional()
    })
    .refine((fence) => fence.touched === undefined || !!fence.publication)
)
export type Fence = z.infer<typeof fenceSchema>
const key = lazyZodSchema(() => z.string().min(1))
const image = lazyZodSchema(() =>
  z.object({
    key,
    before: hash.nullable(),
    wal: hash.nullable(),
    journal: hash.optional(),
    saved: hash.nullable()
  })
)
export const manifestSchema = lazyZodSchema(() => image.array())
export const publicationSchema = lazyZodSchema(() =>
  z.object({
    changes: image.extend({ after: hash.nullable() }).array(),
    rebuilt: count
  })
)
export const planSchema = lazyZodSchema(() =>
  z.object({
    id: z.string().regex(sessionKey),
    now: count,
    recipe: hash,
    keys: key.array(),
    flat: z.literal(true).optional(),
    changed: z.boolean(),
    knowledge: z.boolean(),
    keybindings: z.boolean(),
    profiles: z.array(
      z.object({
        id: z.string().regex(profileKey),
        createdAt: z.number(),
        moving: z.boolean().optional(),
        json: key.optional(),
        stores: z.partialRecord(z.enum(stores), z.union([count, z.literal('recover')])),
        lens: z.string().regex(scopeKey).array(),
        legacy: key.array()
      })
    )
  })
)

export function readVerified<T>(schema: z.ZodType<T>, path: string, expected: string): T {
  verify(entry(path))
  const raw = readFileSync(path)
  verify(createHash('sha256').update(raw).digest('hex') === expected)
  return readJson(schema, raw)
}

export const recipe = digest(
  JSON.stringify([
    formats,
    knowledgeManifest,
    'objects-2/moves-2/keybindings-1/profile-4.2/investment-5.1/execution-2/world-6/lens-2.2'
  ])
)

export function tree(root: string, prefix: string, files: Set<string>) {
  for (const name of list(join(root, prefix))) {
    verify(!/[\\:]/.test(name))
    const key = `${prefix}/${name}`
    const path = join(root, key)
    if (lstatSync(path).isDirectory()) {
      tree(root, key, files)
    } else {
      entry(path)
      if (!/\.(?:db|sqlite)-(?:wal|shm|journal)$/.test(key)) {
        files.add(key)
      } else {
        verify(entry(path.replace(/-(?:wal|shm|journal)$/, '')))
      }
    }
  }
}

export function resources(root: string, plan: Inventory) {
  const files = new Set([indexFile, `${indexFile}.bak`])
  if (plan.keybindings) {
    files.add('.orca/keybindings.json')
    files.add('.loupist/keybindings.json')
  }
  if (plan.profiles.some((p) => p.moving)) {
    for (const name of list(join(root, 'profile-move-intents'))) {
      if (/^[a-f0-9-]{36}\.json$/.test(name)) {
        files.add(`profile-move-intents/${name}`)
      }
    }
  }
  for (const profile of plan.profiles) {
    const base = `profiles/${profile.id}/`
    const add = (key: string) => files.add(base + key)
    for (const kind of stores) {
      if (profile.stores[kind] !== undefined) {
        add(databases[kind][0])
      }
    }
    for (const dir of profile.legacy) {
      tree(root, base + dir, files)
      for (const path of files) {
        if (path.startsWith(`${base + dir}/`)) {
          files.add(base + path.slice(base.length).replace(/^aie/, 'loupist'))
        }
      }
    }
    if (profile.stores.core !== undefined || profile.moving) {
      add('profile-state.db')
      if (profile.json) {
        files.add(profile.json)
      }
      add('orca-data.json')
      add('profile-state.db.authority')
      if (profile.json) {
        add('orca-data.json.sqlite-export.1.json')
      }
    }
    const prior = profile.stores.investment
    if (prior !== undefined && prior !== 5 && entry(join(root, 'host-installation.json'))) {
      files.add('host-installation.json')
      add('profile-state.db')
      add('loupist/knowledge-v1.sqlite')
    }
    const importLegacy = prior === 'recover' || (prior !== undefined && prior < 2)
    if (importLegacy || profile.stores.knowledge !== undefined) {
      add('loupist.sqlite')
      add('loupist/knowledge-v1.sqlite')
      for (const name of list(join(root, base, 'loupist'))) {
        if (/^world-[a-f0-9]{64}$/.test(name)) {
          entry(join(root, base, 'loupist', name), true)
          add(`loupist/${name}/changes.sqlite`)
        }
      }
    }
    if (importLegacy) {
      add('charts-v1.sqlite')
      for (const name of list(join(root, base, 'loupist-watchlists'))) {
        if (/^[a-f0-9]{64}\.json$/.test(name)) {
          add(`loupist-watchlists/${name}`)
        }
      }
    }
    for (const scope of profile.lens) {
      tree(root, `${base}loupist/lens/${scope}`, files)
    }
  }
  return [...files].sort()
}
