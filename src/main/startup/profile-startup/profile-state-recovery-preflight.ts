import { argvRequestsServeMode } from '../serve-launch/serve-mode-argv'
import { argvRequestsBackgroundOpen } from '../../../shared/app-lifecycle/launch/background-open-argv'
import { writeFileSync, lstatSync } from 'node:fs'
import { loupistProfilePathSync } from '../../../shared/app-lifecycle/identity/loupist-profile'
import { isAbsolute } from 'node:path'
import { app, dialog } from 'electron'
import {
  PROFILE_STATE_DESKTOP_RECOVERY_FLAG,
  PROFILE_STATE_RECOVERY_FLAG,
  PROFILE_STATE_RECOVERY_RESULT_PREFIX,
  ProfileStateRecoveryCommandError,
  isProfileStateRecoveryCommandError,
  profileStateRecoveryRequestSchema,
  type ProfileStateRecoveryRequest,
  type ProfileStateRecoveryResponse
} from '../../../shared/orca-profiles/profile-state-recovery-command'
import { errorMessage } from '../../../shared/errors/error-message'
import { prepareEarlyMainUiLanguage, translateMain } from '../../i18n/main-i18n'
import { runProfileStateRecoveryWorker } from '../../persistence/profile-state/recovery/profile-state-recovery-worker'
import { applyBackgroundActivationPolicy } from '../../window/activation/foreground-activation-policy'
import { relaunchWithoutNoNewPrivs } from '../quit/relaunch-without-no-new-privs'
import { acquireSingleInstanceLock } from './single-instance-lock'

/** The process owning both locks performs recovery before Electron can initialize a runtime. */
export function runProfileStateRecoveryPreflight(argv: readonly string[] = process.argv): boolean {
  if (argv.includes(PROFILE_STATE_DESKTOP_RECOVERY_FLAG)) {
    if (
      argv.includes(PROFILE_STATE_RECOVERY_FLAG) ||
      argvRequestsServeMode(argv) ||
      argvRequestsBackgroundOpen(argv) ||
      process.env.ORCA_BACKGROUND_LAUNCH === '1' ||
      argv.indexOf(PROFILE_STATE_DESKTOP_RECOVERY_FLAG) !==
        argv.lastIndexOf(PROFILE_STATE_DESKTOP_RECOVERY_FLAG)
    ) {
      app.exit(1)
      return true
    }
    void runDesktopRecovery(argv)
    return true
  }
  const index = argv.indexOf(PROFILE_STATE_RECOVERY_FLAG)
  if (index === -1) {
    return false
  }
  process.env.ORCA_BACKGROUND_LAUNCH = '1'
  applyBackgroundActivationPolicy()
  void runCliRecovery(argv, index)
  return true
}

async function runCliRecovery(argv: readonly string[], index: number): Promise<void> {
  const response =
    !argv.includes('--serve') || argv.lastIndexOf(PROFILE_STATE_RECOVERY_FLAG) !== index
      ? invalidLaunch()
      : await runRecoveryRequest(argv[index + 1], true)
  let exitCode = response.ok ? 0 : 1
  try {
    writeFileSync(1, `${PROFILE_STATE_RECOVERY_RESULT_PREFIX}${JSON.stringify(response)}\n`)
  } catch {
    // The CLI may have exited while recovery held the locks; never open an Electron error dialog.
    exitCode = 1
  }
  app.exit(exitCode)
}

export function profileStateDesktopRecoveryArgs(
  argv: readonly string[],
  request: ProfileStateRecoveryRequest
): string[] {
  return [
    ...stripRecoveryArgs(argv.slice(1)),
    PROFILE_STATE_DESKTOP_RECOVERY_FLAG,
    JSON.stringify(request)
  ]
}

async function runDesktopRecovery(argv: readonly string[]): Promise<void> {
  const index = argv.indexOf(PROFILE_STATE_DESKTOP_RECOVERY_FLAG)
  const response = await runRecoveryRequest(argv[index + 1], false)
  if (response.ok) {
    // Why relaunch: ordinary startup must run in a process that never held maintenance.
    relaunchWithoutNoNewPrivs({ args: stripRecoveryArgs(argv.slice(1)) })
    app.exit(0)
    return
  }
  console.error(`[profile-state] Desktop recovery failed: ${response.message}`)
  void app
    .whenReady()
    .then(prepareEarlyMainUiLanguage)
    .then(() =>
      dialog.showMessageBox({
        type: 'error',
        buttons: [translateMain('profileState.recoveryNotApplied.quitButton', 'Quit')],
        title: translateMain(
          'profileState.recoveryNotApplied.title',
          'Loupist could not finish recovering this profile'
        ),
        message: translateMain(
          'profileState.recoveryNotApplied.message',
          'Loupist could not apply the selected profile state.'
        ),
        detail: `${response.message}\n\n${translateMain(
          'profileState.recoveryNotApplied.reopenDetail',
          'Reopen Loupist to choose again.'
        )}`
      })
    )
    .catch((error: unknown) => console.warn('[profile-state] Recovery error dialog failed:', error))
    .finally(() => app.exit(1))
}

async function runRecoveryRequest(
  payload: string | undefined,
  cli: boolean
): Promise<ProfileStateRecoveryResponse> {
  try {
    let raw: unknown
    try {
      raw = JSON.parse(payload ?? '')
    } catch {
      raw = undefined
    }
    const parsed = profileStateRecoveryRequestSchema.safeParse(raw)
    if (
      !parsed.success ||
      !isAbsolute(parsed.data.userDataPath) ||
      (cli ? parsed.data.cliParentPid !== process.ppid : parsed.data.cliParentPid !== undefined)
    ) {
      throw new ProfileStateRecoveryCommandError(
        'invalid_argument',
        'Invalid profile-state recovery request.'
      )
    }
    const userDataPath = loupistProfilePathSync(
      lstatSync,
      app.getPath('appData'),
      app.isPackaged ? 'desktop' : 'dev',
      parsed.data.userDataPath
    )
    app.setPath('userData', userDataPath)
    process.env.ORCA_USER_DATA_PATH = userDataPath
    if (!acquireSingleInstanceLock(app, () => {})) {
      throw new ProfileStateRecoveryCommandError(
        'runtime_error',
        'Stop Loupist before profile-state rollback so no process can write the SQLite database.'
      )
    }
    const result = await runProfileStateRecoveryWorker(
      { ...parsed.data, userDataPath },
      async () => {
        if (!app.hasSingleInstanceLock()) {
          throw new Error('Profile recovery lost the single-instance lock.')
        }
      }
    )
    return { ok: true, result }
  } catch (error) {
    return {
      ok: false,
      code: isProfileStateRecoveryCommandError(error) ? error.code : 'runtime_error',
      message: errorMessage(error)
    }
  }
}

function invalidLaunch(): ProfileStateRecoveryResponse {
  return {
    ok: false,
    code: 'invalid_argument',
    message: 'Invalid profile-state recovery launch.'
  }
}

function stripRecoveryArgs(args: readonly string[]): string[] {
  const kept: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (
      args[i] === PROFILE_STATE_DESKTOP_RECOVERY_FLAG ||
      args[i] === PROFILE_STATE_RECOVERY_FLAG
    ) {
      i++
      continue
    }
    kept.push(args[i])
  }
  return kept
}
