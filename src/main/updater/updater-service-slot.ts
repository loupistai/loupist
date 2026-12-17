import product from '../../shared/app-lifecycle/identity/loupist-product.json'
import type { UpdateStatus } from '../../shared/updater/update-status-types'
import { memoizeSuccessfulLoad } from '../../shared/concurrency/memoize-successful-load'

export type RegisteredUpdaterService = {
  getUpdateStatus: () => UpdateStatus
  isQuittingForUpdate: () => boolean
  isNativeUpdateInstallUnderWay: () => boolean
  applyTeamPolicyBeforeQuit: () => void
  applyAutomaticUpdatesSetting: () => void
}

const unavailable = `Updates are unavailable in this local ${product.name} build.`

let registered: RegisteredUpdaterService | null = null
let startupUpdateInstallInProgress = false
let loupistInstallInProgress = false

export function setLoupistInstallInProgress(active: boolean): void {
  loupistInstallInProgress = active
}

export function registerUpdaterService(service: RegisteredUpdaterService): void {
  if (product.updatesEnabled) {
    registered = service
  }
}

export function setStartupUpdateInstallInProgress(active: boolean): void {
  startupUpdateInstallInProgress = product.updatesEnabled && active
}

export const loadUpdaterService = memoizeSuccessfulLoad(async () => {
  if (!product.updatesEnabled) {
    throw new Error(unavailable)
  }
  return import('./updater-service')
})

export function getLoadedUpdateStatus(): UpdateStatus {
  if (!product.updatesEnabled) {
    return { state: 'error', message: unavailable, retryable: false }
  }
  return registered ? registered.getUpdateStatus() : { state: 'idle' }
}

export function isQuittingForUpdate(): boolean {
  return (
    loupistInstallInProgress ||
    startupUpdateInstallInProgress ||
    (registered?.isQuittingForUpdate() ?? false)
  )
}

export function isNativeUpdateInstallUnderWay(): boolean {
  return (
    loupistInstallInProgress ||
    startupUpdateInstallInProgress ||
    (registered?.isNativeUpdateInstallUnderWay() ?? false)
  )
}

export function applyTeamPolicyBeforeQuit(): void {
  registered?.applyTeamPolicyBeforeQuit()
}

export function applyAutomaticUpdatesSetting(): void {
  registered?.applyAutomaticUpdatesSetting()
}
