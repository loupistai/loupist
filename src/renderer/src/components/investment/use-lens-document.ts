import { useLayoutEffect, useRef } from 'react'
import { useStore } from 'zustand'
import { workspaceKey, type LensDraft } from './investment-state'
import type { InvestmentModel } from './investment-context'
import { bookFor } from './investment-books'
import type { LensRequest } from '../../../../shared/loupist/lens-request'
import { loadPage, useLensRead, pageList, loadSuggestions, type LensCall } from './lens-api'
export function useLensDocument(
  model: InvestmentModel,
  request: LensCall,
  id: string,
  mode: string,
  version: number,
  pending: boolean,
  write: (command: LensRequest, after?: () => void) => Promise<void>,
  resetEditor: () => void,
  setError: (message: string) => void,
  cancelRef: React.RefObject<(() => void) | null>
) {
  const { scope, tabId } = model
  const historical = mode === 'history'
  const current = useLensRead(
    !id || id === 'new' ? '' : id,
    version,
    () => loadPage(request, id, false),
    () => cancelRef.current?.()
  )
  const pageId = current?.data?.detail?.page.id ?? ''
  const history = useLensRead(historical ? pageId : '', version, () =>
    loadPage(request, pageId, true)
  )
  const incoming = useLensRead(pageId, version, () =>
    pageList(request, { action: 'backlinks', id: pageId })
  )
  const suggestions = useLensRead(pageId, version, () => loadSuggestions(request, pageId))
  const backlinks = incoming?.data ?? []
  const { detail: loaded, rules } = current?.data ?? {}
  const detail =
    loaded && historical && history?.data?.detail?.page.revision === loaded.page.revision
      ? { ...loaded, revisions: history.data.detail.revisions }
      : loaded
  const status = detail?.worldBindingStatus
  const degraded = status?.status === 'degraded'
  const page = detail?.page
  const key = page?.id ?? id
  const head = page ?? rules
  const book = bookFor(scope)
  const readDrafts = () =>
    book
      .getState()
      .workspaces.get(workspaceKey(scope))
      ?.lensDrafts?.get(tabId ?? '')
  const drafts =
    useStore(book, (state) =>
      state.workspaces.get(workspaceKey(scope))?.lensDrafts?.get(tabId ?? '')
    ) ?? new Map<string, LensDraft>()
  const flushRef = useRef<(() => void) | null>(null)
  const saved = useRef<{ key: string; draft: LensDraft } | undefined>(undefined)
  useLayoutEffect(() => {
    const savedDraft = saved.current
    if (savedDraft?.key === key && head && head.revision > savedDraft.draft.revision) {
      if (head.body === savedDraft.draft.body) {
        model.actions.lensDraft(key, undefined, savedDraft.draft)
      }
      saved.current = undefined
    }
  }, [head, key, pending, model.actions])
  const draft = drafts.get(key)
  const stale = !!draft && !!head && draft.revision !== head.revision
  const readOnly = !!page && (page.archived || detail?.readOnly === true)
  function change(body: string) {
    if (!head || pending || readOnly) {
      return
    }
    model.actions.lensDraft(
      key,
      body === head.body ? undefined : { body, revision: draft?.revision ?? head.revision }
    )
  }
  function discard() {
    cancelRef.current?.()
    model.actions.lensDraft(key, undefined, draft)
    resetEditor()
    setError('')
  }
  const save = () => {
    flushRef.current?.()
    const draft = readDrafts()?.get(key)
    if (!draft || draft.revision !== head?.revision) {
      return
    }
    void write(
      rules
        ? { action: 'rules.set', input: { expectedRevision: draft.revision, markdown: draft.body } }
        : {
            action: 'page.patch',
            id: key,
            expectedRevision: draft.revision,
            input: { body: draft.body }
          },
      () => {
        saved.current = { key, draft }
      }
    )
  }

  return {
    current,
    history,
    incoming,
    suggestions,
    backlinks,
    detail,
    page,
    head,
    key,
    rules,
    drafts,
    draft,
    stale,
    readOnly,
    degraded,
    flushRef,
    change,
    discard,
    save
  }
}
