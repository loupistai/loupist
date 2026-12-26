import { expect, it } from 'vitest'
import { closeStorage } from './close-storage'

it('drains every storage dependency in order and retains synchronous and asynchronous failures', async () => {
  const closed: string[] = []
  const queueError = new Error('queue close')
  const profileError = new Error('profile close')
  const closing = closeStorage({
    knowledge: {
      close() {
        closed.push('knowledge')
      }
    },
    signals: {
      close() {
        closed.push('signals')
        throw queueError
      }
    },
    assets: {
      close() {
        closed.push('assets')
      }
    },
    closeLens() {
      closed.push('lens')
    },
    async closeProfile() {
      closed.push('profile')
      throw profileError
    }
  })
  await expect(closing).rejects.toMatchObject({ errors: [queueError, profileError] })
  expect(closed).toEqual(['knowledge', 'signals', 'assets', 'lens', 'profile'])
})
