/** Cancelled ShipIt requests block later staging (#14732). Clear shared bundle-cache leftovers only under the install lock, with no other live staging owner or running ShipIt. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { lstat, readdir } from 'node:fs/promises'
import { rm as rmAsarTransparent } from '../../filesystem/asar-transparent-fs'
import {
  isProcessAlive,
  macCoordinationRoot
} from '../../../shared/remote-runtime/serve-supervisor/serve-bundle-coordination'
import {
  isShipItRunningForBundleId,
  listProcessCommands
} from '../../../shared/desktop-distribution/macos/shipit-process-listing'
import { LOCAL_BUILD_COMPATIBILITY_CONTRACT } from '../../../shared/remote-runtime/orcad-distribution/local-build-compatibility-contract'
import { recordUpdaterLifecycle } from '../updater-lifecycle-diagnostics'
import { hasAnyUnsettledNativeAttempt } from './consent-staging'
import {
  acquireShipItInstallLock,
  inspectMacProcess,
  otherLiveShipItOwners,
  registerShipItOwner,
  releaseOwnShipItOwner,
  releaseThisProcessShipItOwners,
  shipItInstallLockPath,
  shipItStagingOwnersDir,
  type InspectedProcess
} from './shipit-owner-lock'

export {
  releaseOwnShipItOwner,
  releaseThisProcessShipItOwners,
  shipItInstallLockPath,
  shipItStagingOwnersDir
}

export type ShipItStagingDeps = {
  bundleId: string
  cacheDir: string
  coordinationDir: string
  pid: number
  uid?: number
  execPath?: string
  registerOwner?: boolean
  isProcessAlive: (pid: number) => boolean
  listProcesses: () => Promise<string | null>
  inspectProcess?: (pid: number) => Promise<InspectedProcess | null>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export type ShipItSkipReason = 'locked' | 'owner-live' | 'installer-running' | 'installer-unknown'

export type ShipItStagingResult =
  | { kind: 'clean'; releaseOwner?: () => Promise<void> }
  | { kind: 'recovered'; removed: string[]; releaseOwner?: () => Promise<void> }
  | { kind: 'cleanup-failed'; errno?: string; releaseOwner?: () => Promise<void> }
  | { kind: 'skipped'; reason: ShipItSkipReason }

export type LoupistShipItPrepOutcome = {
  outcome: 'clean' | 'recovered' | 'cleanup-failed' | 'skipped' | 'failed'
  reason?: ShipItSkipReason
  removed?: string[]
  errno?: string
  releaseOwner?: () => Promise<void>
}

export type LoupistShipItPrepOptions = {
  registerOwner?: boolean
  overrides?: {
    bundleId?: string
    cacheDir?: string
    coordinationDir?: string
  }
}

const SHIPIT_STATE_FILE = 'ShipItState.plist'
const STAGED_UPDATE_PATTERN = /^update\.[A-Za-z0-9]+$/

async function verifyPrivateCacheDir(
  cacheDir: string,
  expectedUid: number | undefined
): Promise<boolean> {
  try {
    const info = await lstat(cacheDir)
    if (!info.isDirectory()) {
      throw new Error('Unsafe ShipIt cache directory')
    }
    if (process.platform !== 'win32' && expectedUid !== undefined && info.uid !== expectedUid) {
      throw new Error('ShipIt cache directory owner mismatch')
    }
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false
    }
    throw error
  }
}

async function leftoverNames(cacheDir: string, expectedUid: number | undefined): Promise<string[]> {
  if (!(await verifyPrivateCacheDir(cacheDir, expectedUid))) {
    return []
  }
  const names = await readdir(cacheDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return []
    }
    throw error
  })
  return names.filter((name) => name === SHIPIT_STATE_FILE || STAGED_UPDATE_PATTERN.test(name))
}

function readErrno(error: unknown): string | undefined {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[A-Z][A-Z0-9_]{1,24}$/.test(error.code)
  ) {
    return error.code
  }
  return undefined
}

/** Always coordinate under install.lock and check owners/ShipIt even when the cache is empty. */
export async function prepareShipItStaging(deps: ShipItStagingDeps): Promise<ShipItStagingResult> {
  const release = await acquireShipItInstallLock(deps)
  if (!release) {
    return { kind: 'skipped', reason: 'locked' }
  }
  try {
    if ((await otherLiveShipItOwners(deps)).length > 0) {
      return { kind: 'skipped', reason: 'owner-live' }
    }
    const listing = await deps.listProcesses()
    if (listing === null) {
      return { kind: 'skipped', reason: 'installer-unknown' }
    }
    if (isShipItRunningForBundleId(listing, deps.bundleId)) {
      return { kind: 'skipped', reason: 'installer-running' }
    }
    if ((await otherLiveShipItOwners(deps)).length > 0) {
      return { kind: 'skipped', reason: 'owner-live' }
    }
    const releaseOwner = deps.registerOwner === false ? undefined : await registerShipItOwner(deps)
    const expectedUid = deps.uid ?? process.getuid?.()
    try {
      const removed = (await leftoverNames(deps.cacheDir, expectedUid)).sort()
      if (removed.length === 0) {
        return { kind: 'clean', releaseOwner }
      }
      for (const name of removed) {
        await rmAsarTransparent(join(deps.cacheDir, name), { recursive: true, force: true })
      }
      return { kind: 'recovered', removed, releaseOwner }
    } catch (error) {
      return { kind: 'cleanup-failed', errno: readErrno(error), releaseOwner }
    }
  } finally {
    await release()
  }
}

