import type { LensHost } from './lens-wiki/service'
import { randomUUID } from 'node:crypto'
import { key, requireThat } from './contract'
import { watchlistScope } from './investment-storage'
import { resolveWatchOwner } from './watchlist-owner'
import { marketReader, type MarketReader } from './bot-market-read'
import { workspaceKnowledgeClient, type WorldContext } from './desktop-knowledge-graph'
import { configurationLifetime } from './world/publisher'
import { getCanonicalUserDataPath } from '../persistence/loading-store/user-data-path'
import { readStoreInstallationId } from '../runtime/hosts/platform-probe/host-descriptor'
import type { mainProcessState } from '../startup/main-process-state'
import type { RpcContext } from '../runtime/rpc/core'
import { getActiveRpcAgentSessionId } from '../runtime/rpc/callers/active-call'
import { isRecordedStructuredWorkerSession } from '../runtime/orchestration/terminal-authority/structured-sessions/structured-worker-authority'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { hasActiveSessionCallerCredential } from '../runtime/agent-session/environment/session-caller-tokens'
import { agentSessionOwnerObservationIsLive } from '../../shared/agent-session/lifecycle/leases/agent-session-lease-adjudication'

export type Access = Awaited<ReturnType<typeof workspaceAccess>>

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
  const scope = key('workspace', project, workspace, instance, binding.directory)
  return {
    runtime,
    binding,
    directory,
    profile,
    scope,
    project,
    projectName: 'displayName' in owner ? owner.displayName : binding.directory,
    projectId: owner.id.startsWith('[') ? key('workspace.project', project) : owner.id,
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
  lookup?: RpcContext
): Promise<Access> {
  const reader =
    lookup && selector === 'id:@source'
      ? await marketReader(lookup, { action: 'knowledge-lookup', selector })
      : undefined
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
    sessionAuthenticated: () => false,
    session: undefined
  }
}

export async function workspaceAccess(
  state: typeof mainProcessState,
  selector: string,
  attached: () => boolean,
  ctx?: RpcContext
) {
  const { runtime, binding, ...base } = await resolveWorkspaceBinding(state, selector, attached)
  const { workspace } = base
  const caller = ctx?.orchestrationCaller
  const hasSessionClaim = Boolean(
    ctx &&
    (getActiveRpcAgentSessionId() ||
      ctx.orchestrationCompatibilityEvidence?.structuredSession ||
      ctx.orchestrationCompatibilityEvidence?.sessionCallerToken)
  )
  requireThat(
    !ctx ||
      (!ctx.plugin &&
        ctx.runtime === runtime &&
        !ctx.signal?.aborted &&
        caller?.kind !== 'peer' &&
        (!hasSessionClaim || caller)),
    'denied'
  )
  requireThat(caller?.kind !== 'peer', 'denied')
  const session = caller?.sessionId
  const verifiedLaunch = caller?.kind !== 'peer' ? caller?.verifiedLaunch : undefined
  // Never let an incomplete chat claim fall through to local CLI access.
  requireThat(!hasSessionClaim || (session && verifiedLaunch), 'denied')
  requireThat(!session || verifiedLaunch, 'denied')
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
    const db = runtime.getOrchestrationDb()
    return !!(
      db &&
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
      runtime.chatTabPersonOf(session) === 'owner' &&
      !runtime.teammateChatTabSessionIds().has(session) &&
      !isRecordedStructuredWorkerSession(session, db)
    )
  }
  requireThat(current(), 'denied')
  const sessionAuthenticated = () => Boolean(session && current() && verifiedLaunch)
  return {
    ...base,
    current,
    sessionAuthenticated,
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
    scopeKey: access.project,
    access: { ...access, current },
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
