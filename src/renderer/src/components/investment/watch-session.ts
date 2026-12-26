import { shallow } from '@/store/shallow'
import { isValidWatchField } from '../../../../shared/watch-listing'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import type {
  AssetFields,
  AssetMatch,
  AssetRequest,
  DesktopAssets,
  QuoteSnapshot,
  WatchTarget,
  WatchEntry
} from '../../../../shared/desktop-assets'
import { sameAssetSelection, type AssetSelection } from '../../../../shared/asset-selection'

export type ReusedEntry = AssetFields & AssetMatch & { selection: AssetSelection; origin: string }
export type WatchResult = 'saved' | 'changed' | 'unavailable' | 'closed'
export type WatchSession = {
  sessionId: string
  active: () => boolean
  search: (query: string) => Promise<AssetMatch[] | null>
  save: (fields: AssetFields, token?: string, updateId?: string) => Promise<WatchResult>
  reuse: (id: string, selection: AssetSelection) => Promise<ReusedEntry | null>
  refresh: () => Promise<WatchResult>
  remove: (id: string) => Promise<WatchResult>
}
export type WatchState = { session: WatchSession; entries: WatchEntry[] } | 'denied' | 'opening'

export function openWatchSession(
  api: Pick<DesktopAssets, 'request' | 'onChanged' | 'onRevoked' | 'onQuotes'>,
  target: WatchTarget,
  current: () => boolean,
  subscribe: (check: () => void) => () => void,
  update: (state: WatchState) => void
) {
  const attempt = createNonSecureContextUuid()
  let grantId: string | undefined
  let closed = false
  let updating = false
  let needsRead = false
  const stops: (() => void)[] = []
  const retired = new Set<string>()

  function release(id: string) {
    void api.request({ action: 'close', grantId: id }).catch(() => {})
  }

  function close() {
    if (closed) {
      return
    }
    closed = true
    for (const stop of stops) {
      stop()
    }
    if (grantId) {
      release(grantId)
    } else {
      void api.request({ action: 'cancelOpen', attempt }).catch(() => {})
    }
    update('denied')
  }

  function active() {
    if (!closed && !current()) {
      close()
    }
    return !closed
  }

  async function request(command: AssetRequest) {
    if (!active()) {
      return null
    }
    try {
      const reply = await api.request(command, command.action === 'open' ? attempt : undefined)
      if (command.action === 'open' && reply) {
        if (closed) {
          release(reply.grantId)
          return null
        }
        grantId = reply.grantId
      }
      if (!reply || !grantId || reply.grantId !== grantId || retired.has(grantId) || !active()) {
        close()
        return null
      }
      return reply
    } catch {
      close()
      return null
    }
  }

  async function open() {
    if (!active()) {
      return
    }
    update('opening')
    stops.push(
      api.onRevoked((id) => {
        if (!grantId) {
          retired.add(id)
        } else if (id === grantId) {
          close()
        }
      })
    )
    stops.push(subscribe(active))
    let changed: ((cursor: number, scope: string) => void) | undefined
    const early = new Map<string, number>()
    stops.push(
      api.onChanged(({ cursor, objectRef }) => {
        if (changed) {
          changed(cursor, objectRef.id)
        } else {
          early.set(objectRef.id, Math.max(early.get(objectRef.id) ?? 0, cursor))
        }
      })
    )
    let latestQuotes: (QuoteSnapshot & { grantId: string }) | undefined
    let showQuotes: (() => void) | undefined
    if (api.onQuotes) {
      stops.push(
        api.onQuotes((snapshot) => {
          if (active() && (!grantId || snapshot.grantId === grantId)) {
            latestQuotes = snapshot
            showQuotes?.()
          }
        })
      )
    }
    const reply = await request({ action: 'open', target })
    if (reply?.action !== 'list' || !active()) {
      close()
      return
    }
    const id = reply.grantId
    let entries = reply.entries
    let quoteVersion = reply.quoteVersion ?? 0
    function display(rows: WatchEntry[], version = 0) {
      entries = rows
      quoteVersion = version
      if (latestQuotes?.grantId === id && latestQuotes.version > quoteVersion) {
        const { quotes, version } = latestQuotes
        entries = rows.map((entry) => {
          const quote = quotes[entry.id]
          return shallow(entry.quote, quote) ? entry : { ...entry, quote }
        })
        quoteVersion = version
      }
      update({ session, entries })
    }
    let revision = reply.revision
    const scope = reply.objectRef.id
    let cursor = early.get(scope) ?? revision
    function refreshIfBehind() {
      if (!updating && !needsRead && cursor > revision && active()) {
        void updateList({ action: 'read', grantId: id })
      }
    }
    changed = (next, owner) => {
      if (owner === scope) {
        cursor = Math.max(cursor, next)
        refreshIfBehind()
      }
    }
    async function updateList(command: AssetRequest): Promise<WatchResult> {
      if (updating || (needsRead && command.action !== 'read')) {
        return 'unavailable'
      }
      if (!active()) {
        return 'closed'
      }
      updating = true
      const response = await request(command)
      updating = false
      if (!response || !active()) {
        return 'closed'
      }
      if (response.action === 'list') {
        needsRead = false
        revision = response.revision
        display(response.entries, response.quoteVersion)
        refreshIfBehind()
        return 'saved'
      }
      if (response.action === 'changed') {
        if (command.action !== 'read') {
          void updateList({ action: 'read', grantId: id })
        }
        return 'changed'
      }
      // A write can reach disk even if the resulting list could not be returned.
      needsRead = true
      return 'unavailable'
    }
    let latest = 0
    let pending: ReturnType<typeof request> | undefined
    const session: WatchSession = {
      sessionId: '',
      active,
      async search(query) {
        // Bound the worker queue while the user is still typing.
        const sequence = ++latest
        if (!isValidWatchField(query)) {
          return []
        }
        if (pending) {
          await pending
        }
        if (sequence !== latest || !active()) {
          return null
        }
        pending = request({ action: 'search', grantId: id, query, limit: 12 })
        const response = await pending
        pending = undefined
        return sequence === latest && response?.action === 'matches' && active()
          ? response.matches
          : null
      },
      async reuse(rowId, selection) {
        if (
          selection.source !== 'openfigi' ||
          selection.stale ||
          updating ||
          needsRead ||
          !active()
        ) {
          return null
        }
        updating = true
        const response = await request({
          action: 'reuse',
          grantId: id,
          id: rowId,
          revision: selection.revision
        })
        updating = false
        if (!active() || response?.action !== 'list') {
          refreshIfBehind()
          return null
        }
        revision = response.revision
        display(response.entries, response.quoteVersion)
        refreshIfBehind()
        const row = response.entries.find((item) => item.id === rowId)
        if (
          response.reused?.id !== rowId ||
          !row?.selection ||
          row.status !== 'current' ||
          !row.asset.candidate ||
          !sameAssetSelection(row.selection, selection)
        ) {
          return null
        }
        return {
          ...row.asset,
          selection: row.selection,
          origin: rowId,
          candidate: row.asset.candidate,
          token: response.reused.token,
          stale: !!row.refreshDue
        }
      },
      refresh: () => updateList({ action: 'read', grantId: id }),
      save: (entry, token, updateId) =>
        updateList({
          action: 'save',
          expectedRevision: revision,
          grantId: id,
          entry,
          ...(updateId ? { updateId } : {}),
          ...(token === undefined ? {} : { token })
        }),
      remove: (entryId) =>
        updateList({ action: 'remove', expectedRevision: revision, grantId: id, id: entryId })
    }
    showQuotes = () => {
      if (latestQuotes && latestQuotes.version > quoteVersion) {
        display(entries, quoteVersion)
      }
    }
    display(reply.entries, reply.quoteVersion)
    refreshIfBehind()
  }

  void open().catch(close)
  return close
}
