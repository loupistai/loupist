import { useEffect, useState } from 'react'
import { GitCompareArrows } from 'lucide-react'
import { MultiFileDiff } from '@pierre/diffs/react'
import { useTranslate, useIntlLocale } from '@/i18n/use-translate'
import type { LensPage, LensSuggestion, PageDraft } from '../../../../shared/loupist/lens-page'
import { restoreUserSections } from '../../../../shared/loupist/lens-sections'
import {
  NATIVE_CHAT_DIFF_RENDER_OPTIONS,
  useNativeChatDiffHighlighterFailed,
  useNativeChatDiffHighlighterReady,
  warmNativeChatDiffHighlighter
} from '../native-chat/tools/diffs/native-chat-diff-worker-pool'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { lensHistoryLimit } from '../../../../shared/loupist/lens-request'
import { loadHistory, loadRevision, useLensRead, type LensCall, type LensDetail } from './lens-api'
import { LensLoading, LensUnavailable } from './LensStatus'

function content({ title, body, aliases, tags, entities, peers }: PageDraft) {
  return { title, aliases, tags, entities, peers, body }
}
function formatEntity(e: PageDraft['entities'][number]) {
  return e.identifiers ? `${e.name} ${JSON.stringify(e.identifiers)}` : e.name
}
function diffText(page: PageDraft, citations?: readonly { id: string; title: string }[]) {
  const { title, aliases, tags, entities, peers } = content(page)
  const meta = [
    `# ${title}`,
    ...(aliases.length ? [`Aliases: ${aliases.join(', ')}`] : []),
    ...(tags.length ? [`Tags: ${tags.join(', ')}`] : []),
    ...(entities.length ? [`Entities: ${entities.map(formatEntity).join(', ')}`] : []),
    ...(peers.length ? [`Peers: ${peers.map(formatEntity).join(', ')}`] : [])
  ]
  let body = page.body
  if (citations?.length) {
    const labels = new Map(
      citations.map((c, i) => [c.id, c.title.trim().slice(0, 40) || String(i + 1)])
    )
    body = body.replace(/\[\^([a-f0-9]{64})\]/g, (match, id: string) => {
      const label = labels.get(id)
      return label ? `[^${label}]` : match
    })
  }
  return `${meta.join('\n')}\n\n${body}`
}
export function LensDiff({ before, after }: { before: string; after: string }) {
  const t = useTranslate()
  const ready = useNativeChatDiffHighlighterReady()
  const failed = useNativeChatDiffHighlighterFailed()
  useEffect(() => warmNativeChatDiffHighlighter('Lens.md'), [])
  if (before === after) {
    return (
      <p className="text-xs text-muted-foreground">
        {t('investment.wiki.noChanges', 'No text changes.')}
      </p>
    )
  }
  return (
    <div className="scrollbar-sleek max-h-96 overflow-auto rounded-md border" tabIndex={0}>
      {!ready || failed ? (
        <pre className="whitespace-pre-wrap break-words p-2 text-xs">
          {before.replace(/^/gm, '− ')}
          {'\n'}
          {after.replace(/^/gm, '+ ')}
        </pre>
      ) : (
        <MultiFileDiff
          style={{ colorScheme: 'inherit' }}
          oldFile={{ name: 'Lens.md', contents: before }}
          newFile={{ name: 'Lens.md', contents: after }}
          options={{
            ...NATIVE_CHAT_DIFF_RENDER_OPTIONS,
            parseDiffOptions: { preferredDiffLib: '@pierre/patches' },
            diffStyle: 'unified',
            overflow: 'wrap',
            disableFileHeader: true,
            disableLineNumbers: true
          }}
        />
      )}
    </div>
  )
}

