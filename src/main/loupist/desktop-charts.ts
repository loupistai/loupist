import { profileWorkerData } from './profile-path'
import { publishChart, clearChartNotices } from './chart-notices'
export { publishChart }
import { ProjectQueue } from './project-queue'
import type { SignalRequest, SignalReply } from './chart-signals'
import { StorageWorker } from './storage/storage-worker-client'
import {
  currentWorkerEntryLayout,
  resolveWorkerThreadEntryPath
} from '../worker-threads/worker-thread-entry-path'
import { spawnWorkerThread } from '../worker-threads/worker-thread-spawn'
import type { MarketReader } from './bot-market-read'
import { rendererRequest } from './renderer-request'
import { admitOperation } from './write-barrier'
import { randomUUID } from 'node:crypto'
import { workspaceObjectPlacement, type ChartPlacement } from '../../shared/chart-placement'
import { ChartParams, type ChartRequest } from '../../shared/rpc-contract/chart-params'
import type { Program } from '../../shared/rpc-contract/program-params'
import { createChartSignals } from './desktop-chart-signals'
import type { ChartNotice } from '../../shared/chart'
import type { LiveQuotes } from './live-quotes'
import { registerChartControl } from './chart-control'
import { profileStorage } from './storage/client'
import { resolveWatchOwner } from './watchlist-owner'
import { requireThat } from './contract'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { projectData } from './project-data'
import { chartScope, watchlistScope } from './investment-storage'
import { workspaceIdentityFor } from '../runtime/window-ownership/workspace-identity-resolution'
import { getCanonicalUserDataPath } from '../persistence/loading-store/user-data-path'
import { readStoreInstallationId } from '../runtime/hosts/platform-probe/host-descriptor'
import type { mainProcessState } from '../startup/main-process-state'
import { ownerWindow } from '../window/app-window-routing'

