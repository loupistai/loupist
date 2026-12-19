export { isProgramBackground, programMode } from './program-mode'
export { canProgramLogin, setProgramLogin } from './program-login'
import { programMode } from './program-mode'

export const registerProgramLifetime = programMode.register
export const registerAutomationLifetime = programMode.registerAutomations
