import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { z } from 'zod'
import { readJson } from '../persisted-json'
import { lstat, open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { resolveMainBundleDir } from '../../worker-threads/worker-thread-entry-path'
import Database from '../../sqlite/sync-database'
import manifest from '../../../../crates/loupist-knowledge/data/issuer-sources.json'
import {
  bindIssuerReader,
  catalogMatches,
  type IssuerEntry,
  type IssuerLookup
} from './issuer-lookup'

declare const LOUPIST_ISSUER_SHA256: string
export { issuerFor, issuerNames, issuerForRef } from './issuer-lookup'
const issuerEntry = lazyZodSchema(() =>
  z.strictObject({
    row: z.tuple([
      z.string(),
      z.string(),
      z.string().array(),
      z.tuple([z.string(), z.string()]).array()
    ]),
    names: z.string().array()
  })
)
const filename = 'global_issuers.v2.sqlite'
function issuerFile() {
  const dir = resolveMainBundleDir(__dirname)
  const root = resolve(dir, '../..')
  if (['app.asar', 'app.asar.unpacked'].includes(basename(root))) {
    return join(dirname(root), 'loupist', filename)
  }
  if (typeof LOUPIST_ISSUER_SHA256 !== 'string') {
    return resolve('.cache/knowledge', filename)
  }
  return basename(dir) === 'main' && basename(dirname(dir)) === 'out'
    ? join(root, '.cache/knowledge', filename)
    : join(dir, filename)
}

async function openIndex() {
  const path = issuerFile()
  if (!(await lstat(path)).isFile()) {
    throw new Error('Invalid issuer resource')
  }
  if (typeof LOUPIST_ISSUER_SHA256 === 'string') {
    const hash = createHash('sha256')
    const file = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(128 * 1024)
      for (;;) {
        const { bytesRead } = await file.read(buffer)
        if (!bytesRead) {
          break
        }
        hash.update(buffer.subarray(0, bytesRead))
      }
      if (hash.digest('hex') !== LOUPIST_ISSUER_SHA256) {
        throw new Error('Invalid issuer digest')
      }
    } finally {
      await file.close()
    }
  }
  const db = new Database(path, { foreignReadOnly: true, fileMustExist: true })
  try {
    db.exec('PRAGMA cache_size=-128; PRAGMA mmap_size=8388608; BEGIN')
    if (db.prepare('SELECT digest FROM source').get()?.digest !== manifest.digest) {
      throw new Error('Stale issuer index')
    }
    const query = db.prepare('SELECT entry FROM terms JOIN issuers USING(id) WHERE term=?')
    const recent = new Map<string, IssuerEntry>()
    const lookup: IssuerLookup = (term) => {
      const cached = recent.get(term)
      if (cached) {
        return cached
      }
      const hit = query.get(term)
      if (!hit) {
        return
      }
      const entry = readJson(issuerEntry, hit.entry)
      if (recent.size >= 256) {
        recent.delete(recent.keys().next().value!)
      }
      recent.set(term, entry)
      return entry
    }
    bindIssuerReader(lookup)
    return { db, lookup }
  } catch (error) {
    db.close()
    throw error
  }
}

let index: Awaited<ReturnType<typeof openIndex>> | undefined
let loading: Promise<void> | undefined
let retryAt = 0
export function issuerIndexVersion() {
  return index ? manifest.digest : 'legacy-v1'
}
export async function prepareIssuers() {
  if (!index && Date.now() >= retryAt) {
    loading ??= openIndex()
      .then(
        (reader) => {
          index = reader
        },
        (error: unknown) => {
          retryAt = Date.now() + 30_000
          console.warn(
            '[Loupist] Issuer catalog unavailable',
            error instanceof Error ? error.name : 'unknown'
          )
        }
      )
      .finally(() => {
        loading = undefined
      })
    await loading
  }
}
export function closeIssuers() {
  bindIssuerReader()
  index?.db.close()
  index = undefined
}
export async function issuerEntries(terms: string[]) {
  await prepareIssuers()
  if (index) {
    const matches = new Map<string, IssuerEntry>()
    for (const term of terms) {
      const entry = index.lookup(term)
      if (entry) {
        matches.set(term, entry)
      }
    }
    return matches
  }
  return undefined
}
export async function searchIssuerCatalog(query: string, limit = 20) {
  await prepareIssuers()
  return catalogMatches(query, limit)
}
