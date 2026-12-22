import { app } from 'electron'
import { withholdSafeStorage } from '../host/safe-storage-availability'
import { checkMacLocalProfile } from './profile-startup/mac-local-admission'
import { hasIsolatedMacHome, macLocalBuild } from './mac-local-build'

delete process.env.ORCA_RUNTIME_SOCKET
if (macLocalBuild) {
  checkMacLocalProfile(app)
}
if (!app.isPackaged || (macLocalBuild && hasIsolatedMacHome())) {
  withholdSafeStorage('Isolated Loupist development')
  if (!macLocalBuild && process.platform === 'darwin') {
    app.commandLine.appendSwitch('use-mock-keychain')
  }
}
