import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import { botOfHomeWorkspace } from '../../shared/bots/bot-homes'
import { privateBot } from '../../shared/loupist/private-bot'
import { savedSourceBinding } from './bot-source'
import { privateSourceCurrent } from './bot-market-read'
import { workspaceSessionCheck } from '../runtime/rpc/callers/local-owner-session'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import { isOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import type { mainProcessState } from '../startup/main-process-state'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { boundRoomAccess, lensHost, workspaceRoomAccess } from './workspace-access'
import type {
  ChatKnowledgeSettingsPort,
  createChatKnowledgeStore
} from './context/chat-knowledge-settings'

export function sessionRules(
  state: typeof mainProcessState,
  store: ReturnType<typeof createChatKnowledgeStore>,
  signal: () => AbortSignal,
  checkAccess: () => boolean
): Pick<ChatKnowledgeSettingsPort, 'readRules' | 'linkedRules' | 'terminalWorkspace'> {
  return {
    terminalWorkspace: async (workspaceId) => {
      const runtime = state.core.runtime
      const liveSignal = signal()
      if (!runtime || !checkAccess()) {
        return null
      }
      const live = () => state.core.runtime === runtime && !liveSignal.aborted && checkAccess()
      const home = () => botOfHomeWorkspace(runtime.requireStore().getBots?.() ?? [], workspaceId)
      const bot = home()
      if (bot) {
        return {
          bot: true,
          current: () => {
            const now = live() && home()
            const folder = state.store?.getFolderWorkspace(bot.folderWorkspaceId)
            return (
              !!now &&
              now.id === bot.id &&
              !now.sharedFrom &&
              privateBot(now) &&
              !!folder &&
              !folder.isArchived &&
              !folder.connectionId &&
              (folder.executionHostId ?? LOCAL_EXECUTION_HOST_ID) === LOCAL_EXECUTION_HOST_ID
            )
          }
        }
      }
      const a = await workspaceRoomAccess(state, `id:${workspaceId}`, live)
      const current = () => a.workspace === workspaceId && a.current() && !home()
      return {
        bot: false,
        current,
        readRules: async () => {
          const allowed = () => current() && store.isEnabledCached(workspaceId) === true
          const { readLensRules } = await import('./lens-wiki/service')
          return allowed() ? readLensRules(lensHost(a, liveSignal, 'agent', allowed)) : undefined
        }
      }
    },
    linkedRules: async (bot, session, runId) => {
      const runtime = state.core.runtime
      const liveSignal = signal()
      const source = bot.investmentSource
      if (!source || !runtime || !isOrcaSessionId(session)) {
        return
      }
      const home = folderWorkspaceKey(bot.folderWorkspaceId)
      const authorized = await workspaceSessionCheck(runtime, home, session, savedSourceBinding)
      const binding = runId && !bot.projectId ? await savedSourceBinding(runtime, bot) : undefined
      const live = () => {
        const row = getStructuredAgentSessionHost()?.deps.store.getConversation(session)
        return (
          checkAccess() &&
          !liveSignal.aborted &&
          state.core.runtime === runtime &&
          row?.location.workspaceId === home &&
          row.location.executionHostId === LOCAL_EXECUTION_HOST_ID &&
          authorized() &&
          privateSourceCurrent(runtime, bot, session, runId, binding)
        )
      }
      if (!live() || !(await store.isEnabled(home, session, live))) {
        return
      }
      const a = await boundRoomAccess(state, 'id:@source', live, {
        source,
        projectId: bot.projectId,
        current: live
      })
      if (!(await store.isEnabled(a.workspace, undefined, a.current))) {
        return
      }
      const allowed = () =>
        a.current() &&
        store.isEnabledCached(home, session) === true &&
        store.isEnabledCached(a.workspace) === true
      const { readLensRules } = await import('./lens-wiki/service')
      const rules = await readLensRules(lensHost(a, liveSignal, 'agent', allowed))
      return allowed() ? { rules } : undefined
    },
    readRules: async (workspaceId, sessionId) => {
      const liveSignal = signal()
      const a = await workspaceRoomAccess(state, `id:${workspaceId}`, () => checkAccess())
      const { readLensRules } = await import('./lens-wiki/service')
      const runtime = state.core.runtime
      if (!runtime || !isOrcaSessionId(sessionId)) {
        return
      }
      const authorized = await workspaceSessionCheck(
        runtime,
        workspaceId,
        sessionId,
        savedSourceBinding
      )
      const { coordinator } = authorized
      if (
        coordinator &&
        !(await store.isEnabled(coordinator.workspace, coordinator.session, authorized))
      ) {
        return
      }
      const allowed = () => {
        const row = getStructuredAgentSessionHost()?.deps.store.getConversation(sessionId)
        return Boolean(
          state.core.runtime === runtime &&
          a.current() &&
          !liveSignal.aborted &&
          row?.location.workspaceId === workspaceId &&
          row.location.executionHostId === LOCAL_EXECUTION_HOST_ID &&
          authorized() &&
          (!coordinator || store.isEnabledCached(coordinator.workspace, coordinator.session)) &&
          store.isEnabledCached(workspaceId, sessionId)
        )
      }
      if (!allowed()) {
        return
      }
      const rules = await readLensRules(lensHost(a, liveSignal, 'agent', allowed))
      return allowed() ? rules : undefined
    }
  }
}
