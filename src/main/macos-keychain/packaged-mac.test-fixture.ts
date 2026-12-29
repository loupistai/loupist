import { vi } from 'vitest'
import { getAppEnvironment } from '../../shared/app-lifecycle/app-environment'

// Only use with both subprocess boundaries replaced by synthetic stores.
export function simulatePackagedMac() {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
  vi.spyOn(getAppEnvironment(), 'isPackaged').mockReturnValue(true)
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('ORCA_BACKGROUND_LAUNCH', undefined)
  vi.stubEnv('ORCA_E2E_USER_DATA_DIR', undefined)
  vi.stubEnv('LOUPIST_DEV_APP_DATA', undefined)
  vi.stubEnv('HOME', undefined)
  vi.stubEnv('USER', 'synthetic')
}
