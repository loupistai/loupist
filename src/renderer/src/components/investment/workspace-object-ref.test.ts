import { expect, it } from 'vitest'
import { isWorldTab, objectEntityId, parseInvestmentEntityId } from './workspace-object-ref'

it('restores the old World graph as the scoped singleton without collapsing comparisons', () => {
  const scope = {
    host: 'local',
    kind: 'project',
    owner: 'p',
    workspace: 'folder:f',
    viewer: 'v'
  } as const
  const legacy = '["investment-v2","local","project","p",null,"world","world","","graph",""]'
  const restored = parseInvestmentEntityId(legacy)!
  expect(restored.ref).toEqual({ kind: 'world', objectId: 'world' })
  expect(objectEntityId(scope, restored.ref)).toBe(
    '["investment","local","project","p",null,"world"]'
  )
  expect(isWorldTab(scope, legacy)).toBe(true)
  expect(isWorldTab({ ...scope, owner: 'other' }, legacy)).toBe(false)
  expect(isWorldTab(scope, legacy.replace('"graph"', '"comparison"'))).toBe(false)
  expect(parseInvestmentEntityId(legacy.replace('"world"', '"chart"'))?.ref.viewId).toBe('graph')
})
