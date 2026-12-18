import formats from './formats.json'

export const upgradeDirectory = '.loupist-upgrades'
export const indexFile = 'orca-profile-index.json'
export const profileKey = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
export const scopeKey = /^[a-f0-9]{64}$/
export const sessionKey = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

const guidance = {
  upgrade_required: 'Open Loupist on this computer to upgrade the saved data before trying again.',
  upgrade_in_progress:
    'Loupist is upgrading the saved data. Wait for it to finish before trying again.',
  newer_data:
    'These files require a newer version of Loupist. Open them with the version that saved them or later.',
  recovery_required:
    'Loupist could not verify the saved data. Reopen Loupist to recover it before continuing.'
}
export type UpgradeReason = keyof typeof guidance

export class UpgradeError extends Error {
  constructor(
    readonly code: UpgradeReason,
    options?: ErrorOptions
  ) {
    super(guidance[code], options)
  }
}

export function verify(value: unknown): asserts value {
  if (!value) {
    throw new UpgradeError('recovery_required')
  }
}

export function older(version: unknown, target: number, floor = 1): boolean {
  verify(typeof version === 'number' && Number.isSafeInteger(version) && version >= floor)
  if (version > target) {
    throw new UpgradeError('newer_data')
  }
  return version < target
}

export function checkLedger(value: Record<string, unknown>): void {
  verify(!older(value.generation, formats.generation) && !older(value.protocol, formats.protocol))
  verify(typeof value.minAppVersion === 'string' && /^\d+\.\d+\.\d+$/.test(value.minAppVersion))
  const current = formats.minAppVersion.split('.').map(Number)
  const required = value.minAppVersion.split('.').map(Number)
  for (const [i, part] of required.entries()) {
    if (part > current[i]) {
      throw new UpgradeError('newer_data')
    }
    if (part < current[i]) {
      break
    }
  }
  verify(
    typeof value.session === 'string' &&
      sessionKey.test(value.session) &&
      typeof value.planDigest === 'string' &&
      scopeKey.test(value.planDigest)
  )
}
