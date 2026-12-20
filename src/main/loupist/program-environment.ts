import { dirname, join, delimiter, isAbsolute } from 'node:path'
import { getAppEnvironment, hasAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import { getBundledLauncherPath } from '../cli/packaged-assets/bundled-cli-launcher-path'
import { DEV_COMMAND_NAME, DEV_LAUNCHER_DIR } from '../cli/installation/cli-install-constants'

export function environment() {
  const env: Record<string, string> = {}
  for (const name of [
    'HOME',
    'USER',
    'USERPROFILE',
    'SystemRoot',
    'ComSpec',
    'PATHEXT',
    'LOCALAPPDATA',
    'APPDATA',
    'XDG_CONFIG_HOME',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'TZ',
    'ORCA_BACKGROUND_LAUNCH'
  ]) {
    const value = process.env[name]
    if (value) {
      env[name] = value
    }
  }
  env.PATH = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter)
  if (hasAppEnvironment()) {
    const app = getAppEnvironment()
    if (!app.isPackaged() && process.env.LOUPIST_DEV_APP_DATA) {
      env.LOUPIST_DEV_APP_DATA = process.env.LOUPIST_DEV_APP_DATA
    }
    const launcher =
      app.getCliLauncherPath?.() ??
      (app.isPackaged()
        ? getBundledLauncherPath(process.platform, process.resourcesPath)
        : join(
            app.getPath('userData'),
            ...DEV_LAUNCHER_DIR,
            process.platform === 'win32' ? `${DEV_COMMAND_NAME}.cmd` : DEV_COMMAND_NAME
          ))
    if (launcher) {
      env.LOUPIST_CLI_COMMAND = launcher
      env.PATH = [dirname(launcher), env.PATH].filter(Boolean).join(delimiter)
    }
  }
  return env
}
