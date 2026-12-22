import product from '../../shared/app-lifecycle/identity/loupist-product.json'
import { app } from 'electron'
import { createHash } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { PROGRAM_LOGIN_FLAG } from '../../shared/app-lifecycle/launch/background-open-argv'
import { DEFAULT_LOCAL_ORCA_PROFILE_ID } from '../../shared/orca-profiles/orca-profiles'
import { getCanonicalUserDataPath } from '../persistence/loading-store/user-data-path'
import { mainProcessState as state } from '../startup/main-process-state'
import { isOrcadSidecarLaunch } from '../window/activation/foreground-activation-policy'
import { admitOperation } from './write-barrier'
import { macLocalBuild } from '../startup/mac-local-build'
import { programMode } from './program-mode'
import {
  createLoginEnrollment,
  loginMarker,
  readLoginEntry,
  type LoginSource
} from './program-login-entry'

function supported() {
  return (
    product.nativeLaunchEnabled &&
    app.isPackaged &&
    !state.isServeMode &&
    !macLocalBuild &&
    !isOrcadSidecarLaunch() &&
    !process.windowsStore &&
    !process.env.ELECTRON_RENDERER_URL &&
    !Object.keys(process.env).some((key) => /^(?:LOUPIST|ORCA)_(?:E2E|QA)(?:_|$)/i.test(key)) &&
    (process.platform === 'win32' ||
      process.platform === 'darwin' ||
      (process.platform === 'linux' &&
        !process.env.APPIMAGE &&
        !!process.env.XDG_CURRENT_DESKTOP &&
        !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)))
  )
}

export function canProgramLogin(): boolean {
  return (
    supported() &&
    !!state.profileStateAdmission &&
    !state.isQuitting &&
    state.activeOrcaProfile?.profile.id === DEFAULT_LOCAL_ORCA_PROFILE_ID
  )
}

function location() {
  const root = getCanonicalUserDataPath()
  const exe = process.execPath
  if (!isAbsolute(exe) || Array.from(exe).some((c) => c.charCodeAt(0) < 32)) {
    throw new Error('Invalid Loupist installation.')
  }
  const id = createHash('sha256')
    .update(JSON.stringify([root, exe]))
    .digest('hex')
    .slice(0, 20)
  return { root, id, exe }
}

function marker(source: LoginSource) {
  return readLoginEntry(loginMarker(getCanonicalUserDataPath(), source))
}

function owner() {
  const { id } = location()
  return JSON.stringify({
    id,
    profile: DEFAULT_LOCAL_ORCA_PROFILE_ID,
    created: state.activeOrcaProfile?.profile.createdAt
  })
}

export function isLoginLaunch(): boolean {
  return (
    product.nativeLaunchEnabled &&
    app.isPackaged &&
    !macLocalBuild &&
    !isOrcadSidecarLaunch() &&
    (process.platform === 'darwin'
      ? app.getLoginItemSettings().wasOpenedAtLogin
      : process.argv.includes(PROGRAM_LOGIN_FLAG))
  )
}

export async function initializeProgramLogin() {
  if (!isLoginLaunch()) {
    return
  }
  // macOS can also launch a login item the user registered independently.
  if (
    process.platform === 'darwin' &&
    (await marker('programs')) === undefined &&
    (await marker('automations')) === undefined
  ) {
    return
  }
  await programMode.setBackground(true)
}

async function ownsProgramLogin(): Promise<boolean> {
  return (
    canProgramLogin() &&
    ((await marker('programs')) === owner() || (await marker('automations')) === owner())
  )
}

export async function assertProgramLoginOwner() {
  if (programMode.isBackground() && !(await ownsProgramLogin())) {
    throw new Error('Login restore is unavailable for this installation or profile.')
  }
}

function nativeOptions() {
  const { id, exe } = location()
  return process.platform === 'win32'
    ? { path: exe, args: [PROGRAM_LOGIN_FLAG], name: `Loupist-Programs-${id}` }
    : {}
}

async function configureLogin(enabled: boolean) {
  const { id, exe } = location()
  if (process.platform === 'linux') {
    const dir = process.env.XDG_CONFIG_HOME || join(app.getPath('home'), '.config')
    if (!isAbsolute(dir)) {
      throw new Error('Loupist could not find the login folder.')
    }
    const file = join(dir, 'autostart', `ai.loupist.programs-${id}.desktop`)
    const existing = await readLoginEntry(file)
    const escaped = exe
      .replace(/%/g, '%%')
      .replace(/["`$\\]/g, '\\$&')
      .replace(/\\/g, '\\\\')
    const entry = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Loupist',
      `Exec="${escaped}" ${PROGRAM_LOGIN_FLAG}`,
      'Terminal=false',
      ''
    ].join('\n')
    if (existing !== undefined && existing !== entry) {
      throw new Error('The Loupist login entry has changed.')
    }
    if (!enabled && existing) {
      await unlink(file)
    } else if (enabled && !existing) {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(file, entry, { flag: 'wx', mode: 0o600 })
    }
    return
  }
  const options = nativeOptions()
  const current = app.getLoginItemSettings(options)
  if (enabled !== current.openAtLogin || (!enabled && current.status === 'requires-approval')) {
    app.setLoginItemSettings({ ...options, openAtLogin: enabled })
  }
  const result = app.getLoginItemSettings(options)
  if (result.openAtLogin !== enabled || result.status === 'requires-approval') {
    throw new Error('Allow Loupist to open at login in system settings.')
  }
}

const enroll = createLoginEnrollment()

export async function setProgramLogin(
  enabled: boolean,
  source: LoginSource = 'programs'
): Promise<void> {
  const active = state.activeOrcaProfile
  if (!canProgramLogin()) {
    throw new Error('Login restoration is unavailable for this profile.')
  }
  return admitOperation(() =>
    enroll({
      source,
      enabled,
      root: getCanonicalUserDataPath(),
      owner: owner(),
      current: () => {
        state.profileStateAdmission?.assertActive()
        return canProgramLogin() && active === state.activeOrcaProfile
      },
      registered: () =>
        process.platform !== 'linux' && app.getLoginItemSettings(nativeOptions()).openAtLogin,
      configure: configureLogin
    })
  )
}
