import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

const privateHost =
  /(?:^|\.)(?:localhost|localdomain|local|internal|intranet|lan|home|corp|arpa|onion|nip\.io|sslip\.io|localtest\.me)$/
const credential =
  /(?:token|password|passwd|secret|signature|credential|authorization|session|cookie|apikey|accesskey|privatekey|authkey|keypairid|bearer|hmac|^xamz|^xgoog|^(?:auth|sig|sign|signed|key|jwt|policy|oauth|sas|expires)$)/

function explorerPermalink(value: string) {
  return (
    /^https:\/\/(?:etherscan\.io|basescan\.org|arbiscan\.io|polygonscan\.com|bscscan\.com)\/(?:tx|block)\/0x[\da-fA-F]{64}$/.test(
      value
    ) ||
    /^https:\/\/(?:mempool\.space|blockstream\.info)\/(?:tx|block)\/[\da-fA-F]{64}$/.test(value)
  )
}

// Check the literal destination without a network lookup. URL canonicalizes unusual IP spellings.
function allowedSource(value: string, world: boolean): boolean {
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    !value.isWellFormed() ||
    !/^https?:\/\/[^/\\?#@\s]+(?:[/?#]|$)/i.test(value) ||
    /[\s\\\p{Cc}\p{Cf}]/u.test(value)
  ) {
    return false
  }
  try {
    const url = new URL(value)
    const host = url.hostname.replace(/\.$/, '')
    if (
      url.username ||
      url.password ||
      !host.includes('.') ||
      privateHost.test(host) ||
      /^\d+(?:\.\d+){3}$/.test(host) ||
      host.split('.').some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
    ) {
      return false
    }
    const decoded = decodeURIComponent(value).normalize('NFKC')
    if (
      (world && /[a-f0-9]{64}/i.test(decoded) && !explorerPermalink(value)) ||
      /[\\\p{Cc}\p{Cf}]|%[\da-f]{2}|(?:file|loupist):|(?:[/?#=&])(?:[a-z]:\/|~\/)|[?#=&]\s*\/(?:Users|home|private|tmp|var|etc|Volumes)\/|\/(?:token|auth|sig|signature|api[_-]?key)\//iu.test(
        decoded
      )
    ) {
      return false
    }
    for (const entry of decoded.split(/[?#&;/]/)) {
      if (!/[=:]/.test(entry)) {
        continue
      }
      const name = entry
        .split(/[=:]/, 1)[0]
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '')
      if (credential.test(name)) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

export const isPublicSourceUrl = (value: string) => allowedSource(value, false)

export function canonicalSourceUrl(value: string): string {
  const trimmed = value.trim()
  try {
    const url = new URL(trimmed)
    url.protocol = url.protocol.toLowerCase()
    url.hostname = url.hostname
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/\.$/, '')
    if (
      (url.protocol === 'http:' && url.port === '80') ||
      (url.protocol === 'https:' && url.port === '443')
    ) {
      url.port = ''
    }
    url.hash = ''
    if (url.pathname.length > 1) {
      url.pathname = url.pathname.replace(/\/+$/, '') || '/'
    }
    const trackingParam = /^(?:utm_[a-z0-9_]+|fbclid|gclid|msclkid|mc_cid|mc_eid|igshid)$/i
    const entries = [...url.searchParams.entries()]
      .filter(([k]) => !trackingParam.test(k))
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    url.search = ''
    for (const [k, v] of entries) {
      url.searchParams.append(k, v)
    }
    return url.toString()
  } catch {
    return trimmed
  }
}

const sourceSchema = (world: boolean) =>
  lazyZodSchema(() =>
    z
      .string()
      .refine(
        (value) => allowedSource(value, world),
        'Use a public HTTP or HTTPS source URL without credentials or signatures.'
      )
  )
export const publicSourceUrl = sourceSchema(false)
// World bundles also reserve 64-digit hex identifiers for local records.
export const worldSourceUrl = sourceSchema(true)
