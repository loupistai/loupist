import type { LensHost } from './lens-wiki/service'
import { randomUUID } from 'node:crypto'
import { key, requireThat } from './contract'
import { watchlistScope } from './investment-storage'
import { resolveWatchOwner } from './watchlist-owner'
import { investmentCaller, marketReader, type MarketReader } from './bot-market-read'
import { workspaceKnowledgeClient, type WorldContext } from './desktop-knowledge-graph'
import { configurationLifetime } from './world/publisher'
import { getCanonicalUserDataPath } from '../persistence/loading-store/user-data-path'
import { readStoreInstallationId } from '../runtime/hosts/platform-probe/host-descriptor'
import type { mainProcessState } from '../startup/main-process-state'
import type { RpcContext } from '../runtime/rpc/core'
import { actsForOwner } from '../../shared/bots/bot-acts-for'
import { isBotGroupMemberSession } from '../../shared/bots/bot-group'
import type { OrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import { botOfSession } from '../bots/bot-session-tabs'
import { privateBot } from './investment-bot'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { isPeerCoordinatorAddress } from '../runtime/orchestration/addressing/orchestration-caller-identity'
import { resolveOrcaSessionParty } from '../runtime/orchestration/addressing/orchestration-party'
import { currentRunCoordinatorOrcaSessionId } from '../runtime/orchestration/db/runs/run-coordinator-orca-session'
import { runStarter } from '../bots/team-share/chat-tab-person'
import { chatPaneKey } from '../../shared/agent-session/view/structured-agent-session-projection'
import {
  isRecordedStructuredWorkerSession,
  resolveStructuredWorkerAuthority
} from '../runtime/orchestration/terminal-authority/structured-sessions/structured-worker-authority'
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
      ? await marketReader(lookup, { action: 'source-lookup', selector })
      : undefined
  if (selector === 'id:@source') {
    requireThat(reader?.source, 'No saved workspace is available for this bot.')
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
    sessionAuthenticated: () => false,
    session: undefined
  }
}

function actsOnlyForOwner(stamp: string | null) {
  if (stamp === null) {
    return true
  }
  try {
    const askers: unknown = JSON.parse(stamp)
    return Array.isArray(askers) && actsForOwner(askers)
  } catch {
    return false
  }
}

export function workspaceSessionCheck(
  runtime: OrcaRuntimeService,
  workspace: string,
  session: OrcaSessionId,
  party = resolveOrcaSessionParty(session, runtime.getOrchestrationDb())
) {
  const db = runtime.getOrchestrationDb()
  const { terminalHandle: handle, paneKey, orcaSessionId } = party
  const initial = handle && paneKey ? db.getActiveDispatchForIdentity(handle, paneKey) : undefined
  return () => {
    if (
      runtime.getOrchestrationDb() !== db ||
      runtime.chatTabPersonOf(session) !== 'owner' ||
      runtime.teammateChatTabSessionIds().has(session)
    ) {
      return false
    }
    if (!handle) {
      return !isRecordedStructuredWorkerSession(orcaSessionId, db)
    }
    // Outside a bot home even a teammate's worker appears in the owner's tab list.
    if (!initial || !paneKey) {
      return false
    }
    const worker = resolveStructuredWorkerAuthority(handle, db)
    const dispatch = db.getActiveDispatchForIdentity(handle, paneKey)
    if (
      !worker ||
      worker.running.sessionId !== session ||
      worker.identity.sessionId !== orcaSessionId ||
      worker.identity.worktreeId !== workspace ||
      worker.identity.paneKey !== paneKey ||
      dispatch?.id !== initial.id ||
      dispatch.consumer_generation !== initial.consumer_generation ||
      dispatch.capability_revoked_at !== null ||
      dispatch.process_incarnation !== worker.identity.processIncarnation ||
      dispatch.assignee_orca_session_id !== orcaSessionId ||
      runStarter(dispatch) !== 'owner' ||
      !actsOnlyForOwner(dispatch.acts_for) ||
      dispatch.creator_turn_source === 'connector'
    ) {
      return false
    }
    const run = db.getRun(dispatch.run_id)
    if (
      !run ||
      isPeerCoordinatorAddress(run.coordinator_handle) ||
      (run.coordinator_handle && runtime.teammateOfTerminalHandle(run.coordinator_handle))
    ) {
      return false
    }
    const recipient = currentRunCoordinatorOrcaSessionId(run)
    if (!recipient) {
      return true
    }
    const bot = botOfSession(runtime.bots, recipient)
    return (
      !isBotGroupMemberSession(recipient) &&
      !runtime.getExternalConversationSeam()?.replyTarget(chatPaneKey(recipient)) &&
      (!bot || (!bot.sharedFrom && privateBot(bot)))
    )
  }
}

export async function workspaceAccess(
  state: typeof mainProcessState,
  selector: string,
  attached: () => boolean,
  ctx?: RpcContext
) {
  requireThat(
    selector !== 'id:@source',
    'This command runs in the project. For an owner request use a worker in the selected workspace and omit @source.'
  )
  const { runtime, binding, ...base } = await resolveWorkspaceBinding(state, selector, attached)
  const { workspace } = base
  requireThat(!ctx || ctx.runtime === runtime, 'denied')
  const caller = ctx && investmentCaller(ctx)
  const session = caller?.sessionId
  const verifiedLaunch = caller?.verifiedLaunch
  const authorized = caller && workspaceSessionCheck(runtime, workspace, caller.sessionId, caller)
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
      authorized?.()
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
