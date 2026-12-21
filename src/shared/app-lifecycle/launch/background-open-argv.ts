/** `orca open` launches carry this so Orca shows its window without taking the foreground. */
export const BACKGROUND_OPEN_ARG = '--orca-background-open'
export const PROGRAM_LOGIN_FLAG = '--loupist-program-login'

export function argvRequestsBackgroundOpen(argv: readonly string[]): boolean {
  return argv.includes(BACKGROUND_OPEN_ARG)
}