export function LensSuggestionBanner({
  page,
  suggestion,
  busy,
  resolve
}: {
  page: LensPage
  suggestion: LensSuggestion
  busy: boolean
  resolve: (accept: boolean) => void
}) {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const stale = suggestion.headRevision !== page.revision
  const isReview = !!suggestion.kind && suggestion.kind !== 'conflict'
  const heading = (() => {
    switch (suggestion.kind) {
      case 'world_distillation':
      case 'qualitative':
        return t(
          'investment.wiki.suggestionWorldDistillation',
          'Suggested update from recent World evidence.'
        )
      case 'stale_refresh':
        return t(
          'investment.wiki.suggestionStaleRefresh',
          'Suggested refresh for an outdated or due item.'
        )
      case 'contradiction_review':
        return t(
          'investment.wiki.suggestionContradictionReview',
          'Conflicting evidence needs your review.'
        )
      case 'split_proposal':
      case 'structural':
        return t('investment.wiki.suggestionSplitProposal', 'Suggested review to split this page.')
      case 'duplicate_merge':
        return t(
          'investment.wiki.suggestionDuplicateMerge',
          'Possible duplicate page needs your review.'
        )
      case 'conflict':
      case undefined:
        return t('investment.wiki.conflict', 'An agent edit conflicts with your page.')
    }
  })()
  let body: string | undefined
  try {
    body = restoreUserSections(page.body, suggestion.draft.body)
  } catch {
    body = undefined
  }
  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card text-xs shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-2.5 px-4 py-3.5">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <GitCompareArrows className="size-3.5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-foreground">{heading}</h3>
              <Badge variant="warning" compact>
                {t('investment.data.review', 'Pending review')}
              </Badge>
            </div>
            <p className="text-2xs text-muted-foreground">
              {t(
                'investment.wiki.conflictHint',
                'Your notes stay intact. Compare the changes before accepting.'
              )}
            </p>
            {suggestion.rationale ? (
              <p dir="auto" className="text-xs text-foreground">
                {suggestion.rationale}
              </p>
            ) : null}
            {suggestion.summary && suggestion.summary !== suggestion.rationale ? (
              <p dir="auto" className="text-xs text-foreground">
                {suggestion.summary}
              </p>
            ) : null}
          </div>
        </div>
        <Button size="xs" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open
            ? t('investment.wiki.hideDiff', 'Hide changes')
            : t('investment.wiki.review', 'Review changes')}
        </Button>
      </div>
      {open ? (
        <div className="space-y-2.5 px-4 pb-3.5">
          <LensDiff
            before={diffText(page, suggestion.citations)}
            after={diffText(
              { ...suggestion.draft, body: body ?? suggestion.draft.body },
              suggestion.citations
            )}
          />
          {suggestion.citations.length > 0 ? (
            <div className="space-y-1.5">
              {suggestion.citations.map((c) => (
                <blockquote
                  key={c.id}
                  className="rounded-lg border border-border/60 bg-muted/25 px-3 py-2 text-xs text-muted-foreground"
                  dir="auto"
                >
                  <span className="font-medium text-foreground">{c.title}</span> · {c.quote}
                </blockquote>
              ))}
            </div>
          ) : null}
          {stale || body === undefined ? (
            <p className="text-xs text-status-warning-text">
              {t(
                'investment.wiki.stale',
                'This edit can no longer be applied. Copy any changes you want to keep.'
              )}
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 bg-muted/20 px-4 py-2.5">
        <Button size="xs" variant="ghost" disabled={busy} onClick={() => resolve(false)}>
          {isReview
            ? t('investment.wiki.dismissSuggestion', 'Dismiss')
            : t('investment.wiki.dismiss', 'Keep mine')}
        </Button>
        <Button
          size="xs"
          disabled={busy || stale || body === undefined}
          onClick={() => resolve(true)}
        >
          {isReview
            ? t('investment.wiki.acceptSuggestion', 'Apply suggestion')
            : t('investment.wiki.accept', 'Accept edit')}
        </Button>
      </div>
    </section>
  )
}

export function LensHistory({
  request,
  detail,
  selected,
  onSelect,
  busy,
  restore
}: {
  request: LensCall
  detail: LensDetail
  selected?: number
  onSelect: (revision?: number) => void
  busy: boolean
  restore: (draft: Omit<PageDraft, 'id' | 'kind'>) => void
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const { page } = detail
  const [offset, setOffset] = useState(() =>
    selected
      ? Math.floor(Math.max(0, page.revision - selected) / lensHistoryLimit) * lensHistoryLimit
      : 0
  )
  const [attempt, setAttempt] = useState(0)
  const history = useLensRead(JSON.stringify([page.id, offset]), attempt, () =>
    loadHistory(request, page.id, offset)
  )
  const revisions = history?.data?.rows ?? []
  const revision = selected ?? revisions.find((r) => r.revision !== page.revision)?.revision
  const body = useLensRead(
    revision && revision !== page.revision ? JSON.stringify([page.id, revision]) : '',
    attempt,
    () => loadRevision(request, page.id, revision!)
  )
  const target = revision === page.revision ? page : body?.data
  function move(next: number) {
    onSelect(undefined)
    setOffset(next)
  }
  const retry = () => setAttempt((n) => n + 1)
  if (history?.error) {
    return <LensUnavailable refresh={retry} />
  }
  if (!history?.data) {
    return <LensLoading />
  }
  return (
    <div className="space-y-3 text-xs">
      <div className="scrollbar-sleek flex gap-1 overflow-x-auto py-1">
        {revisions.map((r) => (
          <Button
            key={r.revision}
            size="xs"
            variant={revision === r.revision ? 'secondary' : 'ghost'}
            aria-pressed={revision === r.revision}
            onClick={() => onSelect(r.revision)}
          >
            v{r.revision} · {new Date(r.updatedAt).toLocaleDateString(locale)}
          </Button>
        ))}
      </div>
      {history.data.count > lensHistoryLimit && (
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={!offset}
            onClick={() => move(offset - lensHistoryLimit)}
          >
            {t('investment.lens.previous', 'Previous')}
          </Button>
          <span>
            {offset + 1}–{offset + revisions.length} / {history.data.count}
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={offset + revisions.length >= history.data.count}
            onClick={() => move(offset + lensHistoryLimit)}
          >
            {t('investment.lens.next', 'Next')}
          </Button>
        </div>
      )}
      {body?.error ? (
        <LensUnavailable refresh={retry} />
      ) : target ? (
        <>
          <p className="text-muted-foreground">
            {t(
              'investment.wiki.replacing',
              'Review the current page against the selected revision.'
            )}
          </p>
          <p>
            {`v${page.revision}`} → {`v${target.revision}`} ·{' '}
            {new Date(target.updatedAt).toLocaleString(locale)}
          </p>
          <LensDiff before={diffText(page)} after={diffText(target)} />
          {target.revision !== page.revision && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => restore(content(target))}
            >
              {t('investment.wiki.restore', 'Restore as a new revision')}
            </Button>
          )}
        </>
      ) : revision ? (
        <LensLoading />
      ) : (
        <p>{t('investment.wiki.noHistory', 'No earlier revisions.')}</p>
      )}
    </div>
  )
}
