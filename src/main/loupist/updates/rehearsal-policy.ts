import { app } from 'electron'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'

declare const LOUPIST_UPDATE_REHEARSAL: boolean
export async function rehearsalEnabled(): Promise<boolean> {
  if (
    typeof LOUPIST_UPDATE_REHEARSAL !== 'boolean' ||
    !LOUPIST_UPDATE_REHEARSAL ||
    app.isPackaged ||
    !process.defaultApp ||
    process.platform !== 'darwin' ||
    process.env.ORCA_BACKGROUND_LAUNCH !== '1' ||
    process.env.LOUPIST_UPDATE_REHEARSAL !== '1'
  ) {
    return false
  }
  const root = await realpath(app.getPath('userData'))
  return (
    /^\/private\/tmp\/loupist-rehearsal-[A-Za-z0-9]+\/Library\/Application Support\/loupist-dev$/.test(
      root
    ) && (await realpath(app.getPath('home'))) === join(root, 'home')
  )
}
