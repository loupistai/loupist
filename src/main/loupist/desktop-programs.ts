import { rendererRequest } from './renderer-request'
import { linkedProgramAllowed, programResults, type ProgramBinding } from './program-view'
import { bounded, lifecycle } from '../core-desktop/lifecycle-coordinator'
import { ipcMain, powerMonitor, type IpcMainInvokeEvent } from 'electron'
import { savedWorkspaceMembershipState } from '../persistence/profile-save-domains'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import {
  ProgramParams,
  DesktopProgramControl,
  type ProgramRequest
} from '../../shared/rpc-contract/program-params'
import type { mainProcessState } from '../startup/main-process-state'
import type { RpcContext } from '../runtime/rpc/core'
import { requireThat } from './contract'
import { notify } from './desktop-controls'
import { desktopKnowledgeSignal } from './lifetime'
import type { StorageClient } from './storage/client'
import { workspaceAccess, type Access } from './workspace-access'
import { chartScope } from './investment-storage'
import { runInvestmentRequest } from './watchlist-control'
import { PROGRAM_RETIRE_MS } from './program-controls'
import { localPrograms } from './programs'
import {
  canProgramLogin,
  isProgramBackground,
  registerProgramLifetime,
  setProgramLogin
} from './program-lifetime'
import { registerBackgroundAutomations } from './desktop-automations'
import { approveProgram } from './desktop-program-approval'
import { programWriters, type AccountStream } from './program-data'

