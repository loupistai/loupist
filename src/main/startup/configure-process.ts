import { macLocalBuild } from './mac-local-build'
import { checkMacLocalProfile } from './profile-startup/mac-local-admission'
import {
  loupistAppData,
  loupistProfilePathSync
} from '../../shared/app-lifecycle/identity/loupist-profile'
import { app } from 'electron'
import { installBestEffortSocketTypeOfService } from '../network/best-effort-socket-type-of-service'
import { quitProcess } from './quit/process-quit-request'
import { configureDevProfileHome } from './profile-startup/dev-profile-home'
import { existsSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getVersionManagerBinPaths } from '../codex-cli/command'
import { isWindowsAppendOnlySeedDir } from '../../shared/shell/command-resolution/windows-append-only-seed-dirs'
import { applyWindowsAppPath } from '../pty/environment/windows-app-path'
import { getMainE2EConfig } from './testing/e2e-config'
import { isDesktopCoreOwnerBackend } from '../../shared/backend/desktop-core-owner-switch'
import { disabledChromiumFeatures } from './chromium-policy/disabled-chromium-features'
import { readHttp1CompatibilityMarker } from './network-compatibility/http1-compatibility-marker'
import { checkServeUserDataPath } from './serve-launch/serve-user-data-path-guard'
import { stampRuntimeSourceEnv } from '../../shared/remote-runtime/host-catalog/runtime-source-env'
import { hasSingleI915Gpu } from './linux-display/single-i915-gpu'
import { isCurrentLinuxWaylandSession } from './linux-display/current-linux-wayland-session'
import {
  hasMissingProfileStateDatabaseWithRetainedAuthority,
  readActiveProfileId,
  readPersistedHttp1CompatibilityMode
} from './network-compatibility/http1-compatibility-profile-state'
import { declineBackgroundClientCertificates } from './network-compatibility/background-client-certificate-guard'

const DEV_PARENT_SHUTDOWN_GRACE_MS = 3000
const HTTP1_COMPATIBILITY_ENV_VAR = 'ORCA_DISABLE_HTTP2'
const TRUE_ENV_VALUES = new Set(['1', 'true', 'yes', 'on'])
const FALSE_ENV_VALUES = new Set(['0', 'false', 'no', 'off'])
let devParentShutdownRequested = false

type NetworkCompatibilityOptions = {
  env?: NodeJS.ProcessEnv
  userDataPath?: string
}

function parseBooleanEnvFlag(value: string | undefined): boolean | null {
  if (value === undefined) {
    return null
  }
  const normalized = value.trim().toLowerCase()
  if (TRUE_ENV_VALUES.has(normalized)) {
    return true
  }
  if (FALSE_ENV_VALUES.has(normalized)) {
    return false
  }
  return null
}

export function shouldDisableHttp2ForElectronNetworking(
  options: NetworkCompatibilityOptions = {}
): boolean {
  const envValue = parseBooleanEnvFlag(options.env?.[HTTP1_COMPATIBILITY_ENV_VAR])
  if (envValue !== null) {
    return envValue
  }
  const userDataPath = options.userDataPath ?? app.getPath('userData')
  const activeProfileId = readActiveProfileId(userDataPath)
  // Read the small marker before parsing settings again; untrusted SQLite profiles fail closed rather than revive JSON.
  if (
    activeProfileId !== undefined &&
    activeProfileId !== null &&
    hasMissingProfileStateDatabaseWithRetainedAuthority(userDataPath, activeProfileId)
  ) {
    return false
  }
  return (
    (activeProfileId === null
      ? null
      : readHttp1CompatibilityMarker(userDataPath, activeProfileId)) ??
    readPersistedHttp1CompatibilityMode(userDataPath)
  )
}

export function configureElectronNetworkCompatibility(
  options: NetworkCompatibilityOptions = {}
): void {
  installBestEffortSocketTypeOfService()
  declineBackgroundClientCertificates(app)
  if (!shouldDisableHttp2ForElectronNetworking(options)) {
    return
  }
  // HTTP/2 selection is process-wide and must precede the first Electron session.
  app.commandLine.appendSwitch('disable-http2')
}

export function configureDisabledChromiumFeatures(): void {
  const existing = app.commandLine.getSwitchValue('disable-features')
  let features = disabledChromiumFeatures(isDesktopCoreOwnerBackend())
  if (existing) {
    const extra = existing
      .split(',')
      .map((feature) => feature.trim())
      .filter(Boolean)
    features = [...new Set([...features, ...extra])]
  }
  app.commandLine.appendSwitch('disable-features', features.join(','))
}

