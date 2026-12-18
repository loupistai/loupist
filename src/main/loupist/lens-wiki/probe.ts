import { join } from 'node:path'
import { z } from 'zod'
import formats from '../../../shared/loupist/upgrade/formats.json'
import { older, UpgradeError } from '../../../shared/loupist/upgrade/compatibility'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { digest, directory, lensRoot, readFile } from './files'

export const manifestFile = 'manifest.json'
export const accessFile = 'meta/access.json'
const lensFormat = `loupist.lens.v${formats.lens}`
export const manifestFields = lazyZodSchema(() =>
  z.strictObject({
    receipts: z.array(z.string()),
    enabled: z.boolean(),
    revision: z.int().nonnegative(),
    ruleHash: z.string(),
    hasContent: z.boolean()
  })
)
const current = lazyZodSchema(() =>
  manifestFields.extend({
    format: z.literal(lensFormat),
    generation: z.int().positive(),
    minReader: z.literal(formats.lens),
    accessHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional()
  })
)

export function manifestText(
  generation: number,
  fields: z.infer<typeof manifestFields>,
  access?: string
) {
  const { receipts, enabled, revision, ruleHash, hasContent } = fields
  const manifest = {
    format: lensFormat,
    minReader: formats.lens,
    generation,
    accessHash: access === undefined ? undefined : digest(access),
    receipts,
    enabled,
    revision,
    ruleHash,
    hasContent
  }
  return `${JSON.stringify(manifest)}\n`
}

function parseManifest(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new UpgradeError('recovery_required')
  }
}

export function readManifest(text?: string): z.infer<typeof current> {
  if (text === undefined) {
    return {
      format: lensFormat,
      generation: formats.generation,
      minReader: formats.lens,
      receipts: [],
      enabled: false,
      revision: 0,
      ruleHash: digest(''),
      hasContent: false
    }
  }
  const value = parseManifest(text)
  const parsed = current.safeParse(value)
  if (!parsed.success) {
    if (value && typeof value === 'object' && 'format' in value) {
      if (value.format === 'loupist.lens.v1') {
        throw new UpgradeError('upgrade_required')
      }
      if (
        value.format !== lensFormat ||
        ('minReader' in value && Number(value.minReader) > formats.lens)
      ) {
        throw new UpgradeError('newer_data')
      }
    }
    throw new UpgradeError('recovery_required')
  }
  older(parsed.data.generation, formats.generation)
  return parsed.data
}

export function probeLens(root: string): 0 | 1 | 2 {
  if (!lensRoot(root, false)) {
    return 0
  }
  const text = readFile(join(root, manifestFile))
  if (text === undefined) {
    if (readFile(join(root, '.transaction.json')) !== undefined) {
      return 1
    }
    if (
      directory(join(root, 'meta'), false) &&
      readFile(join(root, 'meta/rules.md')) !== undefined
    ) {
      throw new UpgradeError('recovery_required')
    }
    return 0
  }
  const value = parseManifest(text)
  if (
    value &&
    typeof value === 'object' &&
    'format' in value &&
    value.format === 'loupist.lens.v1'
  ) {
    return 1
  }
  const { accessHash } = readManifest(text)
  if (
    accessHash &&
    (!directory(join(root, 'meta'), false) ||
      digest(readFile(join(root, accessFile)) ?? '') !== accessHash)
  ) {
    throw new UpgradeError('recovery_required')
  }
  return 2
}
