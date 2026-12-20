import { app, dialog } from 'electron'
import { homedir, userInfo } from 'node:os'
import {
  applyMacLocalDisplayName,
  checkMacLocalBundle,
  checkMacLocalProfile
} from '../../src/main/startup/profile-startup/mac-local-admission'
import {
  MacLocalMarkerError,
  prepareLocalProfile,
  requireLocal
} from '../../src/main/startup/profile-startup/mac-local-profile'

async function prepareDesktop(): Promise<void> {
  await checkMacLocalBundle(app)
  const { homedir: home, uid } = userInfo()
  const background = process.env.ORCA_BACKGROUND_LAUNCH === '1'
  requireLocal(
    process.getuid?.() === uid &&
      process.geteuid?.() === uid &&
      home === homedir() &&
      home === app.getPath('home') &&
      (process.argv.length === 1 ||
        (process.argv.length === 2 &&
          background &&
          process.argv[1] === '--remote-debugging-pipe')) &&
      process.execArgv.length === 0
  )
  const paths = await prepareLocalProfile(home, uid, background)
  requireLocal(!app.isReady() && background === (process.env.ORCA_BACKGROUND_LAUNCH === '1'))
  for (const key of Object.keys(process.env)) {
    if (
      background
        ? key !== 'ORCA_BACKGROUND_LAUNCH'
        : /^(ORCA_|LOUPIST_|ELECTRON_|NODE_|DYLD_|VITE_)/i.test(key)
    ) {
      delete process.env[key]
    }
  }
  if (background) {
    app.commandLine.appendSwitch('password-store', 'basic')
    app.commandLine.appendSwitch('use-mock-keychain')
    Object.assign(process.env, {
      PATH: '/usr/bin:/bin',
      HOME: paths.home,
      USERPROFILE: paths.home,
      APPDATA: paths.appData,
      XDG_CONFIG_HOME: paths.appData,
      XDG_CACHE_HOME: paths.cache,
      XDG_RUNTIME_DIR: paths.temp,
      TMPDIR: paths.temp,
      TMP: paths.temp,
      TEMP: paths.temp
    })
    app.setPath('home', paths.home)
  }
  Object.assign(process.env, {
    LOUPIST_USER_DATA_PATH: paths.userData,
    ORCA_USER_DATA_PATH: paths.userData,
    NODE_DISABLE_COMPILE_CACHE: '1'
  })
  process.chdir(paths.home)
  app.setPath('appData', paths.appData)
  app.setPath('userData', paths.userData)
  app.setPath('sessionData', paths.userData)
  app.setPath('temp', paths.temp)
  app.setPath('crashDumps', paths.crashDumps)
  app.setAppLogsPath(paths.logs)
  for (const flag of [
    'disable-background-networking',
    'disable-component-update',
    'disable-sync',
    'no-first-run'
  ]) {
    app.commandLine.appendSwitch(flag)
  }
  await checkMacLocalBundle(app)
  checkMacLocalProfile(app)
  app.once('ready', () => {
    try {
      applyMacLocalDisplayName(app)
    } catch {
      refuseStartup()
    }
  })
}

function refuseStartup(error?: unknown): never {
  try {
    if (error instanceof MacLocalMarkerError) {
      if (process.env.ORCA_BACKGROUND_LAUNCH === '1') {
        process.stderr.write(`${error.message}\n`)
      } else {
        dialog.showErrorBox('Loupist could not start', error.message)
      }
    } else {
      process.stderr.write('Loupist refused an unverified startup.\n')
    }
  } finally {
    process.exit(1)
  }
}

export async function admitDesktop(): Promise<void> {
  try {
    await prepareDesktop()
  } catch (error) {
    refuseStartup(error)
  }
}
