import { expect, it } from 'vitest'
import { createProgramMode } from './program-mode'
import { admitWork, drainForRestart, restartBlocked } from './updates/drain'

it('serializes desktop reattachment and discards queued transitions for a retired owner', async () => {
  const mode = createProgramMode()
  await mode.setBackground(true)
  const journal: string[] = []
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const unregister = mode.register({
    hasBackground: () => true,
    start: async () => {
      journal.push(mode.isBackground() ? 'login' : 'desktop')
    },
    enterForeground: async () => {
      journal.push('resume')
      entered.resolve()
      await gate.promise
      journal.push('restored')
    },
    enterBackground: async () => {
      journal.push('pause')
    }
  })
  try {
    await Promise.all([mode.start(), mode.start()])
    expect(restartBlocked()).toBe(true)
    expect(restartBlocked('update')).toBe(false)
    const open = mode.setBackground(false)
    await entered.promise
    await expect(drainForRestart()).rejects.toThrow('work is running')
    const close = mode.setBackground(true)
    unregister()
    gate.resolve()
    await Promise.all([open, close])
    expect(journal).toEqual(['login', 'resume', 'restored'])
    expect(mode.isBackground()).toBe(true)
    const release = await drainForRestart()
    release()
  } finally {
    gate.resolve()
    unregister()
  }
})

it('retires a detached profile only after startup, scheduled work and in-flight writes settle', async () => {
  const mode = createProgramMode()
  let scheduled = true
  const unregister = mode.registerAutomations(
    () => scheduled,
    () => false
  )
  try {
    await mode.setBackground(true)
    expect(mode.canRetire()).toBe(false)
    const start = mode.start()
    expect(mode.canRetire()).toBe(false)
    await start
    expect(mode.canRetire()).toBe(false)
    expect(restartBlocked()).toBe(true)
    expect(restartBlocked('update')).toBe(false)
    const pending = Promise.withResolvers<void>()
    const saving = admitWork(() => pending.promise)
    scheduled = false
    expect(mode.canRetire()).toBe(false)
    pending.resolve()
    await saving
    expect(mode.canRetire()).toBe(true)
    await mode.setBackground(false)
    expect(mode.canRetire()).toBe(false)
  } finally {
    unregister()
  }
})
