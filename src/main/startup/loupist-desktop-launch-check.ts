import { app } from 'electron'
import { withholdSafeStorage } from '../host/safe-storage-availability'
import { checkMacLocalProfile } from './profile-startup/mac-local-admission'
import { macLocalBuild } from './mac-local-build'

delete process.env.ORCA_RUNTIME_SOCKET
if (macLocalBuild) {
  checkMacLocalProfile(app)
}
if (!app.isPackaged || process.env.ORCA_BACKGROUND_LAUNCH === '1') {
  withholdSafeStorage('Isolated Loupist development')
  if (!macLocalBuild && process.platform === 'darwin') {
    app.commandLine.appendSwitch('use-mock-keychain')
  }
}
