import { useEffect, useState } from 'react'
import { useAppStore } from '@/store'
import type { Context } from '../investment/investment-context'
import type { Program } from '../../../../shared/rpc-contract/program-params'
import { isSignalTrigger } from '../../../../shared/automation-event-triggers'
import type { Automation } from '../../../../shared/automations/automation-definition'
import { toSshExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { AUTOMATIONS_CHANGED_EVENT } from './events/automations-changed-window-event'
import {
  getAutomationListedTargetFromHostId,
  listAutomationsForTarget
} from './hosts/automation-host-client'

export function inWorkspace(a: Automation, scope: Context, roomBotId?: string) {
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
export function usePrograms(active?: string, all = false) {
  const [snapshot, set] = useState<{ active?: string; all: boolean; groups: ProgramGroup[] }>()
  useEffect(() => {
    const api = window.api?.loupist
    if (!api?.programs || (!active && !all)) {
      return
    }
    const request = { version: 0 }
    const groups = new Map<string, ProgramGroup>()
    async function refresh(workspace: string) {
      const group: ProgramGroup = { workspace }
      groups.set(workspace, group)
      const items = await api!
        .programs({ program: 'list', selector: `id:${workspace}` })
        .catch(() => undefined)
      if (groups.get(workspace) !== group) {
        return
      }
      groups.set(workspace, {
        workspace,
        items,
        failed: items === undefined,
        retry: () => void refresh(workspace)
      })
      if (workspace !== active && items?.length === 0) {
        groups.delete(workspace)
      }
      set({ active, all, groups: [...groups.values()] })
    }
    async function load() {
      const id = ++request.version
      const others = all ? await api!.programWorkspaces().catch(() => undefined) : []
      if (id !== request.version) {
        return
      }
      const keys = new Set(active ? [active, ...(others ?? [])] : others)
      groups.clear()
      if (!others) {
        groups.set('', { workspace: '', failed: true, retry: () => void load() })
      }
      if (!keys.size) {
        set({ active, all, groups: [...groups.values()] })
      }
      for (const workspace of keys) {
        void refresh(workspace)
      }
    }
    const off = api.subscribe((n) => {
      if (n.domain === 'programs' && (n.workspace === active || all)) {
        void refresh(n.workspace)
      }
    })
    window.addEventListener('focus', load)
    void load()
    return () => {
      request.version++
      groups.clear()
      off()
      window.removeEventListener('focus', load)
    }
  }, [active, all])
  return snapshot?.active === active && snapshot?.all === all ? snapshot.groups : undefined
}

export function useWorkspaceAutomationCount(scope: Context) {
  const { workspace, host, kind } = scope
  const local = host === 'local' && kind === 'project'
  const programs = usePrograms(local ? workspace : undefined)?.[0]
  const [count, set] = useState<number>()
  useEffect(() => {
    const request = { version: 0 }
    const refresh = () => {
      const id = ++request.version
      void listAutomationsForTarget(
        getAutomationListedTargetFromHostId(host, useAppStore.getState())
      ).then(
        (rows) => {
          if (id === request.version) {
            set(rows.filter((a) => inWorkspace(a, scope)).length)
          }
        },
        () => {
          if (id === request.version) {
            set(undefined)
          }
        }
      )
    }
    refresh()
    window.addEventListener(AUTOMATIONS_CHANGED_EVENT, refresh)
    window.addEventListener('focus', refresh)
    return () => {
      request.version++
      window.removeEventListener(AUTOMATIONS_CHANGED_EVENT, refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [host, scope])
  return count === undefined || (local && !programs?.items)
    ? undefined
    : count + (programs?.items?.length ?? 0)
}
