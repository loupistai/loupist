import { expect, it } from 'vitest'
import type { BotActingTurn } from '../bots/bot-request-asker'
import { ownerMarketRead } from './bot-market-read'

it('limits cross-workspace market reads to owner turns and never allows recovery or edits', () => {
  const owner: BotActingTurn = {
    rootItemId: 'message',
    request: null,
    askers: [],
    askedBy: [],
    typedByOwner: true,
    actingOnRequestId: null,
    requestIds: [],
    wokenAt: null
  }
  const chart = { selector: 'id:research', objectId: 'chart' }
  const selection = { ...chart, command: { action: 'read-selection' as const } }
  expect(ownerMarketRead(selection, owner, true)).toBe(true)
  expect(ownerMarketRead(selection, owner, false)).toBe(false)
  expect(ownerMarketRead(selection, { ...owner, typedByAnother: true }, true)).toBe(false)
  expect(ownerMarketRead(selection, { ...owner, actingOnRequestId: 'delegate' }, true)).toBe(false)
  const run = { ...owner, automationRun: true as const, privateRunId: 'private' }
  expect(ownerMarketRead(selection, { ...owner, automationRun: true }, true)).toBe(false)
  expect(ownerMarketRead({ action: 'list', selector: chart.selector }, run, false)).toBe(true)
  expect(
    ownerMarketRead({ ...chart, command: { action: 'list', recoverLegacy: true } }, run, false)
  ).toBe(false)
  expect(
    ownerMarketRead({ ...chart, command: { action: 'rename', name: 'new' } }, owner, true)
  ).toBe(false)
  expect(
    ownerMarketRead(
      { action: 'remove', selector: chart.selector, id: 'item', requestId: 'request' },
      owner,
      true
    )
  ).toBe(false)
})
