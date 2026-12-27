import { randomUUID } from 'node:crypto'
import { hasStructuredSessionMarker } from '../../../shared/agent-launch/environment/structured-session-marker'
import {
  ORCA_AGENT_SESSION_CALLER_TOKEN_ENV,
  ORCA_AGENT_SESSION_SPAWN_TOKEN_ENV,
  readInjectedAgentSessionCallerToken,
  readInjectedAgentSessionId
} from '../../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import {
  readOrchestrationCompatibilityEvidence,
  WORKSPACE_SESSION_METHODS
} from '../../../shared/orchestration/orchestration-compatibility-evidence'
import {
  BOT_ITEM_READ_METHOD_NAMES,
  BOT_ITEM_WRITE_METHOD_NAMES
} from '../../../shared/bots/bot-items'
import { CONNECTOR_POST_METHOD_NAMES } from '../../../shared/connectors/connector-action-metadata'
import type { RuntimeOrchestrationEnvelope } from '../../../shared/remote-runtime/rpc/runtime-rpc-envelope'

export function createOrchestrationCompatibilityEnvelope(
  env: NodeJS.ProcessEnv
): RuntimeOrchestrationEnvelope {
  const evidence = readOrchestrationCompatibilityEvidence(env)
  // Only local environment session ids can identify a session on this host.
  const agentSessionId = readInjectedAgentSessionId(env)
  return {
    compatibilityInvocationId: randomUUID(),
    orchestrationCompatibilityEvidence: agentSessionId ? { ...evidence, agentSessionId } : evidence
  }
}

/** The chat a launch or browser command came from, so the host can show its agent or page there.
 *  Only a same-host session can be named: host-stamped (WSL) environments send nothing. */
export function createChatCallerEvidence(
  env: NodeJS.ProcessEnv
): RuntimeOrchestrationEnvelope['orchestrationCompatibilityEvidence'] {
  const agentSessionId = readInjectedAgentSessionId(env)
  if (!agentSessionId || readOrchestrationCompatibilityEvidence(env)?.host) {
    return undefined
  }
  const sessionCallerToken = readInjectedAgentSessionCallerToken(env)
  return sessionCallerToken ? { agentSessionId, sessionCallerToken } : { agentSessionId }
}

/** Methods whose calling agent session the host verifies: a launch, which it records in the caller's
 *  chat (older hosts ignore the evidence), and automation, item and connector post writes, which act
 *  for that session. */
const SESSION_EVIDENCE_METHODS: ReadonlySet<string> = new Set([
  'agent.launch',
  'agent.launchReplay',
  'automation.create',
  'automation.update',
  ...WORKSPACE_SESSION_METHODS,
  'bots.update',
  ...BOT_ITEM_WRITE_METHOD_NAMES,
  ...CONNECTOR_POST_METHOD_NAMES
])

const BOT_ITEM_READS: ReadonlySet<string> = new Set(BOT_ITEM_READ_METHOD_NAMES)

function namesChatCaller(method: string): boolean {
  return SESSION_EVIDENCE_METHODS.has(method) || method.startsWith('browser.')
}

const OVERSIZED_CALLER_TOKEN_SENTINEL = '__oversized_session_caller_token__'

function readRawOrSentinelCallerToken(
  env: Readonly<Record<string, string | undefined>>
): string | undefined {
  const valid = readInjectedAgentSessionCallerToken(env)
  if (valid) {
    return valid
  }
  const raw = env[ORCA_AGENT_SESSION_CALLER_TOKEN_ENV]?.trim()
  return raw ? OVERSIZED_CALLER_TOKEN_SENTINEL : undefined
}

function hasSpawnTokenSignal(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env[ORCA_AGENT_SESSION_SPAWN_TOKEN_ENV] ?? '').trim().length > 0
}

/** True when any chat caller env var or marker is present (including partial/malformed sets). */
export function hasAnyChatCallerSignal(env: Readonly<Record<string, string | undefined>>): boolean {
  return Boolean(
    hasStructuredSessionMarker(env) ||
    hasSpawnTokenSignal(env) ||
    readInjectedAgentSessionId(env) ||
    readRawOrSentinelCallerToken(env)
  )
}

/** True only when same-host chat identity carries both a session ID and valid launch credential. */
export function hasCompleteSameHostChatCallerEnv(
  env: Readonly<Record<string, string | undefined>>
): boolean {
  const evidence = createChatCallerEvidence(env)
  return Boolean(evidence?.agentSessionId && evidence.sessionCallerToken)
}

function namesDesktopBridgeCaller(method: string): boolean {
  return (
    method.startsWith('browser.') ||
    method === 'agent.launch' ||
    method === 'agent.launchReplay' ||
    method === 'bots.googleSetup.write'
  )
}

