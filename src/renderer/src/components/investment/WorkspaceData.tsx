import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import { useEffect, useState } from 'react'
import { FileText, Sparkles } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import type { Access, Domain, ResearchDraft } from '../../../../shared/loupist/bridge'
import type { PortfolioSnapshot } from '../../../../shared/loupist/portfolio'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { SecuritySurface } from '../ui/security-surface'
import { useProcessingLabels } from './world-processor/labels'

export function useWorkspaceData(workspace: string, domain: Domain) {
  const api = window.api?.loupist
  const selector = `id:${workspace}`
  const [access, setAccess] = useState<Access>()
  const [books, setBooks] = useState<PortfolioSnapshot>()
  const [readError, setReadError] = useState(false)
  const [writeError, setWriteError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [revision, reload] = useState(0)
  useEffect(() => {
    if (!api || !workspace) {
      return
    }
    const ticket = { current: 0, reading: false, queued: false }
    const refresh = () => {
      if (ticket.reading) {
        ticket.queued = true
        return
      }
      ticket.reading = true
      const id = ++ticket.current
      const request =
        domain === 'portfolio'
          ? api.portfolio({ action: 'list', selector, requestId: createNonSecureContextUuid() })
          : api.control({ selector, domain, action: 'access' })
      void request
        .then((data) => {
          if (id !== ticket.current) {
            return
          }
          setReadError(false)
          if ('books' in data) {
            setBooks(data)
          } else {
            setAccess(data)
          }
        })
        .catch(() => {
          if (id !== ticket.current) {
            return
          }
          setAccess(undefined)
          setBooks(undefined)
          setReadError(true)
        })
        .finally(() => {
          if (id === ticket.current) {
            ticket.reading = false
            if (ticket.queued) {
              ticket.queued = false
              refresh()
            }
          }
        })
    }
    const stop = api.subscribe((n) => {
      if (n.workspace !== workspace || n.domain !== domain || n.chatKnowledge) {
        return
      }
      if (n.revoked) {
        ticket.current++
        ticket.reading = ticket.queued = false
        setAccess(undefined)
        setBooks(undefined)
      }
      refresh()
    })
    window.addEventListener('focus', refresh)
    refresh()
    return () => {
      ticket.current++
      stop()
      window.removeEventListener('focus', refresh)
    }
  }, [api, domain, selector, workspace, revision])
  async function run(task: () => Promise<unknown>) {
    if (busy) {
      return
    }
    setBusy(true)
    setWriteError(false)
    try {
      await task()
    } catch {
      setWriteError(true)
    }
    setBusy(false)
    reload((n) => n + 1)
  }
  return { access, selector, api, books, busy, run, error: readError || writeError }
}

function ProcessingChange({ summary, processingMode = 'model' }: ResearchDraft) {
  const labels = useProcessingLabels()
  return (
    <div className="space-y-1">
      <p className="font-medium wrap-anywhere">
        {processingMode === 'model' ? <bdi>{summary}</bdi> : labels[processingMode]}
      </p>
      <p className="text-muted-foreground">{labels.hints[processingMode]}</p>
    </div>
  )
}

export function KnowledgeRequests({ workspace }: { workspace: string }) {
  const t = useTranslate()
  const { access, selector, api, busy, run, error } = useWorkspaceData(workspace, 'knowledge')
  const pending = access?.pending.filter(
    (item) => item.operation === 'configure' || item.operation === 'extract'
  )
  if (!pending?.length && !error) {
    return null
  }
  const decide = (id: string, action: 'accept' | 'reject') =>
    run(async () => api?.control({ selector, domain: 'knowledge', action, id }))
  return (
    <div className="space-y-2 text-xs">
      {error && (
        <p role="alert">
          {t(
            'investment.knowledgeHub.requestFailed',
            'Could not update pending requests. Refresh and try again.'
          )}
        </p>
      )}
      {pending?.map((item) => {
        const isConfigure = item.operation === 'configure'
        const isLongPassage =
          !isConfigure && (item.summary.length > 240 || item.summary.split('\n').length > 4)
        const Icon = isConfigure ? Sparkles : FileText
        return (
          <SecuritySurface key={item.id}>
            <section className="overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xs">
              <div className="flex flex-wrap items-start gap-2.5 px-4 py-3.5">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                  <Icon className="size-3.5" aria-hidden />
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold text-foreground">
                      {isConfigure
                        ? t(
                            'investment.knowledgeHub.configureRequest',
                            'Change the AI extraction model for World?'
                          )
                        : t(
                            'investment.knowledgeHub.extractRequest',
                            'Review a passage for extraction into World'
                          )}
                    </h2>
                    <Badge variant="warning" compact>
                      {t('investment.data.review', 'Pending review')}
                    </Badge>
                  </div>
                  {!isConfigure ? (
                    <p className="text-2xs text-muted-foreground">
                      {t(
                        'investment.knowledgeHub.extractHint',
                        'Nothing is sent until you review and confirm this passage.'
                      )}
                    </p>
                  ) : null}
                </div>
              </div>
              <div className="px-4 pb-3.5">
                <div className="rounded-lg border border-border/60 bg-muted/25 px-3.5 py-2.5">
                  {isConfigure ? (
                    <ProcessingChange {...item} />
                  ) : isLongPassage ? (
                    <div className="space-y-2">
                      <p className="line-clamp-4 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
                        {item.summary}
                      </p>
                      <details className="text-2xs text-muted-foreground">
                        <summary className="cursor-pointer font-medium hover:text-foreground">
                          {t('investment.knowledgeHub.viewPassage', 'Show full passage')}
                        </summary>
                        <pre className="scrollbar-sleek mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-background/60 p-2 font-sans text-xs text-foreground">
                          {item.summary}
                        </pre>
                      </details>
                    </div>
                  ) : (
                    <pre className="scrollbar-sleek max-h-48 overflow-auto whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-foreground">
                      {item.summary}
                    </pre>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 bg-muted/20 px-4 py-2.5">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void decide(item.id, 'reject')}
                >
                  {t('investment.data.discard', 'Discard')}
                </Button>
                <Button
                  size="xs"
                  disabled={busy || !!item.blocked}
                  onClick={() => void decide(item.id, 'accept')}
                >
                  {isConfigure
                    ? t('investment.knowledgeHub.configureAction', 'Apply change')
                    : t('investment.knowledgeHub.extractAction', 'Review before sending')}
                </Button>
              </div>
            </section>
          </SecuritySurface>
        )
      })}
    </div>
  )
}
