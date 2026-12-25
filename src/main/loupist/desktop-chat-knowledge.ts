import { sessionRules } from './session-rules'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import type {
  KnowledgeRequest,
  LensWorkspaceRequest
} from '../../shared/rpc-contract/loupist-params'
import { requireThat } from './contract'
import { enqueueArticle } from './knowledge/chat-extraction'
import { watchWorldContent } from './desktop-knowledge-events'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { RpcContext } from '../runtime/rpc/core'
import type { mainProcessState } from '../startup/main-process-state'
import {
  createChatKnowledgeStore,
  registerChatKnowledgeSettingsPort
} from './context/chat-knowledge-settings'
import {
  CHAT_KNOWLEDGE_DISABLED_ERROR,
  isKnowledgeLookup,
  linkedKnowledgeAction
} from './context/knowledge-access-policy'
import { chatKnowledgeControl, notify } from './desktop-controls'
import type { StorageClient } from './storage/client'
import {
  desktopReader,
  lensHost,
  workspaceAccess,
  workspaceRoomAccess,
  type Access
} from './workspace-access'

export type ChatKnowledgeRoom = {
  invalidateMaintenance?: () => void
  readerEpoch?: string
  current: () => boolean
  close: () => void
  dispatch: (
    req: KnowledgeRequest | LensWorkspaceRequest,
    a: Access,
    ctx?: RpcContext
  ) => Promise<unknown>
}

