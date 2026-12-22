import type { InterruptItem, LifecycleFailure, SafetyCode } from '../../shared/loupist/updates'

export type LifecycleIntent =
  | 'unattended-auto'
  | 'manual-update'
  | 'user-quit'
  | 'user-quit-completely'
  | 'relaunch'
  | 'window-close'
  | 'renderer-reload'
  | 'bundle-replaced-recovery'
  | 'session-end'
export type LifecycleImpact =
  | { severity: 'hard-safety'; code: SafetyCode }
  | ({ severity: 'confirm-interrupt'; id: string } & InterruptItem)
  | {
      severity: 'auto-only'
      code: 'terminal' | 'warm-chat' | 'schedule' | 'background' | 'windows'
    }
export type LifecycleParticipant = {
  inspect?: (intent: LifecycleIntent) => LifecycleImpact[]
  prepare?: () => { stop(): Promise<void>; resume(): Promise<void> } | undefined
  interrupt?: () => void
  quiesce?: (intent: LifecycleIntent) => Promise<void>
}

export class LifecycleError extends Error {
  constructor(
    readonly code: LifecycleFailure,
    cause?: unknown
  ) {
    super(`Loupist restart failed (${code})`, { cause })
  }
}

export async function bounded<T>(
  operation: Promise<T>,
  ms: number,
  code: LifecycleFailure
): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new LifecycleError(code)), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

export class LifecycleCoordinator {
  private participants = new Set<LifecycleParticipant>()
  private exit?: LifecycleIntent
  private closing?: Promise<void>
  private committed = false
  register(participant: LifecycleParticipant) {
    this.participants.add(participant)
    return () => {
      this.participants.delete(participant)
    }
  }
  inspect(intent: LifecycleIntent): LifecycleImpact[] {
    if (this.committed || intent === 'session-end') {
      return []
    }
    return [...this.participants]
      .flatMap((p) => p.inspect?.(intent) ?? [])
      .filter((i) => intent === 'unattended-auto' || i.severity !== 'auto-only')
  }
  get intent() {
    return this.exit
  }
  get sealed() {
    return !!this.exit
  }
  get installing() {
    return this.exit === 'manual-update' && !this.committed
  }
  assertOpen() {
    if (this.sealed) {
      throw new LifecycleError('busy')
    }
  }
  assertSafe(intent: LifecycleIntent) {
    const impact = this.inspect(intent).find((i) => i.severity === 'hard-safety')
    if (impact) {
      throw new LifecycleError(impact.code)
    }
  }
  reserve(intent: LifecycleIntent) {
    this.assertOpen()
    this.assertSafe(intent)
    this.exit = intent
  }
  release() {
    if (!this.committed) {
      this.exit = undefined
    }
  }
  prepare() {
    return [...this.participants].flatMap((p) => p.prepare?.() ?? [])
  }
  commit() {
    if (this.committed) {
      return
    }
    this.committed = true
    for (const p of this.participants) {
      try {
        p.interrupt?.()
      } catch {
        console.warn('[Loupist] Failed to interrupt an active task during shutdown.')
      }
    }
  }
  quiesce(intent: LifecycleIntent): Promise<void> {
    if (this.closing) {
      return this.closing
    }
    this.exit = intent
    this.commit()
    const participants = [...this.participants]
    this.closing = bounded(
      Promise.allSettled(participants.map(async (p) => p.quiesce?.(intent))).then((results) => {
        const errors = results.filter((r) => r.status === 'rejected')
        if (errors.length) {
          throw new AggregateError(
            errors.map((e) => e.reason),
            'Lifecycle shutdown failed'
          )
        }
      }),
      intent === 'manual-update' ? 8000 : 12000,
      'saving'
    )
    return this.closing
  }
}
export const lifecycle = new LifecycleCoordinator()
