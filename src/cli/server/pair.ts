import { mobileUnavailable } from '../../shared/app-lifecycle/identity/loupist-mobile-companion'
import type { CommandHandler } from '../dispatch/dispatch'
import { getOptionalStringFlag } from '../arguments/flags'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'
import type { RuntimeClient } from '../runtime/client'
import type { RuntimeStatus } from '../../shared/remote-runtime/session-graph/runtime-session-contracts'
import { PAIRING_OFFER_CREATOR_RUNTIME_CAPABILITY } from '../../shared/remote-runtime/pairing/pairing-offer-creator-capability'
import {
  PAIRING_CREATE_OFFER_METHOD,
  type PairingCreateOfferParams,
  type PairingCreateOfferResult
} from '../../shared/remote-runtime/pairing/pairing-create-offer-contract'
import {
  PAIRING_LIST_DEVICES_METHOD,
  PAIRING_REVOKE_DEVICE_METHOD,
  type PairingListDevicesResult,
  type PairingRevokeDeviceResult
} from '../../shared/remote-runtime/pairing/pairing-device-admin-contract'
import { escapeTerminalControlCharacters } from '../../shared/terminal/output/terminal-control-character-escape'

/** The terminal this runs in, so a link minted from a paired client's terminal goes when that client is revoked. */
async function callerTerminal(
  client: RuntimeClient
): Promise<Pick<PairingCreateOfferParams, 'callerTerminalHandle'>> {
  const handle = process.env.ORCA_TERMINAL_HANDLE
  if (!handle) {
    return {}
  }
  const status = await client.call<RuntimeStatus>('status.get')
  return status.result.capabilities?.includes(PAIRING_OFFER_CREATOR_RUNTIME_CAPABILITY)
    ? { callerTerminalHandle: handle }
    : {}
}

export function formatPairingOffer(offer: PairingCreateOfferResult): string {
  if (!offer.available) {
    const cause = offer.relayFailure ? `: ${offer.relayFailure.code}` : ''
    return `Pairing is unavailable (${offer.reason}${cause}). ${offer.guidance}`
  }
  const lines: string[] = []
  if (offer.scope !== 'runtime') {
    return mobileUnavailable
  }
  lines.push('Paste this link in Settings → Remote Loupist Servers → Add Server.', offer.pairingUrl)
  if (offer.webClientUrl) {
    lines.push('', 'Or open it in a browser:', offer.webClientUrl)
  }
  if (offer.endpoint) {
    lines.push('', `The client will connect to ${offer.endpoint}.`)
  }
  lines.push('Treat the link like a password: it grants access to this Loupist.')
  return lines.join('\n')
}

function formatPairingDevices({ devices }: PairingListDevicesResult): string {
  if (devices.length === 0) {
    return 'No paired devices or access links.'
  }
  return devices
    .map(({ deviceId, name, scope, pairedAt, lastSeenAt, signedIn }) => {
      const mobile = signedIn ? 'Mobile, signed in to Loupist' : 'Mobile'
      const kind = scope === 'mobile' ? mobile : 'Remote Loupist'
      const label = escapeTerminalControlCharacters(name, true)
      const id = escapeTerminalControlCharacters(deviceId, true)
      const created = new Date(pairedAt).toJSON() ?? 'Unknown'
      const seen = lastSeenAt === null ? 'Never' : (new Date(lastSeenAt).toJSON() ?? 'Unknown')
      return `${id}  ${label} (${kind})  ${lastSeenAt === null ? 'Created' : 'Paired'} ${created}  Last seen ${seen}`
    })
    .join('\n')
}

function requirePairingOwner(client: RuntimeClient): void {
  if (client.isRemote) {
    throw new RuntimeClientError(
      'forbidden',
      'Run this command in a shell on the server as the user running Loupist. An SSH shell works. Use --environment local on the server to override a paired selection.'
    )
  }
}

export const PAIR_HANDLERS: Record<string, CommandHandler> = {
  pair: async ({ client, flags, json }) => {
    if (flags.has('mobile') || flags.has('relay')) {
      throw new RuntimeClientError('invalid_argument', mobileUnavailable)
    }
    const params: PairingCreateOfferParams = {
      scope: 'runtime',
      address: getOptionalStringFlag(flags, 'address'),
      relay: false,
      grantDesktopControl: flags.get('grant-desktop-control') === true,
      rotate: flags.get('rotate') === true,
      ...(await callerTerminal(client))
    }
    const response = await client.call<PairingCreateOfferResult>(
      PAIRING_CREATE_OFFER_METHOD,
      params
    )
    if (response.result.available && response.result.scope !== 'runtime') {
      throw new RuntimeClientError('invalid_argument', mobileUnavailable)
    }
    printResult(response, json, formatPairingOffer)
    if (!response.result.available) {
      process.exitCode = 1
    }
  },
  'pair devices': async ({ client, json }) => {
    requirePairingOwner(client)
    const response = await client.call<PairingListDevicesResult>(PAIRING_LIST_DEVICES_METHOD)
    printResult(response, json, formatPairingDevices)
  },
  'pair revoke': async ({ client, flags, json }) => {
    const deviceId = getOptionalStringFlag(flags, 'device-id')
    if (!deviceId) {
      throw new RuntimeClientError('invalid_argument', 'Usage: loupist pair revoke <id>')
    }
    requirePairingOwner(client)
    const response = await client.call<PairingRevokeDeviceResult>(PAIRING_REVOKE_DEVICE_METHOD, {
      deviceId
    })
    if (response.result.status === 'not_found') {
      throw new RuntimeClientError(
        'device_not_found',
        'No device or access link has that ID. Run `loupist pair devices` to list IDs.'
      )
    }
    if (response.result.status === 'cleanup_failed') {
      throw new RuntimeClientError(
        'device_revoke_failed',
        'Could not finish revoking access. Retry the command.'
      )
    }
    printResult(
      response,
      json,
      () => `Revoked access for ${escapeTerminalControlCharacters(deviceId, true)}.`
    )
  }
}
