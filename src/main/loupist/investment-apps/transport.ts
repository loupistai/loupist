import { INVESTMENT_APPS } from '../../../shared/loupist/investment-apps'
import { readFetchResponseJsonWithinLimit } from '../../../shared/network/fetch-response-body'
import { getMainHttpClient } from '../../network/http-client'
import { limits, RateLimit } from './limits'
import type { Connection } from './index'
import { VerificationError, type Context } from './types'

const accountFields = new Map(
  INVESTMENT_APPS.flatMap(({ fields }) =>
    fields.map((field) => [field.key, field.account] as const)
  )
)

function validDate(raw: string) {
  const iso = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}`
  const date = new Date(iso)
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso)
}

export function protection(values: Record<string, string>, token?: string) {
  const secrets = new Set<string>()
  const prefixes = new Set<string>()
  const protect = (value: string) => {
    if (!value) {
      return
    }
    secrets.add(value)
    secrets.add(encodeURIComponent(value))
    secrets.add(new URLSearchParams({ v: value }).toString().slice(2))
  }
  let hasSequence = false
  for (const [key, value] of Object.entries(values)) {
    const account = accountFields.get(key)
    if (account === 'sequence' && value) {
      hasSequence = true
    }
    if (account !== 'sequence' || value.length >= 6) {
      protect(value)
    }
    if (account === 'ten-digits' || account === 'default-suffix') {
      prefixes.add(value.slice(0, 8))
      protect(`${value.slice(0, 8)}-${value.slice(8)}`)
    }
  }
  if (token) {
    protect(token)
  }
  return {
    protect,
    scrub: (raw: unknown) => {
      const needles = [...secrets, ...prefixes].sort((a, b) => b.length - a.length)
      const redact = (s: string) =>
        needles.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), s)
      const scrub = (v: unknown, key = ''): unknown => {
        if (typeof v === 'number' || typeof v === 'string') {
          const raw = String(v)
          const date =
            /^(?:date|tradeDate|businessDate|stck_bsop_date|bsop_date|ord_dt|dt)$/i.test(key) &&
            /^\d{8}$/.test(raw) &&
            validDate(raw)
          const amount =
            /^(?:price|amount|balance|quantity|marketValue|totalAmount|stck_clpr|evlu_amt|dnca_tot_amt)$/i.test(
              key
            ) && /^-?\d+(?:\.\d+)?$/.test(raw)
          if ((date || amount) && ![...secrets].some((secret) => raw.includes(secret))) {
            return v
          }
        }
        if (typeof v === 'string') {
          return redact(v)
        }
        if (typeof v === 'number' && redact(String(v)) !== String(v)) {
          return '[redacted]'
        }
        if (Array.isArray(v)) {
          return v.map((x) => scrub(x))
        }
        if (v && typeof v === 'object') {
          return Object.fromEntries(
            Object.entries(v).map(([k, x]) => [
              redact(k),
              hasSequence && /^account$/i.test(k) && x && typeof x === 'object' && !Array.isArray(x)
                ? scrub(
                    Object.fromEntries(
                      Object.entries(x).filter(([field]) =>
                        /^(?:currency|cash|balance|holdings|positions|marketValue|totalAmount|availableAmount|buyingPower|totalAssetAmount|profitLoss|quantity)$/i.test(
                          field
                        )
                      )
                    )
                  )
                : hasSequence &&
                    /^(?:x-tossinvest-account|(?:account|acct)(?:[_-]?(?:seq|number|no|id))?)$/i.test(
                      k
                    )
                  ? '[redacted]'
                  : scrub(x, k)
            ])
          )
        }
        return v
      }
      return scrub(raw)
    }
  }
}

export function context(
  c: Connection,
  fields: Record<string, string>,
  protect: (value: string) => void,
  signal: AbortSignal
): Context {
  const gate = limits(c, fields)
  return {
    id: c.app.id,
    environment: c.environment,
    fields,
    protect,
    request: async (url, init) => {
      if (new URL(url).protocol !== 'https:') {
        throw new Error('HTTPS required.')
      }
      const timeout = AbortSignal.timeout(25_000)
      const response = await getMainHttpClient()
        .fetch(url, {
          ...init,
          beforeSend: gate.before,
          credentials: 'omit',
          redirect: 'error',
          signal: AbortSignal.any([signal, timeout])
        })
        .catch((error: unknown) => {
          if (error instanceof RateLimit) {
            throw error
          }
          throw new VerificationError('NETWORK')
        })
      gate.response(response)
      if (response.status === 401) {
        await response.body?.cancel()
        throw new Error('Unauthorized')
      }
      const result = await readFetchResponseJsonWithinLimit<unknown>(
        response,
        32 * 1024 * 1024
      ).catch(() => {
        if (timeout.aborted) {
          throw new VerificationError('NETWORK')
        }
        if (response.ok) {
          throw new VerificationError('SERVICE')
        }
        return null
      })
      if (result && typeof result === 'object') {
        const { dailyQuota, authError } = c.app
        if (dailyQuota && 'status' in result && result.status === dailyQuota.status) {
          gate.quota()
        }
        const code =
          'error_code' in result ? result.error_code : 'msg_cd' in result ? result.msg_cd : null
        if (
          authError &&
          code === authError.code &&
          'error_message' in result &&
          typeof result.error_message === 'string' &&
          authError.message.test(result.error_message)
        ) {
          throw new VerificationError('AUTH')
        }
        if (code === 'EGW00133') {
          throw new Error('EGW00133')
        }
        if (code === 'EGW00123') {
          throw new Error('Unauthorized')
        }
      }
      if (response.status === 403) {
        throw new VerificationError('ACCESS')
      }
      if (response.status >= 500) {
        throw new VerificationError('SERVICE')
      }
      if (!response.ok) {
        throw new Error('Request failed.')
      }
      return result
    }
  }
}
