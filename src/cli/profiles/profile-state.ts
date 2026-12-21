import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { reenterPackagedElectron } from '../runtime/app-launch/packaged-cli-interpreter'
import { isBunCompiledExecutable } from '../../shared/runtime/bun-compiled-executable'
import { z } from 'zod'
import type { CommandHandler } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { rejectRemoteSelectionFlags } from '../dispatch/remote-selection-flag-rejection'
import { getDefaultUserDataPath } from '../runtime/profile/metadata'
import { RuntimeClientError } from '../runtime/connection/types'
import type { RuntimeClient } from '../runtime/client'
import type { RuntimeRpcSuccess } from '../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import { getProfileStateExports } from '../../main/persistence/profile-state/recovery/profile-state-recovery-list'
import { runProfileStateRecoveryWorker } from '../../main/persistence/profile-state/recovery/profile-state-recovery-worker'
import {
  isProfileStateRecoveryCommandError,
  type ProfileStateExportsResult,
  type ProfileStateRollbackResult,
  type ProfileStateRecoverySelector
} from '../../shared/orca-profiles/profile-state-recovery-command'
import {
  canLaunchProfileStateRecovery,
  launchProfileStateRecovery
} from '../runtime/profile/profile-state-recovery-launch'

function localSuccess<TResult>(result: TResult): RuntimeRpcSuccess<TResult> {
  return {
    id: 'local',
    ok: true,
    result,
    _meta: { runtimeId: 'local' }
  }
}

function formatExports(result: ProfileStateExportsResult): string {
  return [
    `profileId: ${result.profileId}`,
    `dataFile: ${result.dataFile}`,
    `databaseFile: ${result.databaseFile}`,
    'JSON exports:',
    ...(result.exportPaths.length > 0 ? result.exportPaths : ['(none)']),
    'SQLite backups:',
    ...(result.backups.length > 0
      ? result.backups.map((backup) => `${backup.id}: ${backup.path}`)
      : ['(none)'])
  ].join('\n')
}

function formatRollback(result: ProfileStateRollbackResult): string {
  return [
    `profileId: ${result.profileId}`,
    result.revision === null ? 'source: current JSON' : `revision: ${result.revision}`,
    ...(result.storage === 'sqlite' && result.backupId === undefined
      ? ['source: current SQLite']
      : []),
    `storage: ${result.storage}`,
    `restored: ${result.restoredPath}`,
    ...(result.repairedSections ?? []).map(formatRepairedSection),
    `quarantine: ${result.quarantineDirectory}`,
    `removedDatabaseFiles: ${result.removedDatabaseFiles.length}`
  ].join('\n')
}

function formatRepairedSection(
  section: NonNullable<ProfileStateRollbackResult['repairedSections']>[number]
): string {
  if ('source' in section) {
    return `repaired ${section.domain}: current runs kept`
  }
  const { domain, backupId, backupCreatedAtMs } = section
  if (backupId === null) {
    return `repaired ${domain}: no readable backup, starts empty`
  }
  const savedAt =
    backupCreatedAtMs === undefined ? '' : ` saved ${new Date(backupCreatedAtMs).toLocaleString()}`
  return `repaired ${domain}: from backup ${backupId}${savedAt}`
}

function rejectProfileStateRemoteSelection(flags: ReadonlyMap<string, string | boolean>): void {
  rejectRemoteSelectionFlags(
    flags,
    'profile-state recovery; it operates on profiles on this machine.'
  )
}

async function assertRecoveryRoot(client: RuntimeClient, root: string): Promise<void> {
  if (client.isRemote || (await realpath(client.userDataPath)) !== root) {
    throw new RuntimeClientError(
      'runtime_error',
      'Profile recovery requires the same local runtime root.'
    )
  }
}

async function requireStoppedRuntime(client: RuntimeClient, root: string): Promise<void> {
  await assertRecoveryRoot(client, root)
  const status = await client.getOfflineRuntimeAdmission()
  await assertRecoveryRoot(client, root)
  if (status.reachable !== false || status.legacyPidRunning !== false || status.pid !== null) {
    throw new RuntimeClientError(
      'runtime_error',
      'Stop Loupist before profile-state rollback so no process can write the SQLite database.'
    )
  }
}

