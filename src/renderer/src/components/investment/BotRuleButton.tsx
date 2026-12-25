import { useEffect, useState } from 'react'
import { Bot } from 'lucide-react'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { openBotHomeTabById, useBotsEnabled } from '@/lib/bot-catalog'
import type { BotRuleRequest, BotRuleView, BotSource } from '../../../../shared/loupist/bot-rules'
import { openBotTemplates } from '../bots/templates/bot-templates-open'
import { Button } from '../ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '../ui/dialog'
import { DialogCancel, DialogError } from '../ui/dialog-parts'
import { BotRuleRow } from './BotRuleRow'
import { CreateBotRule } from './CreateBotRule'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'

type Props = {
  workspace?: string
  source: BotSource
  label: string
  compact?: boolean
  disabled?: boolean
  onChanged?: (view: BotRuleView) => void
}

function describeSource(t: Translate, kind: BotSource['kind']) {
  switch (kind) {
    case 'chart':
      return t(
        'investment.botRules.chart',
        'Apply the indicator settings to notify the bot when the signal turns on at a bar close. Share the bar interval and start time.'
      )
    case 'program':
      return t(
        'investment.botRules.program',
        'Share up to 1,024 characters from matching events. Keep secrets out of events. Run the program separately. If its code changes, replace the automation.'
      )
    case 'watchlist':
      return t(
        'investment.botRules.watchlist',
        'New automations notify the bot when you add a listing in any workspace in this project. The bot receives the verified ticker when available.'
      )
    case 'portfolio':
      return t(
        'investment.botRules.portfolio',
        'After the first live sync, notify the bot when a new holding appears in this portfolio across the project. The notification omits quantities and values.'
      )
    case 'world':
      return t(
        'investment.botRules.world',
        'Notify the bot when you save public evidence in World anywhere in this project. The notification omits the source text.'
      )
    case 'lens':
      return t(
        'investment.botRules.lens',
        'Notify the bot when a public update in World or a manual check triggers this alert anywhere in the project. The notification omits page contents.'
      )
  }
}

type Post = NonNullable<NonNullable<typeof window.api.loupist>['botRules']>

