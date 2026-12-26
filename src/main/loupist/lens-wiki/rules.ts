import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { BoundedMap } from '../../../shared/collections/bounded-map'
import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { lensRules, type LensRules } from '../../../shared/loupist/lens-page'
import { digest, directory, lensRoot, readFile } from './files'
import { manifestFile, readManifest } from './probe'

export const rulesFile = 'meta/rules.md'
export function rulesFrom(
  manifest: ReturnType<typeof readManifest>,
  text: string | undefined
): LensRules {
  const body = text ?? ''
  const changed = manifest.ruleHash !== digest(body)
  return lensRules.parse({
    enabled: !changed && manifest.enabled,
    body,
    revision: manifest.revision + Number(changed)
  })
}

const cachedRules = new BoundedMap<string, { stamp: string; rules: LensRules }>({ maxEntries: 16 })

function policyStamp(path: string) {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!file) {
    return ''
  }
  if (!file.isFile() || file.nlink !== 1n) {
    throw new LoupistDomainError('unsafe_lens_file')
  }
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':')
}

export function readRules(root: string) {
  if (!lensRoot(root, false) || !directory(join(root, 'meta'), false)) {
    return
  }
  const journal = join(root, '.transaction.json')
  if (policyStamp(journal)) {
    return
  }
  // Commits replace these files atomically. Recheck both identities even for out-of-band edits.
  const manifest = join(root, manifestFile)
  const file = join(root, rulesFile)
  const stamp = () => `${policyStamp(manifest)}|${policyStamp(file)}`
  const before = stamp()
  const cached = cachedRules.get(root)
  if (cached?.stamp === before) {
    return { ...cached.rules }
  }
  const rules = rulesFrom(readManifest(readFile(manifest)), readFile(file))
  if (before !== stamp() || policyStamp(journal)) {
    throw new LoupistDomainError('lens_file_changed')
  }
  cachedRules.set(root, { stamp: before, rules })
  return { ...rules }
}
