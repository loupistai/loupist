import { createHash } from 'node:crypto'
import type { AgentJournalMessageItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import { BoundedMap } from '../../../shared/collections/bounded-map'
import type { LensRequest } from '../../../shared/loupist/lens-request'

type Instruction = { digest: string; inFlight?: boolean }
const pending = new BoundedMap<string, Instruction>({ maxEntries: 2000 })

function fingerprint(action: 'rules.set' | 'rules.toggle' | 'method', value: string | boolean) {
  return createHash('sha256')
    .update(JSON.stringify([action, value]))
    .digest('hex')
}

export function clearLensInstruction(sessionId?: string) {
  if (sessionId === undefined) {
    pending.clear()
  } else {
    pending.delete(sessionId)
  }
}

export function rememberLensInstruction(sessionId: string, message: AgentJournalMessageItem) {
  pending.delete(sessionId)
  const [block] = message.blocks
  // Only a plain message stamped by the local desktop can authorize a change.
  if (
    message.role !== 'user' ||
    message.typedBy?.by !== 'host' ||
    Object.keys(message).some((key) => !['kind', 'role', 'blocks', 'typedBy'].includes(key)) ||
    message.blocks.length !== 1 ||
    block.type !== 'text' ||
    Object.keys(block).some((key) => key !== 'type' && key !== 'text') ||
    !block.text.isWellFormed() ||
    block.text.length > 16512 ||
    /<<<(?:END_)?UNTRUSTED_EVIDENCE>>>/i.test(block.text)
  ) {
    return
  }
  const toggle =
    /^(?:My Rules|내 규칙|나의 규칙)(?:을|를)?\s+(on|off|켜기|끄기|(?:켜|꺼)\s*줘(?:요)?|(?:켜|꺼)\s*주세요)[.!]?$/i.exec(
      block.text.trim()
    )
  if (toggle) {
    pending.set(sessionId, { digest: fingerprint('rules.toggle', /^(on$|켜)/i.test(toggle[1])) })
    return
  }
  const command =
    /^(?:(My Rules|내 규칙|나의 규칙)|Lens method|렌즈 원칙|렌즈 방법론)[:：] ?([\s\S]+)$/i.exec(
      block.text
    )
  if (command && command[2].trim()) {
    pending.set(sessionId, { digest: fingerprint(command[1] ? 'rules.set' : 'method', command[2]) })
  }
}

export function hasLensInstruction(sessionId: string | undefined, request: LensRequest) {
  const token = sessionId && pending.peek(sessionId)
  return !!token && !token.inFlight && matches(token.digest, request)
}

export async function withLensInstruction<T>(
  sessionId: string | undefined,
  request: LensRequest,
  write: () => Promise<T>
): Promise<T> {
  const token = sessionId && pending.get(sessionId)
  if (!sessionId || !token || token.inFlight || !matches(token.digest, request)) {
    throw new Error('user_instruction_required')
  }
  token.inFlight = true
  try {
    return await write()
  } catch (error) {
    // Only a definitive pre-write revision conflict can safely reuse this instruction.
    if (error instanceof Error && error.message === 'lens_revision_conflict') {
      token.inFlight = false
    }
    throw error
  } finally {
    if (token.inFlight && pending.peek(sessionId) === token) {
      pending.delete(sessionId)
    }
  }
}

function matches(digest: string, request: LensRequest): boolean {
  const { input, action } = request
  if (input?.userInstructed !== true) {
    return false
  }
  const only = (...fields: string[]) =>
    Object.keys(input).every((key) => key === 'userInstructed' || fields.includes(key))
  if (action === 'rules.set') {
    return (
      only('markdown', 'expectedRevision') &&
      typeof input.markdown === 'string' &&
      fingerprint(action, input.markdown) === digest
    )
  }
  if (action === 'rules.toggle') {
    return (
      only('enabled', 'expectedRevision') &&
      typeof input.enabled === 'boolean' &&
      fingerprint(action, input.enabled) === digest
    )
  }
  if (action === 'page.create') {
    return (
      only('kind', 'id', 'title', 'body') &&
      input.kind === 'method' &&
      typeof input.body === 'string' &&
      fingerprint('method', input.body) === digest
    )
  }
  if (action === 'page.patch') {
    if (
      !request.id?.startsWith('method/') ||
      !only('sections') ||
      !Array.isArray(input.sections) ||
      input.sections.length !== 1
    ) {
      return false
    }
    const step: unknown = input.sections[0]
    return (
      typeof step === 'object' &&
      !!step &&
      'op' in step &&
      step.op === 'append' &&
      'heading' in step &&
      (step.heading === 'Principles' || step.heading === '원칙') &&
      'markdown' in step &&
      typeof step.markdown === 'string' &&
      fingerprint('method', step.markdown) === digest
    )
  }
  return false
}