export function desktopPrograms(
  state: typeof mainProcessState,
  storage: StorageClient,
  current: () => boolean,
  trusted: (event: IpcMainInvokeEvent) => boolean,
  account: AccountStream
) {
  const writers = programWriters(account)
  const unregisterBackground = registerBackgroundAutomations(state, current, trusted)
  let loginSync = Promise.resolve()
  const reconcileLogin = () => {
    if (!canProgramLogin()) {
      return
    }
    loginSync = loginSync
      .then(async () => {
        if (!current() || !canProgramLogin()) {
          return
        }
        const count = (await storage.programWorkspaces(current, true)).length
        if (current() && !count) {
          await setProgramLogin(false)
        }
      })
      .catch(() => console.warn('[Loupist] Could not check login restoration for My code.'))
  }
  const createPrograms = () =>
    localPrograms(storage, (workspace) => notify({ workspace, domain: 'programs' }), undefined, {
      available: canProgramLogin,
      backgroundOnly: isProgramBackground,
      login: setProgramLogin,
      reconcileLogin
    })
  let programs = createPrograms()
  const wake = () => programs.wake()
  const unsubscribe = state.store?.onStateWritten((domains, options) => {
    if (
      savedWorkspaceMembershipState(domains, options) ||
      domains?.some((d) => d === 'bots' || d === 'settings')
    ) {
      wake()
    }
  })
  powerMonitor.on('resume', wake)
  const retiring = new Set<Promise<void>>()
  const releaseCheck = lifecycle.register({ inspect: () => programs.impacts() })
  async function programOwner(selector: string, event?: IpcMainInvokeEvent, ctx?: RpcContext) {
    const active = programs
    await Promise.allSettled(retiring)
    const owner = await workspaceAccess(
      state,
      selector,
      () =>
        !desktopKnowledgeSignal.aborted &&
        active === programs &&
        current() &&
        (!event || trusted(event)),
      ctx
    )
    return withProgramAccess(owner, ctx?.signal)
  }
  function withProgramAccess(owner: Access, signal?: AbortSignal) {
    const sibling = async (binding: ProgramBinding) => {
      if (binding.workspace === owner.workspace) {
        return false
      }
      const other = await workspaceAccess(state, `id:${binding.workspace}`, owner.current).catch(
        () => undefined
      )
      return !!other && other.current() && other.scope === binding.grant
    }
    return { ...owner, signal, sibling, writes: writers(owner) }
  }
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  function cancelPending() {
    pending.forEach((timer) => clearTimeout(timer))
    pending.clear()
  }
  async function restore(foregroundOnly = false) {
    const initial = programs
    const valid = () => initial === programs && !desktopKnowledgeSignal.aborted && current()
    const workspaces = await storage.programWorkspaces(valid, isProgramBackground())
    for (const workspace of workspaces) {
      if (!valid()) {
        return
      }
      const tryRestore = async (attempt: number) => {
        if (!valid()) {
          return
        }
        const owner = await programOwner(`id:${workspace}`).catch(() => null)
        if (owner?.current() && owner.workspace === workspace) {
          await initial.restore(owner, foregroundOnly).catch(() => {
            console.warn('[Loupist] Could not restore My code for a workspace.')
          })
        } else if (valid() && attempt < 6 && isProgramBackground() && !foregroundOnly) {
          const timer = setTimeout(
            () => {
              void tryRestore(attempt + 1).finally(() => {
                if (pending.get(workspace) === timer) {
                  pending.delete(workspace)
                }
              })
            },
            1000 * 2 ** attempt
          )
          clearTimeout(pending.get(workspace))
          pending.set(workspace, timer)
        }
      }
      await tryRestore(0)
    }
  }
  const unregister = registerProgramLifetime({
    hasBackground: () => pending.size > 0 || programs.hasBackground(),
    prepareUpdate: () => programs.prepareUpdate(),
    start: () => restore(),
    enterBackground: () => programs.enterBackground(),
    enterForeground: () => restore(true)
  })
  ipcMain.handle('loupist:programWorkspaces', async (event) => {
    const valid = () => current() && trusted(event)
    const rows = await storage.programRegistrations(valid)
    const registered = new Set(rows.map((r) => r.scope))
    const scopes = new Set(registered)
    const visible: string[] = []
    const checked = new Set<string>()
    const include = async (workspace: string, saved = false) => {
      if (!valid() || (!saved && !scopes.size) || checked.has(workspace)) {
        return
      }
      checked.add(workspace)
      const owner = await programOwner(`id:${workspace}`, event).catch(() => null)
      if (
        owner?.current() &&
        owner.workspace === workspace &&
        (saved ? registered : scopes).has(owner.data.programs)
      ) {
        scopes.delete(owner.data.programs)
        visible.push(workspace)
      }
    }
    for (const row of rows) {
      await include(row.workspace, true)
    }
    // Reopened projects have new workspace IDs. Only the display list may follow them.
    if (scopes.size && valid() && state.store && state.core.runtime) {
      for (const f of state.store.getFolderWorkspaces()) {
        if (
          !f.connectionId &&
          !f.isArchived &&
          !f.botOwner &&
          (f.executionHostId ?? 'local') === 'local'
        ) {
          await include(folderWorkspaceKey(f.id))
        }
      }
      if (scopes.size && valid()) {
        const { worktrees } = await state.core.runtime.listManagedWorktrees(
          undefined,
          Number.MAX_SAFE_INTEGER
        )
        for (const w of worktrees) {
          if ((w.hostId ?? 'local') === 'local' && !w.isArchived && !w.botOwner) {
            await include(w.id)
          }
        }
      }
    }
    requireThat(valid(), 'denied')
    return visible
  })
  // Reading another workspace's labels must not replace the renderer's active watchlist lease.
  ipcMain.handle('loupist:programListings', async (event, selector: unknown) => {
    const request = ProgramParams.parse({ program: 'list', selector })
    const owner = await programOwner(request.selector, event)
    const result = await runInvestmentRequest({ action: 'list', selector: `id:${owner.workspace}` })
    requireThat(owner.current() && result.entries, 'denied')
    return result.entries.map(({ chartId, asset }) => ({ chartId, asset }))
  })
  rendererRequest('loupist:programs', async (event, input, signal) => {
    const draft = ProgramParams.safeParse(input)
    if (draft.success) {
      const owner = await programOwner(draft.data.selector, event)
      return programs.request({ ...owner, signal }, draft.data)
    }
    const request = DesktopProgramControl.parse(input)
    const sender = await programOwner(request.selector, event)
    const owner = await programOwner(request.selector)
    return programs.control(
      owner,
      request,
      () => {
        requireThat(
          sender.current() &&
            owner.current() &&
            owner.scope === sender.scope &&
            owner.workspace === sender.workspace,
          'denied'
        )
      },
      approveProgram(event.sender)
    )
  })

  function reset() {
    cancelPending()
    const close = programs.close()
    retiring.add(close)
    void close.then(
      () => retiring.delete(close),
      () => {
        retiring.delete(close)
        console.warn('[Loupist] Could not finish closing My code.')
      }
    )
    if (!desktopKnowledgeSignal.aborted) {
      programs = createPrograms()
    }
  }
  desktopKnowledgeSignal.addEventListener('abort', reset, { once: true })
  return {
    reset,
    async list(workspace: string, expectedScope: string) {
      const selector = `id:${workspace}`
      const owner = await programOwner(selector)
      requireThat(
        owner.workspace === workspace &&
          chartScope(owner.project, workspace, owner.instance, owner.cwd) === expectedScope,
        'denied'
      )
      return programs.request(owner, { selector, program: 'list' })
    },
    async linked(access: Access, req: ProgramRequest, signal?: AbortSignal) {
      requireThat(linkedProgramAllowed(req, access.direct), 'denied')
      const result = await programs.request(withProgramAccess(access, signal), req, true)
      requireThat(access.current(), 'denied')
      return programResults(result, req)
    },
    async request(req: ProgramRequest, ctx: RpcContext) {
      const owner = await programOwner(req.selector, undefined, ctx)
      const result = await programs.request(owner, req)
      requireThat(owner.current(), 'denied')
      return ctx.orchestrationCaller ? programResults(result, req) : result
    },
    async retire() {
      cancelPending()
      unsubscribe?.()
      powerMonitor.off('resume', wake)
      unregister()
      unregisterBackground()
      releaseCheck()
      desktopKnowledgeSignal.removeEventListener('abort', reset)
      ipcMain.removeHandler('loupist:programListings')
      ipcMain.removeHandler('loupist:programs')
      ipcMain.removeHandler('loupist:programWorkspaces')
      await bounded(
        Promise.all([Promise.allSettled(retiring), loginSync]),
        PROGRAM_RETIRE_MS,
        'saving'
      )
    }
  }
}
