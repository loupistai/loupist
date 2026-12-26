import { useEffect, useState } from 'react'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useShallow } from '@/store/shallow'
import { isWindowVisible } from '@/lib/window-activity/window-visibility-interval'
import { automationRuntimePairingRevision } from './hosts/automation-authority-identity'
import type { Context } from '../investment/investment-context'
import type { Program } from '../../../../shared/rpc-contract/program-params'
import { isSignalTrigger } from '../../../../shared/automation-event-triggers'
import type { Automation } from '../../../../shared/automations/automation-definition'
import { toSshExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { subscribeAutomationHostInvalidation } from './hosts/automation-host-invalidation-window-events'
import {
  getAutomationListedTargetFromHostId,
  listAutomationsForTarget
} from './hosts/automation-host-client'

type Workspace = Pick<Context, 'host' | 'workspace' | 'kind' | 'owner'>
export function inWorkspace(a: Automation, scope: Workspace, roomBotId?: string) {
  const { host } = scope
  const origin = a.on?.find(isSignalTrigger)?.origin
  const roomSchedule =
    host === 'local' && roomBotId !== undefined && a.bot?.botId === roomBotId && !origin
  const matches =
    scope.kind === 'bot'
      ? a.bot?.botId === scope.owner
      : a.bot
        ? origin?.project !== undefined
          ? origin.project === scope.owner ||
            JSON.stringify(['project', origin.project]) === scope.owner
          : origin?.workspace === scope.workspace
        : a.workspaceId === scope.workspace
  if (a.once || (!matches && !roomSchedule)) {
    return false
  }
  return a.executionTargetType === 'ssh'
    ? host === toSshExecutionHostId(a.executionTargetId)
    : !host.startsWith('ssh:')
}

export type ProgramGroup = {
  workspace: string
  items?: Program[]
  failed?: boolean
  retry?: () => void
}
// Share a pending read. An edit after dispatch needs one trailing read, even if several views see it.
function coalescedReads<T>() {
  type Read = {
    started: boolean
    result: Promise<T | undefined>
    trailing?: Promise<T | undefined>
  }
  const pending = new Map<string, Read>()
  function read(key: string, load: () => Promise<T>, invalidate = false): Promise<T | undefined> {
    const current = pending.get(key)
    if (current) {
      if (invalidate && current.started) {
        current.trailing ??= current.result.then(() => read(key, load))
      }
      return current.trailing ?? current.result
    }
    const next: Read = {
      started: false,
      result: Promise.resolve()
        .then(() => {
          next.started = true
          return load()
        })
        .catch(() => undefined)
        .finally(() => pending.delete(key))
    }
    pending.set(key, next)
    return next.result
  }
  return read
}

const readPrograms = coalescedReads<Program[]>()
const readWorkspaces = coalescedReads<string[]>()
const readAutomations = coalescedReads<Automation[]>()

function refreshOnReturn(run: () => void) {
  const visible = () => {
    if (isWindowVisible()) {
      run()
    }
  }
  window.addEventListener('focus', visible)
  document.addEventListener('visibilitychange', visible)
  return () => {
    window.removeEventListener('focus', visible)
    document.removeEventListener('visibilitychange', visible)
  }
}

export function usePrograms(active?: string, all = false) {
  const profile = useAppStoreKey('activeOrcaProfileId')
  const key = JSON.stringify([profile, active, all])
  const [snapshot, set] = useState<{ key: string; groups: ProgramGroup[] }>()
  useEffect(() => {
    const api = window.api?.loupist
    if (!api?.programs || (!active && !all)) {
      return
    }
    const request = { version: 0 }
    const groups = new Map<string, ProgramGroup>()
    const updates = new Set<string>()
    const publish = () => set({ key, groups: [...groups.values()] })
    async function refresh(workspace: string, invalidate = false) {
      const group: ProgramGroup = { workspace }
      groups.set(workspace, group)
      const items = await readPrograms(
        JSON.stringify([profile, workspace]),
        () => api!.programs({ program: 'list', selector: `id:${workspace}` }),
        invalidate
      )
      if (groups.get(workspace) !== group) {
        return
      }
      groups.set(workspace, {
        workspace,
        items,
        failed: items === undefined,
        retry: () => void refresh(workspace, true)
      })
      if (workspace !== active && items?.length === 0) {
        groups.delete(workspace)
      }
      publish()
    }
    async function load(invalidate = false) {
      const id = ++request.version
      updates.clear()
      if (active) {
        void refresh(active, invalidate)
      }
      if (!all) {
        return
      }
      const others = await readWorkspaces(
        JSON.stringify(profile),
        () => api!.programWorkspaces(),
        invalidate
      )
      if (id !== request.version) {
        return
      }
      const keys = new Set(others)
      for (const workspace of groups.keys()) {
        if (workspace !== active && !updates.has(workspace) && !keys.has(workspace)) {
          groups.delete(workspace)
        }
      }
      if (!others) {
        groups.set('', { workspace: '', failed: true, retry: () => void load(true) })
      }
      for (const workspace of keys) {
        if (workspace !== active && !updates.has(workspace)) {
          void refresh(workspace, invalidate)
        }
      }
      publish()
    }
    const off = api.subscribe((n) => {
      if (n.domain === 'programs' && (n.workspace === active || all) && isWindowVisible()) {
        updates.add(n.workspace)
        void refresh(n.workspace, true)
      }
    })
    const stop = refreshOnReturn(() => void load(true))
    void load()
    return () => {
      request.version++
      groups.clear()
      off()
      stop()
    }
  }, [active, all, profile, key])
  return snapshot?.key === key ? snapshot.groups : undefined
}

export function useWorkspaceAutomationCount(scope: Context) {
  const { workspace, host, kind, owner } = scope
  const local = host === 'local' && kind === 'project'
  const programs = usePrograms(local ? workspace : undefined)?.[0]
  const profile = useAppStoreKey('activeOrcaProfileId')
  const target = useAppStoreKey(
    'runtimeEnvironments',
    useShallow((runtimeEnvironments) => {
      const listed = getAutomationListedTargetFromHostId(host, { runtimeEnvironments })
      return listed.kind === 'local'
        ? listed
        : {
            ...listed,
            pairingRevision: automationRuntimePairingRevision(
              runtimeEnvironments,
              listed.environmentId
            )
          }
    })
  )
  const authority = JSON.stringify([profile, target])
  const key = JSON.stringify([authority, workspace, host, kind, owner])
  const [snapshot, set] = useState<{ key: string; count?: number }>()
  useEffect(() => {
    const request = { version: 0 }
    const refresh = (invalidate = false) => {
      const id = ++request.version
      void readAutomations(authority, () => listAutomationsForTarget(target), invalidate).then(
        (rows) => {
          if (id === request.version) {
            const scope = { workspace, host, kind, owner }
            set({ key, count: rows?.filter((a) => inWorkspace(a, scope)).length })
          }
        }
      )
    }
    refresh()
    const off = subscribeAutomationHostInvalidation(({ authority }) => {
      const matches =
        target.kind === 'environment'
          ? authority.kind === 'runtime' && authority.environmentId === target.environmentId
          : authority.kind === 'desktop'
      if (matches && isWindowVisible()) {
        refresh(true)
      }
    })
    const stop = refreshOnReturn(() => refresh(true))
    return () => {
      request.version++
      off()
      stop()
    }
  }, [key, target, authority, host, workspace, kind, owner])
  const count = snapshot?.key === key ? snapshot.count : undefined
  return count === undefined || (local && !programs?.items)
    ? undefined
    : count + (programs?.items?.length ?? 0)
}
