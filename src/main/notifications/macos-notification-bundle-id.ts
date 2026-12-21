import product from '../../shared/app-lifecycle/identity/loupist-product.json'
import { macLocalBuild, macLocalId } from '../startup/mac-local-build'

// Dev launches run a rebranded Electron.app whose bundle ID the launcher exports.
export function getMacosNotificationBundleId(): string {
  return process.env.ORCA_DEV_MACOS_BUNDLE_ID ?? (macLocalBuild ? macLocalId : product.id)
}
