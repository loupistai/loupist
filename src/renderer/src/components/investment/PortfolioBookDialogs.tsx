import { useId, useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import type { BookInfo } from '../../../../shared/loupist/portfolio'
import { Button } from '../ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/dialog'
import { DialogCancel, DialogError } from '../ui/dialog-parts'
import { Input } from '../ui/input'
import { isValidPortfolioBookId, slugifyPortfolioBookId } from './portfolio-review'

export function PortfolioScopeNote() {
  const t = useTranslate()
  return (
    <span className="block text-xs text-muted-foreground">
      {t(
        'investment.portfolioView.sharedAcrossProjects',
        'Portfolios are shared across all projects in this profile.'
      )}
    </span>
  )
}

function validName(name: string) {
  const trimmed = name.trim()
  return (
    trimmed.length > 0 &&
    trimmed.length <= 512 &&
    trimmed.isWellFormed() &&
    !/[\p{Cc}\p{Cf}]/u.test(trimmed)
  )
}

function PortfolioName({ name, onChange }: { name: string; onChange: (name: string) => void }) {
  const t = useTranslate()
  const errorId = useId()
  const invalid = name.trim().length > 0 && !validName(name)
  return (
    <label className="grid gap-1.5 text-xs text-foreground">
      <span>{t('investment.portfolioView.nameLabel', 'Portfolio name')}</span>
      <Input
        autoFocus
        value={name}
        aria-invalid={invalid}
        aria-describedby={invalid ? errorId : undefined}
        placeholder={t('investment.portfolioView.namePlaceholder', 'e.g. Core Equity')}
        onChange={(event) => onChange(event.target.value)}
      />
      {invalid && (
        <span id={errorId} role="alert" className="text-destructive">
          {t(
            'investment.portfolioView.invalidName',
            'Use up to 512 characters without control or formatting characters.'
          )}
        </span>
      )}
    </label>
  )
}

function SaveError() {
  const t = useTranslate()
  return (
    <DialogError>
      {t(
        'investment.portfolioView.saveFailed',
        'Could not save this change. Close the dialog and check the latest portfolio before trying again.'
      )}
    </DialogError>
  )
}

export function CreatePortfolioDialog({
  busy,
  existingIds,
  onClose,
  onSubmit
}: {
  busy: boolean
  existingIds: readonly string[]
  onClose: () => void
  onSubmit: (input: { name: string; mode: 'live' | 'paper'; bookId: string }) => Promise<boolean>
}): React.JSX.Element {
  const t = useTranslate()
  const [name, setName] = useState('')
  const [mode, setMode] = useState<'live' | 'paper'>('live')
  const [showCustomId, setShowCustomId] = useState(false)
  const [bookId, setBookId] = useState('')
  const [failed, setFailed] = useState(false)
  const [fallback] = useState(() => `book-${createNonSecureContextUuid().slice(0, 8)}`)
  const idHint = useId()
  const suggestedId = slugifyPortfolioBookId(name, existingIds, fallback)
  const resolvedId = bookId || suggestedId
  const idError = !isValidPortfolioBookId(resolvedId)
    ? t(
        'investment.portfolioView.invalidId',
        'Use 1–128 letters (A–Z, a–z), digits or underscores. Periods, colons and hyphens can follow the first character.'
      )
    : existingIds.includes(resolvedId)
      ? t('investment.portfolioView.idTaken', 'This ID is already in use. Choose another.')
      : null
  const canCreate = validName(name) && !idError && !busy
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="form" busy={busy} scrollable>
        <DialogHeader>
          <DialogTitle>{t('investment.portfolioView.createTitle', 'Create portfolio')}</DialogTitle>
          <DialogDescription>
            {t(
              'investment.portfolioView.createDesc',
              'Choose a display name and whether this book tracks live holdings or paper trades.'
            )}
            <PortfolioScopeNote />
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (canCreate) {
              setFailed(false)
              void onSubmit({ name: name.trim(), mode, bookId: resolvedId }).then((created) => {
                if (!created) {
                  setFailed(true)
                }
              })
            }
          }}
        >
          <PortfolioName name={name} onChange={setName} />
          <div className="space-y-1.5 text-xs">
            <span className="text-foreground">
              {t('investment.portfolioView.modeLabel', 'Mode')}
            </span>
            <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-border bg-muted/40 p-1">
              <Button
                type="button"
                size="sm"
                data-portfolio-mode="live"
                aria-pressed={mode === 'live'}
                variant={mode === 'live' ? 'outline' : 'ghost-muted'}
                className="h-auto flex-col items-start text-left whitespace-normal"
                onClick={() => setMode('live')}
              >
                <span className="flex flex-col items-start gap-0.5 py-1.5">
                  <span className="font-medium text-foreground">
                    {t('investment.chart.status.live', 'Live')}
                  </span>
                  <span className="text-2xs font-normal text-muted-foreground">
                    {t('investment.portfolioView.liveModeHint', 'Real holdings, read-only')}
                  </span>
                </span>
              </Button>
              <Button
                type="button"
                size="sm"
                data-portfolio-mode="paper"
                aria-pressed={mode === 'paper'}
                variant={mode === 'paper' ? 'outline' : 'ghost-muted'}
                className="h-auto flex-col items-start text-left whitespace-normal"
                onClick={() => setMode('paper')}
              >
                <span className="flex flex-col items-start gap-0.5 py-1.5">
                  <span className="font-medium text-foreground">
                    {t('investment.programs.paper', 'Paper')}
                  </span>
                  <span className="text-2xs font-normal text-muted-foreground">
                    {t('investment.portfolioView.paperModeHint', 'Simulated practice book')}
                  </span>
                </span>
              </Button>
            </div>
          </div>

          {showCustomId ? (
            <label className="grid gap-1.5 text-xs text-foreground">
              <span>{t('investment.portfolioView.bookIdLabel', 'Book identifier (optional)')}</span>
              <Input
                autoFocus
                variant="code"
                value={bookId}
                placeholder={suggestedId}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                aria-invalid={!!idError}
                aria-describedby={idError || !bookId ? idHint : undefined}
                onChange={(event) => setBookId(event.target.value)}
              />
              {idError ? (
                <span id={idHint} role="alert" className="text-destructive">
                  {idError}
                </span>
              ) : !bookId ? (
                <span id={idHint} className="text-2xs text-muted-foreground wrap-anywhere">
                  {t('investment.portfolioView.defaultId', 'Leave blank to use {{id}}.', {
                    id: suggestedId
                  })}
                </span>
              ) : null}
            </label>
          ) : (
            <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
              {name.trim() && (
                <span className="min-w-0 text-muted-foreground wrap-anywhere">
                  {t('investment.portfolioView.portfolioId', 'Portfolio ID')}{' '}
                  <span className="font-mono">{suggestedId}</span>
                </span>
              )}
              <Button
                type="button"
                variant="link-quiet"
                size="inlineText"
                onClick={() => setShowCustomId(true)}
              >
                {t('investment.portfolioView.customIdToggle', 'Set custom identifier')}
              </Button>
            </div>
          )}
          {failed && <SaveError />}
          <DialogFooter>
            <DialogCancel variant="ghost">{t('investment.cancel', 'Cancel')}</DialogCancel>
            <Button
              type="submit"
              size="sm"
              disabled={!canCreate}
              data-portfolio-create-submit="true"
            >
              {t('investment.portfolioView.createConfirm', 'Create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

type EditDialogProps = { book: BookInfo; busy: boolean; onClose: () => void }

export function RenamePortfolioDialog({
  book,
  busy,
  onClose,
  onSubmit
}: EditDialogProps & {
  onSubmit: (book: BookInfo, name: string) => Promise<boolean>
}): React.JSX.Element {
  const t = useTranslate()
  const [name, setName] = useState(book.name)
  const [failed, setFailed] = useState(false)
  const canSave = validName(name) && name.trim() !== book.name && !busy
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="form" busy={busy} scrollable>
        <DialogHeader>
          <DialogTitle>{t('investment.portfolioView.renameTitle', 'Rename portfolio')}</DialogTitle>
          <DialogDescription size="compact" className="wrap-anywhere">
            {t('investment.portfolioView.portfolioId', 'Portfolio ID')}{' '}
            <span className="font-mono">{book.book}</span>
            <PortfolioScopeNote />
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (canSave) {
              setFailed(false)
              void onSubmit(book, name.trim()).then((saved) =>
                saved ? onClose() : setFailed(true)
              )
            }
          }}
        >
          <PortfolioName name={name} onChange={setName} />
          {failed && <SaveError />}
          <DialogFooter>
            <DialogCancel variant="ghost">{t('investment.cancel', 'Cancel')}</DialogCancel>
            <Button type="submit" size="sm" disabled={!canSave}>
              {t('common.save', 'Save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function DeletePortfolioDialog({
  book,
  busy,
  onClose,
  onDelete
}: EditDialogProps & {
  onDelete: (book: BookInfo) => Promise<boolean>
}): React.JSX.Element {
  const t = useTranslate()
  const [failed, setFailed] = useState(false)
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="confirm" surface="security" busy={busy} initialFocus="cancel" scrollable>
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">
            {t('investment.portfolioView.deleteTitle', 'Delete {{name}}?', { name: book.name })}
          </DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {t(
              'investment.portfolioView.deleteDescription',
              'This removes portfolio {{id}} and its holdings from all workspaces in this profile. Its history is kept.',
              { id: book.book }
            )}
          </DialogDescription>
        </DialogHeader>
        {failed && <SaveError />}
        <DialogFooter>
          <DialogCancel variant="ghost">{t('investment.cancel', 'Cancel')}</DialogCancel>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() => {
              setFailed(false)
              void onDelete(book).then((deleted) => (deleted ? onClose() : setFailed(true)))
            }}
          >
            {t('investment.portfolioView.deleteAction', 'Delete')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
