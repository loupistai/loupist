import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  ConfirmationDialogContext,
  type ConfirmationDialogContextValue
} from '@/components/dismiss/confirmation/confirmation-dialog-context'
import type { Translate } from '@/i18n/use-translate'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import type { WorkspaceApi } from '../../../../../shared/loupist/bridge'
import { restricted } from '../../../../../shared/loupist/world-disclosure'
import type { WorldHit } from '../../../../../shared/loupist/world-query'
import type { WorldFact, WorldRevision } from '../../../../../shared/world-editor'

export type LastDeletedWorldFact = {
  revisionId: string
  summary: string
  restore: WorldFact
}

function hasStringProp<K extends string>(obj: object, key: K): obj is object & Record<K, string> {
  return key in obj && typeof Reflect.get(obj, key) === 'string'
}

function hasNumberProp<K extends string>(obj: object, key: K): obj is object & Record<K, number> {
  return key in obj && typeof Reflect.get(obj, key) === 'number'
}

function isWorldRevisionRecord(value: unknown): value is WorldRevision {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  return (
    hasStringProp(value, 'title') &&
    hasStringProp(value, 'source') &&
    hasStringProp(value, 'from') &&
    hasStringProp(value, 'relation') &&
    hasStringProp(value, 'to') &&
    hasNumberProp(value, 'start') &&
    hasNumberProp(value, 'end')
  )
}

function requireCommit(result: unknown) {
  if (
    !result ||
    typeof result !== 'object' ||
    !('status' in result) ||
    result.status !== 'committed'
  ) {
    throw new Error('unconfirmed')
  }
}

async function withdrawFact(
  api: WorkspaceApi,
  selector: string,
  hit: WorldHit,
  confirm: ConfirmationDialogContextValue | null,
  signal: AbortSignal,
  t: Translate
): Promise<{ undo: LastDeletedWorldFact | null } | undefined> {
  const summary = [hit.from, hit.relation, hit.to].filter(Boolean).join(' · ') || hit.title
  let restore: WorldFact | undefined
  if (!hit.observation && !hit.citation.cell && !restricted(hit.originTaintJson)) {
    try {
      const shown = await api.knowledge({
        selector,
        action: 'world',
        verb: 'show',
        ref: hit.revisionId,
        requestId: createNonSecureContextUuid()
      })
      if (
        isWorldRevisionRecord(shown) &&
        shown.revisionId === hit.revisionId &&
        shown.current &&
        shown.available &&
        !shown.proposal
      ) {
        const { title, source, start, end, from, relation, to } = shown
        restore = {
          title,
          source,
          start,
          end,
          from,
          relation,
          to,
          ...(shown.url ? { url: shown.url } : {})
        }
      }
    } catch {
      // A missing restoration copy requires the same consent as an imported observation.
    }
  }
  if (!restore && !signal.aborted) {
    const accepted = await confirm?.({
      title: t('investment.worldCanvas.confirmRemoval', 'Remove this fact from World?'),
      description: t(
        'investment.worldCanvas.removalWarning',
        'This fact will disappear from World and any Lens comparisons that use it. You cannot undo this removal.'
      ),
      details: summary,
      confirmLabel: t('investment.worldCanvas.deleteFact', 'Remove fact'),
      confirmVariant: 'destructive',
      ignoresOpeningGesture: 'buttons',
      signal: signal
    })
    if (!accepted) {
      return
    }
  }
  if (signal.aborted) {
    return
  }
  const result = await api.knowledge({
    selector,
    action: 'world',
    verb: 'withdraw',
    ref: hit.revisionId,
    requestId: createNonSecureContextUuid()
  })
  requireCommit(result)
  return { undo: restore ? { revisionId: hit.revisionId, summary, restore } : null }
}

