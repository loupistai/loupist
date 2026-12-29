// @protected-copy scope=file
import { useId, useState } from 'react'
import { Plus } from 'lucide-react'
import { useBotsEnabled } from '@/lib/bot-catalog'
import { useIntlLocale, useTranslate, type Translate } from '@/i18n/use-translate'
import type {
  DecimalPredicate,
  LensCheck,
  PortableDimension
} from '../../../../shared/loupist/lens-wiki'
import { BotRuleButton } from './BotRuleButton'
import { metricName } from './LensPeerFigures'
import { Badge } from '../ui/badge'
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
import { Switch } from '../ui/switch'
import type { LensCall, LensDetail } from './lens-api'

type Props = {
  botWorkspace?: string
  detail: LensDetail
  request: LensCall
  refresh: () => void
  readOnly: boolean
  onCompare: () => void
}

export function describeDimension(d: PortableDimension, t: Translate) {
  const period =
    d.periodSelector.mode === 'latest'
      ? t('investment.lens.latest', 'Latest period')
      : d.periodSelector.period
  return [period, d.currency, d.unit, d.measurementScope, d.basis, d.shareClass]
    .filter(Boolean)
    .join(' · ')
}

function predicateLabel(predicate: DecimalPredicate, t: Translate) {
  if (predicate.op === 'contested') {
    return t('investment.lens.conflictingFigures', 'Conflicting figures')
  }
  if (predicate.op === 'stale') {
    return t('investment.lens.olderThan', 'Older than {{days}} days', {
      days: predicate.maxAgeDays
    })
  }
  if (predicate.op === 'between') {
    return predicate.inclusive === false
      ? `(${predicate.min}, ${predicate.max})`
      : `[${predicate.min}, ${predicate.max}]`
  }
  const symbols: Record<string, string> = {
    gt: '>',
    gte: '≥',
    lt: '<',
    lte: '≤',
    eq: '=',
    neq: '≠'
  }
  const op = symbols[predicate.op] ?? predicate.op
  return `${op} ${predicate.decimal}`
}

