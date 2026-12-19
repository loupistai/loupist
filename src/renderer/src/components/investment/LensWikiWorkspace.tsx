import { knowledgeNavigation, rememberKnowledgeTab } from './knowledge-tab'
import { useState, useEffect, useLayoutEffect, useReducer, useRef } from 'react'
import { toast } from 'sonner'
import { useTranslate } from '@/i18n/use-translate'
import { parseLoupistObjectLink } from '../../../../shared/loupist/object-link'
import type { LensRequest } from '../../../../shared/loupist/lens-request'
import { Button } from '../ui/button'
import { LensNavigation } from './LensNavigation'
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet'
import type { LensDraft } from './investment-state'
import type { InvestmentModel } from './investment-context'
import { openWikiObject } from './open-chat-object'
import type { LensComparisonSeed } from './world-canvas/WorldInspectorPanel'
import { LensLibrary, NewLensPage } from './LensLibrary'
import { scrollToLensHeading } from './LensPageEditor'
import { LensDocument } from './LensDocument'
import { LensSources, type LensInspectorTab } from './LensSources'
import { loadLibrary, loadPage, useLensRead, useLensVersion, type LensCall } from './lens-api'

type Props = {
  tools?: React.ReactNode
  model: InvestmentModel
  request: LensCall
  initialPageId?: string
  seed: LensComparisonSeed | null
  clearSeed: () => void
}
export function LensWikiWorkspace(props: Props) {
  const { epoch, version, refresh } = useLensVersion(props.model.scope.workspace)
  return <Wiki key={epoch} {...props} version={version} refresh={refresh} />
}

function Wiki({
  tools,
  model,
  request,
  initialPageId,
  seed,
  clearSeed,
  version,
  refresh
}: Props & { version: number; refresh: () => void }) {
  const t = useTranslate()
  const { scope, tabId } = model
  const [saved] = useState(() => (tabId ? knowledgeNavigation(scope, tabId)?.lens : undefined))
  const [selection, setSelection] = useState(seed ? 'new' : (saved?.selection ?? initialPageId))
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
  const library = useLensRead('library', version, () => loadLibrary(request))
  const pages = library?.data?.pages
  const first = pages?.[0]?.id
  useEffect(() => {
    if (!selection && first) {
      setSelection(first)
    }
  }, [selection, first])
  const id = selection ?? ''
  const historical = mode === 'history'
  const current = useLensRead(
    !id || id === 'new' ? '' : JSON.stringify([id, historical]),
    version,
    () => loadPage(request, id, historical)
  )
  const { detail, rules, backlinks } = current?.data ?? {}
  const page = detail?.page
  const key = page?.id ?? id
  const head = page ?? rules
  const drafts = model.workspace.lensDrafts?.get(model.tabId ?? '') ?? new Map<string, LensDraft>()
  const draft = drafts.get(key)
  const stale = !!draft && !!head && draft.revision !== head.revision
  const readOnly = !!page && (page.archived || detail?.readOnly === true)
  function select(next: string, compare = false, direction?: 'back' | 'forward') {
    if (pending) {
      return
    }
    if (key === 'new' && next === previous.at(-1)) {
      setPrevious(previous.slice(0, -1))
    } else if (next !== key && key && key !== 'new') {
      setPrevious(direction === 'back' ? previous.slice(0, -1) : [...previous, key])
      setNextPages(
        direction === 'forward'
          ? nextPages.slice(0, -1)
          : direction === 'back'
            ? [...nextPages, key]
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
    model.actions.lensDraft(key, undefined, draft)
    resetEditor()
    setError('')
  }
  async function write(command: LensRequest, after?: () => void) {
    if (pending) {
      return
    }
    setPending(true)
    setError('')
    try {
      const result = await request(command)
      if (
        result &&
        typeof result === 'object' &&
        'status' in result &&
        result.status === 'staged_conflict'
      ) {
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
  const save = () =>
    draft &&
    void write(
      rules
        ? { action: 'rules.set', input: { expectedRevision: draft.revision, markdown: draft.body } }
        : {
            action: 'page.patch',
            id: key,
            expectedRevision: draft.revision,
            input: { body: draft.body }
          },
      discard
    )
  const unavailable = (
    <div className="space-y-2 p-3 text-xs">
      <p role="alert">
        {t(
          'investment.wiki.unavailable',
          'Unable to open this page. Check access or select another page.'
        )}
      </p>
      <Button variant="outline" size="xs" onClick={refresh}>
        {t('investment.wiki.retry', 'Try again')}
      </Button>
    </div>
  )
  const loading = (
    <p className="p-3 text-xs text-muted-foreground">
      {t('investment.wiki.loading', 'Opening Lens…')}
    </p>
  )
  if (!library?.data) {
    return library?.error ? unavailable : loading
  }
  const rail = (
    <LensLibrary
      workspace={model.scope.workspace}
      library={library.data}
      {...{ request, refresh, select, drafts }}
      current={key}
    />
  )
  const details = detail && backlinks && (
    <LensSources
      botWorkspace={
        scope.host === 'local' && scope.kind === 'project' && !detail.page.restricted && !readOnly
          ? scope.workspace
          : undefined
      }
      key={key}
      {...{ detail, request, refresh, readOnly, backlinks, select, citation }}
      body={draft?.body ?? detail.page.body}
      pages={library.data.pages}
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
  const disabled = pending || !!draft || readOnly
  return (
    <div className="@container flex h-full min-h-0 min-w-0 flex-1" data-lens-wiki="">
      <aside className="hidden w-56 shrink-0 border-r bg-muted/20 @2xl:block @[1280px]:w-60">
        {panel !== 'library' && rail}
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <LensNavigation
          {...{
            model,
            page,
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
          pages={library.data.pages}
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
          key={key}
          className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto px-5 py-6 @2xl:px-8 @4xl:py-9 @[1200px]:px-12"
        >
          <div className="mx-auto max-w-[78ch] space-y-4">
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
                  change,
                  write,
                  mode,
                  setMode,
                  revision,
                  setRevision,
                  reset,
                  request,
                  refresh,
                  follow
                }}
                pages={library.data.pages}
                suggestions={current?.data?.suggestions ?? []}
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
        <aside ref={right} className="hidden shrink-0 bg-muted/20 @[980px]:block">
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
