import type { TerminalWorkspaceReader } from './terminal-context'
import type { Bot } from '../../../shared/bot-types'
import type { ChatKnowledgeState } from '../../../shared/loupist/bridge'
import {
  decodeRecord,
  isValidSessionOverrideKey,
  type ChatKnowledgeWorkspaceRecord
} from './chat-knowledge-record'
import type { StorageClient } from '../storage/client'

const MAX_SESSION_OVERRIDES = 500
const MAX_WRITE_RETRIES = 3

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
  options?: {
    isSessionRetained?: (sessionId: string) => boolean
    defaults?: (workspace: string) => Promise<{ scope: string; current: () => boolean }>
  }
) {
  type Cached = {
    record: ChatKnowledgeWorkspaceRecord
    corrupt: boolean
    version: number
    defaults?: { scope: string; current: () => boolean; version: number }
  }
  const cache = new Map<string, Cached>()
  const isSessionRetained = options?.isSessionRetained

  function cached(workspaceId: string) {
    const value = cache.get(workspaceId)
    return value?.defaults && !value.defaults.current() ? undefined : value
  }
  async function load(workspaceId: string, current: () => boolean = () => true): Promise<Cached> {
    const owner = await options?.defaults?.(workspaceId)
    const live = () => current() && (!owner || owner.current())
    const read = (scope: string) => storage.read({ family: 'chat_knowledge', scope }, live)
    const { body, version } = await read(workspaceId)
    const stable = owner && owner.scope !== workspaceId ? await read(owner.scope) : undefined
    const latest = cached(workspaceId)
    if (
      latest &&
      (latest.version > version || (latest.defaults?.version ?? 0) > (stable?.version ?? 0))
    ) {
      return latest
    }
    const local = decodeRecord(body)
    const shared = stable?.body ? decodeRecord(stable.body) : local
    const corrupt = !local || !shared
    const record =
      local && shared
        ? { ...local, defaultEnabled: shared.defaultEnabled }
        : { defaultEnabled: false, sessions: {} }
    if (owner && stable && !corrupt) {
      for (const entry of cache.values()) {
        if (
          !entry.corrupt &&
          entry.defaults?.scope === owner.scope &&
          entry.defaults.version > stable.version
        ) {
          record.defaultEnabled = entry.record.defaultEnabled
          stable.version = entry.defaults.version
        }
      }
    }
    const value = {
      record,
      corrupt,
      version,
      defaults: owner && stable ? { ...owner, version: stable.version } : undefined
    }
    cache.set(workspaceId, value)
    return value
  }

  async function mutate(
    workspaceId: string,
    update: (current: ChatKnowledgeWorkspaceRecord) => ChatKnowledgeWorkspaceRecord,
    sessionId?: string,
    current: () => boolean = () => true,
    changeDefault = false
  ): Promise<ChatKnowledgeState> {
    for (let attempt = 0; attempt < MAX_WRITE_RETRIES; attempt++) {
      const loaded = await load(workspaceId, current)
      if (loaded.corrupt) {
        throw new Error('denied')
      }
      const next = update(loaded.record)
      try {
        const defaults = changeDefault ? loaded.defaults : undefined
        const written = await storage.write(
          { family: 'chat_knowledge', scope: defaults?.scope ?? workspaceId },
          defaults?.version ?? loaded.version,
          Buffer.from(JSON.stringify(defaults ? { ...next, sessions: {} } : next), 'utf8'),
          () => current() && (!loaded.defaults || loaded.defaults.current())
        )
        const latest = cached(workspaceId) ?? loaded
        const version = defaults ? latest.defaults?.version : latest.version
        if (version !== undefined && version > written.version) {
          return projectState(latest.record, sessionId)
        }
        if (defaults) {
          for (const entry of cache.values()) {
            if (!entry.corrupt && entry.defaults?.scope === defaults.scope) {
              entry.record.defaultEnabled = next.defaultEnabled
              entry.defaults.version = written.version
            }
          }
          next.sessions = latest.record.sessions
          cache.set(workspaceId, {
            ...latest,
            record: next,
            defaults: { ...defaults, version: written.version }
          })
        } else {
          next.defaultEnabled = changeDefault ? next.defaultEnabled : latest.record.defaultEnabled
          cache.set(workspaceId, { ...latest, record: next, version: written.version })
        }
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
      const previous = cached(workspaceId)
      if (previous) {
        return projectState(previous.record, sessionId).effective
      }
      const { record } = await load(workspaceId, current)
      return projectState(record, sessionId).effective
    },

    isEnabledCached(workspaceId: string, sessionId?: string): boolean | undefined {
      const previous = cached(workspaceId)
      return previous ? projectState(previous.record, sessionId).effective : undefined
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
        current,
        true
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
