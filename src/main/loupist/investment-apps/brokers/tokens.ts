import { createHash } from 'node:crypto'
import type { Context } from '../types'
import { credentials, response } from './broker'

type TokenPolicy = { field: 'token' | 'access_token'; cooldownMs?: number }
type Token = { value: string; expires: number }
type Entry = { pending: Promise<Token>; expires?: number; expiryTimer?: NodeJS.Timeout }
type Send = (
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string }
) => Promise<Record<string, unknown>>
const issued = new Map<string, Entry>()
const nextIssue = new Map<string, number>()

function fingerprint(...values: string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

// KIS and Kiwoom return local expiration timestamps in Seoul time.
function expiresAt(data: Record<string, unknown>): number {
  const local = data.access_token_token_expired ?? data.expires_dt
  if (typeof local === 'string') {
    return Date.parse(
      local.replace(
        /^(\d{4})-?(\d{2})-?(\d{2}) ?(\d{2}):?(\d{2}):?(\d{2})$/,
        '$1-$2-$3T$4:$5:$6+09:00'
      )
    )
  }
  return Date.now() + Number(data.expires_in) * 1000
}

async function issue(
  ctx: Context,
  url: string,
  key: string,
  body: RequestInit,
  policy: TokenPolicy
): Promise<Token> {
  if (policy.cooldownMs) {
    const scope = fingerprint(url, key)
    const now = performance.now()
    for (const [id, until] of nextIssue) {
      if (until <= now) {
        nextIssue.delete(id)
      }
    }
    if (nextIssue.has(scope)) {
      throw new Error('EGW00133')
    }
    nextIssue.set(scope, now + policy.cooldownMs)
  }
  const data = response(await ctx.request(url, body))
  if (data.error_code === 'EGW00133' || data.msg_cd === 'EGW00133') {
    throw new Error('EGW00133')
  }
  const value = data[policy.field]
  const expires = Math.min(expiresAt(data), Date.now() + 86_400_000) - 60_000
  if (
    typeof value !== 'string' ||
    !/^[!-~]{1,4096}$/.test(value) ||
    !Number.isFinite(expires) ||
    expires <= Date.now()
  ) {
    throw new Error('Could not verify the access token.')
  }
  return { value, expires }
}

// Keep the timer independent of request closures containing credentials.
function forget(scope: string, entry: Entry): void {
  if (issued.get(scope) === entry) {
    clearTimeout(entry.expiryTimer)
    issued.delete(scope)
  }
}

function cache(scope: string, pending: Promise<Token>): Entry {
  const entry: Entry = { pending }
  issued.set(scope, entry)
  void pending.then(
    (token) => {
      entry.expires = token.expires
      entry.expiryTimer = setTimeout(forget, token.expires - Date.now(), scope, entry).unref()
    },
    () => forget(scope, entry)
  )
  return entry
}

function rejectedToken(data: Record<string, unknown>): boolean {
  return (
    data.msg_cd === 'EGW00123' ||
    data.error_code === 'EGW00123' ||
    [8005, 8031, 8103].includes(Number(data.return_code)) ||
    (typeof data.return_msg === 'string' && /\[(?:8005|8031|8103):/.test(data.return_msg))
  )
}

export async function authorize(
  ctx: Context,
  url: string,
  key: string,
  secret: string,
  body: RequestInit,
  policy: TokenPolicy = { field: 'access_token' }
): Promise<Send> {
  credentials(key, secret)
  const scope = fingerprint(url, key, secret)
  const current = issued.get(scope)
  const entry =
    current && (current.expires === undefined || current.expires > Date.now())
      ? current
      : cache(scope, issue(ctx, url, key, body, policy))
  const token = await entry.pending
  ctx.protect(token.value)
  return async (target, init) => {
    try {
      const data = response(
        await ctx.request(target, {
          ...init,
          headers: { ...init.headers, Authorization: `Bearer ${token.value}` }
        })
      )
      if (rejectedToken(data)) {
        throw new Error('Unauthorized')
      }
      return data
    } catch (error) {
      if (error instanceof Error && error.message === 'Unauthorized') {
        forget(scope, entry)
      }
      throw error
    }
  }
}