/** The caller evidence one request carries, read from this process's environment once. */
export class OrchestrationRequestEvidence {
  private readonly orchestration: RuntimeOrchestrationEnvelope
  // A chat's session id means nothing on another server, so reads there go like a shell's.
  private readonly remoteRead: RuntimeOrchestrationEnvelope
  private readonly chatCaller: RuntimeOrchestrationEnvelope['orchestrationCompatibilityEvidence']
  private readonly workspaceSessionEvidence: RuntimeOrchestrationEnvelope['orchestrationCompatibilityEvidence']
  private readonly bridgeCaller: RuntimeOrchestrationEnvelope['orchestrationCompatibilityEvidence']

  constructor(env: NodeJS.ProcessEnv) {
    this.orchestration = createOrchestrationCompatibilityEnvelope(env)
    const { agentSessionId: _session, ...shell } =
      this.orchestration.orchestrationCompatibilityEvidence ?? {}
    this.remoteRead = {
      ...this.orchestration,
      orchestrationCompatibilityEvidence: Object.keys(shell).length > 0 ? shell : undefined
    }
    this.chatCaller = createChatCallerEvidence(env)
    const rawAgentSessionId = readInjectedAgentSessionId(env)
    const rawCallerToken = readRawOrSentinelCallerToken(env)
    const structuredSession = hasStructuredSessionMarker(env) || hasSpawnTokenSignal(env)
    const host = this.orchestration.orchestrationCompatibilityEvidence?.host
    this.workspaceSessionEvidence =
      rawAgentSessionId || rawCallerToken || structuredSession
        ? {
            ...(rawAgentSessionId ? { agentSessionId: rawAgentSessionId } : {}),
            ...(rawCallerToken ? { sessionCallerToken: rawCallerToken } : {}),
            ...(structuredSession ? { structuredSession: true as const } : {}),
            ...(host ? { host } : {})
          }
        : undefined
    // Only same-host terminals carry routing identity; host-stamped (WSL) shells belong to another host.
    const terminalHandle = shell.host ? undefined : shell.terminalHandle
    this.bridgeCaller =
      this.chatCaller || terminalHandle
        ? { ...this.chatCaller, ...(terminalHandle ? { terminalHandle } : {}) }
        : undefined
  }

  envelopeFor(
    method: string,
    request: { remote: boolean; mutation: boolean; requestId: string | undefined }
  ): RuntimeOrchestrationEnvelope {
    if (method === 'agent.send' && !request.remote) {
      // Retain terminal and partial chat evidence so an agent never looks like a standalone send.
      const evidence = {
        ...this.orchestration.orchestrationCompatibilityEvidence,
        ...this.workspaceSessionEvidence
      }
      return Object.keys(evidence).length ? { orchestrationCompatibilityEvidence: evidence } : {}
    }
    if (WORKSPACE_SESSION_METHODS.has(method)) {
      if (request.remote) {
        return {}
      }
      return this.workspaceSessionEvidence
        ? { orchestrationCompatibilityEvidence: this.workspaceSessionEvidence }
        : {}
    }
    if (method.startsWith('orchestration.')) {
      const base = request.remote && !request.mutation ? this.remoteRead : this.orchestration
      return {
        ...base,
        compatibilityInvocationId: request.requestId ?? base.compatibilityInvocationId
      }
    }
    // A worker's own terminal or chat names itself, so the terminal it creates closes with it.
    if ((method === 'terminal.create' || method === 'terminal.split') && !request.remote) {
      return {
        orchestrationCompatibilityEvidence: this.orchestration.orchestrationCompatibilityEvidence
      }
    }
    // An item read names its chat, or its worker's terminal, so it reaches only what that caller may.
    if (BOT_ITEM_READS.has(method) && !request.remote) {
      const evidence = { ...this.remoteRead.orchestrationCompatibilityEvidence, ...this.chatCaller }
      return Object.keys(evidence).length > 0
        ? { orchestrationCompatibilityEvidence: evidence }
        : {}
    }
    // Closing a bot's chats is the owner's; a terminal names itself so the host can tell whose it is.
    if (method === 'bots.chats.close' && !request.remote) {
      return {
        orchestrationCompatibilityEvidence: this.remoteRead.orchestrationCompatibilityEvidence
      }
    }
    if (namesDesktopBridgeCaller(method) && !request.remote && this.bridgeCaller) {
      return { orchestrationCompatibilityEvidence: this.bridgeCaller }
    }
    return namesChatCaller(method) && !request.remote && this.chatCaller
      ? { orchestrationCompatibilityEvidence: this.chatCaller }
      : {}
  }
}
