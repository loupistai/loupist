import type { TerminalWorkspaceReader } from './terminal-context'
import type { Bot } from '../../../shared/bot-types'
import { z } from 'zod'
import { isOrcaSessionId } from '../../../shared/agent-session/identity/orca-session-address'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { ChatKnowledgeState } from '../../../shared/loupist/bridge'
import type { StorageClient } from '../storage/client'

const MAX_SESSION_OVERRIDES = 500
const MAX_WRITE_RETRIES = 3
const FORBIDDEN_SESSION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

function isValidSessionOverrideKey(value: string): boolean {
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

type ChatKnowledgeWorkspaceRecord = z.infer<typeof ChatKnowledgeWorkspaceRecordSchema>

export type ChatKnowledgeSettingsPort = {
  terminalWorkspace?: TerminalWorkspaceReader
  isEnabled: (workspaceId: string, sessionId?: string) => Promise<boolean>
  hasKnowledgeContent: (workspaceId: string) => Promise<boolean>
  linkedRules?: (
    bot: Bot,
    sessionId: string,
    runId?: string
  ) => Promise<{ rules?: string } | undefined>
  readRules?: (workspaceId: string, sessionId: string) => Promise<string | undefined>
}

let activePort: ChatKnowledgeSettingsPort | null = null

export function registerChatKnowledgeSettingsPort(port: ChatKnowledgeSettingsPort): () => void {
  activePort = port
  return () => {
    if (activePort === port) {
      activePort = null
    }
  }
}

export async function linkedKnowledge(bot: Bot, session: string, runId?: string) {
  const port = activePort
  const result = await port?.linkedRules?.(bot, session, runId).catch(() => undefined)
  return port === activePort ? result : undefined
}

export async function readSessionKnowledgePolicy(
  workspaceId: string,
  sessionId?: string,
  includeContent = true,
  terminalRules?: () => Promise<string | undefined>
): Promise<{ enabled: boolean; hasContent: boolean; rules?: string }> {
  const port = activePort
  if (!port) {
    return { enabled: true, hasContent: false }
  }
  const enabled = await port.isEnabled(workspaceId, sessionId).catch(() => false)
  if (!enabled || port !== activePort) {
    return { enabled: false, hasContent: false }
  }
  if (!includeContent) {
    return { enabled, hasContent: false }
  }
  const hasContent = await port.hasKnowledgeContent(workspaceId).catch(() => false)
  const rules = sessionId
    ? await port.readRules?.(workspaceId, sessionId).catch(() => undefined)
    : await terminalRules?.().catch(() => undefined)
  if (port !== activePort || !(await port.isEnabled(workspaceId, sessionId).catch(() => false))) {
    return { enabled: false, hasContent: false }
  }
  return { enabled, hasContent, ...(rules ? { rules } : {}) }
}

export const terminalWorkspaceReader = () => activePort?.terminalWorkspace

function defaultRecord(): ChatKnowledgeWorkspaceRecord {
  return { defaultEnabled: true, sessions: {} }
}

function failClosedRecord(): ChatKnowledgeWorkspaceRecord {
  return { defaultEnabled: false, sessions: {} }
}

function decodeRecord(body: Uint8Array | null): ChatKnowledgeWorkspaceRecord {
  if (body === null) {
    return defaultRecord()
  }
  if (body.length === 0) {
    return failClosedRecord()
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
      return failClosedRecord()
    }
    for (const key of Object.getOwnPropertyNames(raw.sessions)) {
      if (!isValidSessionOverrideKey(key)) {
        return failClosedRecord()
      }
    }
    const parsed = ChatKnowledgeWorkspaceRecordSchema.safeParse(raw)
    return parsed.success
      ? {
          defaultEnabled: parsed.data.defaultEnabled,
          sessions: Object.fromEntries(Object.entries(parsed.data.sessions))
        }
      : failClosedRecord()
  } catch {
    return failClosedRecord()
  }
}

