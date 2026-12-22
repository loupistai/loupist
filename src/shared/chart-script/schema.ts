import { z } from 'zod'
import { plotStyles, studyColors } from '../chart-compute/model'
import type { ChartBarSchema, StudyPatchSchema } from '../rpc-contract/chart-params'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

export const scriptSourceBytes = 128 * 1024
const source = lazyZodSchema(() =>
  z
    .string()
    .min(1)
    .max(scriptSourceBytes)
    .regex(/^[^\p{Cs}]*$/u)
    .refine(
      (text) =>
        text.length <= scriptSourceBytes &&
        new TextEncoder().encode(text).length <= scriptSourceBytes,
      'Chart Script is limited to 128 KiB'
    )
)
export const scriptSlugPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const slug = lazyZodSchema(() => z.string().regex(scriptSlugPattern))
const hash = lazyZodSchema(() => z.string().regex(/^[a-f0-9]{64}$/))

export const chartField = lazyZodSchema(() =>
  z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/)
    .refine((key) => !Object.hasOwn(Object.prototype, key))
)
export const chartStyle = lazyZodSchema(() => {
  const color = z.union([z.enum(studyColors), z.string().regex(/^#[a-f0-9]{6}$/i)])
  return z.strictObject({
    color: color.optional(),
    downColor: color.optional(),
    lineWidth: z.int().min(1).max(4).optional(),
    lineStyle: z.enum(['solid', 'dashed', 'dotted']).optional(),
    plotStyle: z.enum(plotStyles).optional(),
    opacity: z.number().min(0).max(1).optional(),
    visible: z.boolean().optional()
  })
})

export const ScriptOriginSchema = lazyZodSchema(() => {
  const text = z.string().max(256)
  const field = { key: chartField, label: text }
  const input = z.strictObject({
    ...field,
    type: z.enum(['int', 'float', 'bool', 'string', 'source', 'color']),
    default: z.union([z.number(), z.string().max(64), z.boolean()]),
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().positive().optional(),
    options: z.array(z.string().max(64)).max(128).optional(),
    group: text.optional(),
    tooltip: z.string().max(1024).optional()
  })
  const plot = z.strictObject({
    ...field,
    kind: z.enum(['plot', 'hline', 'fill', 'shape', 'char', 'bar', 'background', 'signal']),
    style: chartStyle.required({ color: true }),
    shape: z
      .enum([
        'circle',
        'cross',
        'triangleup',
        'triangledown',
        'square',
        'arrowup',
        'arrowdown',
        'diamond'
      ])
      .optional(),
    location: z.enum(['abovebar', 'belowbar', 'top', 'bottom', 'absolute']).optional(),
    char: text.optional(),
    level: z.number().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).optional(),
    from: chartField.optional(),
    to: chartField.optional()
  })
  return z.strictObject({
    kind: z.literal('script'),
    version: z.literal(1),
    type: z.literal('SCRIPT'),
    slug,
    versionHash: hash,
    source: source.optional(),
    manifest: z.strictObject({
      name: text,
      shortTitle: text.optional(),
      precision: z.int().min(0).max(12).optional(),
      overlay: z.boolean(),
      inputs: z.array(input).max(64),
      plots: z.array(plot).max(32)
    })
  })
})

export function scriptCommands(bar: typeof ChartBarSchema, patch: typeof StudyPatchSchema) {
  const id = z.string().min(1).max(120)
  const layoutRevision = z.int().nonnegative()
  const params = patch.shape.params
  const read = {
    slug: slug.optional(),
    source: source.optional(),
    params,
    tail: z.int().min(1).max(500).optional()
  }
  const edit = {
    slug,
    layoutRevision,
    patch: patch.optional(),
    preview: hash.optional()
  }
  return [
    z.strictObject({ action: z.literal('script-list') }),
    z.strictObject({ action: z.literal('script-history'), slug: slug.optional() }),
    z.strictObject({
      action: z.literal('script-get'),
      slug: slug.optional(),
      id: id.optional(),
      versionHash: hash.optional()
    }),
    z.strictObject({
      action: z.literal('script-restore'),
      slug,
      versionHash: hash,
      expectedHash: hash.optional()
    }),
    z.strictObject({
      action: z.literal('script-put'),
      slug,
      source,
      expectedHash: hash.optional()
    }),
    z.strictObject({ action: z.literal('script-delete'), slug, expectedHash: hash }),
    z.strictObject({ action: z.literal('script-check'), source, params }),
    z.strictObject({
      action: z.literal('script-test'),
      ...read,
      bars: z.array(bar).min(1).max(100_000).optional(),
      updates: z.array(bar).max(4096).optional(),
      expected: z.record(chartField, z.array(z.number().nullable()).max(100_000)).optional(),
      tolerance: z.number().nonnegative().optional()
    }),
    z.strictObject({ action: z.literal('script-preview'), ...read }),
    z.strictObject({
      action: z.literal('script-attach'),
      ...edit,
      source: source.optional(),
      expectedHash: hash.optional(),
      copyId: id.optional()
    }),
    z.strictObject({ action: z.literal('script-revise'), ...edit, source, expectedHash: hash, id })
  ] as const
}
