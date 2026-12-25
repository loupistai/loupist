import { createHash } from 'node:crypto'
import issuers from '../../../../crates/loupist-knowledge/data/global_issuers.v1.json'
import { marketMic } from '../asset-cache/entity-ref'
import type { EntityRef } from '../../../shared/loupist/lens-wiki'
import { lookupTerms } from './world-binding-adapter'
// Reconstruct only the public starter pack IDs used by ingest/resolve.rs, never private asset aliases.
function assetId(level: string, ...parts: string[]) {
  return createHash('sha256')
    .update(JSON.stringify(['aie.knowledge.v1', level, parts]))
    .digest('hex')
    .slice(0, 32)
}

export const catalog = new Map<string, Omit<EntityRef, 'key'>>()
for (const issuer of issuers) {
  const id = assetId('issuer', issuer.lei)
  const name = issuer.aliases[0].name
  const aliases = [...new Set(issuer.aliases.map((a) => a.name))]
  catalog.set(id, { name, aliases, identifiers: { lei: issuer.lei } })
  for (const listing of issuer.listings) {
    const { venue, ticker, currency, terms, symbol } = listing
    const security = assetId('security', id, terms)
    catalog.set(assetId('listing', security, venue, ticker, currency), {
      name: symbol,
      aliases,
      identifiers: { listing: { mic: marketMic(venue), ticker, currency, shareClass: terms } }
    })
  }
}

let catalogIds: Map<string, string[]> | undefined
export function legacyIds() {
  if (catalogIds) {
    return catalogIds
  }
  const catalogIdsByTerm = new Map<string, string[]>()
  for (const [id, ref] of catalog) {
    for (const term of new Set(lookupTerms({ key: id, ...ref }))) {
      const ids = catalogIdsByTerm.get(term) ?? []
      ids.push(id)
      catalogIdsByTerm.set(term, ids)
    }
  }

  catalogIds = catalogIdsByTerm
  return catalogIds
}