function getProcessPathDelimiter(): string {
  return process.platform === 'win32' ? ';' : ':'
}

function requestDevParentShutdown(): void {
  devParentShutdownRequested = true
  quitProcess()

  const forceExitTimer = setTimeout(() => {
    // Force exit after grace: macOS quit handlers/window guards can stall dev shutdown.
    app.exit(0)
  }, DEV_PARENT_SHUTDOWN_GRACE_MS)

  forceExitTimer.unref()
}

export function isDevParentShutdownRequested(): boolean {
  return devParentShutdownRequested
}

function resolvePackagedHome(): string {
  try {
    return homedir()
  } catch (error) {
    // Unmapped uids with no HOME make homedir() throw; keep seeding system dirs.
    console.warn('[startup] Could not resolve the home directory:', error)
    return ''
  }
}

export function patchPackagedProcessPath(): void {
  if (!app.isPackaged) {
    applyWindowsAppPath(process.env, undefined)
    return
  }

  const home = resolvePackagedHome()
  // #23214: desktop-launched AppImages can lack HOME, so spawned CLIs like gh miss their config.
  if (process.platform !== 'win32' && !process.env.HOME && home) {
    process.env.HOME = home
  }
  // #18234: append generic user bins; prepending ~/.local/bin made a gh/mise wrapper recursively shadow system gh. Shell hydration owns user ordering.
  const isGenericUserBinDir = (path: string): boolean =>
    process.platform !== 'win32' &&
    home !== '' &&
    (path === join(home, 'bin') || path === join(home, '.local/bin'))
  const appendPaths: string[] = []
  // Version-manager shims must lead to preserve the selected runtime.
  const prependPaths: string[] = []

  if (process.platform !== 'win32') {
    appendPaths.push('/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/local/sbin')

    if (process.platform === 'linux') {
      // Avoid phantom snap/Linuxbrew paths on non-Linux hosts.
      appendPaths.push('/snap/bin', '/home/linuxbrew/.linuxbrew/bin')
    }

    // A launch with no inherited PATH otherwise cannot reach package-manager CLIs (#23214).
    appendPaths.push('/nix/var/nix/profiles/default/bin', '/usr/bin', '/bin')

    if (home) {
      appendPaths.push(
        join(home, 'bin'),
        join(home, '.local/bin'),
        join(home, '.nix-profile/bin'),
        // GUI PATH omits agent-specific install directories (#829).
        join(home, '.opencode/bin'),
        join(home, '.vite-plus/bin'),
        join(home, '.grok/bin'),
        join(home, '.minimax-code/bin')
      )
    }

    if (process.platform === 'darwin' && existsSync('/opt/local/bin/port')) {
      // MacPorts is rare, so gate on default-prefix `port`; last so it only fills gaps, never re-ranks seeded dirs.
      appendPaths.push('/opt/local/bin', '/opt/local/sbin')
    }
  }

  // env-node shebangs require runtime shims; exclude generic user bins so arbitrary wrappers cannot shadow system tools.
  // An empty home would seed cwd-relative entries like `.volta/bin`.
  for (const path of home ? getVersionManagerBinPaths({ homePath: home }) : []) {
    if (isWindowsAppendOnlySeedDir(path, home)) {
      appendPaths.push(path)
    } else if (!isGenericUserBinDir(path)) {
      prependPaths.push(path)
    }
  }

  const pathKey = process.platform === 'win32' && process.env.Path !== undefined ? 'Path' : 'PATH'
  const currentPath = process.env[pathKey] ?? ''
  const pathDelimiter = getProcessPathDelimiter()
  const currentSegments = currentPath.split(pathDelimiter).filter(Boolean)
  const existing = new Set(currentSegments)
  const prepend = prependPaths.filter((path) => !existing.has(path))
  const append = appendPaths.filter((path) => !existing.has(path) && !prepend.includes(path))

  const next =
    prepend.length > 0 || append.length > 0
      ? [...prepend, ...currentSegments, ...append].join(pathDelimiter)
      : currentPath
  applyWindowsAppPath(process.env, next, { lowPrioritySegments: append })
}

