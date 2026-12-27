import product from '../../shared/app-lifecycle/identity/loupist-product.json'
import { isLoginLaunch } from '../loupist/program-login'
import { macLocalBuild, macLocalQa } from './mac-local-build'
import { app, dialog } from 'electron'
import { prepareEarlyMainUiLanguage, translateMain } from '../i18n/main-i18n'
import {
  formatProfileStateStartupFailure,
  profileStateStartupFailureClass,
  type ProfileStateStartupFailureClass
} from '../persistence/profile-state/startup/profile-state-startup-failure'
import { isBackgroundLaunch } from '../window/activation/foreground-activation-policy'
import { mainProcessState as state } from './main-process-state'
import { SINGLE_INSTANCE_ALREADY_RUNNING_EXIT_CODE } from '../../shared/app-lifecycle/launch/single-instance-exit-code'
import { errorMessage } from '../../shared/errors/error-message'
import { setJournalRetirementDesktop } from '../native-chat/agent-session-journal/legacy-retirement/journal-legacy-retirement-desktop'
import { acquireDesktopProfileInstanceLock } from './profile-startup/desktop-profile-instance-lock'

/** False when orcad holds the profile; unlike a second desktop, nothing else would say why. */
export function acquireDesktopProfileLockOrExplain(userDataPath: string) {
  const profileLock = acquireDesktopProfileInstanceLock(userDataPath)
  if (product.strictLocalProfiles && profileLock.state === 'unavailable') {
    throw new Error('Loupist could not acquire its profile lock')
  }
  if (profileLock.state === 'acquired' && product.strictLocalProfiles) {
    return profileLock.lock
  }
  if (profileLock.state === 'acquired') {
    // Until guest detection succeeds, retirement has no desktop permission.
    void setJournalRetirementDesktop(profileLock.lock, app.isPackaged, state.isServeMode).catch(
      () => {}
    )
  }
  if (profileLock.state !== 'held') {
    return true
  }
  handleMainProcessPreflightFailure(
    new Error(profileLock.message),
    SINGLE_INSTANCE_ALREADY_RUNNING_EXIT_CODE
  )
  return false
}

const localProfileFailures: Record<ProfileStateStartupFailureClass, () => string> = {
  'newer-schema': () =>
    translateMain(
      'profileState.localStartupFailure.newerSchema',
      'This profile needs a newer version of Loupist.'
    ),
  'ambiguous-authority': () =>
    translateMain(
      'profileState.localStartupFailure.ambiguousAuthority',
      'The saved copies of this profile disagree.'
    ),
  'recovery-required': () =>
    translateMain(
      'profileState.localStartupFailure.recoveryRequired',
      'Loupist could not safely read this profile.'
    ),
  'revision-conflict': () =>
    translateMain(
      'profileState.localStartupFailure.revisionConflict',
      'The profile changed while Loupist was opening it.'
    ),
  'writer-unavailable': () =>
    translateMain(
      'profileState.localStartupFailure.writerUnavailable',
      'Loupist could not start saving this profile.'
    ),
  'publication-unavailable': () =>
    translateMain(
      'profileState.localStartupFailure.publicationUnavailable',
      'Loupist could not safely save this profile in its current folder.'
    ),
  'wal-shm-unsupported': () =>
    translateMain(
      'profileState.localStartupFailure.walShmUnsupported',
      'This folder does not support the files needed by the profile database.'
    )
}

// The local bundle only admits a fresh launch and its own mode-specific profile.
export function quitAfterMacLocalStartupFailure(error: unknown, exitCode = 1): boolean {
  if (!macLocalBuild) {
    return false
  }
  try {
    const title = translateMain('profileState.localStartupFailure.title', 'Loupist could not start')
    const failure = profileStateStartupFailureClass(error)
    const busy = exitCode === SINGLE_INSTANCE_ALREADY_RUNNING_EXIT_CODE
    const message = busy
      ? translateMain(
          'profileState.localStartupFailure.busy',
          'Another process is using this Loupist profile.'
        )
      : failure
        ? localProfileFailures[failure]()
        : translateMain(
            'profileState.localStartupFailure.generic',
            'Loupist could not finish starting.'
          )
    const reopen = macLocalQa
      ? translateMain(
          'profileState.localStartupFailure.retryBackground',
          'Retry only in background QA mode with a compatible build.'
        )
      : translateMain(
          'profileState.localStartupFailure.reopenFinder',
          'Reopen Loupist from Finder with the version that saved this profile or a newer compatible version.'
        )
    const detail = busy
      ? [
          translateMain(
            'profileState.localStartupFailure.quitOther',
            'Quit the other process completely first.'
          ),
          reopen
        ].join('\n\n')
      : [
          translateMain(
            'profileState.localStartupFailure.quitAll',
            'Quit Loupist completely (Command-Q in any other open copy). Wait for all processes using this profile to stop.'
          ),
          translateMain(
            'profileState.localStartupFailure.locate',
            'In Finder, choose Go > Go to Folder and enter the path below.'
          ),
          app.getPath('userData'),
          translateMain(
            'profileState.localStartupFailure.preserve',
            'Before recovery, copy the entire folder, including hidden files. Keep the original intact and keep Finder and QA copies separate.'
          ),
          reopen
        ].join('\n\n')
    console.error('[startup]', title, message)
    if (macLocalQa || isBackgroundLaunch() || state.isServeMode || isLoginLaunch()) {
      console.error(detail)
    } else if (app.isReady()) {
      dialog.showMessageBoxSync({
        type: 'error',
        title,
        message,
        detail,
        buttons: [translateMain('profileState.recoveryNotApplied.quitButton', 'Quit')]
      })
    } else {
      dialog.showErrorBox(title, `${message}\n\n${detail}`)
    }
  } catch {
    console.error('[startup] Loupist could not start')
  } finally {
    app.exit(exitCode)
  }
  return true
}

/** Ends a failed preflight without showing a Linux dialog before Electron is ready. */
export function handleMainProcessPreflightFailure(error: unknown, exitCode = 1): void {
  const shouldShowDialog = !state.isServeMode && !isBackgroundLaunch() && !isLoginLaunch()
  state.desktopActivationGate = null
  const admission = state.profileStateAdmission
  state.profileStateAdmission = undefined
  try {
    admission?.release()
  } catch (releaseError) {
    console.warn('[startup] Could not release profile state admission:', releaseError)
  }

  if (quitAfterMacLocalStartupFailure(error, exitCode)) {
    return
  }

  const showDialogAndExit = (): void => {
    try {
      // Built here so Linux reads the system-language catalog loaded after ready.
      const message = formatProfileStateStartupFailure(error, translateMain) ?? errorMessage(error)
      dialog.showErrorBox(translateMain('startupFailure.title', 'Orca could not start'), message)
    } catch (dialogError) {
      console.warn('[startup] Could not show startup failure:', dialogError)
    } finally {
      app.exit(exitCode)
    }
  }
  if (process.platform === 'linux' && shouldShowDialog) {
    try {
      void app
        .whenReady()
        .then(prepareEarlyMainUiLanguage)
        .then(showDialogAndExit, () => app.exit(exitCode))
    } catch {
      app.exit(exitCode)
    }
  } else if (shouldShowDialog) {
    // Why: pre-ready exit must stay synchronous, so this can't await the lazily loaded catalog.
    showDialogAndExit()
  } else {
    app.exit(exitCode)
  }
}