function CheckRow({
  unavailable,
  botWorkspace,
  check,
  reading,
  readOnly,
  request,
  refresh
}: Pick<Props, 'botWorkspace' | 'request' | 'refresh' | 'readOnly'> & {
  unavailable: boolean
  check: LensCheck
  reading?: LensDetail['readings'][number]
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const { id, label, target, triggerWhen, alertOnContested, enabled } = check
  const snapshot = reading?.snapshot
  const states = {
    ok: t('investment.lens.clear', 'Clear'),
    stale: t('investment.lens.stale', 'Stale'),
    contested: t('investment.lens.contested', 'Contested'),
    triggered: reading?.imported
      ? t('investment.lens.conditionMet', 'Condition met')
      : t('investment.lens.triggered', 'Triggered'),
    unbound: unavailable
      ? t('investment.processor.unavailable', 'Unavailable')
      : t('investment.lens.unbound', 'Unbound')
  }
  const operands = target.kind === 'metric' ? [target] : [target.left, target.right]
  const operations = { diff: '−', ratio: '÷', pct_change: 'Δ%' }
  const error = t(
    'investment.lens.checkFailed',
    'Could not update the check. Refresh and try again.'
  )
  const checkHelp = useId()
  const canCheck = botWorkspace && enabled && !readOnly && !reading?.imported
  async function update(action: 'remove' | 'toggle' | 'evaluate') {
    setBusy(true)
    setFailed(false)
    try {
      await request(
        action === 'evaluate'
          ? { action: 'check.evaluate', id: check.pageId, input: { observeCheck: id } }
          : action === 'remove'
            ? { action: 'check.remove', id }
            : {
                action: 'check.upsert',
                id: check.pageId,
                input: { id, label, target, triggerWhen, alertOnContested, enabled: !enabled }
              }
      )
      setConfirm(false)
      refresh()
    } catch {
      setFailed(true)
    }
    setBusy(false)
  }
  return (
    <div className="space-y-1.5 py-2.5 text-xs wrap-anywhere">
      <div className="flex items-center justify-between gap-2">
        <bdi className="font-medium">{label}</bdi>
        <Switch
          size="compact"
          checked={enabled}
          disabled={readOnly || busy || (reading?.imported && !enabled)}
          aria-label={t('investment.lens.enableCheck', 'Enable {{label}}', { label })}
          onCheckedChange={() => void update('toggle')}
        />
      </div>
      <p className="tabular-nums">{predicateLabel(triggerWhen, t)}</p>
      <div className="space-y-1 text-2xs text-muted-foreground">
        {operands.map(({ entity, dimension }, i) => (
          <div key={i === 0 ? 'left' : 'right'}>
            {i !== 0 && target.kind === 'derived' ? `${operations[target.op]} ` : null}
            <bdi>{entity.name}</bdi> · <bdi>{metricName(dimension.metric, locale)}</bdi>
            <div>{describeDimension(dimension, t)}</div>
          </div>
        ))}
      </div>
      {snapshot && (
        <div className="select-text tabular-nums">
          <p>
            {snapshot.values.join(' / ')} · {snapshot.period}
          </p>
          {snapshot.rightValues && (
            <p>
              {snapshot.rightValues.join(' / ')} · {snapshot.rightPeriod}
            </p>
          )}
          <p className="text-2xs text-muted-foreground">
            {new Date(snapshot.observedAt).toLocaleString(locale)}
          </p>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1">
        {reading && (
          <Badge variant={reading.alert ? 'warning' : 'compactOutline'}>
            {states[reading.state]}
          </Badge>
        )}
        {reading?.source === 'offline' && (
          <Badge variant="compactMuted">{t('investment.lens.offline', 'Offline snapshot')}</Badge>
        )}
        {reading?.imported && (
          <Badge variant="compactOutline">{t('investment.lens.imported', 'Imported')}</Badge>
        )}
        {canCheck && (
          <>
            <Button
              type="button"
              aria-describedby={checkHelp}
              size="xs"
              variant="ghost-inset"
              disabled={busy}
              onClick={() => void update('evaluate')}
            >
              {t('investment.botRules.check', 'Check now')}
            </Button>
            <BotRuleButton
              compact
              workspace={botWorkspace}
              source={{ kind: 'lens', target: id, sourceCreatedAt: check.createdAt }}
              label={label}
              disabled={busy}
            />
          </>
        )}
        {!enabled && <Badge variant="compactMuted">{t('investment.lens.off', 'Off')}</Badge>}
        {!readOnly && (
          <Button
            className="ms-auto"
            size="xs"
            variant="ghost-inset"
            disabled={busy}
            onClick={() => {
              setFailed(false)
              setConfirm(true)
            }}
          >
            {t('investment.lens.remove', 'Remove')}
          </Button>
        )}
      </div>
      {canCheck && (
        <p className="text-2xs text-muted-foreground" id={checkHelp}>
          {t(
            'investment.botRules.checkHelp',
            'Checking now can wake linked bots if public figures change the result from clear to triggered.'
          )}
        </p>
      )}
      {reading?.imported && (
        <p className="text-2xs text-muted-foreground">
          {t('investment.lens.noImportAlerts', 'Alerts are unavailable for imported figures.')}
        </p>
      )}
      {failed && !confirm && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <Dialog
        open={confirm}
        onOpenChange={(open) => {
          setConfirm(open)
          setFailed(false)
        }}
      >
        <DialogContent size="confirm" initialFocus="cancel" busy={busy}>
          <DialogHeader>
            <DialogTitle>{t('investment.lens.removeCheck', 'Remove check?')}</DialogTitle>
            <DialogDescription className="wrap-anywhere">
              {t(
                'investment.lens.removeCheckBody',
                'This deletes “{{label}}” and its saved reading. Alerts for this check will stop.',
                { label }
              )}
            </DialogDescription>
          </DialogHeader>
          {failed && <DialogError>{error}</DialogError>}
          <DialogFooter>
            <DialogCancel variant="ghost" />
            <Button variant="destructive" disabled={busy} onClick={() => void update('remove')}>
              {t('investment.lens.remove', 'Remove')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export function LensChecks({ botWorkspace, detail, request, refresh, readOnly, onCompare }: Props) {
  const t = useTranslate()
  const botsEnabled = useBotsEnabled()
  const readings = new Map(detail.readings.map((reading) => [reading.id, reading]))
  return (
    <section className="space-y-1">
      <header className="flex flex-wrap items-center justify-between gap-1">
        <h3 className="text-xs font-semibold">{t('investment.lens.checks', 'Checks')}</h3>
        {!readOnly && (
          <Button variant="ghost-inset" size="xs" onClick={onCompare}>
            <Plus />
            {t('investment.lens.addCheck', 'Add check')}
          </Button>
        )}
      </header>
      {!detail.checks.length ? (
        <p className="text-xs text-muted-foreground">
          {readOnly
            ? t('investment.lens.noChecks', 'No checks on this page.')
            : t(
                'investment.lens.chooseFigure',
                'Choose a figure in Compare to get alerts without running an agent.'
              )}
        </p>
      ) : (
        <div className="divide-y divide-border">
          {detail.checks.map((check) => (
            <CheckRow
              unavailable={!!detail.worldBindingStatus && detail.worldBindingStatus.status !== 'ok'}
              botWorkspace={botsEnabled && window.api?.loupist?.botRules ? botWorkspace : undefined}
              key={check.id}
              check={check}
              reading={readings.get(check.id)}
              request={request}
              refresh={refresh}
              readOnly={readOnly}
            />
          ))}
        </div>
      )}
    </section>
  )
}
