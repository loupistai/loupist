import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import { constants } from 'node:fs'
import { access, readFile, realpath } from 'node:fs/promises'
import { dirname, join, win32 } from 'node:path'
import type { App } from 'electron'
import type { LoupistUpdateState } from '../../../shared/loupist/updates'
import { desktopProfileCandidate } from '../../../shared/app-lifecycle/identity/loupist-profile'
import { macLocalBuild } from '../../startup/mac-local-build'
import { isOrcadSidecarLaunch } from '../../window/activation/foreground-activation-policy'
import { resolveOrcaInstallIdentity } from '../../uninstall/orca-install-identity'
import { resolveWindowsUpdateInstallDirectoryAsync } from '../../updater/lifecycle/windows-update-install-directory'

declare const LOUPIST_RELEASE_TAG: string | null

type Channel = LoupistUpdateState['channel']

export type DesktopUpdatePolicy = {
  channel: Channel
  canInstall: boolean
  refusal?: 'writable' | 'signature'
}

export const stableVersion = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/

type Host = {
  platform: NodeJS.Platform
  arch: string
  packaged: boolean
  standardDesktop: boolean
  standardUserData?: boolean
  serve: boolean
  env: NodeJS.ProcessEnv
  windowsStore?: boolean
  version: string
  commit: string
  tag: string | null
  marker: () => Promise<unknown>
  noPackageIdentity: () => Promise<boolean>
  verifiedInstaller: () => Promise<boolean>
  verifiedMac: () => Promise<boolean>
  verifiedMacSignature?: () => Promise<boolean>
  writableMacBundle?: () => Promise<boolean>
}

function isEligibleHost(host: Host): boolean {
  return (
    host.packaged &&
    host.standardDesktop &&
    !host.serve &&
    !isOrcadSidecarLaunch(host.env) &&
    !host.env.ELECTRON_RENDERER_URL &&
    !host.env.ORCA_DEV_CLI_INVOCATION &&
    !Object.keys(host.env).some((key) => /^(?:LOUPIST|ORCA)_(?:E2E|QA)(?:_|$)/i.test(key)) &&
    stableVersion.test(host.version) &&
    ((host.platform === 'darwin' && host.arch === 'arm64') ||
      (host.platform === 'win32' && host.arch === 'x64'))
  )
}

export async function resolveDesktopUpdatePolicy(host: Host): Promise<DesktopUpdatePolicy> {
  if (!isEligibleHost(host)) {
    return { channel: 'disabled', canInstall: false }
  }
  if (host.platform === 'win32' && host.windowsStore) {
    return { channel: 'store', canInstall: false }
  }
  try {
    const marker = await host.marker()
    if (!marker || typeof marker !== 'object' || !('channel' in marker)) {
      return { channel: 'disabled', canInstall: false }
    }
    if (host.platform === 'win32' && marker.channel === 'store') {
      return { channel: 'store', canInstall: false }
    }
    if (
      host.tag !== `v${host.version}` ||
      !/^[a-f0-9]{40}$/.test(host.commit) ||
      !('commit' in marker) ||
      marker.commit !== host.commit ||
      !('version' in marker) ||
      marker.version !== host.version
    ) {
      return { channel: 'disabled', canInstall: false }
    }
    if (host.platform === 'win32' && marker.channel === 'nsis') {
      if (host.standardUserData === false || !(await host.noPackageIdentity())) {
        return { channel: 'disabled', canInstall: false }
      }
      return (await host.verifiedInstaller())
        ? { channel: 'nsis', canInstall: false }
        : { channel: 'disabled', canInstall: false }
    }
    if (host.platform === 'darwin' && marker.channel === 'mac') {
      const signed = host.verifiedMacSignature
        ? await host.verifiedMacSignature()
        : await host.verifiedMac()
      if (!signed) {
        return { channel: 'disabled', canInstall: false, refusal: 'signature' }
      }
      const writable = host.writableMacBundle ? await host.writableMacBundle() : true
      const standardProfile = host.standardUserData !== false
      if (writable && standardProfile) {
        return { channel: 'mac', canInstall: true }
      }
      return {
        channel: 'mac',
        canInstall: false,
        refusal: writable ? undefined : 'writable'
      }
    }
  } catch {
    return { channel: 'disabled', canInstall: false }
  }
  return { channel: 'disabled', canInstall: false }
}

export async function resolveUpdateChannel(host: Host): Promise<Channel> {
  if (host.standardUserData === false) {
    return 'disabled'
  }
  return (await resolveDesktopUpdatePolicy(host)).channel
}

