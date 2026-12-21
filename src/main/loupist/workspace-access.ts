import { workspaceSessionCheck } from './workspace-session-check'
import type { LensHost } from './lens-wiki/service'
import { randomUUID } from 'node:crypto'
import { key, requireThat } from './contract'
import { projectData } from './project-data'
import { watchlistScope } from './investment-storage'
import { resolveWatchOwner } from './watchlist-owner'
import {
  investmentCaller,
  marketReader,
  type MarketReader,
  type RoomAction
} from './bot-market-read'
import { workspaceKnowledgeClient, type WorldContext } from './desktop-knowledge-graph'
import { configurationLifetime } from './world/publisher'
import { getCanonicalUserDataPath } from '../persistence/loading-store/user-data-path'
import { readStoreInstallationId } from '../runtime/hosts/platform-probe/host-descriptor'
import type { mainProcessState } from '../startup/main-process-state'
import type { RpcContext } from '../runtime/rpc/core'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { hasActiveSessionCallerCredential } from '../runtime/agent-session/environment/session-caller-tokens'
import { agentSessionOwnerObservationIsLive } from '../../shared/agent-session/lifecycle/leases/agent-session-lease-adjudication'

type ResolvedAccess = Awaited<ReturnType<typeof workspaceAccess>>
export type Access = Omit<ResolvedAccess, 'direct' | 'coordinator'> &
  Pick<MarketReader, 'direct' | 'coordinator'>

async function resolveWorkspaceBinding(
  state: typeof mainProcessState,
  selector: string,
  attached: () => boolean,
  reader?: MarketReader
) {
  const { store, activeOrcaProfile: active } = state
  const { runtime } = state.core
  requireThat(active && store && runtime && attached(), 'denied')
  const binding = await resolveWatchOwner(runtime, store, selector, reader)
  const { workspace, owner, instance } = binding
  const { profile, profileDirectory: directory } = active
  const installation = await readStoreInstallationId(
    runtime.getRuntimeId(),
    getCanonicalUserDataPath()
  )
  requireThat(installation, 'denied')
  const project = watchlistScope(installation, profile, 'project', owner)
  const data = await projectData(directory, installation, profile, {
    ...binding,
    current: () => attached() && binding.current()
  })
  const scope = key('workspace', project, workspace, instance, binding.directory)
  return {
    runtime,
    binding,
    directory,
    profile,
    scope,
    project,
    projectName: 'displayName' in owner ? owner.displayName : binding.directory,
    data,
    projectId: data.projectId,
    owner,
    workspace,
    instance,
    installation,
    cwd: binding.directory
  }
}

/** Room ownership has no session attribution. A saved source is resolved for the calling bot. */
export async function workspaceRoomAccess(
  state: typeof mainProcessState,
  selector: string,
  attached: () => boolean,
  lookup?: RpcContext,
  action: RoomAction = 'source-lookup',
  admitted?: () => boolean
): Promise<Access> {
  const reader = lookup ? await marketReader(lookup, { action, selector }, admitted) : undefined
  return boundRoomAccess(state, selector, attached, reader)
}

export async function boundRoomAccess(
  state: typeof mainProcessState,
  selector: string,
  attached: () => boolean,
  reader?: MarketReader
): Promise<Access> {
  if (selector === 'id:@source') {
    requireThat(reader?.source, 'No linked project is available for this bot.')
  }
  const {
    runtime: _runtime,
    binding,
    ...base
  } = await resolveWorkspaceBinding(state, selector, attached, reader)
  const current = () => Boolean(attached() && binding.current())
  requireThat(current(), 'denied')
  return {
    ...base,
    current,
    direct: reader?.direct,
    coordinator: reader?.coordinator,
    sessionAuthenticated: () => false,
    session: undefined
  }
}

