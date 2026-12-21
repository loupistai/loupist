import { pageId } from './lens-id'

export type LoupistObjectLink =
  | { kind: 'chart'; id?: string; revision?: string }
  | { kind: 'world'; id?: string; graph?: boolean }
  | { kind: 'mcp-review'; id: string }
  | { kind: 'knowledge' }
  | { kind: 'lens'; id?: string; pageId?: string }
  | { kind: 'portfolio' | 'watchlist' | 'automations' | 'programs' | 'mcp'; id?: string }

export const LOUPIST_CHAT_HREF_PREFIX = '#loupist:'
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const HASH = /^[0-9a-f]{64}$/
const IDENTIFIER = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/

// Only read-only destinations. The chat supplies the host and workspace, never the link.
export function parseLoupistObjectLink(url: string): LoupistObjectLink | null {
  if (!url.startsWith('loupist:') || url.length > 2048 || /[\s?#\\]/u.test(url)) {
    return null
  }
  const parts = url.slice('loupist:'.length).replace(/^\/\//, '').split('/')
  const [kind, encoded, revision] = parts
  if (kind === 'lens' && parts.length === 3) {
    const page = pageId.safeParse(`${encoded}/${revision}`)
    return page.success ? { kind, pageId: page.data } : null
  }
  if (parts.length > (kind === 'chart' ? 3 : 2) || parts.includes('')) {
    return null
  }
  let id: string | undefined
  try {
    id = encoded && decodeURIComponent(encoded)
  } catch {
    return null
  }
  switch (kind) {
    case 'chart':
      if (
        (revision && !UUID.test(revision)) ||
        (id &&
          (id !== id.trim() ||
            id.length > 120 ||
            id === '__empty__' ||
            !id.isWellFormed() ||
            /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(id)))
      ) {
        return null
      }
      return { kind, id, revision }
    case 'knowledge':
      return id ? null : { kind }
    case 'world':
      if (id === 'graph') {
        return { kind, graph: true }
      }
      return !id || HASH.test(id) ? { kind, id } : null
    case 'lens':
      return !id || HASH.test(id) ? { kind, id } : null
    case 'mcp-review':
      return id && UUID.test(id) ? { kind, id } : null
    case 'watchlist':
    case 'mcp':
    case 'programs':
      return !id || UUID.test(id) ? { kind, id } : null
    case 'automations':
    case 'portfolio':
      return !id || IDENTIFIER.test(id) ? { kind, id } : null
    default:
      return null
  }
}

export function chartLink(id: string, revision?: string): string | undefined {
  const encoded = encodeURIComponent(id.toWellFormed()).replace(/[()]/g, (c) =>
    c === '(' ? '%28' : '%29'
  )
  const url = `loupist:chart/${encoded}${revision ? `/${revision}` : ''}`
  return parseLoupistObjectLink(url) ? url : undefined
}