export function bindDesktopCharts(
  state: typeof mainProcessState,
  quotes: LiveQuotes,
  profileCurrent: () => boolean,
  trusted: (event: IpcMainInvokeEvent) => boolean,
  listPrograms: (workspace: string, scope: string) => Promise<Program[]>,
  profileSignal: () => AbortSignal
) {
  const { store, activeOrcaProfile: active } = state
  const { runtime } = state.core
  requireThat(store && active && runtime, 'Profile unavailable')
  const { profile, profileDirectory: directory } = active
  const charts = profileStorage(directory)
  const signals = createChartSignals(state)
  const turns = new ProjectQueue(1024)
  const lifetime = new AbortController()
  const worker = new StorageWorker(
    () =>
      spawnWorkerThread(
        resolveWorkerThreadEntryPath(
          currentWorkerEntryLayout(__dirname),
          'loupist-worker-entry.js'
        ),
        { name: 'loupist-storage', workerData: profileWorkerData(directory) }
      ),
    lifetime.signal
  )
  const pending = new Map<
    string,
    { frame: Electron.WebFrameMain; finish(result: ChartPlacement): void }
  >()
  ipcMain.handle('assets:chartPlacement', (event, id: unknown, input: unknown) => {
    if (
      typeof id !== 'string' ||
      event.senderFrame !== pending.get(id)?.frame ||
      !trusted(event) ||
      !pending.has(id)
    ) {
      return
    }
    const parsed = workspaceObjectPlacement.safeParse(input)
    pending
      .get(id)
      ?.finish(parsed.success ? parsed.data : { status: 'rejected', reason: 'invalid-origin' })
  })

  function reveal(
    notice: ChartNotice,
    sessionId?: string,
    revision?: string,
    reader?: MarketReader
  ) {
    const chat = reader?.botChat
    const linked =
      chat && reader.source
        ? {
            botId: chat.botId,
            selectedAt: reader.source.selectedAt,
            fingerprint: reader.source.fingerprint
          }
        : undefined
    const deadline = 1500
    return new Promise<ChartPlacement>((resolve) => {
      const requestId = randomUUID()
      const expiresAt = Date.now() + deadline
      const finish = (result: ChartPlacement) => {
        clearTimeout(timeout)
        pending.delete(requestId)
        resolve(result)
      }
      const timeout = setTimeout(
        () => finish({ status: 'unavailable', reason: 'no-response' }),
        deadline
      )
      try {
        const owner = ownerWindow(
          workspaceIdentityFor(chat?.workspace ?? notice.workspace, 'local')
        )
        const sender = owner?.trust === 'full' ? owner.window.webContents : undefined
        if (!sender || sender.isDestroyed()) {
          finish({ status: 'unavailable', reason: 'no-renderer' })
          return
        }
        const frame = sender.mainFrame
        pending.set(requestId, { frame, finish })
        frame.send('assets:chartChanged', {
          ...notice,
          reveal: {
            reply: { requestId, expiresAt },
            linked,
            sessionId: chat?.session ?? sessionId,
            revision
          }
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
    caller?: AbortSignal
  ) => {
    const session = profileSignal()
    const signal = caller ? AbortSignal.any([session, caller]) : session
    const valid = () => !signal.aborted && profileCurrent() && attached()
    requireThat(valid(), 'Profile unavailable')
    const binding = await resolveWatchOwner(runtime, store, request.selector, reader)
    const installation = await readStoreInstallationId(
      runtime.getRuntimeId(),
      getCanonicalUserDataPath()
    )
    requireThat(installation && valid() && binding.current(), 'Workspace unavailable')
    const project = watchlistScope(installation, profile, 'project', binding.owner)
    const scope = chartScope(project, binding.workspace, binding.instance, binding.directory)
    requireThat(!request.expectedScope || request.expectedScope === scope, 'Workspace unavailable')
    const current = () => valid() && binding.current()
    const data = await projectData(directory, installation, profile, { ...binding, current })
    signals.check(request, binding.workspace, scope)
    const result = await turns.run(
      JSON.stringify([data.chart, request.objectId]),
      signal,
      async () => {
        const prepare: ChartRequest & SignalRequest = { ...request, signalWork: 'prepare' }
        const prepared: SignalReply = await charts.chart(
          data.chart,
          prepare,
          author,
          current,
          signal
        )
        const { snapshot } = prepared
        if (!snapshot) {
          return prepared
        }
        const { computed } = await worker.call(
          { op: 'chartSignals', scope: data.chart, snapshot },
          current,
          signal
        )
        requireThat(computed, 'Chart signals unavailable')
        const commit: ChartRequest & SignalRequest = {
          ...request,
          signalWork: { commit: computed }
        }
        return charts.chart(data.chart, commit, author, current, signal)
      },
      undefined
    )
    requireThat(current(), 'Workspace unavailable')
    const { command } = request
    if (
      (command.action === 'open' || command.action === 'read-selection') &&
      result.state?.signalLinks?.length
    ) {
      void worker.call({ op: 'chartSignalsWarm' }, current, signal).catch((error: unknown) => {
        if (current()) {
          console.warn('[Loupist] Could not warm chart signals', error)
        }
      })
    }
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
    if (result.summaries?.length) {
      const programs = await listPrograms(binding.workspace, scope).catch(() => [])
      requireThat(current(), 'Workspace unavailable')
      const targets = new Map<string, Program>()
      const active = (p: Program) => p.status === 'running' || p.status === 'waiting'
      for (const program of programs) {
        const add = (id: string) => {
          const existing = targets.get(id)
          if (!existing || (!active(existing) && active(program))) {
            targets.set(id, program)
          }
        }
        for (const target of program.targets ?? []) {
          if (target.kind === 'chart') {
            add(target.id)
          }
        }
        for (const route of Object.values(program.connection?.writes ?? {})) {
          if ('chart' in route) {
            add(route.chart)
          }
        }
      }
      const link = (id: string) => {
        const p = targets.get(id)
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
      publishChart(notice)
      if (command.action === 'open' && author === 'agent') {
        result.placement = await reveal(notice, command.sessionId, command.revision, reader)
        requireThat(current(), 'Workspace unavailable')
      }
    }
    return { ...result, scopeKey: scope }
  }
  const removeCharts = registerChartControl((request, attached, reader, signal) =>
    admitOperation(() => chart(request, 'agent', attached, reader, signal))
  )
  rendererRequest('assets:chart', async (event, input, signal) => {
    requireThat(trusted(event), 'Untrusted renderer')
    return admitOperation(() =>
      chart(ChartParams.parse(input), 'user', () => trusted(event), undefined, signal)
    )
  })

  return () => {
    clearChartNotices()
    lifetime.abort()
    removeCharts()
    ipcMain.removeHandler('assets:chart')
    ipcMain.removeHandler('assets:chartPlacement')
    for (const { finish } of pending.values()) {
      finish({ status: 'unavailable', reason: 'no-renderer' })
    }
    return worker.release('close').finally(() => worker.dispose())
  }
}