export function bindChatKnowledge<R extends ChatKnowledgeRoom>(deps: {
  state: typeof mainProcessState
  storage: StorageClient
  current: () => boolean
  signal: () => AbortSignal
  rooms: Map<string, R>
  trusted: (event: IpcMainInvokeEvent) => boolean
  createRoom: (access: Access) => R
}) {
  const { state, storage, current, signal, rooms, trusted, createRoom } = deps
  const store = createChatKnowledgeStore(storage, {
    defaults: async (workspace) => {
      const a = await workspaceRoomAccess(state, `id:${workspace}`, () => checkAccess())
      requireThat(a.workspace === workspace && a.current(), 'denied')
      return { scope: a.data.chatDefaults, current: a.current }
    },
    isSessionRetained: (sessionId) => {
      const host = getStructuredAgentSessionHost()
      return host ? host.deps.store.getConversation(sessionId) !== undefined : true
    }
  })
  const content = watchWorldContent()
  const active = new Map<AbortController, () => boolean>()

  const checkAccess = (event?: IpcMainInvokeEvent) =>
    !signal().aborted && current() && (!event || trusted(event))

  const unregisterPort = registerChatKnowledgeSettingsPort({
    isEnabled: (workspaceId, sessionId) =>
      store.isEnabled(workspaceId, sessionId, () => checkAccess()),
    ...sessionRules(state, store, signal, checkAccess),
    hasKnowledgeContent: async (workspaceId) => {
      try {
        const liveSignal = signal()
        const a = await workspaceRoomAccess(state, `id:${workspaceId}`, () => checkAccess())
        try {
          const { hasLensContent } = await import('./lens-wiki/service')
          if (a.current() && (await hasLensContent(lensHost(a, liveSignal, 'agent')))) {
            return true
          }
        } catch {
          // An unreadable wiki must not hide available World records.
        }
        return await content.hasWorldContent(a, liveSignal)
      } catch {
        return false
      }
    }
  })

  ipcMain.handle('loupist:chatKnowledge', async (event, input) => {
    const request = chatKnowledgeControl.parse(input)
    const a = await workspaceAccess(state, request.selector, () => checkAccess(event))
    let result
    if (request.action === 'get') {
      result = await store.getState(a.workspace, request.sessionId, a.current)
    } else if (request.action === 'setWorkspaceDefault') {
      result = await store.setWorkspaceDefault(
        a.workspace,
        request.enabled,
        request.sessionId,
        a.current
      )
    } else {
      const host = getStructuredAgentSessionHost()
      const rec = host?.deps.store.getConversation(request.sessionId)
      requireThat(!rec || rec.location.workspaceId === a.workspace, 'denied')
      result = await store.setSessionOverride(
        a.workspace,
        request.sessionId,
        request.enabled,
        a.current
      )
    }
    if (request.action !== 'get') {
      rooms.get(a.scope)?.invalidateMaintenance?.()
      for (const [stop, enabled] of active) {
        if (!enabled()) {
          stop.abort()
        }
      }
      notify({ workspace: a.workspace, domain: 'knowledge', chatKnowledge: true })
    }
    return result
  })

  async function dispatchRpc(
    req: KnowledgeRequest | LensWorkspaceRequest,
    ctx: RpcContext
  ): Promise<unknown> {
    const lifetime = signal()
    const attached = () => !lifetime.aborted && checkAccess()
    const caller = ctx.orchestrationCaller
    const linked = req.selector === 'id:@source'
    const action = linked ? linkedKnowledgeAction(req) : 'source-lookup'
    requireThat(action, 'denied')
    const from =
      caller && caller.kind !== 'peer' && caller.sessionId && (linked || isKnowledgeLookup(req))
        ? `id:${caller.workspaceId}`
        : req.selector
    const extract =
      caller?.kind !== 'peer' && !!caller?.sessionId && 'verb' in req && req.verb === 'extract'
    let accepted = false
    const admitted = () => extract && accepted
    const accessContext = extract ? { ...ctx, signal: undefined } : ctx
    const source = await workspaceAccess(
      state,
      from,
      extract ? () => attached() && (accepted || !ctx.signal?.aborted) : attached,
      accessContext,
      admitted
    )
    const { session } = source
    const coordinator = source.coordinator
    if (coordinator) {
      requireThat(
        await store.isEnabled(coordinator.workspace, coordinator.session, source.current),
        CHAT_KNOWLEDGE_DISABLED_ERROR
      )
    }
    if (
      !session &&
      (('recall' in req && req.recall) || ('lens' in req && req.lens.input?.recall === true))
    ) {
      requireThat(await store.isEnabled(source.workspace, undefined, source.current), 'disabled')
    }
    if (session) {
      requireThat(source.sessionAuthenticated(), 'denied')
      requireThat(
        await store.isEnabled(source.workspace, session, source.current),
        CHAT_KNOWLEDGE_DISABLED_ERROR
      )
    }
    const destination =
      from === req.selector
        ? source
        : await workspaceRoomAccess(state, req.selector, attached, accessContext, action, admitted)
    const peer = destination.coordinator
    if (peer && peer !== coordinator) {
      requireThat(
        await store.isEnabled(peer.workspace, peer.session, destination.current),
        CHAT_KNOWLEDGE_DISABLED_ERROR
      )
    }
    const cross = destination.scope !== source.scope
    if (cross) {
      requireThat(
        session &&
          !caller?.terminalHandle &&
          source.sessionAuthenticated() &&
          destination.installation === source.installation &&
          destination.directory === source.directory &&
          destination.profile.id === source.profile.id &&
          destination.profile.createdAt === source.profile.createdAt,
        'denied'
      )
      requireThat(
        await store.isEnabled(destination.workspace, undefined, destination.current),
        CHAT_KNOWLEDGE_DISABLED_ERROR
      )
    }
    const enabled = () =>
      (!peer || store.isEnabledCached(peer.workspace, peer.session) === true) &&
      (!coordinator ||
        store.isEnabledCached(coordinator.workspace, coordinator.session) === true) &&
      store.isEnabledCached(source.workspace, session) === true &&
      (!cross || store.isEnabledCached(destination.workspace) === true)
    const scope = destination.scope
    let target = rooms.get(scope)
    if (!target?.current()) {
      // A shared room must outlive the bot turn that opened it.
      const owner =
        cross && req.selector !== 'id:@source'
          ? destination
          : await workspaceRoomAccess(state, `id:${destination.workspace}`, attached)
      requireThat(owner.scope === scope && owner.current() && source.current(), 'denied')
      target = rooms.get(scope)
      if (!target?.current()) {
        target?.close()
        target = createRoom(owner)
        rooms.set(scope, target)
      }
    }
    const backtest = 'audience' in req && req.audience === 'project'
    if (!session && !backtest) {
      return target.dispatch(req, source, ctx)
    }
    if (backtest) {
      requireThat(
        !session && (await store.isEnabled(source.workspace, undefined, source.current)),
        CHAT_KNOWLEDGE_DISABLED_ERROR
      )
    }
    requireThat(enabled(), CHAT_KNOWLEDGE_DISABLED_ERROR)
    const live = () =>
      (backtest ? source.current() : source.sessionAuthenticated()) &&
      destination.current() &&
      enabled()
    requireThat(live(), 'denied')
    const access = {
      ...destination,
      session,
      current: live,
      sessionAuthenticated: () => !!session && live()
    }
    const stop = new AbortController()
    active.set(stop, enabled)
    if (extract && session) {
      const reader = desktopReader(
        access.direct && !cross ? { ...access, readerEpoch: target.readerEpoch } : access,
        AbortSignal.any([lifetime, stop.signal])
      )
      const result = await enqueueArticle(reader, req, session, () => active.delete(stop))
      accepted = true
      return result
    }
    try {
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, stop.signal]) : stop.signal
      const result = await target.dispatch(req, access, { ...ctx, signal })
      signal.throwIfAborted()
      requireThat(live(), 'denied')
      return result
    } finally {
      active.delete(stop)
    }
  }

  return {
    maintenanceEnabled: (workspace: string) => store.isEnabledCached(workspace) === true,
    dispatchRpc,
    async botKnowledge(source: string, home: string, current: () => boolean) {
      const enabled = () =>
        current() && store.isEnabledCached(source) === true && store.isEnabledCached(home) === true
      if (
        !(await store.isEnabled(source, undefined, current)) ||
        !(await store.isEnabled(home, undefined, current))
      ) {
        return () => false
      }
      return enabled
    },
    invalidateContent: content.invalidateContent,
    dispose: () => {
      content.dispose()
      unregisterPort()
      for (const stop of active.keys()) {
        stop.abort()
      }
      active.clear()
      store.invalidate()
      ipcMain.removeHandler('loupist:chatKnowledge')
    }
  }
}
