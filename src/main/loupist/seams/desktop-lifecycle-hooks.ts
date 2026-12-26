import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import { isProgramBackground } from '../program-mode'
import { lifecycle } from '../../core-desktop/lifecycle-coordinator'

export async function registerLoupistCoreIpcHandlers(): Promise<void> {
  const { registerLoupistUpdateHandlers } = await import('../updates/desktop')
  registerLoupistUpdateHandlers()
}

export async function beforeReadyFoundation(): Promise<void> {
  const { initializeProgramLogin } = await import('../program-login')
  await initializeProgramLogin()
}

export function isBackgroundServeMode(isServeMode: boolean): boolean {
  return isServeMode || isProgramBackground()
}

export function shouldReconcileManagedWslCli(): boolean {
  return product.providerHomeIntegrationEnabled
}

export async function afterProfileLoaded(): Promise<void> {
  const { assertProgramLoginOwner } = await import('../program-login')
  await assertProgramLoginOwner()
}

export function resolveAccountHomePath(paths: { home: string; userData: string }): string {
  return product.strictLocalProfiles ? paths.userData : paths.home
}

export function isAutomationBackgroundSuspended(): boolean {
  return isProgramBackground()
}

export function shouldUseHostedPlugins(): boolean {
  return product.hostedServicesEnabled
}

export function shouldEnableAgentCliAutoUpdate(): boolean {
  return product.providerHomeIntegrationEnabled
}

export function onAbortMainProcessQuit(): void {
  lifecycle.release()
}

export async function onBeforeRelaunchQuiesce(): Promise<void> {
  const { quiesceDesktop } = await import('../../core-desktop/desktop-lifecycle')
  await quiesceDesktop('relaunch')
}

export async function onUninstallQuit(): Promise<void> {
  const { canProgramLogin, setProgramLogin } = await import('../program-login')
  if (canProgramLogin()) {
    await setProgramLogin(false, 'programs')
    await setProgramLogin(false, 'automations')
  }
  const { quitProcess } = await import('../../startup/quit/process-quit-request')
  quitProcess()
}

export function getUninstallIdentityOptions(): {
  linuxPackageType: null
  windowsStore: boolean | undefined
} {
  return {
    linuxPackageType: null,
    windowsStore: process.windowsStore
  }
}