export function useWorldFactActions({
  workspace,
  host,
  onRefresh,
  t
}: {
  workspace: string
  host: string
  onRefresh: () => void
  t: Translate
}) {
  const confirm = useContext(ConfirmationDialogContext)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [workspace, host])
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [restoring, setRestoring] = useState(false)
  const [lastDeleted, setLastDeleted] = useState<LastDeletedWorldFact | null>(null)
  const restoringRef = useRef(false)
  const restoredIdsRef = useRef<Set<string>>(new Set())

  const undoLastDelete = useCallback(
    async (target?: LastDeletedWorldFact) => {
      const api = window.api?.loupist
      const item = target ?? lastDeleted
      if (
        !item?.restore ||
        host !== 'local' ||
        !api ||
        restoringRef.current ||
        restoredIdsRef.current.has(item.revisionId)
      ) {
        return
      }
      restoringRef.current = true
      restoredIdsRef.current.add(item.revisionId)
      setRestoring(true)
      try {
        const result = await api.knowledge({
          selector: `id:${workspace}`,
          action: 'world',
          verb: 'propose',
          input: JSON.stringify({ ...item.restore, previousRevisionId: item.revisionId }),
          requestId: createNonSecureContextUuid()
        })
        requireCommit(result)
        setLastDeleted((current) => (current?.revisionId === item.revisionId ? null : current))
        onRefresh()
        toast.success(t('investment.worldCanvas.factRestored', 'Fact restored to World.'))
      } catch {
        restoredIdsRef.current.delete(item.revisionId)
        toast.error(
          t('investment.worldCanvas.factRestoreFailed', 'Could not restore fact to World.')
        )
      }
      restoringRef.current = false
      setRestoring(false)
    },
    [host, lastDeleted, onRefresh, t, workspace]
  )

  const deleteFact = useCallback(
    async (hit: WorldHit) => {
      const api = window.api?.loupist
      if (host !== 'local' || !api || pending.current) {
        return
      }
      const selector = `id:${workspace}`
      const controller = new AbortController()
      pending.current = controller
      setPendingId(hit.revisionId)
      await withdrawFact(api, selector, hit, confirm, controller.signal, t)
        .then((result) => {
          if (!result || controller.signal.aborted) {
            return
          }
          const saved = result.undo
          setLastDeleted(saved)
          onRefresh()
          toast.success(
            t('investment.worldCanvas.factDeleted', 'Removed fact from World.'),
            saved
              ? {
                  action: {
                    label: t('common.undo', 'Undo'),
                    onClick: () => void undoLastDelete(saved)
                  }
                }
              : undefined
          )
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            toast.error(
              t('investment.worldCanvas.factDeleteFailed', 'Could not remove fact from World.')
            )
          }
        })
        .finally(() => {
          pending.current = null
          setPendingId(null)
        })
    },
    [confirm, host, onRefresh, t, undoLastDelete, workspace]
  )

  async function promoteFact(hit: WorldHit, details: React.ReactNode) {
    const api = window.api?.loupist
    if (host !== 'local' || !hit.legacyPrivate || hit.historical || !api || pending.current) {
      return
    }
    const controller = new AbortController()
    pending.current = controller
    setPendingId(hit.revisionId)
    try {
      const accepted = await confirm?.({
        title: t('investment.worldCanvas.confirmShare', 'Share this fact with project chats?'),
        description: t(
          'investment.worldCanvas.shareWarning',
          'Chats with Knowledge on in this project will be able to read the fact and its source excerpt. World will keep the original version private.'
        ),
        details,
        confirmLabel: t('investment.worldCanvas.shareFact', 'Share with project chats'),
        surface: 'security',
        ignoresOpeningGesture: 'buttons',
        signal: controller.signal
      })
      if (accepted && !controller.signal.aborted) {
        await api.control({
          selector: `id:${workspace}`,
          domain: 'knowledge',
          action: 'promoteWorld',
          id: hit.revisionId
        })
        if (!controller.signal.aborted) {
          onRefresh()
          toast.success(t('investment.worldCanvas.sharedFact', 'Shared with project chats'))
        }
      }
    } catch {
      if (!controller.signal.aborted) {
        toast.error(
          t(
            'investment.worldCanvas.shareFailed',
            'Could not share this fact. Refresh World and try again.'
          )
        )
      }
    }
    pending.current = null
    setPendingId(null)
  }

  return {
    promoteFact,
    deleteFact,
    undoLastDelete,
    dismissUndo: () => setLastDeleted(null),
    pendingId,
    restoring,
    lastDeleted
  }
}
