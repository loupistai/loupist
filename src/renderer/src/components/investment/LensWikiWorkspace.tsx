import { LensStatus, LensUnavailable, LensLoading } from './LensStatus'
import { useLensDocument } from './use-lens-document'
import { knowledgeNavigation, rememberKnowledgeTab } from './knowledge-tab'
import { useState, useEffect, useLayoutEffect, useReducer, useRef } from 'react'
import { toast } from 'sonner'
import { useTranslate } from '@/i18n/use-translate'
import { parseLoupistObjectLink } from '../../../../shared/loupist/object-link'
import type { LensRequest } from '../../../../shared/loupist/lens-request'
import { LensNavigation } from './LensNavigation'
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet'
import type { InvestmentModel } from './investment-context'
import { openWikiObject } from './open-chat-object'
import type { LensComparisonSeed } from './world-canvas/WorldInspectorPanel'
import { LensLibrary, NewLensPage } from './LensLibrary'
import { scrollToLensHeading } from './lens-heading'
import { LensDocument } from './LensDocument'
import { LensSources, type LensInspectorTab } from './LensSources'
import { loadLibrary, useLensRead, useLensVersion, type LensCall } from './lens-api'
type Props = {
  reopened?: boolean
  tools?: React.ReactNode
  model: InvestmentModel
  request: LensCall
  initialPageId?: string
  seed: LensComparisonSeed | null
  clearSeed: () => void
}
export function LensWikiWorkspace(props: Props) {
  const cancelRef = useRef<(() => void) | null>(null)
  const { epoch, version, refresh } = useLensVersion(props.model.scope.workspace, () =>
    cancelRef.current?.()
  )
  return <Wiki cancelRef={cancelRef} key={epoch} {...props} version={version} refresh={refresh} />
}