export function configureDevUserDataPath(isDev: boolean): void {
  if (Object.keys(process.env).some((key) => /^ORCA_E2E_/i.test(key))) {
    throw new Error('Refusing inherited E2E configuration for Loupist')
  }

  if (macLocalBuild) {
    checkMacLocalProfile(app)
    return
  }

  // macOS Electron may ignore a disposable HOME that the dev runner and CLI use.
  if (isDev && process.platform === 'darwin') {
    app.setPath('appData', loupistAppData())
  }
  const profile = loupistProfilePathSync(
    lstatSync,
    app.getPath('appData'),
    isDev ? 'dev' : 'desktop',
    process.env.LOUPIST_USER_DATA_PATH
  )
  if (isDev) {
    process.env.LOUPIST_DEV_APP_DATA = app.getPath('appData')
    configureDevProfileHome(profile)
  }
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
}

export function configureOrcaUserDataPathEnv(): void {
  const userDataPath = app.getPath('userData')
  const isServeMode = process.argv.includes('--serve')
  // Validate final userData before instance locking; preflight catches refusals and exits serve.
  const serveProfileRefusal = checkServeUserDataPath({
    isServeMode,
    userDataPath
  })
  if (serveProfileRefusal) {
    throw new Error(serveProfileRefusal)
  }
  // Canonicalize stale inherited profile overrides before CLI modules derive runtime-home paths.
  process.env.LOUPIST_USER_DATA_PATH = userDataPath
  process.env.ORCA_USER_DATA_PATH = userDataPath
  // An Orca launched from another Orca terminal must own its CLI children.
  stampRuntimeSourceEnv(process.env, null)
}

export function shouldInstallManagedHooks(isDev: boolean): boolean {
  void isDev
  // Codex hooks now target Orca-owned homes; retain installation until every agent has its own seam.
  return true
}

export function installDevParentDisconnectQuit(isDev: boolean): void {
  if (!isDev || typeof process.send !== 'function') {
    return
  }

  // macOS Ctrl+C can stop electron-vite without closing Electron; couple shutdown to IPC disconnect.
  process.once('disconnect', () => {
    requestDevParentShutdown()
  })
}

export function installDevParentWatchdog(isDev: boolean): void {
  if (!isDev) {
    return
  }

  const initialParentPid = process.ppid
  if (!Number.isInteger(initialParentPid) || initialParentPid <= 1) {
    return
  }

  const timer = setInterval(() => {
    const parentPidChanged = process.ppid !== initialParentPid
    let parentMissing = false

    try {
      process.kill(initialParentPid, 0)
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as NodeJS.ErrnoException).code === 'ESRCH'
      ) {
        parentMissing = true
      }
    }

    if (parentPidChanged || parentMissing) {
      clearInterval(timer)
      // Dev launches lack IPC; parent-PID monitoring closes Electron after macOS Ctrl+C.
      requestDevParentShutdown()
    }
  }, 1000)

  timer.unref()
}

export function installDevParentSignalQuit(isDev: boolean): void {
  if (!isDev) {
    return
  }

  const onSignal = (): void => {
    // Forwarded dev shutdown must also stop the detached daemon rather than preserve warm reattach.
    requestDevParentShutdown()
  }

  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
}

export function enableMainProcessGpuFeatures(): void {
  const gpuDisabled =
    app.commandLine.hasSwitch('disable-gpu') ||
    process.env.ORCA_DISABLE_GPU === '1' ||
    (process.platform === 'linux' && Boolean(getMainE2EConfig().userDataDir))
  if (gpuDisabled) {
    // Software rendering avoids GPU-process startup failures on Ubuntu/Xvfb E2E and affected GPUs (#21336).
    app.disableHardwareAcceleration()
    app.commandLine.appendSwitch('disable-gpu')
    return
  }

  // #50940: Chromium 156 has no Ganesh/GL hardware mode on macOS, so disable-skia-graphite forces software compositing and disables WebGL.

  // Each terminal consumes WebGL context capacity; raise the default 16 limit while keeping leaks bounded.
  app.commandLine.appendSwitch('max-active-webgl-contexts', '128')

  const waylandSession = isCurrentLinuxWaylandSession()
  // Only i915 has been verified to share the GPU zygote without the #5319 workaround.
  if (waylandSession && !hasSingleI915Gpu()) {
    app.commandLine.appendSwitch('disable-gpu-sandbox')
  }

  const existingFeatures = app.commandLine.getSwitchValue('enable-features')
  const features = [
    // Use conservative GPU-channel flags; xterm acceleration needs WebGL rather than global Vulkan/Graphite/WebGPU.
    ...(waylandSession ? [] : ['EarlyEstablishGpuChannel', 'EstablishGpuChannelAsync']),
    existingFeatures
  ]
    .filter(Boolean)
    .join(',')
  if (features) {
    app.commandLine.appendSwitch('enable-features', features)
  }
}
