import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { WORLD_LABEL_BYTES, WORLD_SOURCE_BYTES, type WorldFact } from '../world-editor'

const encoder = new TextEncoder()

export const label = lazyZodSchema(() =>
  z
    .string()
    .refine(
      (value) =>
        value.length > 0 &&
        value.length <= WORLD_LABEL_BYTES &&
        value === value.trim() &&
        value.isWellFormed() &&
        !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) &&
        encoder.encode(value).length <= WORLD_LABEL_BYTES,
      `Keep the title and each label on one trimmed line of 1–${WORLD_LABEL_BYTES} UTF-8 bytes. Put the public source URL in the optional url field.`
    )
)
export const labels = lazyZodSchema(() =>
  z.strictObject({ from: label, relation: label, to: label })
)
export const source = lazyZodSchema(() =>
  z
    .string()
    .max(WORLD_SOURCE_BYTES)
    .refine(
      (value) =>
        value.isWellFormed() &&
        encoder.encode(value).length <= WORLD_SOURCE_BYTES &&
        !/[\p{Cc}\p{Cf}]/u.test(value.replace(/[\r\n\t]/g, ''))
    )
)
export function exactPassage({
  source: text,
  start,
  end
}: {
  source: string
  start: number
  end: number
}) {
  const selected = text.slice(start, end)
  return (
    start >= 0 && start < end && end <= text.length && !!selected.trim() && selected.isWellFormed()
  )
}

export function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
}

function mentioned(text: string, name: string) {
  if (!name) {
    return false
  }
  const word = /[\p{Script=Latin}0-9]/u
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    if (word.test(name[0]) && word.test(text[at - 1] ?? '')) {
      continue
    }
    if (word.test(name.at(-1) ?? '') && word.test(text[at + name.length] ?? '')) {
      continue
    }
    return true
  }
  return false
}

export type Relationship = Pick<WorldFact, 'from' | 'relation' | 'to'>

export function mentionsEndpoints(selected: string, labels: Relationship) {
  const passage = normalize(selected)
  return mentioned(passage, normalize(labels.from)) && mentioned(passage, normalize(labels.to))
}
