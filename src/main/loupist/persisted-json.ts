import type { ZodType } from 'zod'
import { LoupistDomainError } from '../../shared/loupist/domain-error'

const utf8 = new TextDecoder('utf-8', { fatal: true })

export function readJson<T>(schema: ZodType<T>, body: unknown, reason = 'corrupt'): T {
  try {
    if (typeof body === 'string' || body instanceof Uint8Array) {
      const value: unknown = JSON.parse(typeof body === 'string' ? body : utf8.decode(body))
      return schema.parse(value)
    }
  } catch {
    // Never expose persisted data in decoder errors.
  }
  throw new LoupistDomainError(reason)
}
