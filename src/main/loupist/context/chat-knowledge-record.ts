import { z } from 'zod'
import { isOrcaSessionId } from '../../../shared/agent-session/identity/orca-session-address'
import type { ChatKnowledgeState } from '../../../shared/loupist/bridge'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'

const FORBIDDEN_SESSION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export function isValidSessionOverrideKey(value: string): boolean {
  return !FORBIDDEN_SESSION_KEYS.has(value) && isOrcaSessionId(value)
}

export const ChatKnowledgeWorkspaceRecordSchema = lazyZodSchema(() =>
  z
    .object({
      defaultEnabled: z.boolean(),
      sessions: z.record(
        z.string().refine(isValidSessionOverrideKey, 'invalid_session_id'),
        z.boolean()
      )
    })
    .strict()
)

export type ChatKnowledgeWorkspaceRecord = z.infer<typeof ChatKnowledgeWorkspaceRecordSchema>

function defaultRecord(): ChatKnowledgeWorkspaceRecord {
  return { defaultEnabled: true, sessions: {} }
}

export function decodeRecord(body: Uint8Array | null): ChatKnowledgeWorkspaceRecord | undefined {
  if (body === null) {
    return defaultRecord()
  }
  if (body.length === 0) {
    return undefined
  }
  try {
    const raw: unknown = JSON.parse(utf8Decoder.decode(body))
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      !('sessions' in raw) ||
      !raw.sessions ||
      typeof raw.sessions !== 'object' ||
      Array.isArray(raw.sessions)
    ) {
      return undefined
    }
    for (const key of Object.getOwnPropertyNames(raw.sessions)) {
      if (!isValidSessionOverrideKey(key)) {
        return undefined
      }
    }
    const parsed = ChatKnowledgeWorkspaceRecordSchema.safeParse(raw)
    return parsed.success
      ? {
          defaultEnabled: parsed.data.defaultEnabled,
          sessions: Object.fromEntries(Object.entries(parsed.data.sessions))
        }
      : undefined
  } catch {
    return undefined
  }
}

export function knowledgeStateForSession(
  record: ChatKnowledgeWorkspaceRecord,
  sessionId?: string
): ChatKnowledgeState {
  if (sessionId !== undefined && !isValidSessionOverrideKey(sessionId)) {
    return {
      workspaceDefault: record.defaultEnabled,
      sessionOverride: null,
      effective: false
    }
  }
  const sessionOverride =
    sessionId && Object.hasOwn(record.sessions, sessionId) ? record.sessions[sessionId] : null
  return {
    workspaceDefault: record.defaultEnabled,
    sessionOverride,
    effective: sessionOverride ?? record.defaultEnabled
  }
}
