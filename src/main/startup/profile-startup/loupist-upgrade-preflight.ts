import { mainProcessState } from '../main-process-state'
import { handleMainProcessPreflightFailure } from '../main-process-preflight-failure'
import { app, BrowserWindow, dialog } from 'electron'
import { join } from 'node:path'
import { upgradeDirectory, type UpgradeReason } from '../../../shared/loupist/upgrade/compatibility'
import { lstat } from 'node:fs/promises'
import { setJournalRetirementDesktop } from '../../native-chat/agent-session-journal/journal-legacy-retirement-desktop'
import { prepareEarlyMainUiLanguage, translateMain } from '../../i18n/main-i18n'
import type { Phase } from '../../loupist/upgrade/session'
import type { OrcadInstanceLock } from '../../orcad/instance-lock/orcad-instance-lock-hold'
import type { ProfileStateRuntimeAdmission } from '../../persistence/profile-state/access/profile-state-access'
import { isBackgroundLaunch } from '../../window/activation/foreground-activation-policy'
import {
  currentWorkerEntryLayout,
  resolveWorkerThreadEntryPath
} from '../../worker-threads/worker-thread-entry-path'
import { spawnWorkerThread } from '../../worker-threads/worker-thread-spawn'
import { relaunchAfterUpgrade } from '../quit/relaunch-without-no-new-privs'

function workerFile() {
  return resolveWorkerThreadEntryPath(
    currentWorkerEntryLayout(__dirname),
    'loupist-upgrade-worker-entry.js'
  )
}

function probe(root: string, lock: OrcadInstanceLock) {
  const worker = spawnWorkerThread(workerFile(), {
    name: 'loupist-storage',
    execArgv: [],
    workerData: { root, probe: true, lock: lock.path, nonce: lock.record.nonce }
  })
  return new Promise<UpgradeReason | undefined>((resolve) => {
    let verdict: UpgradeReason | undefined = 'recovery_required'
    worker.on('message', (message: { ok: boolean; code?: UpgradeReason }) => {
      verdict = message.ok ? undefined : (message.code ?? 'recovery_required')
    })
    worker.on('error', () => {
      verdict = 'recovery_required'
    })
    worker.once('exit', (code) => resolve(code === 0 ? verdict : 'recovery_required'))
  })
}

export async function runLoupistUpgradePreflight(
  root: string,
  owner: true | OrcadInstanceLock,
  admission: ProfileStateRuntimeAdmission,
  recover: () => void
) {
  try {
    if (owner !== true) {
      const reason = await probe(root, owner)
      admission.assertActive()
      const serve = mainProcessState.isServeMode
      if (reason) {
        admission.release()
        const result = await decideUpgrade(root, serve, reason, owner).finally(() =>
          owner.release({ keepUnexpectedExit: true })
        )
        app.exit(result === 'relaunch' ? (relaunchAfterUpgrade() ? 0 : 1) : result)
        return false
      }
      await setJournalRetirementDesktop(owner, app.isPackaged, serve).catch(() => {})
    }
    recover()
    return true
  } catch (error) {
    handleMainProcessPreflightFailure(error)
    return false
  }
}

function progressView(cancelled: Int32Array) {
  const title = translateMain('profileState.upgrade.title', 'Upgrading your Loupist data')
  const view = new BrowserWindow({
    title,
    width: 420,
    height: 164,
    resizable: false,
    minimizable: false,
    closable: true,
    autoHideMenuBar: true,
    webPreferences: {
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      javascript: false,
      partition: 'loupist-maintenance'
    }
  })
  let cancellable = true
  view.on('close', (event) => {
    event.preventDefault()
    if (cancellable) {
      Atomics.store(cancelled, 0, 1)
      view.setClosable(false)
    }
  })
  let label = ''
  return {
    update(phase: Phase, completed: number, total: number) {
      if (cancellable && phase !== 'snapshot' && phase !== 'sealed') {
        cancellable = false
        view.setClosable(false)
      }
      const next =
        phase === 'snapshot'
          ? translateMain('profileState.upgrade.backup', 'Saving a recovery copy…')
          : phase === 'restoring'
            ? translateMain('profileState.upgrade.restore', 'Restoring the previous files…')
            : phase === 'sealed'
              ? translateMain('profileState.upgrade.prepare', 'Preparing your files…')
              : translateMain('profileState.upgrade.finish', 'Finishing the upgrade…')
      view.setProgressBar(total && completed ? completed / total : 2)
      if (label === next) {
        return
      }
      label = next
      const safe = label.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
      const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'"><meta name="color-scheme" content="light dark"><main><p>${safe}</p><progress></progress></main>`
      void view.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {})
    },
    close: () => view.destroy()
  }
}

