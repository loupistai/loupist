import { expect, it } from 'vitest'
import { LifecycleCoordinator } from './lifecycle-coordinator'

it('filters unattended risks for manual consent and never reopens admission after commit', async () => {
  const c = new LifecycleCoordinator()
  let interrupts = 0
  c.register({
    inspect: () => [
      { severity: 'auto-only', code: 'terminal' },
      { severity: 'confirm-interrupt', code: 'agent', label: 'Agent', id: '1' }
    ],
    interrupt: () => {
      interrupts++
    }
  })
  expect(c.inspect('unattended-auto').map((item) => item.code)).toEqual(['terminal', 'agent'])
  expect(c.inspect('manual-update').map((item) => item.code)).toEqual(['agent'])
  const finish = c.register({ inspect: () => [{ severity: 'hard-safety', code: 'order-submit' }] })
  for (const intent of [
    'manual-update',
    'user-quit',
    'user-quit-completely',
    'bundle-replaced-recovery',
    'relaunch'
  ] as const) {
    expect(() => c.reserve(intent)).toThrow('order-submit')
  }
  finish()
  c.reserve('manual-update')
  c.release()
  expect(interrupts).toBe(0)
  c.reserve('manual-update')
  c.commit()
  c.release()
  await c.quiesce('manual-update')
  expect(interrupts).toBe(1)
  expect(() => c.reserve('relaunch')).toThrow('busy')
})

it('retires independent owners even if a sibling fails, joining each once', async () => {
  const c = new LifecycleCoordinator()
  let saved = 0
  c.register({
    quiesce: async () => {
      throw new Error('unavailable')
    }
  })
  c.register({
    quiesce: async () => {
      await Promise.resolve()
      saved++
    }
  })
  const first = c.quiesce('relaunch')
  expect(c.quiesce('user-quit')).toBe(first)
  await expect(first).rejects.toThrow(AggregateError)
  expect(saved).toBe(1)
})
