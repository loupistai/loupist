import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

export const lensRequest = lazyZodSchema(() =>
  z.strictObject({
    action: z.enum([
      'status',
      'list',
      'search',
      'page.show',
      'page.create',
      'page.patch',
      'page.archive',
      'backlinks',
      'evolution.add',
      'check.list',
      'check.upsert',
      'check.remove',
      'forecast.history',
      'check.evaluate',
      'compare',
      'rules.get',
      'rules.set',
      'rules.toggle',
      'export',
      'import',
      'world.export',
      'world.import',
      'world.imports',
      'suggestion.list',
      'suggestion.resolve'
    ]),
    id: z.string().min(1).max(96).optional(),
    expectedRevision: z.int().nonnegative().optional(),
    input: z.record(z.string(), z.unknown()).optional(),
    query: z.string().trim().min(1).max(512).optional(),
    kind: z.enum(['entity', 'theme', 'thesis', 'method', 'comparison', 'note']).optional(),
    tag: z.string().max(256).optional(),
    offset: z.int().nonnegative().max(1000000).optional(),
    limit: z.int().min(1).max(50).optional(),
    mode: z.enum(['exact', 'latest']).optional(),
    includeHistory: z.boolean().optional(),
    includeUserNotes: z.boolean().optional(),
    includeRules: z.boolean().optional(),
    bundle: z.string().max(8388608).optional()
  })
)
export type LensRequest = z.infer<typeof lensRequest>