function BotRuleDialog({
  source,
  label,
  selector,
  post,
  onChanged,
  close
}: Pick<Props, 'source' | 'label' | 'onChanged'> & {
  selector: string
  post: Post
  close: () => void
}) {
  const t = useTranslate()
  const [view, setView] = useState<BotRuleView>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [removing, setRemoving] = useState<string>()
  const [creating, setCreating] = useState(false)
  const { kind, target, sourceCreatedAt } = source
  useEffect(() => {
    let live = true
    void post({ selector, source: { kind, target, sourceCreatedAt }, action: 'list' }).then(
      (result) => {
        if (live) {
          setView(result)
        }
      },
      () => {
        if (live) {
          setFailed(true)
        }
      }
    )
    return () => {
      live = false
    }
  }, [selector, kind, target, sourceCreatedAt, post, retry])
  async function save(request: BotRuleRequest) {
    if (busy) {
      return
    }
    setBusy(true)
    setFailed(false)
    try {
      const next = await post(request)
      setView(next)
      setRemoving(undefined)
      setCreating(false)
      onChanged?.(next)
      if (kind === 'chart' && request.action === 'create') {
        close()
      }
    } catch {
      setFailed(true)
    }
    setBusy(false)
  }
  const adding = creating || view?.rules.length === 0
  return (
    <DialogContent size="form" surface="security" scrollable phoneSheet busy={busy}>
      <DialogHeader>
        <DialogTitle>{t('investment.botRules.assign', 'Assign to bot')}</DialogTitle>
        <DialogDescription className="wrap-anywhere">
          <span className="mb-1 block font-medium text-foreground">
            <bdi>{label}</bdi>
          </span>
          {describeSource(t, kind)}
        </DialogDescription>
      </DialogHeader>
      {failed && (
        <DialogError
          onRetry={() => {
            setFailed(false)
            setRemoving(undefined)
            setView(undefined)
            setRetry((n) => n + 1)
          }}
        >
          {t(
            'investment.botRules.failed',
            'Could not confirm the current automations. Reload the list before making another change.'
          )}
        </DialogError>
      )}
      {!view && !failed && (
        <p role="status" className="text-xs text-muted-foreground">
          {t('investment.botRules.loading', 'Loading automations…')}
        </p>
      )}
      {!view && (
        <DialogFooter>
          <DialogCancel variant="ghost" />
        </DialogFooter>
      )}
      {view && (
        <>
          <p className="text-xs text-muted-foreground">
            {t(
              'investment.botRules.disclosure',
              'While Loupist is open, each matching event can start a new bot chat, use tools and count toward model usage. Results go to the bot’s Home Chat.'
            )}
          </p>
          {adding && view.bots.length > 0 ? (
            <CreateBotRule
              bots={view.bots}
              program={kind === 'program'}
              busy={busy || failed}
              create={(request) => void save({ ...request, selector, source })}
            />
          ) : (
            <>
              <div className="divide-y text-sm">
                {view.rules.map((rule) => (
                  <BotRuleRow
                    key={rule.id}
                    rule={rule}
                    bot={view.bots.find((b) => b.id === rule.botId)}
                    busy={busy || failed}
                    removing={removing === rule.id}
                    openHome={() => {
                      close()
                      void openBotHomeTabById({ hostId: LOCAL_EXECUTION_HOST_ID, id: rule.botId })
                    }}
                    confirmRemoval={(confirm) => setRemoving(confirm ? rule.id : undefined)}
                    change={(action) =>
                      void save({
                        selector,
                        source,
                        action,
                        id: rule.id,
                        updatedAt: rule.updatedAt
                      })
                    }
                  />
                ))}
              </div>
              {!view.bots.length && (
                <p className="text-sm">
                  {t(
                    'investment.botRules.noBots',
                    'Create or resume a private bot on this computer, then reopen this dialog. Shared bots and bots with chat mirroring are unavailable.'
                  )}
                </p>
              )}
              <DialogFooter>
                <DialogCancel variant="ghost">{t('investment.botRules.done', 'Done')}</DialogCancel>
                {view.bots.length ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy || failed}
                    onClick={() => {
                      setRemoving(undefined)
                      setCreating(true)
                    }}
                  >
                    {t('investment.botRules.add', 'New automation')}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      close()
                      openBotTemplates()
                    }}
                  >
                    {t('investment.botRules.templates', 'Browse bot templates')}
                  </Button>
                )}
              </DialogFooter>
            </>
          )}
        </>
      )}
    </DialogContent>
  )
}

export function useBotRulesAvailable(workspace?: string): boolean {
  const bots = useBotsEnabled()
  return Boolean(workspace && window.api?.loupist?.botRules && bots)
}

export function BotRuleDialogHost({
  workspace,
  open,
  onOpenChange,
  ...props
}: Omit<Props, 'compact' | 'disabled'> & {
  open: boolean
  onOpenChange: (open: boolean) => void
}): React.JSX.Element | null {
  const available = useBotRulesAvailable(workspace)
  const post = window.api?.loupist?.botRules
  if (!available || !workspace || !post) {
    return null
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? (
        <BotRuleDialog
          {...props}
          selector={`id:${workspace}`}
          post={post}
          close={() => onOpenChange(false)}
        />
      ) : null}
    </Dialog>
  )
}

export function BotRuleButton({ workspace, ...props }: Props) {
  const bots = useBotsEnabled()
  const post = window.api?.loupist?.botRules
  if (!workspace || !post || !bots) {
    return null
  }
  return (
    <RuleButton
      key={JSON.stringify([workspace, props.source])}
      workspace={workspace}
      post={post}
      {...props}
    />
  )
}

function RuleButton({
  workspace,
  compact,
  disabled,
  post,
  ...props
}: Props & { workspace: string; post: Post }) {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const title = t('investment.botRules.assign', 'Assign to bot')
  const trigger = (
    <Button
      type="button"
      size={compact ? 'icon-xs' : 'xs'}
      variant="ghost"
      aria-label={title}
      disabled={disabled}
    >
      <Bot />
      {!compact && title}
    </Button>
  )
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {compact ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <DialogTrigger asChild>{trigger}</DialogTrigger>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {title}
          </TooltipContent>
        </Tooltip>
      ) : (
        <DialogTrigger asChild>{trigger}</DialogTrigger>
      )}
      {open && (
        <BotRuleDialog
          {...props}
          selector={`id:${workspace}`}
          post={post}
          close={() => setOpen(false)}
        />
      )}
    </Dialog>
  )
}
