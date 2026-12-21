import { needsProgramReview } from './program-controls'
import { linkedProgramAllowed, programResults } from './program-view'
import { onRestartCheck } from './updates/drain'
import { dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import {
  ProgramParams,
  DesktopProgramControl,
  type ProgramRequest
} from '../../shared/rpc-contract/program-params'
import type { mainProcessState } from '../startup/main-process-state'
import type { RpcContext } from '../runtime/rpc/core'
import { translateMain } from '../i18n/main-i18n'
import { requireThat } from './contract'
import { focused, notify } from './desktop-controls'
import { desktopKnowledgeSignal } from './lifetime'
import type { StorageClient } from './storage/client'
import { workspaceAccess, type Access } from './workspace-access'
import { chartScope } from './investment-storage'
import { runInvestmentRequest } from './watchlist-control'
import { localPrograms } from './programs'
import {
  canProgramLogin,
  isProgramBackground,
  registerProgramLifetime,
  setProgramLogin
} from './program-lifetime'
import { registerBackgroundAutomations } from './desktop-automations'
import { managedServer } from './program-connection'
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
    localPrograms(
      storage,
      (workspace) => notify({ workspace, domain: 'programs' }),
      async (p, autoStart) => {
        const result = await dialog.showMessageBox(focused(), {
          type: 'warning',
          message: p.background
            ? translateMain(
                'investment.programs.confirmBackground',
                'Run this program after quitting Loupist and at login?'
              )
            : autoStart
              ? translateMain(
                  'investment.programs.confirmAutoStart',
                  'Allow this code to start whenever Loupist launches?'
                )
              : p.status === 'modified'
                ? translateMain(
                    'investment.programs.confirmModified',
                    'Approve the changed code and run this program?'
                  )
                : translateMain(
                    'investment.programs.confirmCommand',
                    'Allow this program to run even if its dependencies change?'
                  ),
          buttons: [
            translateMain('investment.programs.cancelRun', 'Cancel'),
            translateMain('investment.programs.allowRun', 'Approve')
          ],
          cancelId: 0,
          defaultId: 0,
          detail: [
            JSON.stringify([p.command, ...p.args]),
            p.cwd,
            p.schedule,
            p.file,
            p.connection?.name,
            ...Object.values(p.connection?.writes ?? {}).map((route) => {
              const access =
                'chart' in route
                  ? translateMain('investment.programs.writeChart', 'Update chart prices')
                  : route.marksOnly
                    ? translateMain('investment.programs.writeMarks', 'Update valuations only')
                    : translateMain(
                        'investment.programs.writePositions',
                        'Sync all holdings, including removals'
                      )
              return [access, JSON.stringify('chart' in route ? route.chart : route.book)].join(
                ' · '
              )
            }),
            p.connection?.writes
              ? translateMain(
                  'investment.programs.outputRisk',
                  'These limits apply to data received through this connection. The program still has your operating system permissions.'
                )
              : undefined,
            managedServer(p)
              ? translateMain(
                  'investment.programs.serverRisk',
                  'This connection can start, check and stop the program on the server. Closing Loupist disconnects it unless background operation is enabled. The server may keep running.'
                )
              : undefined,
            p.background
              ? translateMain(
                  'investment.programs.backgroundRisk',
                  'Starts now, continues in the background and resumes after login. Failed continuous programs may restart up to five times. Make sure repeating work is safe.'
                )
              : undefined,
            autoStart
              ? translateMain(
                  'investment.programs.autoStartRisk',
                  'Loupist checks approved files before starting. Imported dependencies can change. Stop pauses future launches until you resume. Turn off auto-start to revoke approval.'
                )
              : translateMain(
                  'investment.programs.commandRisk',
                  'Loupist checks known local files before scheduled runs. Commands found on PATH, package scripts and dependencies can change without another prompt. Approval continues until you stop the program.'
                )
          ]
            .filter(Boolean)
            .join('\n')
        })
        return result.response === 1
      },
      {
        available: canProgramLogin,
        backgroundOnly: isProgramBackground,
        login: setProgramLogin,
        reconcileLogin
      }
    )
  let programs = createPrograms()
  const retiring = new Set<Promise<void>>()
  const releaseCheck = onRestartCheck(() => programs.busy() || retiring.size > 0)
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
    return { ...owner, writes: writers(owner) }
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
    start: () => restore(),
    enterBackground: () => programs.enterBackground(),
    enterForeground: () => restore(true)
  })
  ipcMain.handle('loupist:programWorkspaces', async (event) => {
    const valid = () => current() && trusted(event)
    const workspaces = await storage.programWorkspaces(valid)
    const visible: string[] = []
    for (const workspace of workspaces) {
      const owner = await programOwner(`id:${workspace}`, event).catch(() => null)
      if (owner?.current()) {
        visible.push(workspace)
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
  ipcMain.handle('loupist:programs', async (event, input) => {
    const draft = ProgramParams.safeParse(input)
    if (draft.success) {
      const owner = await programOwner(draft.data.selector, event)
      return programs.request(owner, draft.data)
    }
    const request = DesktopProgramControl.parse(input)
    const sender = await programOwner(request.selector, event)
    const owner = await programOwner(request.selector)
    return programs.control(owner, request, () => {
      requireThat(
        sender.current() &&
          owner.current() &&
          owner.scope === sender.scope &&
          owner.workspace === sender.workspace,
        'denied'
      )
      if (needsProgramReview(request)) {
        focused()
      }
    })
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
    programs = createPrograms()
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
    async linked(access: Access, req: ProgramRequest) {
      requireThat(linkedProgramAllowed(req, access.direct), 'denied')
      const result = await programs.request({ ...access, writes: writers(access) }, req)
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
      unregister()
      unregisterBackground()
      releaseCheck()
      desktopKnowledgeSignal.removeEventListener('abort', reset)
      ipcMain.removeHandler('loupist:programListings')
      ipcMain.removeHandler('loupist:programs')
      ipcMain.removeHandler('loupist:programWorkspaces')
      await Promise.allSettled(retiring)
      await loginSync
    }
  }
}