function Wiki({
  cancelRef,
  tools,
  model,
  request,
  initialPageId,
  reopened,
  seed,
  clearSeed,
  version,
  refresh
}: Props & {
  cancelRef: React.RefObject<(() => void) | null>
  version: number
  refresh: () => void
}) {
  const t = useTranslate()
  const { scope, tabId } = model
  const [saved] = useState(() => (tabId ? knowledgeNavigation(scope, tabId)?.lens : undefined))
  const [selection, setSelection] = useState(
    seed ? 'new' : reopened && initialPageId ? initialPageId : (saved?.selection ?? initialPageId)
  )
  const [previous, setPrevious] = useState<string[]>(saved?.previous ?? [])
  const [nextPages, setNextPages] = useState<string[]>(saved?.nextPages ?? [])
  const [asking, setAsking] = useState(false)
  const [inspector, setInspector] = useState<LensInspectorTab>(saved?.inspector ?? 'outline')
  const [collapsed, setCollapsed] = useState(saved?.collapsed ?? false)
  const documentRef = useRef<HTMLElement>(null)
  const [mode, setMode] = useState('document')
  const [panel, setPanel] = useState<'library' | 'details'>()
  const [citation, setCitation] = useState<{ id: string } | undefined>(saved?.citation)
  useLayoutEffect(() => {
    if (tabId) {
      rememberKnowledgeTab(scope, tabId, {
        lens: { selection, previous, nextPages, inspector, collapsed, citation }
      })
    }
  }, [scope, tabId, selection, previous, nextPages, inspector, collapsed, citation])
  const [revision, setRevision] = useState<number>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [reset, resetEditor] = useReducer((n) => n + 1, 0)
  const right = useRef<HTMLElement>(null)
  const local = scope.host === 'local' && scope.kind === 'project'
  const library = useLensRead('library', version, () =>
    loadLibrary(request, local ? scope.workspace : undefined)
  )
  const pages = library?.data?.pages
  const first = pages?.[0]?.id
  useEffect(() => {
    if (!selection && first) {
      setSelection(first)
    }
  }, [selection, first])
  const id = selection ?? ''
  const {
    current,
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
  } = useLensDocument(model, request, id, version, pending, write, resetEditor, setError, cancelRef)
  function select(next: string, compare = false, direction?: 'back' | 'forward') {
    if (pending) {
      return
    }
    flushRef.current?.()
    if (id === 'new' && next === previous.at(-1)) {
      setPrevious(previous.slice(0, -1))
    } else if (next !== id && id && id !== 'new') {
      setPrevious(direction === 'back' ? previous.slice(0, -1) : [...previous, id])
      setNextPages(
        direction === 'forward'
          ? nextPages.slice(0, -1)
          : direction === 'back'
            ? [...nextPages, id]
            : []
      )
    }
    clearSeed()
    setAsking(false)
    setPanel(undefined)
    setCitation(undefined)
    setRevision(undefined)
    setError('')
    setMode(compare ? 'compare' : 'document')
    if (compare) {
      setInspector('checks')
    }
    setSelection(next)
  }
  function follow(url: string) {
    const target = parseLoupistObjectLink(url)
    if (target?.kind === 'lens') {
      select(target.pageId ?? target.id ?? first ?? '')
    } else if (!openWikiObject(url, model.scope)) {
      toast.error(t('investment.wiki.linkError', 'This link is unavailable in this workspace.'))
    }
  }
  async function write(command: LensRequest, after?: () => void) {
    if (pending) {
      return
    }
    setPending(true)
    setError('')
    try {
      const result = await request(command)
      const status =
        result && typeof result === 'object' && 'status' in result ? result.status : undefined
      if (command.action === 'suggestion.resolve' && status === 'dismissed') {
        after?.()
        toast(t('investment.wiki.suggestionDismissed', 'Suggestion dismissed.'))
      } else if (status === 'duplicate' || status === 'dismissed') {
        setError(
          t(
            'investment.wiki.unsavedIdentityChange',
            'This draft was not saved. Review the existing page before applying your changes.'
          ) +
            (result && typeof result === 'object' && 'id' in result ? ` ${String(result.id)}` : '')
        )
      } else if (status === 'staged_conflict') {
        setError(t('investment.wiki.staged', 'This change needs review. Your draft is still here.'))
      } else {
        after?.()
        toast.success(t('investment.wiki.saved', 'Saved in Lens'))
      }
    } catch (reason) {
      setError(
        String(reason).includes('lens_revision_conflict')
          ? t(
              'investment.wiki.conflictError',
              'The revision changed or this link already exists. Review the latest version before saving.'
            )
          : String(reason).includes('citation')
            ? t(
                'investment.wiki.invalidCitation',
                'A citation has no matching source. Check its reference before saving.'
              )
            : t(
                'investment.wiki.saveError',
                'Could not save. Check project access and the size of your text, then try again.'
              )
      )
    }
    setPending(false)
    refresh()
  }
  const unavailable = <LensUnavailable refresh={refresh} />
  const loading = <LensLoading />
  if (!library?.data && !id) {
    return library?.error ? unavailable : loading
  }
  const rail = !library?.data ? (
    library?.error ? (
      unavailable
    ) : (
      loading
    )
  ) : (
    <LensLibrary
      workspace={model.scope.workspace}
      library={library.data}
      {...{ request, refresh, select, drafts }}
      current={key}
    />
  )
  const details = detail && backlinks && (
    <LensSources
      botWorkspace={local && !detail.page.restricted && !readOnly ? scope.workspace : undefined}
      key={key}
      {...{ detail, request, refresh, readOnly, backlinks, select, citation }}
      body={draft?.body ?? detail.page.body}
      pages={pages ?? []}
      tab={inspector}
      setTab={(tab) => {
        setInspector(tab)
        if (tab === 'outline') {
          setMode('document')
        }
      }}
      onHeading={(index) => {
        setPanel(undefined)
        setMode('document')
        scrollToLensHeading(documentRef.current, index)
      }}
      onCompare={() => {
        setMode('compare')
        setInspector('checks')
        setPanel(undefined)
      }}
      history={(r) => {
        setRevision(r)
        setMode('history')
        setPanel(undefined)
      }}
    />
  )
  const showDetails = () => {
    setCollapsed(false)
    if (!right.current?.getClientRects().length) {
      setPanel('details')
    }
  }
  const switching = !!current && current.key !== id
  const disabled = pending || !!draft || readOnly || switching
  return (
    <div className="@container flex h-full min-h-0 min-w-0 flex-1" data-lens-wiki="">
      <aside className="hidden w-56 shrink-0 border-r bg-muted/20 @2xl:block @[1280px]:w-60">
        {panel !== 'library' && rail}
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <LensNavigation
          {...{
            model,
            page: switching ? undefined : page,
            pending,
            select,
            request,
            version,
            previous,
            nextPages,
            tools,
            asking,
            setAsking,
            mode,
            readOnly
          }}
          setMode={(next) => {
            setMode(next)
            setInspector(next === 'compare' ? 'checks' : 'outline')
          }}
          pages={pages ?? []}
          onLibrary={() => setPanel('library')}
          onInspector={() => {
            if (right.current?.getClientRects().length) {
              setCollapsed(!collapsed)
            } else {
              showDetails()
            }
          }}
        />
        <main
          ref={documentRef}
          aria-busy={switching}
          inert={switching}
          key={key}
          className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto px-5 py-6 @2xl:px-8 @4xl:py-9 @[1200px]:px-12"
        >
          <div className="mx-auto max-w-[78ch] space-y-4">
            {(degraded ||
              library?.error ||
              incoming?.error ||
              suggestions?.error ||
              (current?.error && head)) && <LensStatus degraded={degraded} refresh={refresh} />}
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
            {id === 'new' || (!id && !first) ? (
              <NewLensPage
                seed={seed}
                busy={pending}
                create={(req, next, compare) => void write(req, () => select(next, compare))}
                cancel={() => select(previous.at(-1) ?? first ?? 'rules')}
              />
            ) : !head ? (
              current?.error ? (
                unavailable
              ) : (
                loading
              )
            ) : (
              <LensDocument
                key={key}
                {...{
                  model,
                  asking,
                  setAsking,
                  head,
                  page,
                  rules,
                  detail,
                  pending,
                  readOnly,
                  disabled,
                  draft,
                  stale,
                  discard,
                  save,
                  cancelRef,
                  flushRef,
                  change,
                  write,
                  mode: switching && mode === 'compare' ? 'document' : mode,
                  setMode,
                  revision,
                  setRevision,
                  reset,
                  request,
                  refresh,
                  follow
                }}
                pages={pages ?? []}
                suggestions={suggestions?.data ?? []}
                onCitation={(ref) => {
                  setInspector('sources')
                  setCitation({ id: ref })
                  showDetails()
                }}
              />
            )}
          </div>
        </main>
      </div>
      {details && (
        <aside inert={switching} ref={right} className="hidden shrink-0 bg-muted/20 @[980px]:block">
          {!collapsed && panel !== 'details' && (
            <div className="h-full w-64 border-l @[1160px]:w-72">{details}</div>
          )}
        </aside>
      )}
      <Sheet
        open={!!panel}
        onOpenChange={(open) => {
          if (!open) {
            setPanel(undefined)
          }
        }}
      >
        <SheetContent
          side={panel === 'library' ? 'left' : 'right'}
          className="w-80 max-w-[95vw]"
          aria-describedby={undefined}
        >
          <SheetTitle className="sr-only">
            {panel === 'library'
              ? t('investment.wiki.pages', 'Lens pages')
              : t('investment.wiki.inspector', 'Page details')}
          </SheetTitle>
          <div className="min-h-0 flex-1 pt-12">{panel === 'library' ? rail : details}</div>
        </SheetContent>
      </Sheet>
    </div>
  )
}
