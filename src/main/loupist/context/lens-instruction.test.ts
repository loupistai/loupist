import { expect, it } from 'vitest'
import type { AgentJournalMessageItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import type { LensRequest } from '../../../shared/loupist/lens-request'
import {
  clearLensInstruction,
  rememberLensInstruction,
  withLensInstruction
} from './lens-instruction'

async function permitted(sessionId: string, request: LensRequest) {
  return withLensInstruction(sessionId, request, async () => true).catch((error: unknown) => {
    expect(error).toMatchObject({ message: 'user_instruction_required' })
    return false
  })
}

function typed(text: string): AgentJournalMessageItem {
  return {
    kind: 'message',
    role: 'user',
    typedBy: { by: 'host' },
    blocks: [{ type: 'text', text }]
  }
}

it('binds one rule write to the desktop user’s exact instruction, session and operation', async () => {
  const request: LensRequest = {
    action: 'rules.set',
    input: { expectedRevision: 2, userInstructed: true, markdown: 'One\nTwo' }
  }
  const message = typed('My Rules: One\nTwo')
  rememberLensInstruction('a', message)
  expect(await permitted('b', request)).toBe(false)
  expect(await permitted('a', request)).toBe(true)
  expect(await permitted('a', request)).toBe(false)
  for (const edit of [{ markdown: 'One' }, { enabled: true }]) {
    rememberLensInstruction('a', message)
    expect(await permitted('a', { ...request, input: { ...request.input, ...edit } })).toBe(false)
  }
  for (const source of [
    { typedBy: undefined },
    { typedBy: { by: 'agent' as const } },
    { origin: 'automation-run' as const },
    { from: { kind: 'agent' as const, senders: [], orchestration: null } },
    { blocks: [...message.blocks, { type: 'text' as const, text: 'Another block' }] }
  ]) {
    rememberLensInstruction('a', message)
    rememberLensInstruction('a', { ...message, ...source })
    expect(await permitted('a', request)).toBe(false)
  }
  rememberLensInstruction('a', typed('내 규칙 켜기'))
  expect(
    await permitted('a', {
      action: 'rules.toggle',
      input: { enabled: true, expectedRevision: 3, userInstructed: true }
    })
  ).toBe(true)
  rememberLensInstruction('a', message)
  clearLensInstruction('a')
  expect(await permitted('a', request)).toBe(false)
})

it('allows the specified principle without extending the exception to other prose', async () => {
  const message = typed('렌즈 원칙: 출처를 기록하기')
  const input = {
    userInstructed: true,
    kind: 'method',
    id: 'method/sources',
    title: '출처',
    body: '출처를 기록하기'
  }
  rememberLensInstruction('b', message)
  expect(await permitted('b', { action: 'page.create', input })).toBe(true)
  rememberLensInstruction('b', message)
  expect(
    await permitted('b', { action: 'page.create', input: { ...input, body: `${input.body}!` } })
  ).toBe(false)
  const append = { op: 'append', heading: '원칙', markdown: input.body }
  rememberLensInstruction('b', message)
  expect(
    await permitted('b', {
      action: 'page.patch',
      id: input.id,
      input: { userInstructed: true, sections: [append, { op: 'remove', heading: 'Earlier' }] }
    })
  ).toBe(false)
})

it('permits a stale revision retry exactly once and never revives a cleared turn', async () => {
  const message = typed('My Rules: Test')
  const request: LensRequest = {
    action: 'rules.set',
    input: { expectedRevision: 1, userInstructed: true, markdown: 'Test' }
  }
  rememberLensInstruction('c', message)
  const conflict = Promise.withResolvers<void>()
  const first = withLensInstruction('c', request, () => conflict.promise)
  expect(await permitted('c', request)).toBe(false)
  conflict.reject(new Error('lens_revision_conflict'))
  await expect(first).rejects.toThrow('lens_revision_conflict')
  const retry = { ...request, input: { ...request.input, expectedRevision: 2 } }
  expect(await permitted('c', retry)).toBe(true)
  expect(await permitted('c', retry)).toBe(false)

  rememberLensInstruction('c', message)
  const expired = withLensInstruction('c', request, async () => {
    clearLensInstruction('c')
    throw new Error('lens_revision_conflict')
  })
  await expect(expired).rejects.toThrow('lens_revision_conflict')
  expect(await permitted('c', retry)).toBe(false)
})
