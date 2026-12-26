import { Suspense } from 'react'
import { lazyWithRetry } from '@/app-shell/startup/lazy-with-retry'
import { LensLoading } from './LensStatus'
import { ChevronRight, Clock3, Folder, Link2, Network, Tag } from 'lucide-react'
import { useKindNames } from './LensLibrary'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { Button } from '../ui/button'
import type { InvestmentModel } from './investment-context'
import type { LensPage, LensRules, LensSuggestion } from '../../../../shared/loupist/lens-page'
import type { LensRequest } from '../../../../shared/loupist/lens-request'
import type { LensDraft } from './investment-state'
import type { LensDetail, LensLibraryPage, LensCall } from './lens-api'
import { Badge } from '../ui/badge'
import { Switch } from '../ui/switch'
import { Textarea } from '../ui/textarea'
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '../ui/collapsible'
import { WorldAskAgentBox } from './world-canvas/WorldAskAgentBox'
import { LensCompareMatrix } from './LensCompareMatrix'
import { LensForecastHistory } from './LensForecastHistory'

const LensHistory = lazyWithRetry(async () => ({
  default: (await import('./LensRevision')).LensHistory
}))
const LensDiff = lazyWithRetry(async () => ({ default: (await import('./LensRevision')).LensDiff }))
const LensSuggestionBanner = lazyWithRetry(async () => ({
  default: (await import('./LensRevision')).LensSuggestionBanner
}))
const LensPageEditor = lazyWithRetry(async () => ({
  default: (await import('./LensPageEditor')).LensPageEditor
}))

export function LensDocument({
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
  mode,
  setMode,
  revision,
  setRevision,
  reset,
  request,
  refresh,
  follow,
  pages,
  suggestions,
  onCitation
}: {
  model: InvestmentModel
  asking: boolean
  setAsking: (value: boolean) => void
  head: LensPage | LensRules
  page?: LensPage
  rules?: LensRules
  detail?: LensDetail
  pending: boolean
  readOnly: boolean
  disabled: boolean
  draft?: LensDraft
  stale: boolean
  discard: () => void
  cancelRef: React.RefObject<(() => void) | null>
  flushRef: React.RefObject<(() => void) | null>
  save: () => void
  change: (body: string) => void
  write: (req: LensRequest, after?: () => void) => Promise<void>
  mode: string
  setMode: (mode: string) => void
  revision?: number
  setRevision: (revision?: number) => void
  reset: number
  request: LensCall
  refresh: () => void
  follow: (url: string) => void
  pages: LensLibraryPage[]
  suggestions: LensSuggestion[]
  onCitation: (id: string) => void
}) {
  const t = useTranslate()
  const key = page?.id ?? 'rules'
  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 dir="auto" className="text-2xl font-semibold text-balance wrap-anywhere @4xl:text-3xl">
          {page?.title ?? t('investment.wiki.rules', 'My Rules')}
        </h1>
        {rules && (
          <label className="flex items-center gap-2 text-xs">
            {rules.enabled ? t('investment.wiki.on', 'On') : t('investment.wiki.off', 'Off')}
            <Switch
              aria-label={t('investment.wiki.rules', 'My Rules')}
              checked={rules.enabled}
              disabled={disabled}
              onCheckedChange={(enabled) =>
                void write({
                  action: 'rules.toggle',
                  input: { enabled, expectedRevision: rules.revision }
                })
              }
            />
          </label>
        )}
        {readOnly ? (
          <Badge variant="compactOutline">{t('investment.wiki.readonly', 'Read only')}</Badge>
        ) : (
          page?.restricted && (
            <Badge variant="compactOutline">
              {t('investment.wiki.private', 'Hidden from agents')}
            </Badge>
          )
        )}
      </header>
      {draft && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="mr-auto text-muted-foreground">
            {t('investment.wiki.unsaved', 'Unsaved draft')}
          </span>
          <Button variant="ghost" size="xs" disabled={pending} onClick={discard}>
            {t('investment.wiki.discard', 'Discard draft')}
          </Button>
          <Button size="xs" disabled={stale || pending || readOnly} onClick={save}>
            {t('investment.wiki.save', 'Save')}
          </Button>
        </div>
      )}
      {stale && draft && (
        <Suspense fallback={<LensLoading />}>
          <div className="space-y-2 text-xs">
            <p>
              {t(
                'investment.wiki.changed',
                'The saved text changed. Review what your draft would replace.'
              )}
            </p>
            <LensDiff before={head.body} after={draft.body} />
            <Button
              variant="outline"
              size="xs"
              disabled={pending || readOnly}
              onClick={() => model.actions.lensDraft(key, { ...draft, revision: head.revision })}
            >
              {t('investment.wiki.rebase', 'Keep draft for the next save')}
            </Button>
          </div>
        </Suspense>
      )}
      {rules && (
        <>
          <p className="text-xs text-muted-foreground">
            {t(
              'investment.wiki.rulesInfo',
              'When on, agents use these instructions in new turns with Knowledge enabled. Save edits before switching on or off.'
            )}
          </p>
          <Textarea
            aria-label={t('investment.wiki.instructions', 'Markdown instructions')}
            variant="code"
            spellCheck={false}
            className="min-h-80"
            readOnly={pending}
            value={draft?.body ?? rules.body}
            onChange={(e) => change(e.target.value)}
          />
        </>
      )}
      {page && detail && (
        <>
          <LensProperties
            detail={detail}
            model={model}
            ambiguous={pages.some((row) => row.id === page.id && row.ambiguous)}
          />
          {asking && (
            <WorldAskAgentBox
              model={model}
              draftText={t(
                'investment.wiki.prompt',
                'Read the saved Lens page {{link}} and review what has changed since its latest revision.',
                { link: `loupist:lens/${page.id}` }
              )}
              onClose={() => setAsking(false)}
            />
          )}
          {mode !== 'document' && (
            <Button variant="outline" size="xs" onClick={() => setMode('document')}>
              {t('investment.wiki.document', 'Document')}
            </Button>
          )}
          <Suspense fallback={<LensLoading />}>
            {mode === 'document' ? (
              <>
                {detail.forecasts && <LensForecastHistory history={detail.forecasts} />}
                {suggestions
                  .filter((s) => s.pageId === key)
                  .map((s) => (
                    <LensSuggestionBanner
                      key={s.id}
                      page={page}
                      suggestion={s}
                      citations={detail.citations}
                      busy={disabled}
                      resolve={(accept) =>
                        void write({
                          action: 'suggestion.resolve',
                          id: s.id,
                          expectedRevision: page.revision,
                          input: { accept }
                        })
                      }
                    />
                  ))}
                <LensPageEditor
                  cancelRef={cancelRef}
                  flushRef={flushRef}
                  key={JSON.stringify([key, draft?.revision ?? head.revision, reset])}
                  body={draft?.body ?? head.body}
                  pages={pages}
                  citations={detail.citations}
                  readOnly={readOnly || pending}
                  onChange={change}
                  onLink={follow}
                  onCitation={onCitation}
                />
              </>
            ) : mode === 'history' ? (
              <LensHistory
                key={page.revision}
                request={request}
                detail={detail}
                selected={revision}
                onSelect={setRevision}
                busy={disabled}
                restore={(input) =>
                  void write(
                    {
                      action: 'page.patch',
                      id: key,
                      expectedRevision: page.revision,
                      input
                    },
                    () => setMode('document')
                  )
                }
              />
            ) : (
              <LensCompareMatrix key={key} {...{ detail, request, refresh }} readOnly={disabled} />
            )}
          </Suspense>
        </>
      )}
    </>
  )
}

