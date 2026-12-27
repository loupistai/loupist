// The commit of a tab or group move: quiesce the moved tabs, then claims, holders and the layout write in one task.

import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { WindowClaimMutationResult } from '../../../shared/window-ownership/window-claim-mutations'
import {
  MAIN_WINDOW_KEY,
  workspaceIdentityOf,
  type GroupWindowClaim,
  type WindowClaims,
  type WindowOwnershipView,
  type WindowWorkspaceRef,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import { ownerOfGroup } from '../../../shared/window-ownership/window-group-claims'
import { landingCommand } from '../../../shared/window-ownership/window-group-layout-moves'
import type { TransferReason } from '../../../shared/window-ownership/window-ownership-contracts'
import type { LayoutClientVisibility } from '../../../shared/workspace-layout/client-views/workspace-layout-client-visibility'
import type {
  LayoutApplyReply,
  LayoutCommandResult
} from '../../../shared/workspace-layout/workspace-layout-command-types'
import type { WorkspaceLayout } from '../../../shared/workspace-layout/workspace-layout-model'
import { commitOwnershipTransferSync } from './window-ownership-commit'
import { ownershipLevelsOf, pruneMissingGroupClaims } from './window-group-ownership'
import type { WindowLayoutCommand } from '../terminal/layout/runtime-layout-apply'
import type { WindowOwnershipState } from './window-ownership-state'
import type { GroupTransferContext, HeldInput } from './window-group-quiesce'

export { joinable, moveSteps } from './window-group-tab-steps'
export {
  finishHeld,
  quiesceTabs,
  reportQuiesceTabsFailure,
  type GroupTransferContext,
  type HeldInput,
  type QuiesceTabsFailure
} from './window-group-quiesce'

/** A command main applies inside a group commit; renames never move a tab. */
export type GroupLayoutCommand = Exclude<WindowLayoutCommand, { type: 'renameTabs' }>

export type Committed = { ok: true } | { ok: false; code: 'commit_failed' | 'target_failed' }

export type CommitExtra = {
  /** The sender's share when a client's command runs as a transfer. */
  readonly visibility?: LayoutClientVisibility
  /** Read inside the commit, after `mutate` ran. */
  readonly targetView?: () =>
    | { readonly windowKey: string; readonly view: WindowOwnershipView }
    | undefined
  /** A window the commit gives tabs to: dead before or inside the write, nothing is written. */
  readonly liveTarget?: string
  /** Optional revalidation run right before committing (e.g. crash recovery aborts if renderer recovered). */
  readonly beforeCommit?: () => boolean
}

export function noClaimChange(windows: readonly WindowClaims[]): WindowClaimMutationResult {
  return { windows, windowsToClose: [], affectedWindowKeys: [] }
}

export function ownerOfWorkspace(state: WindowOwnershipState, ws: WorkspaceIdentity): string {
  return state.applied.get(ws) ?? MAIN_WINDOW_KEY
}

/** The landing rule for `tabIds` in a window as it is now. */
export function landingIn(
  { state, ports }: GroupTransferContext,
  ws: WorkspaceIdentity,
  windowKey: string,
  layout: WorkspaceLayout,
  tabIds: readonly string[],
  returnTo?: GroupWindowClaim['returnTo']
) {
  const levels = ownershipLevelsOf(state)
  return landingCommand(
    layout,
    tabIds,
    {
      draws: (groupId) => ownerOfGroup(levels, ws, groupId) === windowKey,
      activeGroupId:
        windowKey === ownerOfWorkspace(state, ws)
          ? ports.layout.activeGroupOfOwner?.(ws)
          : state.viewsByWindow.get(windowKey)?.split?.activeGroupId
    },
    returnTo
  )
}

/**
 * Where a strip moved as a whole goes back to. One already out keeps its address. Else it is a split of its
 * own, named by its own id, if a strip beside it is still in its window or left as a split of its own.
 */
export function returnToOf(
  state: WindowOwnershipState,
  ws: WorkspaceIdentity,
  layout: WorkspaceLayout,
  groupId: string
): GroupWindowClaim['returnTo'] {
  const windowOf = (id: string) => ownerOfGroup(ownershipLevelsOf(state), ws, id)
  const addressOf = (id: string) =>
    claimedGroupsOf(state, windowOf(id)).find((claim) => claim.groupId === id)?.returnTo
  const isSplit = layout.groups.some(
    ({ id }) =>
      id !== groupId && (windowOf(id) === windowOf(groupId) || addressOf(id)?.groupId === id)
  )
  return addressOf(groupId) ?? (isSplit ? { groupId, beforeTabId: null } : undefined)
}

export function claimedGroupsOf(
  state: WindowOwnershipState,
  windowKey: string
): GroupWindowClaim[] {
  return (state.claimsByWindow.get(windowKey) ?? []).filter(
    (claim): claim is GroupWindowClaim => claim.kind === 'group'
  )
}

/** The group a tab window shows: its active group, else its first held group. */
export function activeGroupOf(
  state: WindowOwnershipState,
  windowKey: string,
  layout: WorkspaceLayout
) {
  const held = new Set(claimedGroupsOf(state, windowKey).map((claim) => claim.groupId))
  const active = state.viewsByWindow.get(windowKey)?.split?.activeGroupId
  if (active && held.has(active) && layout.groups.some((group) => group.id === active)) {
    return active
  }
  return layout.groups.find((group) => held.has(group.id))?.id
}

/**
 * The commit run inside a layout write (or alone when nothing in the layout moves): re-applies `mutate`
 * to the live claims, prunes claims on groups the write removed, and re-resolves this workspace's
 * holders against the written layout. Never throws: a throw inside a layout write freezes saving.
 */
function commitGroups(
  ctx: GroupTransferContext,
  ws: WorkspaceIdentity,
  written: WorkspaceLayout | undefined,
  mutate: (current: readonly WindowClaims[]) => WindowClaimMutationResult,
  held: HeldInput,
  reason: TransferReason,
  extra: CommitExtra & {
    insideLayoutWrite: boolean
    checkBrowserClose?: HeldInput['checkBrowserClose']
  }
): Committed {
  const { state, ports } = ctx
  const previousRead = state.readWorkspace
  const layouts = new Map<WorkspaceIdentity, WorkspaceLayout>()
  if (written) {
    layouts.set(ws, written)
    // The stream's cache still holds the pre-write layout until the write ends.
    state.readWorkspace = (key) => (key === ws ? written : previousRead(key))
  }
  try {
    if (extra.beforeCommit && !extra.beforeCommit()) {
      return { ok: false, code: 'commit_failed' }
    }
    const result = commitOwnershipTransferSync({
      state,
      ports,
      mutate: (current) => {
        const mutated = mutate(current)
        const pruned = pruneMissingGroupClaims(mutated.windows, layouts)
        return {
          windows: pruned.windows,
          windowsToClose: [...new Set([...mutated.windowsToClose, ...pruned.windowsToClose])],
          affectedWindowKeys: [
            ...new Set([...mutated.affectedWindowKeys, ...pruned.affectedWindowKeys])
          ]
        }
      },
      heldInputByPty: held.byPty,
      deliveredHeldPtys: held.delivered,
      reason,
      insideLayoutWrite: extra.insideLayoutWrite,
      checkBrowserClose: extra.checkBrowserClose,
      forceHolderSync: [ws],
      ...(extra.liveTarget ? { requiredLiveTargetWindowKey: extra.liveTarget } : {}),
      ...(extra.targetView ? { resolveTargetView: extra.targetView } : {})
    })
    if (result.ok) {
      return { ok: true }
    }
    return { ok: false, code: result.code === 'target_failed' ? 'target_failed' : 'commit_failed' }
  } catch (error) {
    console.warn('[window-ownership] group commit failed:', error)
    return { ok: false, code: 'commit_failed' }
  } finally {
    state.readWorkspace = previousRead
  }
}

/** Apply `command` with the ownership commit inside its write; no command commits claims alone. */
export async function runCommit(
  ctx: GroupTransferContext,
  ws: WorkspaceIdentity,
  command: GroupLayoutCommand | null,
  mutate: (
    current: readonly WindowClaims[],
    result: LayoutCommandResult | null
  ) => WindowClaimMutationResult,
  held: HeldInput,
  reason: TransferReason,
  extra: CommitExtra = {}
): Promise<Committed & { result?: LayoutCommandResult; reply?: LayoutApplyReply }> {
  if (!command) {
    return commitGroups(ctx, ws, undefined, (current) => mutate(current, null), held, reason, {
      ...extra,
      checkBrowserClose: held.checkBrowserClose,
      insideLayoutWrite: false
    })
  }
  const apply = ctx.ports.layout.applyInCommit
  if (!apply) {
    return { ok: false, code: 'commit_failed' }
  }
  // Re-validated after every wait: a target that died or started closing during quiesce gets nothing written.
  if (
    extra.liveTarget &&
    (!ctx.ports.windows.isLive(extra.liveTarget) || ctx.state.closingWindows.has(extra.liveTarget))
  ) {
    return { ok: false, code: 'target_failed' }
  }
  // The remote server persists the layout before invoking our commit callback.
  if (held.checkBrowserClose && !held.checkBrowserClose()) {
    return { ok: false, code: 'commit_failed' }
  }
  let committed: Committed | undefined
  const reply = await apply(
    ws,
    command,
    // Layout, claims and holders change together: a failed commit vetoes the write.
    (result, written) => {
      committed = commitGroups(
        ctx,
        ws,
        written,
        (current) => mutate(current, result),
        held,
        reason,
        {
          ...extra,
          insideLayoutWrite: true
        }
      )
      return committed.ok
    },
    extra.visibility
  )
  if (!reply.ok) {
    return { ok: false, code: committed?.ok === false ? committed.code : 'commit_failed', reply }
  }
  const result = reply.result
  // A write that changed nothing publishes no frame, so the commit runs (and publishes) on its own.
  committed ??= commitGroups(
    ctx,
    ws,
    undefined,
    (current) => mutate(current, result),
    held,
    reason,
    {
      ...extra,
      insideLayoutWrite: false
    }
  )
  return { ...committed, reply, result }
}

export function groupClaim(
  hostId: ExecutionHostId,
  workspaceKey: string,
  groupId: string,
  returnTo?: GroupWindowClaim['returnTo']
): GroupWindowClaim {
  return {
    kind: 'group',
    hostId,
    workspaceKey,
    groupId,
    ...(returnTo ? { returnTo } : {})
  }
}

/** The window a user's move ends in shows the tab, or the one it already had on the same file. */
export function showInFront(
  ctx: GroupTransferContext,
  ref: WindowWorkspaceRef,
  windowKey: string,
  tab: WorkspaceLayout['tabs'][number] | undefined
): void {
  const ws = workspaceIdentityOf(ref.hostId, ref.workspaceKey)
  const tabs = ctx.ports.layout.readWorkspace?.(ws)?.tabs
  const shown =
    tab &&
    (tabs?.find(({ id }) => id === tab.id) ??
      tabs?.find(({ kind, entityId }) => kind === tab.kind && entityId === tab.entityId))
  if (shown) {
    const leafId = ctx.ports.layout.activePaneOfTab?.(ws, shown.entityId)
    ctx.ports.windows.selectWorkspace?.(windowKey, ref, {
      tabId: shown.id,
      ...(leafId ? { leafId } : {})
    })
  }
}
