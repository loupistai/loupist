import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import type {
  KnowledgeRequest,
  LensWorkspaceRequest
} from '../../shared/rpc-contract/loupist-params'
import { isRecordedStructuredWorkerSession } from '../runtime/orchestration/terminal-authority/structured-sessions/structured-worker-authority'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import { isOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import { requireThat } from './contract'
import { enqueueArticle } from './knowledge/chat-extraction'
import { workspaceKnowledgeClient } from './desktop-knowledge-graph'
import { authorized, onKnowledgeCommit } from './world/publisher'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { RpcContext } from '../runtime/rpc/core'
import type { mainProcessState } from '../startup/main-process-state'
import {
  createChatKnowledgeStore,
  registerChatKnowledgeSettingsPort
} from './context/chat-knowledge-settings'
import { CHAT_KNOWLEDGE_DISABLED_ERROR, isKnowledgeLookup } from './context/knowledge-access-policy'
import { clearLensInstruction } from './context/lens-instruction'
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
    isSessionRetained: (sessionId) => {
      const host = getStructuredAgentSessionHost()
      return host ? host.deps.store.getConversation(sessionId) !== undefined : true
    }
  })
  const worldContentCache = new Map<string, { owner: string; scope: string; value?: boolean }>()
  const active = new Map<AbortController, () => boolean>()

  const invalidateContent = (workspace?: string) => {
    if (workspace) {
      worldContentCache.delete(workspace)
    } else {
      worldContentCache.clear()
    }
  }

  const checkAccess = (event?: IpcMainInvokeEvent) =>
    !signal().aborted && current() && (!event || trusted(event))

  async function hasWorldContent(a: Access, liveSignal: AbortSignal): Promise<boolean> {
    const cached = worldContentCache.get(a.workspace)
    if (cached?.scope === a.scope && cached.value !== undefined) {
      return cached.value
    }
    if (!workspaceKnowledgeClient()) {
      return false
    }
    const entry = { owner: JSON.stringify(['project', a.projectId]), scope: a.scope }
    worldContentCache.set(a.workspace, entry)
    const has = await desktopReader(a, liveSignal)('world', async (context) => {
      const { revisions } = await authorized(
        context,
        { scope: context.scope, purpose: 'editor', passive: true },
        context.signal
      )
      return revisions.some((row) => row.available && row.current)
    })
    if (worldContentCache.get(a.workspace) === entry) {
      worldContentCache.set(a.workspace, { ...entry, value: has })
    }
    return has
  }

  const unregisterPort = registerChatKnowledgeSettingsPort({
    isEnabled: (workspaceId, sessionId) =>
      store.isEnabled(workspaceId, sessionId, () => checkAccess()),
    readRules: async (workspaceId, sessionId) => {
      const liveSignal = signal()
      const a = await workspaceRoomAccess(state, `id:${workspaceId}`, () => checkAccess())
      const { readLensRules } = await import('./lens-wiki/service')
      const allowed = () => {
        const runtime = state.core.runtime
        const db = runtime?.getOrchestrationDb()
        const row = getStructuredAgentSessionHost()?.deps.store.getConversation(sessionId)
        return Boolean(
          runtime &&
          db &&
          a.current() &&
          !liveSignal.aborted &&
          isOrcaSessionId(sessionId) &&
          row?.location.workspaceId === workspaceId &&
          row.location.executionHostId === LOCAL_EXECUTION_HOST_ID &&
          runtime.chatTabPersonOf(sessionId) === 'owner' &&
          !runtime.teammateChatTabSessionIds().has(sessionId) &&
          !isRecordedStructuredWorkerSession(sessionId, db) &&
          store.isEnabledCached(workspaceId, sessionId)
        )
      }
      if (!allowed()) {
        return
      }
      const rules = await readLensRules(lensHost(a, liveSignal, 'agent', allowed))
      return allowed() ? rules : undefined
    },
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
        return await hasWorldContent(a, liveSignal)
      } catch {
        return false
      }
    }
  })

  const uncommit = onKnowledgeCommit(({ owner }) => {
    for (const [workspace, cached] of worldContentCache) {
      if (cached.owner === owner) {
        invalidateContent(workspace)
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
      clearLensInstruction(request.action === 'setSessionOverride' ? request.sessionId : undefined)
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
    const from =
      caller && caller.kind !== 'peer' && caller.sessionId && isKnowledgeLookup(req)
        ? `id:${caller.workspaceId}`
        : req.selector
    const extract =
      caller?.kind !== 'peer' && !!caller?.sessionId && 'verb' in req && req.verb === 'extract'
    let accepted = false
    const source = await workspaceAccess(
      state,
      from,
      extract ? () => attached() && (accepted || !ctx.signal?.aborted) : attached,
      extract ? { ...ctx, signal: undefined } : ctx
    )
    const { session } = source
    if (session) {
      requireThat(source.sessionAuthenticated(), 'denied')
      requireThat(
        await store.isEnabled(source.workspace, session, source.current),
        CHAT_KNOWLEDGE_DISABLED_ERROR
      )
    }
    const destination =
      from === req.selector ? source : await workspaceRoomAccess(state, req.selector, attached, ctx)
    const cross = destination.scope !== source.scope
    if (cross) {
      requireThat(
        session &&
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
    if (!session) {
      return target.dispatch(req, source, ctx)
    }
    requireThat(enabled(), CHAT_KNOWLEDGE_DISABLED_ERROR)
    const live = () => source.sessionAuthenticated() && destination.current() && enabled()
    requireThat(live(), 'denied')
    const access = { ...destination, session, current: live, sessionAuthenticated: live }
    const stop = new AbortController()
    active.set(stop, enabled)
    if (extract) {
      const reader = desktopReader(access, AbortSignal.any([lifetime, stop.signal]))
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
    invalidateContent,
    dispose: () => {
      clearLensInstruction()
      uncommit()
      unregisterPort()
      for (const stop of active.keys()) {
        stop.abort()
      }
      active.clear()
      worldContentCache.clear()
      store.invalidate()
      ipcMain.removeHandler('loupist:chatKnowledge')
    }
  }
}
