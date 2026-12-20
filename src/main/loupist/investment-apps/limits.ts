import { createHash } from 'node:crypto'
import { BoundedMap } from '../../../shared/collections/bounded-map'
import { parseRetryAfterHeaderMs } from '../../../shared/network/retry-after-header'
import type { Connection } from './index'

type Code = 'RATE_LIMIT' | 'DAILY_QUOTA'
type Cooldown = { code: Code; until: number }

export class RateLimit extends Error {
  constructor(
    readonly code: Code,
    readonly retryAfterSeconds: number
  ) {
    super(code)
  }
}

const cooldowns = new BoundedMap<string, Cooldown>({ maxEntries: 4096 })
const secAdmissions: number[] = []
const DAY_MS = 86_400_000
const KOREA_OFFSET_MS = 9 * 3_600_000

// SEC's ten requests per second apply across bots, accounts and contact addresses.
function admitSec(): void {
  const now = performance.now()
  while (secAdmissions.length && secAdmissions[0]! <= now - 1_000) {
    secAdmissions.shift()
  }
  if (secAdmissions.length >= 10) {
    throw new RateLimit('RATE_LIMIT', 1)
  }
  secAdmissions.push(now)
}

function retryAfter(header: string | null, now: number): number {
  if (header === '0' || (header?.includes(',') && Date.parse(header) <= now)) {
    return 0
  }
  return parseRetryAfterHeaderMs(header, Number.MAX_SAFE_INTEGER - now, now) ?? 60_000
}

export function limits(c: Connection, fields: Record<string, string>, token?: string) {
  const sec = c.app.id === 'sec'
  const key = sec
    ? 'sec'
    : createHash('sha256')
        .update(
          JSON.stringify([
            c.app.id,
            c.environment,
            token,
            Object.keys(fields)
              .sort()
              .map((name) => [name, fields[name]])
          ])
        )
        .digest('hex')

  const deny = (now: number, next: Cooldown): never => {
    // Out-of-order responses must not shorten a longer cooldown.
    const previous = cooldowns.get(key)
    const current = previous && previous.until > next.until ? previous : next
    cooldowns.set(key, current)
    throw new RateLimit(current.code, Math.ceil((current.until - now) / 1000))
  }

  return {
    before(): void {
      const current = cooldowns.get(key)
      if (current) {
        const remaining = current.until - Date.now()
        if (remaining > 0) {
          throw new RateLimit(current.code, Math.ceil(remaining / 1000))
        }
        cooldowns.delete(key)
      }
      if (sec) {
        admitSec()
      }
    },
    response(response: Response): void {
      if (response.status === 429) {
        void response.body?.cancel().catch(() => {})
        const now = Date.now()
        deny(now, {
          code: 'RATE_LIMIT',
          until: now + retryAfter(response.headers.get('retry-after'), now)
        })
      }
    },
    quota(): never {
      const now = Date.now()
      return deny(now, {
        code: 'DAILY_QUOTA',
        until: now + DAY_MS - ((now + KOREA_OFFSET_MS) % DAY_MS)
      })
    }
  }
}
