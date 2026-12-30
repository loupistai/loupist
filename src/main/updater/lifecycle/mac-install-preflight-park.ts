import { homedir } from 'node:os'
import { LifecycleError } from '../../core-desktop/lifecycle-coordinator'
import { isInstalledBundleReplaced } from '../../startup/quit/installed-bundle-replacement'
import { remainingMacInstances } from '../mac-install/updater-mac-install-preflight'
import { getMacUpdateRunningInstances } from '../mac-install/macos-update-running-instances'
import { describeMacUpdateBlockers } from '../mac-install/mac-browser-sidecar-recovery'
import { macCoordinationRoot } from '../../../shared/remote-runtime/serve-supervisor/serve-bundle-coordination'
import {
  commitServeSupervisorPark,
  getServeSupervisorParkRemainingMs,
  parkServeSupervisorsForInstall
} from './serve-supervisor-install-park'
import { traceLifecycle } from './update-trace'
import type { ConsentHooks } from './update-consent'
import type { RestartDiagnostics } from './release-source'

export async function verifyMacInstallHost(hooks: ConsentHooks, fast: boolean): Promise<void> {
  if (await isInstalledBundleReplaced()) {
    throw new LifecycleError('replaced')
  }
  await (fast && hooks.verifyHostFast ? hooks.verifyHostFast() : hooks.verifyHost())
}

export async function parkOrRefuseMacInstallBlockers(
  diagnostics?: RestartDiagnostics
): Promise<boolean> {
  const pids = await remainingMacInstances().catch((cause) => {
    throw new LifecycleError('probe', cause)
  })
  const park = await parkServeSupervisorsForInstall(process.execPath, pids, {
    macUserDataRoot: macCoordinationRoot(homedir()),
    listBlockers: () => getMacUpdateRunningInstances()
  })
  if (park.kind === 'parked') {
    return true
  }
  if (park.pids.length > 0) {
    const blockers = await describeMacUpdateBlockers(process.execPath, park.pids).catch(() =>
      park.pids.map((pid) => ({ pid, kind: 'unknown' as const }))
    )
    diagnostics?.onBlockers?.(blockers)
    diagnostics?.onStage?.({
      stage: 'preflight',
      reason: 'instance',
      blockerKinds: blockers.map((blocker) => blocker.kind)
    })
    traceLifecycle('instance', blockers.length)
    throw new LifecycleError('instance')
  }
  return false
}

export async function verifyMacFastPreflight(parkedServe: boolean): Promise<void> {
  if (parkedServe) {
    await commitServeSupervisorPark(() => getMacUpdateRunningInstances()).catch((cause) => {
      throw new LifecycleError('instance', cause)
    })
    return
  }
  const pids = await remainingMacInstances().catch((cause) => {
    throw new LifecycleError('probe', cause)
  })
  if (pids.length > 0) {
    throw new LifecycleError('instance')
  }
}

const MIN_PRE_STAGE_PARK_BUDGET_MS = 45_000
const POST_STAGE_PARK_HEADROOM_MS = 40_000

export function resolveMacStageTimeoutMs(
  parkedServe: boolean,
  installOnQuit?: boolean,
  now: () => number = Date.now
): number {
  const baseTimeoutMs = installOnQuit ? 15_000 : 95_000
  if (!parkedServe) {
    return baseTimeoutMs
  }
  const remainingMs = getServeSupervisorParkRemainingMs(now)
  if (remainingMs === null) {
    return baseTimeoutMs
  }
  if (remainingMs < MIN_PRE_STAGE_PARK_BUDGET_MS) {
    throw new LifecycleError('instance')
  }
  const availableForStageMs = remainingMs - POST_STAGE_PARK_HEADROOM_MS
  if (availableForStageMs <= 0) {
    throw new LifecycleError('instance')
  }
  return Math.min(baseTimeoutMs, availableForStageMs)
}
