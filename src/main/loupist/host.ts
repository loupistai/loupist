import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import {
  KnowledgeParams,
  LensParams,
  PortfolioParams
} from '../../shared/rpc-contract/loupist-params'
import { isKnowledgeLookup } from './context/knowledge-access-policy'
import type { RoomAction } from './bot-market-read'
import { botOfHomeWorkspace } from '../../shared/bots/bot-homes'
import { bindInvestmentAudience } from './investment-apps'
import { investmentGrants } from './investment-apps/grants'
import { investmentAudience } from './investment-apps/audience'
import { macLocalQa } from '../startup/mac-local-build'
import { confirm } from './investment-apps/desktop'
import { setDesktopOrderReview } from './investment-apps/orders'
import { requireThat } from './contract'
import { registerDesktopAssets } from './desktop-assets'
import type { RpcContext } from '../runtime/rpc/core'
import type { mainProcessState } from '../startup/main-process-state'
import { bindChatKnowledge } from './desktop-chat-knowledge'
import { clearLensInstruction } from './context/lens-instruction'
import { control, focused, notify, worldQueueControl } from './desktop-controls'
import { worldProcessor } from './knowledge/desktop-processor'
import { onKnowledgeCommit } from './world/publisher'
import { bindDesktopCharts } from './desktop-charts'
import { desktopPrograms } from './desktop-programs'
import { registerBotRules } from './desktop-bot-rules'
import { createWorkspaceRoom } from './desktop-room'
import type { LiveQuotes } from './live-quotes'
import { ownDesktopAssets } from './lifetime'
import { registerWorkspaceService } from './rpc'
import { profileStorage, retireStorage } from './storage/client'
import {
  desktopReader,
  workspaceAccess,
  workspaceRoomAccess,
  type Access
} from './workspace-access'

export async function registerLoupist(state: typeof mainProcessState) {
  setDesktopOrderReview(confirm)
  const { registerDesktopKnowledge } = await import('./desktop-knowledge')
  await registerDesktopKnowledge(state)
  const assets = registerDesktopAssets(state)
  if (!assets) {
    return
  }
  const retire = bind(state, assets.current, assets.trusted, assets.quotes)
  ownDesktopAssets(() => assets.close().then(retire))
}

