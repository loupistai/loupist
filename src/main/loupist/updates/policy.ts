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

declare const LOUPIST_RELEASE_TAG: string | null

type Channel = LoupistUpdateState['channel']

export const stableVersion = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/

type Host = {
  platform: NodeJS.Platform
  arch: string
  packaged: boolean
  standardDesktop: boolean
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
}

export async function resolveUpdateChannel(host: Host): Promise<Channel> {
  if (
    !host.packaged ||
    !host.standardDesktop ||
    host.serve ||
    isOrcadSidecarLaunch(host.env) ||
    host.env.ELECTRON_RENDERER_URL ||
    host.env.ORCA_DEV_CLI_INVOCATION ||
    Object.keys(host.env).some((key) => /^(?:LOUPIST|ORCA)_(?:E2E|QA)(?:_|$)/i.test(key)) ||
    !stableVersion.test(host.version) ||
    !(
      (host.platform === 'darwin' && host.arch === 'arm64') ||
      (host.platform === 'win32' && host.arch === 'x64')
    )
  ) {
    return 'disabled'
  }
  if (host.platform === 'win32' && host.windowsStore) {
    return 'store'
  }
  try {
    const marker = await host.marker()
    if (!marker || typeof marker !== 'object' || !('channel' in marker)) {
      return 'disabled'
    }
    if (host.platform === 'win32' && marker.channel === 'store') {
      return 'store'
    }
    if (
      host.tag !== `v${host.version}` ||
      !/^[a-f0-9]{40}$/.test(host.commit) ||
      !('commit' in marker) ||
      marker.commit !== host.commit ||
      !('version' in marker) ||
      marker.version !== host.version
    ) {
      return 'disabled'
    }
    if (host.platform === 'win32' && marker.channel === 'nsis') {
      if (!(await host.noPackageIdentity())) {
        return 'disabled'
      }
      return (await host.verifiedInstaller()) ? 'nsis' : 'disabled'
    }
    if (host.platform === 'darwin' && marker.channel === 'mac' && (await host.verifiedMac())) {
      return 'mac'
    }
  } catch {
    return 'disabled'
  }
  return 'disabled'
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

export async function verifyMacHost(exe: string): Promise<boolean> {
  const bundle = await requireWritableMacBundle(exe)
  const { runProcess } = await import('@orca/process-host')
  const requirement =
    '=identifier "ai.loupist.desktop" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = FX2J28HNK6'
  const result = await runProcess({
    program: '/usr/bin/codesign',
    args: ['--verify', '--strict', '-R', requirement, bundle],
    timeoutMs: 30_000,
    maxOutputBytes: 4096,
    killOnOutputLimit: true
  })
  return result.code === 0 && !result.timedOut && !result.outputTruncated
}

async function verifyWindowsInstaller(exe: string): Promise<boolean> {
  const local = process.env.LOCALAPPDATA
  if (
    !local ||
    !win32.isAbsolute(local) ||
    win32.relative(win32.join(local, 'Loupist', 'Desktop', 'Loupist.exe'), exe) !== '' ||
    win32.relative(await realpath(exe), exe) !== ''
  ) {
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

export function desktopUpdateChannel(
  app: App,
  serve: boolean,
  refused?: (code: 'writable' | 'signature') => void
): Promise<Channel> {
  return resolveUpdateChannel({
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged && !process.defaultApp,
    standardDesktop:
      product.nativeLaunchEnabled &&
      !macLocalBuild &&
      process.type === 'browser' &&
      app.getName() === 'Loupist' &&
      app.getPath('userData') === desktopProfileCandidate(app.getPath('appData')) &&
      app.getAppPath() === join(process.resourcesPath, 'app.asar'),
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
    verifiedInstaller: () => verifyWindowsInstaller(app.getPath('exe')),
    verifiedMac: async () => {
      const exe = app.getPath('exe')
      try {
        await requireWritableMacBundle(exe)
      } catch {
        refused?.('writable')
        return false
      }
      const signed = await verifyMacHost(exe).catch(() => false)
      if (!signed) {
        refused?.('signature')
      }
      return signed
    }
  })
}
