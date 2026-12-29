import { LensCuration } from './LensCuration'
import { VirtualRows } from './VirtualRows'
import { useState } from 'react'
import {
  BookOpen,
  ChevronRight,
  CircleAlert,
  FileText,
  Folder,
  NotebookPen,
  Plus,
  SlidersHorizontal
} from 'lucide-react'
import { viewLabels } from './investment-labels'
import { useTranslate } from '@/i18n/use-translate'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import { isReservedLensId, pageId } from '../../../../shared/loupist/lens-id'
import { Button } from '../ui/button'
import { Textarea } from '../ui/textarea'
import { Input } from '../ui/input'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { Badge } from '../ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import type { LensCall, loadLibrary } from './lens-api'
import { LensExchange } from './LensExchange'
import type { LensComparisonSeed } from './world-canvas/WorldInspectorPanel'
import type { LensRequest } from '../../../../shared/loupist/lens-request'

export function useKindNames() {
  const t = useTranslate()
  return {
    entity: t('investment.wiki.entity', 'Entity'),
    theme: t('investment.wiki.theme', 'Theme'),
    thesis: t('investment.wiki.thesis', 'Thesis'),
    comparison: t('investment.wiki.comparison', 'Comparison'),
    method: t('investment.wiki.method', 'Method'),
    note: t('investment.wiki.note', 'Note')
  }
}
export function NewLensPage({
  seed,
  busy,
  create,
  cancel
}: {
  seed: LensComparisonSeed | null
  busy: boolean
  create: (request: LensRequest, id: string, compare: boolean) => void
  cancel: () => void
}) {
  const t = useTranslate()
  const names = useKindNames()
  const [title, setTitle] = useState(seed?.subjectLabel ?? '')
  const [kind, setKind] = useState(seed ? 'comparison' : 'note')
  const [peers, setPeers] = useState(seed?.peers.map((p) => p.label).join('\n') ?? '')
  const [slug, setSlug] = useState<string>()
  const [showSlug, setShowSlug] = useState(false)
  const [fallback] = useState(() => createNonSecureContextUuid().slice(0, 10))
  const path =
    slug ??
    (title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 72)
      .replace(/-$/, '') ||
      fallback)
  const prefix = `${kind}/`
  const id = prefix + path
  const valid = pageId.safeParse(id).success && !isReservedLensId(id)
  const entity = (name: string) => ({ key: name, name })
  return (
    <form
      className="mx-auto max-w-md space-y-4 py-6 text-xs"
      onSubmit={(event) => {
        event.preventDefault()
        if (!valid || busy || !title.trim()) {
          return
        }
        const entities =
          kind === 'entity'
            ? [entity(title.trim())]
            : seed && kind === 'comparison'
              ? [entity(seed.subjectLabel)]
              : []
        const others =
          kind === 'comparison' || kind === 'entity'
            ? [
                ...new Set(
                  peers
                    .split('\n')
                    .map((s) => s.trim())
                    .filter((s) => s && !entities.some((e) => e.name === s))
                )
              ].map(entity)
            : []
        create(
          {
            action: 'page.create',
            input: { id, kind, title: title.trim(), body: '', entities, peers: others }
          },
          id,
          kind === 'comparison'
        )
      }}
    >
      <h2 className="text-base font-semibold">{t('investment.wiki.new', 'New page')}</h2>
      <label className="grid gap-1">
        {t('investment.wiki.title', 'Title')}
        <Input value={title} required maxLength={512} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <Select value={kind} onValueChange={setKind}>
        <SelectTrigger className="w-full" aria-label={t('investment.wiki.kind', 'Page type')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {Object.entries(names).map(([key, name]) => (
            <SelectItem key={key} value={key}>
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {showSlug || !valid ? (
        <label className="grid gap-1">
          {t('investment.wiki.address', 'Page link')}
          <span className="flex items-center gap-1 text-muted-foreground">
            <span>{prefix}</span>
            <Input
              variant="code"
              spellCheck={false}
              value={path}
              aria-invalid={!valid}
              onChange={(e) => setSlug(e.target.value)}
            />
          </span>
          {!valid && (
            <p role="alert" className="text-destructive">
              {t(
                'investment.wiki.badAddress',
                'Use a unique name with lowercase letters, numbers and hyphens.'
              )}
            </p>
          )}
        </label>
      ) : (
        <Button
          type="button"
          variant="link-quiet"
          size="inlineText"
          onClick={() => setShowSlug(true)}
        >
          {t('investment.wiki.address', 'Page link')}
        </Button>
      )}
      {(kind === 'entity' || kind === 'comparison') && (
        <label className="grid gap-1">
          {t('investment.wiki.peers', 'Peers, one per line')}
          <Textarea spellCheck={false} value={peers} onChange={(e) => setPeers(e.target.value)} />
        </label>
      )}
      <div className="flex gap-1">
        <Button size="sm" type="submit" disabled={busy || !valid || !title.trim()}>
          {t('investment.wiki.create', 'Create page')}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={cancel}>
          {t('investment.cancel', 'Cancel')}
        </Button>
      </div>
    </form>
  )
}

export function LensLibrary({
  workspace,
  library,
  request,
  refresh,
  select,
  current,
  drafts
}: {
  workspace: string
  library: Awaited<ReturnType<typeof loadLibrary>>
  request: LensCall
  refresh: () => void
  select: (id: string) => void
  current: string
  drafts: ReadonlyMap<string, unknown>
}) {
  const t = useTranslate()
  const names = useKindNames()
  const [attentionOnly, setAttentionOnly] = useState(false)
  const { pages } = library
  const attention = pages.filter((p) => library.attention.has(p.id))
  function rows(list: typeof pages) {
    return (
      <VirtualRows items={list}>
        {(p) => (
          <div
            key={p.id}
            data-current={p.id === current}
            className="rounded-md data-[current=true]:bg-accent"
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost-inset"
                  size="toolbar"
                  data-current={p.id === current}
                  aria-current={p.id === current ? 'page' : undefined}
                  className="w-full justify-start"
                  onClick={() => select(p.id)}
                >
                  {drafts.has(p.id) ? (
                    <NotebookPen className="size-3.5" />
                  ) : (
                    <FileText className="size-3.5 text-muted-foreground" />
                  )}
                  <bdi className={p.id === current ? 'truncate' : 'truncate font-normal'}>
                    {p.title}
                  </bdi>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="right" sideOffset={4} className="max-w-72 wrap-anywhere">
                <bdi>{p.title}</bdi>
                {p.ambiguous && <span className="block font-mono">{p.id}</span>}
              </TooltipContent>
            </Tooltip>
          </div>
        )}
      </VirtualRows>
    )
  }
  return (
    <nav
      className="flex h-full min-h-0 flex-col text-xs"
      aria-label={t('investment.wiki.pages', 'Lens pages')}
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-1 border-b pl-4 pr-2">
        <h2 className="flex items-center gap-2 font-semibold">
          <BookOpen className="size-4" />
          {viewLabels(t).lens}
        </h2>
        <Button variant="ghost-muted" size="xs" onClick={() => select('new')}>
          <Plus />
          {t('investment.wiki.new', 'New page')}
        </Button>
      </div>
      <div className="scrollbar-sleek min-h-0 flex-1 space-y-1 overflow-y-auto px-2 py-3">
        {library.alertsUnavailable && (
          <p>{t('investment.wiki.alertsUnavailable', 'Check alerts are unavailable.')}</p>
        )}
        {library.recoveryRequired && (
          <p className="text-muted-foreground">
            {t(
              'investment.wiki.revoked',
              'Some older pages are unavailable because access to their sources could not be verified.'
            )}
          </p>
        )}
        {attention.length > 0 && (
          <section>
            <Button
              size="xs"
              variant="ghost-inset"
              className="mb-1 w-full justify-start"
              aria-pressed={attentionOnly}
              onClick={() => setAttentionOnly((value) => !value)}
            >
              <CircleAlert className="size-3" />
              {t('investment.wiki.attention', 'Needs attention')}
              <Badge className="ml-auto" variant="compactSubtle">
                {attention.length}
              </Badge>
            </Button>
            {rows(attention)}
          </section>
        )}
        {(!attentionOnly || !attention.length) &&
          Object.entries(names).map(([kind, label]) => {
            const list = pages.filter((p) => p.kind === kind)
            return list.length ? (
              <Collapsible key={kind} defaultOpen>
                <CollapsibleTrigger asChild>
                  <Button
                    variant="ghost-inset"
                    size="toolbar"
                    className="group w-full justify-start"
                  >
                    <ChevronRight className="size-3 text-muted-foreground group-data-[state=open]:rotate-90" />
                    <Folder className="size-3.5 text-muted-foreground" />
                    {label}
                    <span className="ml-auto pr-1 text-2xs font-normal tabular-nums text-muted-foreground">
                      {list.length}
                    </span>
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="ml-3 border-l pl-1">{rows(list)}</div>
                </CollapsibleContent>
              </Collapsible>
            ) : null
          })}
      </div>
      <div className="space-y-1 border-t p-2">
        <div
          data-current={current === 'rules'}
          className="rounded-md data-[current=true]:bg-accent"
        >
          <Button
            variant="ghost-inset"
            size="xs"
            className="w-full justify-start"
            aria-current={current === 'rules' ? 'page' : undefined}
            data-current={current === 'rules'}
            onClick={() => select('rules')}
          >
            <SlidersHorizontal className="size-3.5" />
            {t('investment.wiki.rules', 'My Rules')}
            <Badge variant="compactSubtle" className="ml-auto">
              {library.rulesEnabled
                ? t('investment.wiki.on', 'On')
                : t('investment.wiki.off', 'Off')}
            </Badge>
          </Button>
        </div>
        {library.curation && (
          <LensCuration workspace={workspace} settings={library.curation} refresh={refresh} />
        )}
        <LensExchange workspace={workspace} domain="lens" request={request} refresh={refresh} />
      </div>
    </nav>
  )
}
