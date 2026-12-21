import { expect, it } from 'vitest'
import { admitWork, drainForRestart, draining } from './drain'

it('fences new writes while the last save and daemon exit commit, then reopens on failure', async () => {
  const save = Promise.withResolvers<void>()
  const order: string[] = []
  const writing = admitWork(async () => {
    await save.promise
    await admitWork(async () => order.push('saved'))
  })
  const restart = drainForRestart(async () => {
    await admitWork(async () => order.push('retired'))
    throw new Error('retirement failed')
  })
  expect(draining()).toBe(true)
  await expect(admitWork(async () => order.push('unexpected'))).rejects.toThrow('restart')
  save.resolve()
  await writing
  await expect(restart).rejects.toThrow('retirement failed')
  await admitWork(async () => order.push('recovered'))
  expect(order).toEqual(['saved', 'retired', 'recovered'])
})
