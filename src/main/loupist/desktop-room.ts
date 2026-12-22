import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { chartSummary } from './chart-summary'
import { publishChart } from './desktop-charts'
import { chartScope } from './investment-storage'
import { requireThat } from './contract'
import { hasBotEvent } from './bot-events'
import { investmentEvents } from './investment-events'
import { isKnowledgeLookup, isLensLookup } from './context/knowledge-access-policy'
import { importWorld, initializeWorld, promoteWorld } from './world/publisher'
import type { PublicWorldCommit } from './world/lifetime'
import type { RpcContext } from '../runtime/rpc/core'
import type {
  KnowledgeRequest,
  LensWorkspaceRequest,
  PortfolioRequest
} from '../../shared/rpc-contract/loupist-params'
import type { Access as WorkspaceStatus, Domain } from '../../shared/loupist/bridge'
import { confirmTransition, notify, type ControlInput } from './desktop-controls'
import type { LiveQuotes } from './live-quotes'
import type { PortfolioReceipt } from '../../shared/loupist/portfolio'
import { builtin } from './knowledge/builtin'
import { importQueue } from './knowledge/ingest'
import { portfolio } from './portfolio/books'
import type { StorageClient } from './storage/client'
import { desktopReader, lensHost, type Access } from './workspace-access'