function LensProperties({
  detail,
  model,
  ambiguous
}: {
  detail: LensDetail
  model: InvestmentModel
  ambiguous: boolean
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const names = useKindNames()
  const { page } = detail
  const entities = new Map(
    [...page.entities, ...page.peers].map((entity) => [entity.key, entity.name])
  )
  const bindings = new Map(detail.bindings.map((binding) => [binding.key, binding]))
  return (
    <div className="border-b pb-3 text-xs">
      <Collapsible defaultOpen>
        <CollapsibleTrigger asChild>
          <Button size="xs" variant="ghost-muted" className="group -ml-2">
            <ChevronRight className="size-3.5 group-data-[state=open]:rotate-90" />
            {t('investment.wiki.properties', 'Properties')}
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-6 gap-y-2 [&>dt]:flex [&>dt]:items-center [&>dt]:gap-2 [&>dt]:text-muted-foreground">
            <dt>
              <Folder className="size-3.5" />
              {t('investment.wiki.kind', 'Page type')}
            </dt>
            <dd>{names[page.kind]}</dd>
            {ambiguous && (
              <>
                <dt>
                  <Link2 className="size-3.5" />
                  {t('investment.wiki.address', 'Page link')}
                </dt>
                <dd className="select-all font-mono wrap-anywhere">{page.id}</dd>
              </>
            )}
            {entities.size > 0 && (
              <>
                <dt className="mt-0.5">
                  <Network className="size-3.5" />
                  {t('investment.wiki.entities', 'Entities')}
                </dt>
                <dd className="flex flex-wrap gap-1">
                  {[...entities].map(([key, name]) => {
                    const binding = bindings.get(key)
                    const worldId = binding?.localWorldId
                    const label = binding?.displayLabel || name
                    const imported = worldId?.startsWith('import:')
                    return binding?.status === 'bound' && worldId && !imported ? (
                      <Button
                        key={key}
                        size="inlineChip"
                        variant="secondary-pill"
                        className="max-w-full"
                        onClick={() =>
                          model.openObject({ kind: 'world', viewId: 'entity', objectId: worldId })
                        }
                      >
                        <Network className="size-3" />
                        <bdi className="truncate">{label}</bdi>
                      </Button>
                    ) : (
                      <Badge key={key} variant="compactOutline" className="max-w-full">
                        <bdi className="truncate">{label}</bdi>
                        {imported
                          ? t('investment.wiki.import', 'Imported')
                          : binding?.status === 'ambiguous' &&
                            t('investment.wiki.ambiguous', 'Ambiguous')}
                      </Badge>
                    )
                  })}
                </dd>
              </>
            )}
            {page.tags.length > 0 && (
              <>
                <dt>
                  <Tag className="size-3.5" />
                  {t('investment.wiki.tags', 'Tags')}
                </dt>
                <dd className="flex flex-wrap gap-x-3 gap-y-1">
                  {[...new Set(page.tags)].map((tag) => (
                    <bdi key={tag}>#{tag.replace(/^#/, '')}</bdi>
                  ))}
                </dd>
              </>
            )}
            <dt>
              <Clock3 className="size-3.5" />
              {t('investment.wiki.updated', 'Updated')}
            </dt>
            <dd>
              <time dateTime={page.updatedAt}>
                {new Date(page.updatedAt).toLocaleString(locale, {
                  dateStyle: 'medium',
                  timeStyle: 'short'
                })}
              </time>
            </dd>
          </dl>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}
