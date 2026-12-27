import { expect, it } from 'vitest'
import { fingerprintOrchestrationPeer } from '../orchestration/federation/environment-transport'
import type { MobileDesktopRelayHost, MobileDesktopRelayHosts } from './mobile-desktop-relay-hosts'
import { RelayLink } from './mobile-desktop-relay-link'
import { rewriteRelayedPhoneRequest } from './relayed-phone-frames'
import { runRelayedRequestPreflight } from './relayed-request-preflight'

it('never forwards a session or status request pinned to the peer that a server replaced', async () => {
  const originalPeer = fingerprintOrchestrationPeer(Buffer.alloc(32, 1).toString('base64'))
  const host: MobileDesktopRelayHost = {
    environmentId: 'env-1',
    fence: 'replacement',
    pairing: {
      v: 2,
      scope: 'runtime',
      endpoint: 'ws://127.0.0.1:1',
      publicKeyB64: Buffer.alloc(32, 2).toString('base64'),
      deviceToken: 'host-token'
    }
  }
  const currentPeer = fingerprintOrchestrationPeer(host.pairing.publicKeyB64)
  expect(currentPeer).not.toBe(originalPeer)

  let attemptedIo = false
  function forbidIo(): never {
    attemptedIo = true
    throw new Error('Peer preflight must finish before contacting the host')
  }
  const hosts: MobileDesktopRelayHosts = {
    list: forbidIo,
    resolve: forbidIo,
    call: forbidIo,
    hostsBrowserPage: forbidIo,
    onEnvironmentRetired: forbidIo,
    onStatusChanged: forbidIo,
    watchChanges: forbidIo
  }
  const socket = { send: forbidIo, sendBinary: forbidIo, close: forbidIo }
  const replies: unknown[] = []
  const link = new RelayLink(
    host.environmentId,
    {
      delegatedScope: 'runtime',
      connectionId: 'connection',
      deviceId: 'desktop',
      deviceToken: 'desktop-token',
      clientCapabilities: () => [],
      reply: (frame) => replies.push(JSON.parse(frame)),
      sendBinary: forbidIo
    },
    forbidIo,
    async () => ({ host, hostToken: host.pairing.deviceToken, socket })
  )
  const opened = await link.opened
  const params = { worktreeId: 'folder:/seed', tabId: 'seed-tab' }
  function preflight(id: string, method: string, expectedPeerFingerprint: string) {
    const request = {
      id,
      method,
      params: method === 'status.get' ? {} : params,
      expectedPeerFingerprint,
      executionHost: 'runtime:env-1',
      deviceToken: link.phone.deviceToken
    }
    link.replies.noteForwarded(id, { method })
    return runRelayedRequestPreflight({
      hosts,
      link,
      request,
      outgoing: rewriteRelayedPhoneRequest(
        JSON.stringify(request),
        link.phone.deviceToken,
        opened.hostToken
      ),
      socket: opened.socket,
      host: opened.host,
      pendingGeneration: null,
      isCurrent: () => !link.abortController.signal.aborted,
      timeoutMs: 5000
    })
  }

  expect(await preflight('stale', 'session.tabs.activate', originalPeer)).toBeNull()
  expect(await preflight('old-status', 'status.get', originalPeer)).toBeNull()
  expect(replies).toMatchObject([
    { id: 'stale', ok: false, error: { code: 'runtime_source_mismatch' } },
    { id: 'old-status', ok: false, error: { code: 'runtime_source_mismatch' } }
  ])

  const admitted = await preflight('current', 'session.tabs.activate', currentPeer)
  expect(admitted && JSON.parse(admitted)).toEqual({
    id: 'current',
    method: 'session.tabs.activate',
    params
  })
  expect(attemptedIo).toBe(false)
})
