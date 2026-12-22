import type { App } from 'electron'
import { readFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import { macLocalId, macLocalName } from '../mac-local-build'
import { localPaths, requireLocal } from './mac-local-profile'

function checkMacLocalIdentity(app: App) {
  const contents = dirname(dirname(process.execPath))
  const archive = join(contents, 'Resources', 'app.asar')
  requireLocal(
    process.platform === 'darwin' &&
      process.type === 'browser' &&
      app.isPackaged &&
      !process.defaultApp &&
      !app.isReady() &&
      product.nativeLaunchEnabled === true &&
      product.globalCliEnabled === true &&
      product.mobileCompanionEnabled === false &&
      product.hostedServicesEnabled === false &&
      product.orcaReleaseServicesEnabled === false &&
      app.getName() === macLocalName &&
      basename(dirname(contents)) === 'Loupist.app' &&
      basename(contents) === 'Contents' &&
      process.execPath === join(contents, 'MacOS', 'Loupist') &&
      app.getAppPath() === archive &&
      process.resourcesPath === join(contents, 'Resources')
  )
  return { archive, contents }
}

export async function checkMacLocalBundle(app: App): Promise<void> {
  const { archive, contents } = checkMacLocalIdentity(app)
  const marker = await readFile(join(archive, 'out', 'main', 'MAC_LOCAL_ONLY'), 'utf8')
  requireLocal(marker === `${macLocalId}\n`)
  // Only the ESM main waits for asynchronous admission before Electron signals ready.
  const manifest = JSON.parse(await readFile(join(archive, 'package.json'), 'utf8'))
  requireLocal(
    manifest.main === './out/main/mac-local.mjs' &&
      manifest.productName === macLocalName &&
      product.name === 'Loupist'
  )
  // The packager signs XML plists. Reject ambiguous identity fields or registration routes.
  const plist = await readFile(join(contents, 'Info.plist'), 'utf8')
  requireLocal(!/<key>CFBundle(?:URLTypes|DocumentTypes)<\/key>/.test(plist))
  for (const [key, value] of Object.entries({
    CFBundleIdentifier: macLocalId,
    CFBundleExecutable: 'Loupist',
    CFBundleName: macLocalName,
    CFBundleDisplayName: 'Loupist'
  })) {
    const token = `<key>${key}</key>`
    const parts = plist.split(token)
    requireLocal(parts.length === 2 && parts[1].trimStart().startsWith(`<string>${value}</string>`))
  }
  checkMacLocalIdentity(app)
}

// The outer bootstrap has awaited the bundle reads before any shared runtime import.
export function checkMacLocalProfile(app: App): void {
  checkMacLocalIdentity(app)
  checkPinnedPaths(app)
}

function checkPinnedPaths(app: App): void {
  const nativeHome = userInfo().homedir
  const background = process.env.ORCA_BACKGROUND_LAUNCH === '1'
  const paths = localPaths(nativeHome, background)
  const home = background ? paths.home : nativeHome
  requireLocal(
    homedir() === home &&
      app.getPath('home') === home &&
      app.getPath('appData') === paths.appData &&
      app.getPath('userData') === paths.userData &&
      app.getPath('sessionData') === paths.userData &&
      app.getPath('temp') === paths.temp &&
      app.getPath('logs') === paths.logs &&
      app.getPath('crashDumps') === paths.crashDumps &&
      process.env.LOUPIST_USER_DATA_PATH === paths.userData &&
      process.env.ORCA_USER_DATA_PATH === paths.userData &&
      !process.env.ORCA_RUNTIME_SOCKET &&
      !process.env.ORCA_BYPASS_SINGLE_INSTANCE_LOCK &&
      !process.env.ORCA_DESKTOP_CORE_OWNER
  )
}

// Keep the private native service name until ready, then set the public name before desktop UI.
export function applyMacLocalDisplayName(app: App): void {
  requireLocal(app.isReady() && app.getName() === macLocalName)
  checkPinnedPaths(app)
  app.setName(product.name)
  requireLocal(app.getName() === product.name)
  checkPinnedPaths(app)
}