export async function requireWritableMacBundle(exe: string): Promise<string> {
  const bundle = dirname(dirname(dirname(exe)))
  if (
    exe !== join(bundle, 'Contents', 'MacOS', 'Loupist') ||
    !bundle.endsWith('/Loupist.app') ||
    bundle.includes('/AppTranslocation/') ||
    bundle.startsWith('/Volumes/') ||
    (await realpath(bundle)) !== bundle
  ) {
    throw new Error('Invalid Loupist bundle path')
  }
  await Promise.all([access(bundle, constants.W_OK), access(dirname(bundle), constants.W_OK)])
  return bundle
}

const MAC_DESIGNATED_REQUIREMENT =
  '=identifier "ai.loupist.desktop" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = FX2J28HNK6'

export async function verifyMacBundleSignature(exe: string): Promise<boolean> {
  const bundle = dirname(dirname(dirname(exe)))
  const { runProcess } = await import('@orca/process-host')
  const result = await runProcess({
    program: '/usr/bin/codesign',
    args: ['--verify', '--strict', '-R', MAC_DESIGNATED_REQUIREMENT, bundle],
    timeoutMs: 30_000,
    maxOutputBytes: 4096,
    killOnOutputLimit: true
  })
  return result.code === 0 && !result.timedOut && !result.outputTruncated
}

export async function verifyMacHost(exe: string): Promise<boolean> {
  await requireWritableMacBundle(exe)
  return verifyMacBundleSignature(exe)
}

export async function verifyWindowsInstallerPath(
  exe: string,
  localAppData = process.env.LOCALAPPDATA,
  tempRoots?: readonly string[]
): Promise<boolean> {
  if (!localAppData || !win32.isAbsolute(localAppData)) {
    return false
  }
  if (win32.relative(await realpath(exe), exe) !== '') {
    return false
  }
  const defaultExe = win32.join(localAppData, 'Loupist', 'Desktop', 'Loupist.exe')
  if (win32.relative(defaultExe, exe) === '') {
    return true
  }
  return (await resolveWindowsUpdateInstallDirectoryAsync('win32', exe, tempRoots)) !== undefined
}

async function verifyWindowsInstaller(exe: string): Promise<boolean> {
  if (!(await verifyWindowsInstallerPath(exe))) {
    return false
  }
  const identity = await resolveOrcaInstallIdentity({
    platform: 'win32',
    isPackaged: true,
    exePath: exe,
    homeDir: process.env.USERPROFILE ?? '',
    env: process.env,
    linuxPackageType: null
  })
  return identity.installKind === 'windows-installer'
}

export function desktopUpdatePolicy(app: App, serve: boolean): Promise<DesktopUpdatePolicy> {
  const exe = app.getPath('exe')
  return resolveDesktopUpdatePolicy({
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged && !process.defaultApp,
    standardDesktop:
      product.nativeLaunchEnabled &&
      !macLocalBuild &&
      process.type === 'browser' &&
      app.getName() === 'Loupist' &&
      app.getAppPath() === join(process.resourcesPath, 'app.asar'),
    standardUserData: app.getPath('userData') === desktopProfileCandidate(app.getPath('appData')),
    serve,
    env: process.env,
    windowsStore: process.windowsStore,
    version: app.getVersion(),
    commit: ORCA_BUILD_COMMIT,
    tag: typeof LOUPIST_RELEASE_TAG === 'string' ? LOUPIST_RELEASE_TAG : null,
    marker: async () =>
      JSON.parse(await readFile(join(process.resourcesPath, 'loupist-distribution.json'), 'utf8')),
    noPackageIdentity: async () => {
      const { loadWindowsSecurityAsync } =
        await import('../../../shared/secure-storage/windows-security-addon')
      const probe = await loadWindowsSecurityAsync()
      return 'addon' in probe && probe.addon.hasNoPackageIdentity?.() === true
    },
    verifiedInstaller: () => verifyWindowsInstaller(exe),
    verifiedMac: () => verifyMacHost(exe).catch(() => false),
    verifiedMacSignature: () => verifyMacBundleSignature(exe).catch(() => false),
    writableMacBundle: () =>
      requireWritableMacBundle(exe).then(
        () => true,
        () => false
      )
  })
}

export async function desktopUpdateChannel(
  app: App,
  serve: boolean,
  refused?: (code: 'writable' | 'signature') => void
): Promise<Channel> {
  const policy = await desktopUpdatePolicy(app, serve)
  if (policy.refusal) {
    refused?.(policy.refusal)
  }
  return policy.canInstall || policy.channel === 'store' || policy.channel === 'nsis'
    ? policy.channel
    : 'disabled'
}