async function execute(root: string, lock: OrcadInstanceLock, rollback: boolean, quiet: boolean) {
  const addon = rollback
    ? undefined
    : await import('../../loupist/desktop-knowledge-resources')
        .then((m) => m.desktopKnowledgeAddon())
        .catch(() => undefined)
  const cancelled = new Int32Array(new SharedArrayBuffer(4))
  const worker = spawnWorkerThread(workerFile(), {
    name: 'loupist-storage',
    execArgv: [],
    workerData: {
      root,
      lock: lock.path,
      nonce: lock.record.nonce,
      rollback,
      interactive: !quiet,
      cancelled,
      addon
    }
  })
  let view: ReturnType<typeof progressView> | undefined
  let latest: [Phase, number, number] = [rollback ? 'restoring' : 'snapshot', 0, 0]
  const timer = setTimeout(() => {
    if (!quiet) {
      view = progressView(cancelled)
      view.update(...latest)
    }
  }, 250)
  try {
    return await new Promise<boolean | 'cancelled'>((resolve) => {
      let stopped = false
      let ok = false
      worker.on(
        'message',
        (message: {
          answer?: Int32Array
          profile?: string
          phase?: Phase
          completed: number
          total: number
          ok?: boolean
          cancelled?: boolean
        }) => {
          if (message.answer) {
            const answer = message.answer
            const respond = (allow: boolean) => {
              if (!allow) {
                Atomics.store(cancelled, 0, 1)
              }
              Atomics.store(answer, 0, allow ? 1 : -1)
              Atomics.notify(answer, 0)
            }
            if (quiet || !message.profile || Atomics.load(cancelled, 0)) {
              respond(false)
              return
            }
            void dialog
              .showMessageBox({
                type: 'warning',
                message: translateMain(
                  'profileState.upgrade.share',
                  'Allow all workspaces in this profile to see its portfolios?'
                ),
                detail: `${message.profile}\n\n${translateMain(
                  'profileState.upgrade.portfolios',
                  'Loupist will combine older portfolios and proposals in this profile. Quit to leave them private and pause the upgrade.'
                )}`,
                buttons: [
                  translateMain('profileState.upgrade.quit', 'Quit'),
                  translateMain('profileState.upgrade.allow', 'Allow and continue')
                ],
                defaultId: 0,
                cancelId: 0
              })
              .then(
                ({ response }) => respond(response === 1),
                () => respond(false)
              )
          } else if (message.phase) {
            latest = [message.phase, message.completed, message.total]
            view?.update(...latest)
          } else {
            ok = message.ok === true
            stopped = message.cancelled === true
          }
        }
      )
      worker.on('error', () => {
        ok = false
      })
      worker.once('exit', (code) =>
        resolve(
          stopped || (!ok && Atomics.load(cancelled, 0) === 1) ? 'cancelled' : code === 0 && ok
        )
      )
    })
  } finally {
    clearTimeout(timer)
    view?.close()
  }
}

async function decideUpgrade(
  root: string,
  serve: boolean,
  reason: UpgradeReason,
  lock: OrcadInstanceLock
): Promise<0 | 1 | 'relaunch'> {
  await app.whenReady()
  const { isLoginLaunch } = await import('../../loupist/program-login')
  // A login restore cannot authorize migrations, restart into the full desktop or prompt for recovery.
  if (isLoginLaunch()) {
    console.warn('[Loupist] Open the desktop to complete the pending data upgrade.')
    return 0
  }
  const quiet = serve || isBackgroundLaunch()
  if (!quiet) {
    await prepareEarlyMainUiLanguage()
  }
  if (!serve && (reason === 'upgrade_required' || reason === 'upgrade_in_progress')) {
    const result = await execute(root, lock, false, quiet)
    if (result === 'cancelled') {
      return 0
    }
    if (result) {
      return 'relaunch'
    }
  }
  if (quiet) {
    console.error('[Loupist]', reason)
    return 1
  }
  const newer = reason === 'newer_data'
  const restore =
    !newer &&
    (await lstat(join(root, upgradeDirectory, 'active.json')).then(
      (file) => file.isFile() && file.nlink === 1,
      () => false
    ))
  const buttons = [translateMain('profileState.upgrade.quit', 'Quit')]
  if (!newer) {
    buttons.push(translateMain('profileState.upgrade.retry', 'Retry'))
  }
  if (restore) {
    buttons.push(translateMain('profileState.upgrade.undo', 'Undo the unfinished upgrade'))
  }
  const { response } = await dialog.showMessageBox({
    type: 'error',
    buttons,
    cancelId: 0,
    defaultId: 0,
    message: newer
      ? translateMain('profileState.upgrade.newer', 'These files need a newer version of Loupist.')
      : translateMain(
          'profileState.upgrade.failed',
          'Loupist could not finish upgrading your files.'
        ),
    detail: newer
      ? translateMain(
          'profileState.upgrade.reopen',
          'Open them with the version that saved them or later.'
        )
      : translateMain(
          'profileState.upgrade.guidance',
          'Check free space and close other copies of Loupist before retrying. Keep your profile folder and its recovery files together.'
        )
  })
  if (response === 1) {
    return 'relaunch'
  }
  if (response === 2 && restore && (await execute(root, lock, true, false))) {
    return 0
  }
  return 1
}