function projectState(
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

function pruneSessionOverrides(
  sessions: Record<string, boolean>,
  keepSessionId?: string,
  isSessionRetained?: (sessionId: string) => boolean
): Record<string, boolean> {
  let entries = Object.entries(sessions)
  if (entries.length <= MAX_SESSION_OVERRIDES) {
    return sessions
  }
  if (isSessionRetained) {
    entries = entries.filter(([id]) => id === keepSessionId || isSessionRetained(id))
  }
  if (entries.length > MAX_SESSION_OVERRIDES) {
    let toDrop = entries.length - MAX_SESSION_OVERRIDES
    entries = entries.filter(([id, value]) => {
      // Never prune an explicit OFF override for a retained session.
      if (toDrop > 0 && id !== keepSessionId && value === true) {
        toDrop -= 1
        return false
      }
      return true
    })
  }
  return Object.fromEntries(entries)
}

export function createChatKnowledgeStore(
  storage: Pick<StorageClient, 'read' | 'write'>,
  options?: { isSessionRetained?: (sessionId: string) => boolean }
) {
  const cache = new Map<string, { record: ChatKnowledgeWorkspaceRecord; version: number }>()
  const isSessionRetained = options?.isSessionRetained

  async function load(
    workspaceId: string,
    current: () => boolean = () => true
  ): Promise<{ record: ChatKnowledgeWorkspaceRecord; version: number }> {
    const { body, version } = await storage.read(
      { family: 'chat_knowledge', scope: workspaceId },
      current
    )
    const cached = cache.get(workspaceId)
    if (cached && cached.version > version) {
      return cached
    }
    const record = decodeRecord(body)
    cache.set(workspaceId, { record, version })
    return { record, version }
  }

  async function mutate(
    workspaceId: string,
    update: (current: ChatKnowledgeWorkspaceRecord) => ChatKnowledgeWorkspaceRecord,
    sessionId?: string,
    current: () => boolean = () => true
  ): Promise<ChatKnowledgeState> {
    for (let attempt = 0; attempt < MAX_WRITE_RETRIES; attempt++) {
      const loaded = await load(workspaceId, current)
      const next = update(loaded.record)
      try {
        const written = await storage.write(
          { family: 'chat_knowledge', scope: workspaceId },
          loaded.version,
          Buffer.from(JSON.stringify(next), 'utf8'),
          current
        )
        const latest = cache.get(workspaceId)
        if (latest && latest.version > written.version) {
          return projectState(latest.record, sessionId)
        }
        cache.set(workspaceId, { record: next, version: written.version })
        return projectState(next, sessionId)
      } catch (error) {
        cache.delete(workspaceId)
        if (
          error instanceof Error &&
          error.message === 'conflict' &&
          attempt + 1 < MAX_WRITE_RETRIES
        ) {
          continue
        }
        throw error
      }
    }
    const latest = await load(workspaceId, current)
    return projectState(latest.record, sessionId)
  }

  return {
    async getState(
      workspaceId: string,
      sessionId?: string,
      current: () => boolean = () => true
    ): Promise<ChatKnowledgeState> {
      const { record } = await load(workspaceId, current)
      return projectState(record, sessionId)
    },

    async isEnabled(
      workspaceId: string,
      sessionId?: string,
      current: () => boolean = () => true
    ): Promise<boolean> {
      const cached = cache.get(workspaceId)
      if (cached) {
        return projectState(cached.record, sessionId).effective
      }
      const { record } = await load(workspaceId, current)
      return projectState(record, sessionId).effective
    },

    isEnabledCached(workspaceId: string, sessionId?: string): boolean | undefined {
      const cached = cache.get(workspaceId)
      return cached ? projectState(cached.record, sessionId).effective : undefined
    },

    setWorkspaceDefault(
      workspaceId: string,
      enabled: boolean,
      sessionId?: string,
      current: () => boolean = () => true
    ): Promise<ChatKnowledgeState> {
      return mutate(
        workspaceId,
        (record) => ({ ...record, defaultEnabled: enabled }),
        sessionId,
        current
      )
    },

    setSessionOverride(
      workspaceId: string,
      sessionId: string,
      enabled: boolean | null,
      current: () => boolean = () => true
    ): Promise<ChatKnowledgeState> {
      if (!isValidSessionOverrideKey(sessionId)) {
        return Promise.reject(new Error('invalid_session_id'))
      }
      return mutate(
        workspaceId,
        (record) => {
          const sessions = { ...record.sessions }
          if (enabled === null) {
            delete sessions[sessionId]
          } else {
            // Re-insert so the most recently touched session stays newest during LRU pruning.
            delete sessions[sessionId]
            sessions[sessionId] = enabled
          }
          return {
            ...record,
            sessions: pruneSessionOverrides(sessions, sessionId, isSessionRetained)
          }
        },
        sessionId,
        current
      )
    },

    invalidate(workspaceId?: string): void {
      if (workspaceId) {
        cache.delete(workspaceId)
      } else {
        cache.clear()
      }
    }
  }
}

export type ChatKnowledgeStore = ReturnType<typeof createChatKnowledgeStore>