async function cliRecoveryWorkerPath(): Promise<string | undefined> {
  // Bundled orcad and compiled Bun resolve beside their own entry.
  if (
    isBunCompiledExecutable() ||
    basename(__dirname) !== 'profiles' ||
    basename(dirname(__dirname)) !== 'cli'
  ) {
    return undefined
  }
  const main = join(__dirname, '../../main')
  const entry = 'profile-state-backup-worker-entry.js'
  // tsc preserves the source tree. electron-vite replaces out/main with flat worker entries.
  const nested = join(main, 'persistence/profile-state/backup', entry)
  try {
    await stat(nested)
    return nested
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error
    }
    return join(main, entry)
  }
}

function parseRevision(flags: Map<string, string | boolean>): number {
  const rawRevision = flags.get('revision')
  if (typeof rawRevision !== 'string' || rawRevision.length === 0) {
    throw new RuntimeClientError('invalid_argument', 'Profile-state rollback requires --revision.')
  }
  const revision = Number(rawRevision)
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new RuntimeClientError(
      'invalid_argument',
      `Invalid profile-state revision: ${rawRevision}`
    )
  }
  return revision
}

export const PROFILE_STATE_HANDLERS: Record<string, CommandHandler> = {
  'profile state exports': async ({ flags, json }) => {
    rejectProfileStateRemoteSelection(flags)
    const result = await translateRecoveryError(() =>
      getProfileStateExports(getDefaultUserDataPath(), parseProfileId(flags))
    )
    printResult(localSuccess(result), json, formatExports)
  },
  'profile state rollback': async ({ client, flags, json }) => {
    rejectProfileStateRemoteSelection(flags)
    const selector = parseSelector(flags)
    const profileId = parseProfileId(flags)
    reenterPackagedElectron()
    const userDataPath = await realpath(getDefaultUserDataPath())
    await assertRecoveryRoot(client, userDataPath)
    const request = { userDataPath, selector, ...(profileId ? { profileId } : {}) }
    const result = await translateRecoveryError(async () => {
      if (canLaunchProfileStateRecovery()) {
        // The direct Electron child verifies this CLI and runtime evidence under the worker lock.
        return launchProfileStateRecovery(request)
      }
      return runProfileStateRecoveryWorker(
        request,
        () => requireStoppedRuntime(client, userDataPath),
        await cliRecoveryWorkerPath()
      )
    })
    printResult(localSuccess(result), json, formatRollback)
  }
}

function parseSelector(flags: Map<string, string | boolean>): ProfileStateRecoverySelector {
  const selectors = [
    'repair',
    'revision',
    'backup',
    'current-json',
    'current-sqlite',
    'latest-json'
  ] as const
  if (selectors.filter((flag) => flags.has(flag)).length !== 1) {
    throw new RuntimeClientError(
      'invalid_argument',
      'Select exactly one of --repair, --revision, --backup, --current-json, --current-sqlite, or --latest-json.'
    )
  }
  for (const kind of ['repair', 'current-json', 'current-sqlite', 'latest-json'] as const) {
    if (flags.has(kind)) {
      return { kind }
    }
  }
  if (!flags.has('backup')) {
    return { kind: 'json', revision: parseRevision(flags) }
  }
  const backupId = flags.get('backup')
  if (typeof backupId !== 'string' || backupId.length === 0) {
    throw new RuntimeClientError('invalid_argument', 'Profile-state rollback requires --backup.')
  }
  return { kind: 'sqlite', backupId }
}

async function translateRecoveryError<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof RuntimeClientError) {
      throw error
    }
    if (isProfileStateRecoveryCommandError(error)) {
      throw new RuntimeClientError(error.code, error.message)
    }
    throw error
  }
}

function parseProfileId(flags: ReadonlyMap<string, string | boolean>): string | undefined {
  if (!flags.has('profile-id')) {
    return undefined
  }
  const parsed = z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/)
    .safeParse(flags.get('profile-id'))
  if (!parsed.success) {
    throw new RuntimeClientError(
      'invalid_argument',
      'Select a valid profile with --profile-id <id>.'
    )
  }
  return parsed.data
}
