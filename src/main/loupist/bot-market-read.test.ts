import { expect, it } from 'vitest'
import type { BotActingTurn } from '../bots/bot-request-asker'
import { ownerMarketAccess } from './bot-market-read'

it('limits changes in the selected workspace to direct private owner requests', () => {
  const owner: BotActingTurn = {
    rootItemId: 'message',
    request: null,
    askers: [],
    askedBy: [],
    typedByOwner: true,
    typedByPerson: true,
    actingOnRequestId: null,
    requestIds: [],
    wokenAt: null
  }
  const chart = { selector: 'id:research', objectId: 'chart' }
  const selection = { ...chart, command: { action: 'read-selection' as const } }
  expect(ownerMarketAccess(selection, owner, true)).toBe(true)
  expect(ownerMarketAccess(selection, owner, false)).toBe(false)
  expect(ownerMarketAccess(selection, { ...owner, typedByAnother: true }, true)).toBe(false)
  expect(ownerMarketAccess(selection, { ...owner, actingOnRequestId: 'delegate' }, true)).toBe(
    false
  )
  const run = { ...owner, automationRun: true as const, privateRunId: 'private' }
  const load = {
    ...chart,
    selector: 'id:@source',
    command: {
      action: 'load' as const,
      tf: '1m' as const,
      bars: [{ timestamp: 60000, open: 1, high: 1, low: 1, close: 1 }],
      source: 'fixture'
    }
  }
  expect(ownerMarketAccess(load, owner, true)).toBe(true)
  expect(ownerMarketAccess(load, run, true)).toBe(false)
  expect(ownerMarketAccess(load, { ...owner, typedByPerson: undefined }, true)).toBe(false)
  expect(ownerMarketAccess({ ...load, selector: 'id:elsewhere' }, owner, true)).toBe(false)
  const select = { action: 'source-set' as const, choice: '0123456789abcdef' }
  expect(ownerMarketAccess(select, owner, true)).toBe(true)
  const home = { ...owner, typedByOwner: undefined, askers: [{ kind: 'owner' as const }] }
  expect(ownerMarketAccess(select, home, true)).toBe(true)
  expect(ownerMarketAccess(select, { ...home, typedByPerson: undefined }, true)).toBe(false)
  expect(ownerMarketAccess(select, owner, false)).toBe(false)
  expect(ownerMarketAccess(select, run, true)).toBe(false)
  expect(ownerMarketAccess({ action: 'source-clear' }, run, false)).toBe(false)
  expect(ownerMarketAccess({ action: 'source-lookup', selector: 'id:@source' }, run, false)).toBe(
    true
  )
  expect(ownerMarketAccess(selection, { ...owner, automationRun: true }, true)).toBe(false)
  expect(ownerMarketAccess({ action: 'list', selector: chart.selector }, run, false)).toBe(true)
  expect(
    ownerMarketAccess({ ...chart, command: { action: 'list', recoverLegacy: true } }, run, false)
  ).toBe(false)
  expect(
    ownerMarketAccess({ ...chart, command: { action: 'rename', name: 'new' } }, owner, true)
  ).toBe(false)
  expect(
    ownerMarketAccess(
      { action: 'remove', selector: chart.selector, id: 'item', requestId: 'request' },
      owner,
      true
    )
  ).toBe(false)
})
