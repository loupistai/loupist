import { requireCurrentRoot } from '../../../../shared/loupist/upgrade/inventory'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { getRuntimeMetadataPath } from '../../../../shared/remote-runtime/bootstrap/runtime-bootstrap'
import { getActiveProfileStateLocation } from '../offline-access/profile-state-active-location'
import type { MessagePort } from 'node:worker_threads'
import product from '../../../../shared/app-lifecycle/identity/loupist-product.json'
import { isAbsolute, join } from 'node:path'
import {
  isProfileStateRecoveryCommandError,
  profileStateRecoveryRequestSchema,
  type ProfileStateRecoveryResponse
} from '../../../../shared/orca-profiles/profile-state-recovery-command'
import { acquireProfileStateMaintenance } from '../access/profile-state-access'
import { rollbackProfileState } from './profile-state-recovery-command'

export async function recoverProfileInWorker(
  port: MessagePort,
  raw: unknown
): Promise<ProfileStateRecoveryResponse> {
  try {
    const parsed = profileStateRecoveryRequestSchema.safeParse(raw)
    if (!parsed.success || !isAbsolute(parsed.data.userDataPath)) {
      return {
        ok: false,
        code: 'invalid_argument',
        message: 'Invalid profile-state recovery request.'
      }
    }
    const { selector, profileId, cliParentPid } = parsed.data
    const requestedRoot = parsed.data.userDataPath
    const userDataPath = realpathSync(requestedRoot)
    const maintenance = acquireProfileStateMaintenance(userDataPath)
    try {
      requireCurrentRoot(userDataPath)
      const indexPath = join(userDataPath, 'orca-profile-index.json')
      const copies = [indexPath, `${indexPath}.bak`].map((path) => [path, readCopy(path)] as const)
      const selected = getActiveProfileStateLocation(userDataPath, profileId)
      function checkOwnership(): void {
        maintenance.assertActive()
        if (cliParentPid !== undefined) {
          if (process.ppid !== cliParentPid) {
            throw new Error('Recovery CLI parent exited.')
          }
          process.kill(cliParentPid, 0)
        }
        if (
          realpathSync(requestedRoot) !== userDataPath ||
          lstatSync(join(userDataPath, product.profileLockFile), { throwIfNoEntry: false }) ||
          lstatSync(getRuntimeMetadataPath(userDataPath), { throwIfNoEntry: false })
        ) {
          throw new Error('Stop the runtime and verify the profile directory before recovery.')
        }
        if (
          !selected ||
          copies.some(([path, original]) => readCopy(path) !== original) ||
          getActiveProfileStateLocation(userDataPath, profileId)?.profileId !== selected.profileId
        ) {
          throw new Error('The selected profile is missing or changed during recovery.')
        }
        maintenance.assertProfile(selected.profileId, selected.dataFile, selected.databaseFile)
      }
      // The CLI must repeat the stopped-runtime check while maintenance excludes new owners.
      const approved = await new Promise<boolean>((resolve) => {
        // Only the approval wait is bounded. Never terminate a restore in progress.
        const timer = setTimeout(() => resolve(false), 30_000)
        function decide(decision: unknown): void {
          clearTimeout(timer)
          resolve(decision === true)
        }
        port.once('message', decide)
        port.once('messageerror', () => decide(false))
        port.once('close', () => decide(false))
        port.postMessage({ kind: 'locked' })
      })
      if (!approved) {
        return { ok: false, code: 'runtime_error', message: 'Profile recovery was not approved.' }
      }
      checkOwnership()
      return {
        ok: true,
        result: rollbackProfileState(userDataPath, selector, maintenance, profileId, checkOwnership)
      }
    } finally {
      maintenance.release()
    }
  } catch (error) {
    return {
      ok: false,
      code: isProfileStateRecoveryCommandError(error) ? error.code : 'runtime_error',
      message: error instanceof Error ? error.message : String(error)
    }
  }
}

function readCopy(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) {
    return undefined
  }
  if (!stat.isFile()) {
    throw new Error('Profile recovery requires a regular index file.')
  }
  return readFileSync(path, 'utf8')
}