function bind(
  state: typeof mainProcessState,
  current: () => boolean,
  trusted: (event: IpcMainInvokeEvent) => boolean,
  quotes: LiveQuotes
) {
  const account = state.core.orcaAccount
  const directory = state.activeOrcaProfile?.profileDirectory
  requireThat(account && directory, 'denied')
  bindInvestmentAudience(investmentAudience(state, current))
  ipcMain.handle('loupist:investmentGrants', async (event, input) => {
    const runtime = state.core.runtime
    const store = state.store
    const live = () =>
      store === state.store && current() && trusted(event) && runtime === state.core.runtime
    requireThat(!macLocalQa && live() && runtime && store, 'denied')
    return investmentGrants(runtime, store, input, live, lifetime.signal)
  })
  const storage = profileStorage(directory)
  let lifetime = new AbortController()
  const programs = desktopPrograms(state, storage, current, trusted, async (scope, req, valid) => {
    const { a, target } = await resolve(req.selector)
    requireThat(a.scope === scope && valid() && a.current(), 'denied')
    return target.streamAccount(req, () => valid() && a.current())
  })
  const removeCharts = bindDesktopCharts(state, quotes, current, trusted, programs.list)
  const rooms = new Map<string, ReturnType<typeof createWorkspaceRoom>>()
  let chatKnowledgeHost: ReturnType<typeof bindChatKnowledge>
  const room = (access: Access) =>
    createWorkspaceRoom(access, {
      storage,
      signal: lifetime.signal,
      rooms: () => rooms.values(),
      quotes,
      onKnowledgeChanged: (workspace) => chatKnowledgeHost.invalidateContent(workspace)
    })

  async function resolve(
    selector: string,
    event?: IpcMainInvokeEvent,
    ctx?: RpcContext,
    action?: RoomAction
  ) {
    const active = lifetime
    const attached = () => active === lifetime && current() && (!event || trusted(event))
    const a =
      ctx && selector === 'id:@source'
        ? await workspaceRoomAccess(state, selector, attached, ctx, action)
        : await workspaceAccess(state, selector, attached, ctx)
    const owner =
      ctx && !rooms.get(a.scope)?.current()
        ? await workspaceRoomAccess(
            state,
            `id:${a.workspace}`,
            () => active === lifetime && current()
          )
        : a
    requireThat(a.current() && owner.scope === a.scope, 'denied')
    let target = rooms.get(a.scope)
    if (target && !target.current()) {
      target.close()
      rooms.delete(a.scope)
      target = undefined
    }
    if (!target) {
      rooms.set(a.scope, (target = room(owner)))
    }
    return { a, target }
  }

  chatKnowledgeHost = bindChatKnowledge({
    state,
    storage,
    current,
    signal: () => lifetime.signal,
    rooms,
    trusted,
    createRoom: room
  })

  const removeBotRules = registerBotRules(
    state,
    current,
    trusted,
    () => lifetime.signal,
    programs,
    chatKnowledgeHost
  )
  const remove = registerWorkspaceService(async (req, ctx) => {
    const caller = ctx.orchestrationCaller
    const home =
      caller &&
      caller.kind !== 'peer' &&
      botOfHomeWorkspace(ctx.runtime.requireStore().getBots?.() ?? [], caller.workspaceId)
    if ('server' in req) {
      requireThat(!home && !ctx.signal?.aborted, 'denied')
      const active = lifetime
      const access = await workspaceAccess(
        state,
        `id:${req.workspaceId}`,
        () => active === lifetime && current(),
        { ...ctx, signal: undefined },
        () => true
      )
      const { addWorkspaceMcpServer } = await import('./desktop-mcp')
      return addWorkspaceMcpServer(
        req,
        access,
        AbortSignal.any([active.signal, ...(ctx.signal ? [ctx.signal] : [])]),
        undefined,
        active.signal
      )
    }
    if ('program' in req) {
      if (home) {
        requireThat(
          req.selector === 'id:@source' && req.program !== 'remove',
          'Use the linked project for My code.'
        )
        const active = lifetime
        const status = req.program === 'list' || req.program === 'show'
        const a = await workspaceRoomAccess(
          state,
          req.selector,
          () => active === lifetime && current(),
          ctx,
          status ? 'source-lookup' : 'source-update'
        )
        return programs.linked(a, req)
      }
      return programs.request(req, ctx)
    }
    if ('lens' in req || 'verb' in req || 'input' in req) {
      if (home && req.selector !== 'id:@source') {
        requireThat(
          isKnowledgeLookup(req) && req.selector !== `id:${caller.workspaceId}`,
          'Use the linked project for Knowledge.'
        )
      }
      return chatKnowledgeHost.dispatchRpc(req, ctx)
    }
    if (home) {
      requireThat(req.selector === 'id:@source', 'Use the linked project for portfolio access.')
      if (req.action === 'delete' || req.action === 'undo') {
        requireThat(
          req.expectedRevision !== undefined,
          'Check the current portfolio and pass --expected-revision before deleting or undoing changes.'
        )
      }
    }
    const read = req.action === 'list' || req.action === 'summary' || req.action === 'history'
    const { a, target } = await resolve(
      req.selector,
      undefined,
      ctx,
      read ? 'source-lookup' : req.action === 'propose' ? 'portfolio-draft' : 'source-update'
    )
    return target.dispatch(req, a, ctx)
  })

  const uncommit = onKnowledgeCommit((scope, cause) => {
    if (scope.kind !== 'project') {
      return
    }
    let refresh: Promise<boolean> | undefined
    if (cause) {
      const source = Array.from(rooms.values()).find(
        (r) => r.current() && r.worldOwner === scope.owner && r.workspace === scope.workspace
      )
      refresh = source?.refreshChecks(cause).catch(() => false)
    }
    for (const target of rooms.values()) {
      if (target.current() && target.worldOwner === scope.owner) {
        const { workspace } = target
        notify({ workspace, domain: 'knowledge' })
        refresh ??= target.refreshChecks().catch(() => false)
        void refresh.then((alert) => {
          if (alert && target.current()) {
            notify({ workspace, domain: 'knowledge', lensAlert: true })
          }
        })
      }
    }
  })

  const unsubscribeQueue = worldProcessor.onQueueChanged((owner) => {
    for (const target of rooms.values()) {
      if (target.worldOwner === owner && target.current()) {
        notify({ domain: 'worldQueue', workspace: target.workspace })
      }
    }
  })

  ipcMain.handle('loupist:worldQueue', async (event, input) => {
    const { selector, cancelRunId } = worldQueueControl.parse(input)
    const { a } = await resolve(selector, event)
    return desktopReader(a, lifetime.signal)('world', (context) => {
      if (cancelRunId) {
        focused()
      }
      return worldProcessor.activity(context, cancelRunId)
    })
  })

  ipcMain.handle('loupist:reviewMcp', async (event, id: unknown, workspace: unknown) => {
    const active = lifetime
    const valid = () => active === lifetime && current() && trusted(event)
    requireThat(valid() && typeof id === 'string' && typeof workspace === 'string', 'denied')
    const { resumeWorkspaceMcpReview } = await import('./desktop-mcp')
    await resumeWorkspaceMcpReview(id, workspace, valid)
    state.core.runtime?.notifyMcpServersChanged()
    return true
  })
  ipcMain.handle('loupist:lens', async (event, input) => {
    const req = LensParams.parse(input)
    const { a, target } = await resolve(req.selector, event)
    return target.dispatch(req, a)
  })

  ipcMain.handle('loupist:control', async (event, input) => {
    const request = control.parse(input)
    const { target, a } = await resolve(request.selector, event)
    const status = await target.manage(request)
    requireThat(a.current(), 'denied')
    return status
  })

  for (const domain of ['portfolio', 'knowledge'] as const) {
    ipcMain.handle(`loupist:${domain}`, async (event, input) => {
      const req = (domain === 'portfolio' ? PortfolioParams : KnowledgeParams).parse(input)
      const { a, target } = await resolve(req.selector, event)
      return target.dispatch(req, a)
    })
  }

  function reset() {
    clearLensInstruction()
    lifetime.abort()
    worldProcessor.clearHistory()
    quotes.clear()
    chatKnowledgeHost.invalidateContent()
    programs.reset()
    rooms.forEach((target) => target.close())
    rooms.clear()
    lifetime = new AbortController()
  }

  const signOut = account.onSignOutStarted(reset)
  return async () => {
    uncommit()
    unsubscribeQueue()
    bindInvestmentAudience()
    removeBotRules()
    removeCharts()
    chatKnowledgeHost.dispose()
    signOut()
    reset()
    remove()
    ;[
      'reviewMcp',
      'investmentGrants',
      'control',
      'portfolio',
      'knowledge',
      'lens',
      'worldQueue'
    ].forEach((k) => ipcMain.removeHandler(`loupist:${k}`))
    try {
      await programs.retire()
    } finally {
      await retireStorage(directory)
    }
  }
}
