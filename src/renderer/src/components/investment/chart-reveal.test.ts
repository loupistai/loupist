import { afterEach, expect, it, vi } from 'vitest'
import type * as BotCatalog from '@/lib/bot-catalog'
import { useAppStore } from '@/store'
import { makeFolderWorkspace } from '@/store/folder-workspaces/folder-workspace.test-fixture'
import { makeBot } from '../automations/automations-page-fixtures'
import { placeChart } from './chart-reveal'
import { parseInvestmentEntityId } from './workspace-object-ref'
import type { ChartNotice } from '../../../../shared/chart'

vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({
  callRuntimeRpc: async () => ({}),
  callRuntimeRpcResponse: async () => ({ ok: true, result: {} })
}))
vi.mock('@/lib/bot-catalog', async (original) => ({
  ...(await original<typeof BotCatalog>()),
  readBotsEnabled: () => true,
  readBots: () => [bot]
}))

const source = { workspace: 'folder:project', selectedAt: 100, fingerprint: 'a'.repeat(64) }
const bot = makeBot({ folderWorkspaceId: 'bot', chatSessionId: 'chat', investmentSource: source })
const notice: ChartNotice = {
  objectRef: { kind: 'chart', id: 'AAA' },
  workspace: source.workspace,
  cursor: 1,
  scopeKey: 'directory',
  reveal: {
    sessionId: 'chat',
    linked: { botId: bot.id, selectedAt: 100, fingerprint: source.fingerprint }
  }
}

afterEach(() => useAppStore.setState(useAppStore.getInitialState(), true))

it('places a saved project chart beside the bot and rechecks workspace ownership after validation', async () => {
  useAppStore.setState({
    activeOrcaProfileId: 'p1',
    activeView: 'terminal',
    fetchFolderWorkspaces: async () => {},
    folderWorkspaces: ['project', 'other', 'bot'].map((id) =>
      makeFolderWorkspace({ id, folderPath: `/tmp/${id}`, executionHostId: 'local' })
    )
  })
  const state = useAppStore.getState()
  for (const id of ['project', 'other', 'bot']) {
    state.setActiveFolderWorkspace(id)
    state.createUnifiedTab(`folder:${id}`, 'agent-session', {
      entityId: id === 'bot' ? 'chat' : id,
      agentSessionAgent: 'codex',
      executionHostId: 'local'
    })
  }
  const check = async (change?: string) => {
    const result = placeChart(
      { chart: async () => ({ objects: [], scopeKey: 'directory' }) },
      notice,
      () => false
    )
    if (change) {
      state.setActiveFolderWorkspace(change)
    }
    return result
  }
  const charts = (id: string) =>
    useAppStore
      .getState()
      .unifiedTabsByWorktree[`folder:${id}`]?.filter((t) => t.contentType === 'investment')
      .map((t) => parseInvestmentEntityId(t.entityId))
  expect(await check()).toMatchObject({ status: 'opened', focused: false })
  expect(charts('bot')).toMatchObject([
    { ref: { objectId: 'AAA', viewId: `source:${source.fingerprint}:100` } }
  ])
  expect(await check('project')).toMatchObject({ status: 'opened', focused: false })
  expect(charts('project')).toMatchObject([{ ref: { objectId: 'AAA' } }])
  state.setActiveFolderWorkspace('bot')
  expect(await check('other')).toEqual({ status: 'rejected', reason: 'scope-mismatch' })
  expect(charts('other')).toEqual([])
})