export function createWorkspaceRoom(
  access: Access,
  deps: {
    storage: StorageClient
    signal: AbortSignal
    rooms: () => Iterable<{ workspace: string; project: string; current: () => boolean }>
    quotes: LiveQuotes
    onKnowledgeChanged: (workspace: string) => void
  }
) {
  const readerEpoch = randomUUID()
  const { scope, workspace, project } = access
  const { storage, signal } = deps
  const changed = (domain: Domain, revoked = false) => {
    if (domain === 'knowledge') {
      deps.onKnowledgeChanged(workspace)
    }
    notify({ workspace, domain, revoked })
  }
  const publish = () => changed('knowledge')
  function notifyProject(lensAlert?: boolean) {
    for (const room of deps.rooms()) {
      if (room.current() && room.project === project) {
        notify({ workspace: room.workspace, domain: 'knowledge', lensAlert })
      }
    }
  }
  const scopeKey = chartScope(project, workspace, access.instance, access.cwd)
  const imports = importQueue(storage, access.data.chart, publish, (state) =>
    publishChart({
      workspace,
      scopeKey,
      cursor: state.cursor,
      objectRef: state.objectRef,
      summary: chartSummary(state),
      reveal: {}
    })
  )
  const active = () => access.current() && !signal.aborted
  const events = investmentEvents(workspace, active, access.owner.id)
  const bookChange = (
    receipt: PortfolioReceipt,
    request: PortfolioRequest,
    newPositionAt?: number
  ) => {
    deps.quotes.portfolio(request, receipt)
    for (const target of deps.rooms()) {
      if (target.current()) {
        notify({
          domain: 'portfolio',
          workspace: target.workspace,
          cursor: receipt.cursor,
          requestId: receipt.requestId
        })
      }
    }
    events.portfolio(receipt, newPositionAt)
  }

  async function knowledge(
    req: KnowledgeRequest,
    live: () => boolean,
    lifetime: AbortSignal,
    desktop: boolean,
    session: Access['session'],
    cross: boolean,
    direct: boolean
  ) {
    const epoch = desktop || (direct && session && !cross) ? readerEpoch : undefined
    const caller = { ...access, current: live, session, readerEpoch: epoch }
    const guarded = desktopReader(caller, lifetime)
    const chat = !!session
    if (req.action === 'ingest') {
      requireThat(!desktop, 'denied')
      return imports.run(
        req,
        chat,
        (structured) => guarded('world', (context) => importWorld(context, structured)),
        live,
        !cross || direct,
        lifetime
      )
    }
    const result = await builtin(storage, scope, live, lifetime, publish, session).run(
      guarded,
      req,
      undefined,
      desktop,
      chat,
      (cross && isKnowledgeLookup(req)) || undefined
    )
    if (desktop && req.verb === 'configure') {
      notifyProject()
    }
    return result
  }

  async function dispatch(
    req: PortfolioRequest | KnowledgeRequest | LensWorkspaceRequest,
    a: Access,
    ctx?: RpcContext,
    callerSignal = ctx?.signal
  ) {
    const caller = ctx?.orchestrationCaller
    const cross = !!a.session && caller?.kind !== 'peer' && caller?.workspaceId !== workspace
    const live = callerSignal ? AbortSignal.any([signal, callerSignal]) : signal
    const valid = () => !live.aborted && a.current() && access.current()
    requireThat(valid(), 'denied')
    if ('lens' in req) {
      const lensAccess = !ctx || (a.direct && a.session && !cross) ? { ...a, readerEpoch } : a
      const { executeLens, collectLensAlerts } = await import('./lens-wiki/service')
      requireThat(valid(), 'denied')
      const { action } = req.lens
      const id = req.lens.input?.observeCheck
      if (action === 'check.evaluate' && id !== undefined) {
        requireThat(!ctx && req.lens.id && typeof id === 'string', 'denied')
        const result = await collectLensAlerts(lensHost(lensAccess, live, 'user', valid), {
          pageId: req.lens.id,
          id
        })
        requireThat(valid(), 'denied')
        events.lens(result.triggered, { id: randomUUID(), at: Date.now() })
        notifyProject(result.alert)
        return result
      }
      const read =
        isLensLookup(req.lens) ||
        ['status', 'rules.get', 'suggestion.list', 'world.imports'].includes(action)
      const result = await executeLens(
        {
          ...lensHost(lensAccess, live, ctx ? 'agent' : 'user', valid),
          legacyHistory:
            !ctx &&
            action === 'page.show' &&
            req.lens.includeHistory &&
            req.lens.historyRevision === undefined &&
            req.lens.offset === undefined &&
            req.lens.limit === undefined,
          passive: (cross && read) || undefined
        },
        req.lens
      )
      requireThat(valid(), 'denied')
      const preview =
        (action === 'import' || action === 'world.import') && req.lens.input?.previewOnly === true
      if (!read && !preview && action !== 'export' && action !== 'world.export') {
        const lensAlert = !!(
          result &&
          typeof result === 'object' &&
          'lensAlert' in result &&
          result.lensAlert === true
        )
        deps.onKnowledgeChanged(workspace)
        notifyProject(lensAlert)
      }
      return result
    }
    const result =
      'verb' in req || 'input' in req
        ? await knowledge(
            req,
            valid,
            live,
            !ctx,
            ctx && a.scope === scope && a.sessionAuthenticated() ? a.session : undefined,
            cross,
            a.direct === true
          )
        : await portfolio(
            storage,
            project,
            req,
            {
              current: valid,
              workspace: scope,
              signal: live
            },
            (receipt, at) =>
              bookChange(
                receipt,
                req,
                (a.direct || (!caller && !a.session)) && valid() ? at : undefined
              )
          )
    requireThat(valid(), 'denied')
    return result
  }

  async function manage(
    input: ControlInput,
    sender: Electron.WebContents,
    caller: AbortSignal
  ): Promise<WorkspaceStatus> {
    const live = AbortSignal.any([signal, caller])
    const valid = () => !live.aborted && active()
    requireThat(valid(), 'denied')
    const editor = desktopReader(access, live)
    const research = builtin(storage, scope, valid, live, publish)
    const { domain, action, id } = input
    if (action === 'promoteWorld') {
      requireThat(domain === 'knowledge' && id && /^[0-9a-f]{64}$/.test(id), 'denied')
      await editor('world', (context) => promoteWorld(context, id))
    }
    if (action === 'initializeWorld') {
      requireThat(domain === 'knowledge', 'denied')
      await editor('world', (context) =>
        initializeWorld(context, (detail) => confirmTransition(sender, access.projectName, detail))
      )
      changed('knowledge')
    }
    if (action === 'accept' || action === 'reject') {
      requireThat(id && domain === 'knowledge', 'approval_required')
      const draft = (await research.pending()).find((d) => d.id === id)
      requireThat(draft, 'unknown_proposal')
      await research.run(
        editor,
        {
          action: draft.view,
          selector: input.selector,
          requestId: randomUUID(),
          verb: action === 'accept' ? 'apply' : 'discard',
          ref: id
        },
        true,
        true
      )
      if (action === 'accept' && draft.operation === 'configure') {
        notifyProject()
      }
    }
    return { pending: domain === 'knowledge' ? await research.pending(editor) : [] }
  }

  return {
    workspace,
    readerEpoch,
    worldOwner: JSON.stringify(['project', access.projectId]),
    project,
    manage,
    streamAccount(req: PortfolioRequest, current: () => boolean) {
      requireThat(req.action === 'stream' && current() && active(), 'denied')
      return portfolio(
        storage,
        project,
        req,
        {
          current: () => current() && active(),
          signal,
          workspace: scope
        },
        (receipt, at) => bookChange(receipt, req, current() ? at : undefined)
      )
    },
    async refreshChecks(cause?: PublicWorldCommit) {
      events.world(cause)
      // Wait until the writer closes its previous World visibility epoch.
      await setImmediate()
      const { onWorldCommit, collectLensAlerts } = await import('./lens-wiki/service')
      if (!active()) {
        return false
      }
      const host = lensHost({ ...access, readerEpoch }, signal, 'user')
      if (!cause || !hasBotEvent(workspace, 'lens', access.owner.id)) {
        return onWorldCommit(host)
      }
      const result = await collectLensAlerts(host)
      events.lens(result.triggered, cause)
      return result.alert
    },
    dispatch,
    current: access.current,
    close() {
      imports.clear()
      changed('knowledge', true)
      changed('portfolio', true)
    }
  }
}