function isPackagedMacProductionBundle(): boolean {
  if (
    process.platform !== 'darwin' ||
    Boolean(process.defaultApp) ||
    !process.execPath.includes('.app/Contents/MacOS/')
  ) {
    return false
  }
  if (process.versions.electron) {
    return !/Electron\.app\/Contents\/MacOS\//.test(process.execPath)
  }
  return false
}

/** Packaged macOS production only (unless explicit disposable overrides are provided). */
export function prepareLoupistShipItStaging(
  options?: LoupistShipItPrepOptions
): Promise<LoupistShipItPrepOutcome> | null {
  const overrides = options?.overrides
  if (!overrides && !isPackagedMacProductionBundle()) {
    return null
  }
  if (!overrides && hasAnyUnsettledNativeAttempt()) {
    return Promise.resolve({ outcome: 'skipped', reason: 'owner-live' })
  }
  const home = homedir()
  const bundleId = overrides?.bundleId ?? LOCAL_BUILD_COMPATIBILITY_CONTRACT.appId
  const cacheDir = overrides?.cacheDir ?? join(home, 'Library', 'Caches', `${bundleId}.ShipIt`)
  const coordinationDir =
    overrides?.coordinationDir ?? join(macCoordinationRoot(home), 'bundle-coordination')
  return prepareShipItStaging({
    bundleId,
    cacheDir,
    coordinationDir,
    pid: process.pid,
    registerOwner: options?.registerOwner ?? true,
    isProcessAlive,
    listProcesses: listProcessCommands,
    inspectProcess: inspectMacProcess
  }).then(
    (result): LoupistShipItPrepOutcome => {
      if (result.kind !== 'clean') {
        recordUpdaterLifecycle('macos_shipit_leftovers', {
          outcome: result.kind,
          detail:
            result.kind === 'recovered'
              ? result.removed.join(', ')
              : result.kind === 'skipped'
                ? result.reason
                : (result.errno ?? 'cleanup-failed')
        })
      }
      if (result.kind === 'skipped') {
        return { outcome: 'skipped', reason: result.reason }
      }
      if (result.kind === 'recovered') {
        return { outcome: 'recovered', removed: result.removed, releaseOwner: result.releaseOwner }
      }
      if (result.kind === 'cleanup-failed') {
        return { outcome: 'cleanup-failed', errno: result.errno, releaseOwner: result.releaseOwner }
      }
      return { outcome: 'clean', releaseOwner: result.releaseOwner }
    },
    (error: unknown): LoupistShipItPrepOutcome => {
      const errno = readErrno(error)
      recordUpdaterLifecycle(
        'macos_shipit_leftovers',
        {
          outcome: 'failed',
          detail: error instanceof Error ? error.name : typeof error,
          ...(errno ? { errno } : {})
        },
        { level: 'warn', message: 'Could not check leftover macOS update state' }
      )
      return { outcome: 'failed', ...(errno ? { errno } : {}) }
    }
  )
}

/** Packaged macOS only. Recovery failure leaves staging unchanged and never escapes to the caller. */
export function prepareThisProcessShipItStaging(): Promise<boolean> | null {
  const prep = prepareLoupistShipItStaging({ registerOwner: true })
  return prep
    ? prep.then((result) => result.outcome === 'skipped' && result.reason === 'installer-running')
    : null
}

export function shipItRequestPath(): string {
  const cache = `${LOCAL_BUILD_COMPATIBILITY_CONTRACT.appId}.ShipIt`
  return join(homedir(), 'Library', 'Caches', cache, SHIPIT_STATE_FILE)
}
