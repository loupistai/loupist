import { afterEach, describe, expect, it, vi } from 'vitest'
import { redactOrchestrationCompatibilitySecrets } from '../../../shared/orchestration/orchestration-compatibility-evidence'
import { workspaceHandlers } from '../../loupist/workspace'
import { RuntimeClient } from '../../runtime/client'
import {
  ORCHESTRATION_COMPATIBILITY_HOST_ID_ENV,
  ORCHESTRATION_COMPATIBILITY_HOST_INCARNATION_ENV,
  ORCHESTRATION_COMPATIBILITY_HOST_KIND_ENV
} from '../../../shared/orchestration/orchestration-compatibility-evidence'
import { OrchestrationRequestEvidence } from './orchestration-compatibility-envelope'

const CHAT = '55555555-5555-4555-8555-555555555555'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('the session a connector call names', () => {
  it('sends same-host terminal identity on browser commands without leaking secrets or WSL stamps', () => {
    const opts = { remote: false, mutation: false, requestId: undefined }
    const local = new OrchestrationRequestEvidence({
      ORCA_TERMINAL_HANDLE: 'term-1',
      ORCA_AGENT_LAUNCH_TOKEN: 'secret-token'
    })
    expect(local.envelopeFor('browser.snapshot', opts).orchestrationCompatibilityEvidence).toEqual({
      terminalHandle: 'term-1'
    })
    expect(
      local.envelopeFor('browser.snapshot', { ...opts, remote: true })
        .orchestrationCompatibilityEvidence
    ).toBeUndefined()
    const wsl = new OrchestrationRequestEvidence({
      ORCA_TERMINAL_HANDLE: 'win-term-1',
      ORCA_AGENT_SESSION_ID: CHAT,
      [ORCHESTRATION_COMPATIBILITY_HOST_KIND_ENV]: 'wsl',
      [ORCHESTRATION_COMPATIBILITY_HOST_ID_ENV]: 'host-1',
      [ORCHESTRATION_COMPATIBILITY_HOST_INCARNATION_ENV]: 'Ubuntu'
    })
    expect(
      wsl.envelopeFor('browser.snapshot', opts).orchestrationCompatibilityEvidence
    ).toBeUndefined()
  })

  it('distinguishes standalone agent sends from terminal and partial session sends', () => {
    const evidence = (env: NodeJS.ProcessEnv, remote = false) =>
      new OrchestrationRequestEvidence(env).envelopeFor('agent.send', {
        remote,
        mutation: true,
        requestId: undefined
      }).orchestrationCompatibilityEvidence
    expect(evidence({})).toBeUndefined()
    expect(evidence({ ORCA_TERMINAL_HANDLE: 'terminal' })).toEqual({ terminalHandle: 'terminal' })
    expect(evidence({ ORCA_STRUCTURED_SESSION: '1' })).toEqual({ structuredSession: true })
    expect(evidence({ ORCA_AGENT_SESSION_ID: CHAT })).toEqual({ agentSessionId: CHAT })
    expect(evidence({ ORCA_AGENT_SESSION_ID: CHAT }, true)).toBeUndefined()
  })

  it('carries authenticated session identity + caller token on investment CLI calls and fails closed when structured marker lacks identity', async () => {
    const authed = new OrchestrationRequestEvidence({
      ORCA_AGENT_SESSION_ID: CHAT,
      ORCA_AGENT_SESSION_CALLER_TOKEN: 'caller-secret-123',
      ORCA_STRUCTURED_SESSION: '1'
    })
    for (const method of ['investment.knowledge', 'investment.portfolio', 'investment.programs']) {
      const localEnvelope = authed.envelopeFor(method, {
        remote: false,
        mutation: false,
        requestId: undefined
      })
      expect(localEnvelope.orchestrationCompatibilityEvidence).toEqual({
        agentSessionId: CHAT,
        sessionCallerToken: 'caller-secret-123',
        structuredSession: true
      })
      expect(redactOrchestrationCompatibilitySecrets(localEnvelope)).toEqual({
        orchestrationCompatibilityEvidence: '[redacted]'
      })
      expect(
        redactOrchestrationCompatibilitySecrets(localEnvelope.orchestrationCompatibilityEvidence)
      ).toEqual({
        agentSessionId: CHAT,
        sessionCallerToken: '[redacted]',
        structuredSession: true
      })
      expect(
        authed.envelopeFor(method, { remote: true, mutation: false, requestId: undefined })
          .orchestrationCompatibilityEvidence
      ).toBeUndefined()
    }

    // Structured session missing ORCA_AGENT_SESSION_ID must still advertise structuredSession: true rather than downgrading to external shell.
    const missingId = new OrchestrationRequestEvidence({ ORCA_STRUCTURED_SESSION: '1' })
    expect(
      missingId.envelopeFor('investment.knowledge', {
        remote: false,
        mutation: false,
        requestId: undefined
      }).orchestrationCompatibilityEvidence
    ).toEqual({ structuredSession: true })

    // Orphan launch credential without session ID must not drop sessionCallerToken to `{}`.
    const tokenOnly = new OrchestrationRequestEvidence({
      ORCA_AGENT_SESSION_CALLER_TOKEN: 'orphan-secret'
    })
    expect(
      tokenOnly.envelopeFor('investment.knowledge', {
        remote: false,
        mutation: false,
        requestId: undefined
      }).orchestrationCompatibilityEvidence
    ).toEqual({ sessionCallerToken: 'orphan-secret' })

    // Orphan spawn token without full identity signals structuredSession without forwarding the spawn token.
    const spawnOnly = new OrchestrationRequestEvidence({
      ORCA_AGENT_SESSION_SPAWN_TOKEN: 'spawn-off-only'
    })
    const spawnEnvelope = spawnOnly.envelopeFor('investment.knowledge', {
      remote: false,
      mutation: false,
      requestId: undefined
    })
    expect(spawnEnvelope.orchestrationCompatibilityEvidence).toEqual({ structuredSession: true })
    expect(JSON.stringify(spawnEnvelope)).not.toContain('spawn-off-only')

    // Host-stamped (WSL) env must preserve agentSessionId, token and host so the main process refuses host boundary rather than downgrading.
    const wslChat = new OrchestrationRequestEvidence({
      ORCA_AGENT_SESSION_ID: CHAT,
      ORCA_AGENT_SESSION_CALLER_TOKEN: 'caller-secret-123',
      ORCA_ORCHESTRATION_COMPATIBILITY_HOST_KIND: 'wsl',
      ORCA_ORCHESTRATION_COMPATIBILITY_HOST_ID: 'wsl-host',
      ORCA_ORCHESTRATION_COMPATIBILITY_HOST_INCARNATION: 'wsl-inc',
      ORCA_ORCHESTRATION_COMPATIBILITY_ATTACHMENT: 'wsl-att'
    })
    expect(
      wslChat.envelopeFor('investment.knowledge', {
        remote: false,
        mutation: false,
        requestId: undefined
      }).orchestrationCompatibilityEvidence
    ).toMatchObject({
      agentSessionId: CHAT,
      sessionCallerToken: 'caller-secret-123',
      host: { kind: 'wsl', hostId: 'wsl-host', distro: 'wsl-inc' }
    })

    // Ordinary external shell emits no session evidence.
    const external = new OrchestrationRequestEvidence({})
    expect(
      external.envelopeFor('investment.knowledge', {
        remote: false,
        mutation: false,
        requestId: undefined
      })
    ).toEqual({})

    // workspace CLI handler refuses ANY incomplete/inconsistent chat env before calling runtime.
    const client = new RuntimeClient('/tmp/unused', 5_000, null, null)
    const call = vi.spyOn(client, 'call')
    for (const badEnv of [
      { ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: '' },
      {
        ORCA_AGENT_SESSION_SPAWN_TOKEN: 'spawn-off-only',
        ORCA_AGENT_SESSION_ID: '',
        ORCA_AGENT_SESSION_CALLER_TOKEN: '',
        ORCA_STRUCTURED_SESSION: ''
      },
      {
        ORCA_AGENT_SESSION_CALLER_TOKEN: 'orphan-token',
        ORCA_AGENT_SESSION_ID: '',
        ORCA_STRUCTURED_SESSION: ''
      },
      {
        ORCA_AGENT_SESSION_ID: CHAT,
        ORCA_AGENT_SESSION_CALLER_TOKEN: '',
        ORCA_STRUCTURED_SESSION: ''
      },
      {
        ORCA_AGENT_SESSION_CALLER_TOKEN: 'x'.repeat(5_000),
        ORCA_AGENT_SESSION_ID: CHAT,
        ORCA_STRUCTURED_SESSION: ''
      }
    ]) {
      vi.unstubAllEnvs()
      for (const [k, v] of Object.entries(badEnv)) {
        vi.stubEnv(k, v)
      }
      await expect(
        workspaceHandlers['world list']!({
          client,
          flags: new Map([['workspace', 'ws-1']]),
          cwd: '/tmp',
          json: true
        })
      ).rejects.toThrow(/could not be identified/i)
    }
    expect(call).not.toHaveBeenCalled()
  })
})