export async function workspaceAccess(
  state: typeof mainProcessState,
  selector: string,
  attached: () => boolean,
  ctx?: RpcContext,
  admitted?: () => boolean
) {
  requireThat(selector !== 'id:@source', 'This command must run inside the linked project.')
  const { runtime, binding, ...base } = await resolveWorkspaceBinding(state, selector, attached)
  const { workspace } = base
  requireThat(!ctx || ctx.runtime === runtime, 'denied')
  const caller = ctx && investmentCaller(ctx)
  const session = caller?.sessionId
  const verifiedLaunch = caller?.verifiedLaunch
  const authorized =
    caller && (await workspaceSessionCheck(runtime, workspace, caller.sessionId, caller))
  const record = session
    ? getStructuredAgentSessionHost()?.deps.store.getConversation(session)
    : undefined
  const current = () => {
    if (!attached() || !binding.current() || ctx?.signal?.aborted) {
      return false
    }
    if (!session) {
      return true
    }
    const row = getStructuredAgentSessionHost()?.deps.store.getConversation(session)
    return !!(
      record &&
      verifiedLaunch &&
      row &&
      row.createdAt === record.createdAt &&
      row.currentFence === record.currentFence &&
      row.currentFence === verifiedLaunch.fence &&
      agentSessionOwnerObservationIsLive(row.ownerObservation) &&
      row.ownerObservation.ownerProcess?.spawnToken === verifiedLaunch.spawnToken &&
      hasActiveSessionCallerCredential(session, verifiedLaunch.spawnToken) &&
      caller?.workspaceId === workspace &&
      row.location.workspaceId === workspace &&
      authorized?.(admitted?.())
    )
  }
  requireThat(current(), 'denied')
  const sessionAuthenticated = () => Boolean(session && current() && verifiedLaunch)
  return {
    ...base,
    current,
    sessionAuthenticated,
    direct: authorized?.direct ?? (!!ctx && !caller && ctx.caller?.kind === 'local-cli'),
    coordinator: authorized?.coordinator,
    session
  }
}

export function lensHost(
  access: Access,
  signal: AbortSignal,
  actor: LensHost['actor'],
  current = access.current
): LensHost {
  return {
    profileDir: access.directory,
    scopeKey: access.data.lens,
    access: { ...access, project: access.data.lens, current },
    signal,
    actor,
    current: () => !signal.aborted && current()
  }
}

export function desktopReader(access: Access, signal: AbortSignal) {
  const { profile, projectId, workspace, instance, installation } = access
  const owner = JSON.stringify(['project', projectId])
  const sessionId = key('knowledge.desktop', access.scope)
  const viewerId = key('knowledge.local.viewer', profile.id, profile.createdAt, installation)
  const epoch = randomUUID()
  return async function read<T>(view: 'world', run: (context: WorldContext) => Promise<T>) {
    const client = workspaceKnowledgeClient()
    requireThat(client, 'missing-binary')
    const stop = new AbortController()
    const lifetime = AbortSignal.any([stop.signal, configurationLifetime(owner), signal])
    const check = () =>
      requireThat(
        !lifetime.aborted && access.current() && workspaceKnowledgeClient() === client,
        'denied'
      )
    check()
    try {
      check()
      const context: WorldContext = {
        profileId: profile.id,
        projectName: access.projectName,
        client,
        signal: lifetime,
        check,
        scope: {
          workspace,
          instance,
          owner,
          viewer: JSON.stringify([profile.id, null, null, null]),
          host: 'local',
          kind: 'project',
          sessionId,
          view
        },
        identity: {
          actor: 'user',
          ownerKind: 'project',
          sessionId,
          epoch,
          storeWorkspaceId: key('knowledge.workspace', workspace, instance),
          principal: {
            hostId: installation,
            projectId,
            workspaceId: workspace,
            viewerId,
            callerKey: key('desktop.reader', sessionId, view, epoch)
          }
        }
      }
      const result = await run(context)
      check()
      return result
    } finally {
      stop.abort()
    }
  }
}
