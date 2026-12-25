import { useLayoutEffect, useState } from 'react'
import { MessageSquarePlus, Plus, Plug, Wallet } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { isImeOwnedKeyboardEvent } from '@/lib/text-input/ime/ime-composition-keyboard-event'
import { RecoverableRenderErrorBoundary } from '../error-boundaries/RecoverableRenderErrorBoundary'
import { Button } from '../ui/button'
import { Textarea } from '../ui/textarea'
import type { InvestmentModel } from './investment-context'
import { PortfolioBookDetail } from './PortfolioBookDetail'
import { CreatePortfolioDialog } from './PortfolioBookDialogs'
import { PortfolioBookSwitcher } from './PortfolioBookSwitcher'
import { PortfolioHeaderControls, type PortfolioRoute } from './PortfolioHeaderControls'
import { PortfolioOverview } from './PortfolioOverview'
import { ChatDraft, SessionChoices } from './SessionChoices'
import { usePortfolioDesk } from './use-portfolio-desk'
import { WorkspaceBooks } from './WorkspaceBooks'
import { onWorkspaceObjectReopen } from './workspace-object-opener'

type PortfolioSurfaceProps = { model: InvestmentModel; initialBookId?: string }

export function PortfolioSurface(props: PortfolioSurfaceProps): React.JSX.Element {
  const t = useTranslate()
  return (
    <RecoverableRenderErrorBoundary
      boundaryId="investment.portfolio"
      surface="page"
      resetKey={props.initialBookId}
      title={t('investment.portfolioView.renderError', 'Could not display the portfolio.')}
      reportAsCrash={false}
      compact
    >
      <PortfolioDesk {...props} />
    </RecoverableRenderErrorBoundary>
  )
}

