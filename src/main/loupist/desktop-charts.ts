import type { MarketReader } from './bot-market-read'
import { admitOperation } from './write-barrier'
import { randomUUID } from 'node:crypto'
import { workspaceObjectPlacement, type ChartPlacement } from '../../shared/chart-placement'
import { translateMain } from '../i18n/main-i18n'
import { ChartParams, type ChartRequest } from '../../shared/rpc-contract/chart-params'
import { linksToProgram, type Program } from '../../shared/rpc-contract/program-params'
import { createChartSignals } from './desktop-chart-signals'
import type { ChartNotice } from '../../shared/chart'
import type { LiveQuotes } from './live-quotes'
import { registerChartControl } from './chart-control'
import { profileStorage } from './storage/client'
import { resolveWatchOwner } from './watchlist-owner'
import { requireThat, key } from './contract'
import { dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { projectData } from './project-data'
import { chartScope, watchlistScope } from './investment-storage'
import { reviewWindow } from './review-window'
import { mainWindowWebContents } from '../window/app-window-registry'
import { getCanonicalUserDataPath } from '../persistence/loading-store/user-data-path'
import { readStoreInstallationId } from '../runtime/hosts/platform-probe/host-descriptor'
import type { mainProcessState } from '../startup/main-process-state'

export function publishChart(notice: ChartNotice) {
  const sender = mainWindowWebContents()
  if (sender && !sender.isDestroyed()) {
    try {
      sender.send('assets:chartChanged', notice)
    } catch {
      /* Renderer detached after commit. */
    }
  }
}
export function bindDesktopCharts(
  state: typeof mainProcessState,
  quotes: LiveQuotes,
  profileCurrent: () => boolean,
  trusted: (event: IpcMainInvokeEvent) => boolean,
  listPrograms: (workspace: string, scope: string) => Promise<Program[]>
) {
  const { store, activeOrcaProfile: active } = state
  const { runtime } = state.core
  requireThat(store && active && runtime, 'Profile unavailable')
  const { profile, profileDirectory: directory } = active
  const charts = profileStorage(directory)
  const signals = createChartSignals(state)
  const pending = new Map<string, (result: ChartPlacement) => void>()
  ipcMain.handle('assets:chartPlacement', (event, id: unknown, input: unknown) => {
    if (typeof id !== 'string' || !trusted(event) || !pending.has(id)) {
      return
    }
    const parsed = workspaceObjectPlacement.safeParse(input)
    if (parsed.success) {
      pending.get(id)?.(parsed.data)
    }
  })

  function reveal(notice: ChartNotice, sessionId?: string, revision?: string) {
    return new Promise<ChartPlacement>((resolve) => {
      const sender = mainWindowWebContents()
      if (!sender || sender.isDestroyed()) {
        resolve({ status: 'unavailable', reason: 'no-renderer' })
        return
      }
      const requestId = randomUUID()
      const expiresAt = Date.now() + 1500
      const finish = (result: ChartPlacement) => {
        clearTimeout(timeout)
        pending.delete(requestId)
        resolve(result)
      }
      const timeout = setTimeout(
        () => finish({ status: 'unavailable', reason: 'no-response' }),
        1500
      )
      pending.set(requestId, finish)
      try {
        sender.send('assets:chartChanged', {
          ...notice,
          reveal: { reply: { requestId, expiresAt }, sessionId, revision }
        })
      } catch {
        finish({ status: 'unavailable', reason: 'no-renderer' })
      }
    })
  }
  const chart = async (
    request: ChartRequest,
    author: 'user' | 'agent',
    attached: () => boolean,
    reader?: MarketReader,
    sender?: Electron.WebContents
  ) => {
    requireThat(profileCurrent() && attached(), 'Profile unavailable')
    const binding = await resolveWatchOwner(runtime, store, request.selector, reader)
    const installation = await readStoreInstallationId(
      runtime.getRuntimeId(),
      getCanonicalUserDataPath()
    )
    requireThat(
      installation && profileCurrent() && attached() && binding.current(),
      'Workspace unavailable'
    )
    const project = watchlistScope(installation, profile, 'project', binding.owner)
    const scope = chartScope(project, binding.workspace, binding.instance, binding.directory)
    requireThat(!request.expectedScope || request.expectedScope === scope, 'Workspace unavailable')
    const current = () => profileCurrent() && attached() && binding.current()
    const data = await projectData(directory, installation, profile, { ...binding, current })
    const legacy =
      author === 'user' && request.command.action === 'list'
        ? (data.legacyChart ?? key('chart', project, binding.workspace))
        : undefined
    if (request.command.action === 'list' && request.command.recoverLegacy) {
      const window = sender && reviewWindow(sender)
      requireThat(legacy && window, 'denied')
      const result = await dialog.showMessageBox(window, {
        type: 'warning',
        buttons: [
          translateMain('common.cancel', 'Cancel'),
          translateMain('investment.data.restoreChartAction', 'Restore charts')
        ],
        defaultId: 0,
        cancelId: 0,
        message: translateMain(
          'investment.data.restoreChartTitle',
          'Restore charts from this path?'
        ),
        detail: [
          JSON.stringify(binding.directory),
          translateMain(
            'investment.data.restoreChartDetail',
            'These charts may belong to an earlier workspace at this path. Loupist will move charts and citations into this workspace, skipping names already in use. Local agents with chart access can read the restored data.'
          )
        ].join('\n')
      })
      requireThat(current(), 'denied')
      if (!result.response) {
        const result = await charts.chart(
          data.chart,
          { ...request, command: { action: 'list' } },
          author,
          current,
          legacy
        )
        requireThat(current(), 'Workspace unavailable')
        return { ...result, scopeKey: scope }
      }
    }
    signals.check(request, binding.workspace, scope)
    const result = await charts.chart(data.chart, request, author, current, legacy)
    requireThat(current(), 'Workspace unavailable')
    const { command } = request
    signals.publish(result, binding.workspace, request.objectId, current)
    if (result.state) {
      signals.reconcile(result.state.signalLinks)
    }
    if (result.stream?.tail) {
      signals.reconcile(result.stream.tail.signalLinks)
    }
    if (command.action === 'delete' && result.deleted) {
      const { id, cursor } = result.deleted
      const objectRef = { kind: 'chart', id } as const
      quotes.chart(scope, { objectRef, source: '' })
      publishChart({
        workspace: binding.workspace,
        scopeKey: scope,
        objectRef,
        cursor,
        deleted: true
      })
    }
    if (
      result.summaries?.length ||
      (author === 'user' &&
        command.action === 'read-selection' &&
        !command.revision &&
        result.state)
    ) {
      const programs = await listPrograms(binding.workspace, scope).catch(() => [])
      requireThat(current(), 'Workspace unavailable')
      const link = (id: string) => {
        const matches = programs.filter((p) => linksToProgram(p, 'chart', id))
        const p =
          matches.find((p) => p.status === 'running' || p.status === 'waiting') ?? matches[0]
        return p ? { programId: p.id, programStatus: p.status } : {}
      }
      for (const row of result.summaries ?? []) {
        Object.assign(row, link(row.id))
      }
      if (result.state) {
        Object.assign(result.state, link(result.state.objectRef.id))
      }
    }
    const changed = result.stream ?? result.state
    if (changed && !['read-selection', 'study-list', 'study-values'].includes(command.action)) {
      if (command.action === 'stream' || command.action === 'load' || command.action === 'mode') {
        quotes.chart(scope, changed)
      }
      const { cursor, objectRef } = changed
      const notice: ChartNotice = {
        workspace: binding.workspace,
        scopeKey: scope,
        cursor,
        objectRef,
        summary: result.summary,
        tail: result.stream?.tail,
        templateVersion:
          command.action === 'template-save' || command.action === 'template-delete'
            ? result.state?.templateVersion
            : undefined
      }
      if (command.action === 'open' && author === 'agent') {
        result.placement = await reveal(notice, command.sessionId, command.revision)
        requireThat(current(), 'Workspace unavailable')
      } else {
        publishChart(notice)
      }
    }
    return { ...result, scopeKey: scope }
  }
  const removeCharts = registerChartControl((request, attached, reader) =>
    admitOperation(() => chart(request, 'agent', attached, reader))
  )
  ipcMain.handle('assets:chart', (event, input: unknown) => {
    requireThat(trusted(event), 'Untrusted renderer')
    return admitOperation(() =>
      chart(ChartParams.parse(input), 'user', () => trusted(event), undefined, event.sender)
    )
  })

  return () => {
    removeCharts()
    ipcMain.removeHandler('assets:chart')
    ipcMain.removeHandler('assets:chartPlacement')
    for (const finish of pending.values()) {
      finish({ status: 'unavailable', reason: 'no-renderer' })
    }
  }
}
