import { expect, it, vi } from 'vitest'

vi.mock('./loupist-updates', () => ({
  runLoupistUpdate: async () => {}
}))

import type { Translate } from '@/i18n/use-translate'
import { updateAction, updateHint } from './release-actions'

const t: Translate = (key, fallback, options) => {
  let text = fallback
  if (options) {
    for (const [k, v] of Object.entries(options)) {
      text = text.replace(`{{${k}}}`, String(v))
    }
  }
  return text || key
}

it('never relabels restart as Retry and routes sidebar ready+check failure to check retry (Blocker 6)', () => {
  const readyCheckFailed = {
    channel: 'mac' as const,
    status: 'ready' as const,
    currentVersion: '0.3.15',
    version: '0.3.16',
    canInstall: true,
    failure: 'check' as const
  }
  expect(updateAction(readyCheckFailed, t)).toMatchObject({
    command: 'check',
    label: 'Retry',
    restart: false
  })
  expect(updateAction(readyCheckFailed, t, { inSettings: true })).toMatchObject({
    command: 'restart',
    label: 'Restart & install',
    restart: true
  })
  expect(
    updateAction({ ...readyCheckFailed, failure: 'instance' }, t, { inSettings: true })
  ).toMatchObject({
    command: 'restart',
    label: 'Restart & install',
    restart: true
  })
})

it('keeps Store product ID discoverable across Store and unexpected failures', () => {
  for (const state of [
    {
      channel: 'store' as const,
      status: 'error' as const,
      currentVersion: '0.3.15',
      storeProductId: '9PNDL3CWJSB4',
      failure: 'unexpected' as const
    },
    {
      channel: 'store' as const,
      status: 'available' as const,
      currentVersion: '0.3.15',
      storeProductId: '9PNDL3CWJSB4',
      failure: 'store-check' as const
    },
    {
      channel: 'store' as const,
      status: 'available' as const,
      currentVersion: '0.3.15',
      storeProductId: '9PNDL3CWJSB4',
      failure: 'store-open' as const
    }
  ]) {
    expect(updateHint(state, t)).toContain('9PNDL3CWJSB4')
  }
})