function PortfolioDesk({ model, initialBookId }: PortfolioSurfaceProps): React.JSX.Element {
  const t = useTranslate()
  const [route, setRoute] = useState<PortfolioRoute>(null)
  const [target, setTarget] = useState<string | null>(null)
  const [selectedBookId, setSelectedBookId] = useState<string | null>(initialBookId ?? null)
  const [createOpen, setCreateOpen] = useState(false)
  useLayoutEffect(() => {
    const selectDestination = () => setSelectedBookId(initialBookId ?? null)
    selectDestination()
    return model.tabId ? onWorkspaceObjectReopen(model.tabId, selectDestination) : undefined
  }, [model.tabId, initialBookId])

  const isLocal = model.scope.host === 'local'
  const showBooks = isLocal && !!window.api?.loupist
  const desk = usePortfolioDesk(model.scope.workspace, showBooks)
  const snapshot = desk.data.books
  const books = snapshot?.books ?? []
  const selectedBook = books.find((book) => book.book === selectedBookId)
  const hasBooks =
    showBooks && !!(books.length || snapshot?.pending.length || snapshot?.superseded?.length)
  const missingBook =
    selectedBookId === initialBookId && !selectedBook && (!showBooks || !!snapshot)
  const session = model.sessions.find((item) => item.id === target)
  const statement = model.workspace.statements.get(session?.id ?? '') ?? ''

  const cancel = (): void => {
    setRoute(null)
    setTarget(null)
  }

  return (
    <section
      className="min-w-0 space-y-5"
      onKeyDown={(event) => {
        if (!isImeOwnedKeyboardEvent(event) && event.key === 'Escape' && route) {
          event.stopPropagation()
          event.preventDefault()
          cancel()
        }
      }}
    >
      <PortfolioHeaderControls
        route={route}
        showCreate={showBooks && !!snapshot}
        hasBooks={books.length > 0}
        onOpenCreate={() => setCreateOpen(true)}
        onSelectRoute={(next) => {
          setTarget(null)
          setRoute(next)
        }}
        onCancelRoute={cancel}
      />

      {showBooks && <WorkspaceBooks data={desk.data} />}
      {missingBook && (
        <p role="status" className="text-xs text-status-warning-text wrap-anywhere">
          {t('investment.portfolioView.missingBook', 'Portfolio {{id}} is unavailable.', {
            id: selectedBookId
          })}
        </p>
      )}
      {showBooks && books.length > 0 && (
        <PortfolioBookSwitcher
          books={books}
          selectedBookId={selectedBook?.book ?? null}
          onSelectBook={setSelectedBookId}
        >
          {selectedBook ? (
            <PortfolioBookDetail
              scope={model.scope}
              book={selectedBook}
              busy={desk.data.busy}
              onRename={desk.renameBook}
              onDelete={async (book) => {
                const deleted = await desk.deleteBook(book)
                if (deleted) {
                  setSelectedBookId(null)
                }
                return deleted
              }}
              loadHistory={desk.loadHistory}
              onOpenRecord={() => setRoute('record')}
              onOpenConnect={() => setRoute('connect')}
            />
          ) : (
            <PortfolioOverview
              books={books}
              pendingCount={snapshot?.pending.length ?? 0}
              onSelectBook={setSelectedBookId}
            />
          )}
        </PortfolioBookSwitcher>
      )}
      {!hasBooks && !route && (!showBooks || snapshot) ? (
        <div
          data-portfolio-empty="true"
          className="rounded-xl border border-border bg-card p-6 shadow-xs"
        >
          <div className="flex flex-col gap-5">
            <div className="flex items-start gap-3.5">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/80 text-foreground/80">
                <Wallet className="size-4.5" aria-hidden />
              </span>
              <div className="min-w-0 max-w-2xl space-y-1">
                <h2 className="text-base font-semibold tracking-tight text-foreground">
                  {t('investment.portfolioView.emptyHeroTitle', 'Track your holdings in one place')}
                </h2>
                <p className="text-sm leading-relaxed text-muted-foreground break-keep">
                  {t(
                    'investment.portfolioView.emptyHeroDesc',
                    'Create live or paper portfolios across any market and currency (USD, KRW, JPY, EUR, TWD, and more). Update holdings by pasting statements in chat, connecting a read-only broker or MCP server, or running My code scripts — Loupist never places trades automatically.'
                  )}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-3">
              {showBooks ? (
                <button
                  type="button"
                  onClick={() => setCreateOpen(true)}
                  className="flex min-w-0 flex-col items-start gap-2 rounded-lg border border-border bg-background p-4 text-left transition-colors hover:border-ring/50 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                >
                  <Plus className="size-4 text-foreground" aria-hidden />
                  <div className="space-y-0.5">
                    <p className="text-sm font-medium text-foreground">
                      {t('investment.portfolioView.createTitle', 'Create portfolio')}
                    </p>
                    <p className="text-xs leading-relaxed text-muted-foreground break-keep">
                      {t(
                        'investment.portfolioView.emptyCreateDesc',
                        'Start a named live or paper book to organize positions and cash.'
                      )}
                    </p>
                  </div>
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setRoute('record')}
                className="flex min-w-0 flex-col items-start gap-2 rounded-lg border border-border bg-background p-4 text-left transition-colors hover:border-ring/50 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                <MessageSquarePlus className="size-4 text-foreground" aria-hidden />
                <div className="space-y-0.5">
                  <p className="text-sm font-medium text-foreground">
                    {t('investment.record', 'Describe holdings in chat')}
                  </p>
                  <p className="text-xs leading-relaxed text-muted-foreground break-keep">
                    {t(
                      'investment.portfolioView.emptyRecordDesc',
                      'Paste shares, cash, or a broker summary and review before saving.'
                    )}
                  </p>
                </div>
              </button>
              <button
                type="button"
                onClick={() => setRoute('connect')}
                className="flex min-w-0 flex-col items-start gap-2 rounded-lg border border-border bg-background p-4 text-left transition-colors hover:border-ring/50 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                <Plug className="size-4 text-foreground" aria-hidden />
                <div className="space-y-0.5">
                  <p className="text-sm font-medium text-foreground">
                    {t('investment.connect', 'Plan a read-only connection')}
                  </p>
                  <p className="text-xs leading-relaxed text-muted-foreground break-keep">
                    {t(
                      'investment.portfolioView.emptyConnectDesc',
                      'Set up a read-only broker, MCP, or My code sync with your agent.'
                    )}
                  </p>
                </div>
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {(route === 'record' || route === 'connect' || route === 'review') && !session ? (
        <SessionChoices sessions={model.sessions} choose={setTarget} cancel={cancel} />
      ) : null}

      {(route === 'record' || route === 'connect' || route === 'review') && session ? (
        <div className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">{session.label}</p>
            <Button variant="ghost" size="xs" onClick={() => setTarget(null)}>
              {t('investment.changeSession', 'Change chat')}
            </Button>
          </div>
          {route === 'record' ? (
            <label className="grid gap-1.5 text-xs text-muted-foreground">
              {t('investment.statement', 'Describe holdings, changes, or quantities to summarize.')}
              <Textarea
                value={statement}
                onChange={(event) => model.actions.statement(session.id, event.target.value)}
              />
            </label>
          ) : null}
          {route === 'connect' || route === 'review' || statement.trim() ? (
            <ChatDraft
              model={model}
              session={session}
              text={
                route === 'record'
                  ? [
                      t(
                        'investment.recordPrompt',
                        'Record the holdings or changes I specify in my Loupist portfolio. Ask if the portfolio or changes are unclear. Leave unknowns blank. Do not trade or connect to any account.'
                      ),
                      selectedBook &&
                        t('investment.portfolioView.recordInBook', 'Use portfolio ID {{id}}.', {
                          id: selectedBook.book
                        }),
                      statement
                    ]
                      .filter(Boolean)
                      .join('\n\n')
                  : route === 'review'
                    ? [
                        t(
                          'investment.portfolioView.reviewPrompt',
                          'Summarize my recorded Loupist portfolio positions, cash balances, currency exposure, and any pending updates. Report facts only without recommending trades.'
                        ),
                        selectedBook &&
                          t('investment.portfolioView.recordInBook', 'Use portfolio ID {{id}}.', {
                            id: selectedBook.book
                          })
                      ]
                        .filter(Boolean)
                        .join('\n\n')
                    : t(
                        'investment.connectPrompt',
                        'Help me plan a read-only portfolio connection. Explain the required fields and permissions without requesting secrets, connecting or placing orders.'
                      )
              }
            />
          ) : null}
        </div>
      ) : null}

      {showBooks && snapshot && createOpen && (
        <CreatePortfolioDialog
          existingIds={[
            ...books.map((book) => book.book),
            ...snapshot.deletedBooks.map((book) => book.book),
            ...snapshot.pending.map((proposal) => proposal.frame.book)
          ]}
          busy={desk.data.busy}
          onClose={() => setCreateOpen(false)}
          onSubmit={async (input) => {
            const created = await desk.createBook(input)
            if (created) {
              setCreateOpen(false)
              setSelectedBookId(input.bookId)
            }
            return created
          }}
        />
      )}
    </section>
  )
}
