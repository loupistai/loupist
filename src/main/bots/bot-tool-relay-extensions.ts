import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { investmentProblems } from '../../shared/loupist/investment-problems'
import { refuseUnsealedSecrets } from './bot-tool-credential-envelope'
import type { BotToolCredential } from './bot-tool-credentials'
import type { BotToolOAuthKey } from './tool-oauth/bot-tool-oauth'
import type { BotToolCredentialAnswer } from './tool-oauth/bot-tool-credential-source'
import {
  managedToolProvider,
  sendManagedRequest,
  type BotManagedToolProvider,
  type ManagedResponse,
  type ManagedToolCall
} from './bot-tool-extensions'

export { managedToolProvider, type ManagedResponse }

export async function resolveManagedToolCredential<
  Req extends { onLinked?: (key: BotToolOAuthKey) => void },
  Ans extends { kind: string; url?: string }
>(
  provider: BotManagedToolProvider,
  credential: BotToolCredential,
  request: Req,
  linkedFrom: string | undefined,
  resolveLinked: (nextRequest: Req & BotToolOAuthKey, linkedFrom: string) => Promise<Ans>
): Promise<
  | Ans
  | { kind: 'missing' }
  | {
      kind: 'ready'
      url: string
      headers: Record<string, string>
      session: string
      managedFields: Record<string, string>
    }
> {
  if (credential.source !== provider.provider) {
    return { kind: 'missing' }
  }
  refuseUnsealedSecrets(Object.keys(credential.headers).length > 0)
  const linked = provider.linkedProfile(credential)
  if (linked) {
    if (linkedFrom) {
      return { kind: 'missing' }
    }
    request.onLinked?.(linked)
    const result = await resolveLinked({ ...request, ...linked }, credential.url)
    return result.kind === 'ready' ? { ...result, url: credential.url } : result
  }
  return {
    kind: 'ready',
    url: credential.url,
    headers: {},
    session: createHash('sha256').update(JSON.stringify(credential)).digest('hex'),
    managedFields: credential.headers
  }
}

export function managedUnavailableProblem(
  provider: BotManagedToolProvider | undefined,
  kind: string
): string | null {
  return provider && (kind === 'missing' || kind === 'lost' || kind === 'unreadable')
    ? investmentProblems.profile
    : null
}

export async function runRelayAttemptLoop(params: {
  provider: BotManagedToolProvider | undefined
  req: IncomingMessage
  body: Buffer | undefined
  scope: string
  key: string
  owner: string
  credentialId: string
  signal: AbortSignal
  sessionId: string | undefined
  sessionEndedMessage: string
  sessions: { get(k: string): string | undefined }
  problems: { set(k: string, v: string): void }
  ask: (refusal?: { rejected?: string; refusedFresh?: string }) => Promise<BotToolCredentialAnswer>
  onUnavailable: (
    answer: Exclude<BotToolCredentialAnswer, { kind: 'ready' }>
  ) => Promise<void> | void
  onRefusal: (status: number, message: string) => Error
  sendFallback: (answer: Extract<BotToolCredentialAnswer, { kind: 'ready' }>) => Promise<Response>
}): Promise<{
  upstream: ManagedResponse
  answer: Extract<BotToolCredentialAnswer, { kind: 'ready' }>
} | null> {
  let answer = await params.ask()
  for (let tries = 1; ; tries += 1) {
    if (answer.kind !== 'ready') {
      const problem = managedUnavailableProblem(params.provider, answer.kind)
      if (problem) {
        params.problems.set(params.key, problem)
        throw params.onRefusal(403, problem)
      }
      await params.onUnavailable(answer)
      return null
    }
    const ready = answer
    if (params.sessionId) {
      const known = params.sessions.get(`${params.key}\0${params.sessionId}`)
      if (known === undefined ? ready.bearer !== undefined : known !== ready.session) {
        throw params.onRefusal(404, params.sessionEndedMessage)
      }
    }
    const call = {
      owner: params.owner,
      host: params.scope === 'host',
      credentialId: params.credentialId,
      body: params.body,
      signal: params.signal,
      answer: ready
    }
    const upstream = await dispatchManagedOrUpstream(params.provider, params.req, call, () =>
      params.sendFallback(ready)
    )
    if (upstream.status !== 401 || ready.bearer === undefined) {
      return { upstream, answer: ready }
    }
    await upstream.body?.cancel()
    if (tries === 2) {
      await params.ask({ refusedFresh: ready.bearer })
      await params.onUnavailable({ kind: 'sign-in-needed' })
      return null
    }
    answer = await params.ask({ rejected: ready.bearer })
  }
}

export function dispatchManagedOrUpstream(
  provider: BotManagedToolProvider | undefined,
  req: IncomingMessage,
  call: Omit<ManagedToolCall, 'path' | 'method'>,
  sendFallback: () => Promise<Response>
): Promise<ManagedResponse> {
  return provider ? sendManagedRequest(provider, req, call) : sendFallback()
}

export function replyOnUnavailable(
  answers: {
    answerSignInNeeded: (
      req: IncomingMessage,
      res: ServerResponse,
      body: Buffer | undefined
    ) => void
    answerUnavailable: (req: IncomingMessage, res: ServerResponse, body: Buffer | undefined) => void
    answerToolGone: (
      req: IncomingMessage,
      res: ServerResponse,
      body: Buffer | undefined,
      scope: 'bot' | 'host',
      kind: 'missing' | 'lost' | 'unreadable'
    ) => void
  },
  req: IncomingMessage,
  res: ServerResponse,
  body: Buffer | undefined,
  scope: 'bot' | 'host',
  answer: Exclude<BotToolCredentialAnswer, { kind: 'ready' }>
): void {
  if (answer.kind === 'sign-in-needed') {
    answers.answerSignInNeeded(req, res, body)
  } else if (answer.kind === 'unavailable') {
    answers.answerUnavailable(req, res, body)
  } else {
    answers.answerToolGone(req, res, body, scope, answer.kind)
  }
}

export function recordManagedRelayOutcome(
  provider: BotManagedToolProvider | undefined,
  upstream: ManagedResponse,
  key: string,
  problems: { set(k: string, v: string): void; delete(k: string): void },
  scope: string,
  onRefused: () => void
): void {
  if (provider && upstream.managedProblem) {
    problems.set(key, investmentProblems[upstream.managedProblem])
    console.warn('[bot-tool-relay] Managed connector', {
      problem: upstream.managedProblem,
      reason: upstream.managedDenial,
      scope
    })
  } else if (upstream.status === 401 || upstream.status === 403) {
    onRefused()
  } else if (upstream.ok && (!provider || upstream.managedCall)) {
    problems.delete(key)
  }
}
