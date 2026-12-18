import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import { useEffect, useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import type { Access, Domain, ResearchDraft } from '../../../../shared/loupist/bridge'
import type { PortfolioSnapshot } from '../../../../shared/loupist/portfolio'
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
      {pending?.map((item) => (
        <SecuritySurface key={item.id}>
          <section className="space-y-2 rounded-md border border-border bg-card p-3 text-card-foreground">
            <h2 className="font-medium">
              {item.operation === 'configure'
                ? t(
                    'investment.knowledgeHub.configureRequest',
                    'Change the AI extraction model for World?'
                  )
                : t(
                    'investment.knowledgeHub.extractRequest',
                    'Review a passage for extraction into World'
                  )}
            </h2>
            {item.operation === 'configure' ? (
              <ProcessingChange {...item} />
            ) : (
              <pre className="scrollbar-sleek max-h-48 overflow-auto whitespace-pre-wrap break-words">
                {item.summary}
              </pre>
            )}
            <div className="flex gap-1.5">
              <Button
                size="xs"
                disabled={busy || !!item.blocked}
                onClick={() => void decide(item.id, 'accept')}
              >
                {item.operation === 'configure'
                  ? t('investment.knowledgeHub.configureAction', 'Apply change')
                  : t('investment.knowledgeHub.extractAction', 'Review before sending')}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => void decide(item.id, 'reject')}
              >
                {t('investment.data.discard', 'Discard')}
              </Button>
            </div>
          </section>
        </SecuritySurface>
      ))}
    </div>
  )
}
