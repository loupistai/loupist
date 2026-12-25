import { useState } from 'react'
import { Folder } from 'lucide-react'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import type { Definition } from '../../../../../shared/rpc-contract/program-params'
import { ProgramTargets } from './ProgramTargets'
import { Button } from '../../ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../../ui/dialog'
import { Input } from '../../ui/input'
import { Textarea } from '../../ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select'

export function labels(t: Translate) {
  return {
    paper: t('investment.programs.paper', 'Paper'),
    live: t('investment.programs.live', 'Live trading'),
    data: t('investment.programs.data', 'Data'),
    research: t('investment.programs.research', 'Research'),
    none: t('investment.programs.none', 'No label'),
    scheduled: t('investment.programs.scheduled', 'Scheduled'),
    daemon: t('investment.programs.daemon', 'Continuous'),
    running: t('investment.programs.running', 'Running'),
    waiting: t('investment.programs.waiting', 'Waiting'),
    stopped: t('investment.programs.stopped', 'Stopped'),
    modified: t('investment.programs.modified', 'Changed · Review required'),
    error: t('investment.programs.error', 'Error'),
    cancel: t('investment.programs.cancel', 'Cancel'),
    failed: t(
      'investment.programs.failed',
      'Could not complete this action. Check the program and workspace.'
    )
  }
}

export function ProgramForm({
  selector,
  close,
  onBusyChange
}: {
  selector: string
  close: () => void
  onBusyChange?: (busy: boolean) => void
}) {
  const t = useTranslate()
  const words = labels(t)
  const [kind, setKind] = useState<Definition['kind']>('daemon')
  const [targets, setTargets] = useState<Definition['targets']>()
  const [mode, setMode] = useState<Definition['mode']>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)

  const updateBusy = (next: boolean) => {
    setBusy(next)
    onBusyChange?.(next)
  }

  return (
    <form
      className="grid gap-3.5 text-xs"
      onSubmit={(event) => {
        event.preventDefault()
        if (busy) {
          return
        }
        const data = new FormData(event.currentTarget)
        const args = String(data.get('args') ?? '')
        const read = (key: string) => String(data.get(key) ?? '').trim()
        updateBusy(true)
        setError(false)
        void window.api
          .loupist!.programs({
            selector,
            program: 'register',
            definition: {
              name: read('name'),
              command: read('command'),
              cwd: read('cwd') || '.',
              args: args ? args.split(/\r?\n/) : [],
              kind,
              mode,
              targets,
              schedule: kind === 'scheduled' ? read('schedule') : undefined
            }
          })
          .then(
            () => {
              updateBusy(false)
              close()
            },
            () => {
              updateBusy(false)
              setError(true)
            }
          )
      }}
    >
      <label className="grid gap-1.5 text-foreground">
        <span className="font-medium">{t('investment.programs.name', 'Name')}</span>
        <Input
          autoFocus
          name="name"
          placeholder={t('investment.programs.nameExample', 'e.g. KRX Price Collector')}
          required
          maxLength={100}
        />
      </label>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="grid gap-1.5 text-foreground">
          <span className="font-medium">{t('investment.programs.kind', 'Execution')}</span>
          <Select
            value={kind}
            onValueChange={(value) => setKind(value === 'scheduled' ? 'scheduled' : 'daemon')}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(['daemon', 'scheduled'] as const).map((key) => (
                <SelectItem value={key} key={key}>
                  {words[key]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <label className="grid gap-1.5 text-foreground">
          <span className="font-medium">{t('investment.programs.mode', 'Mode label')}</span>
          <Select
            value={mode ?? 'none'}
            onValueChange={(value) =>
              setMode(
                value === 'live' || value === 'paper' || value === 'research' || value === 'data'
                  ? value
                  : undefined
              )
            }
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(['none', 'paper', 'live', 'data', 'research'] as const).map((key) => (
                <SelectItem value={key} key={key}>
                  {words[key]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
      </div>
      {kind === 'scheduled' && (
        <label className="grid gap-1.5 text-foreground">
          <span className="font-medium">
            {t('investment.programs.schedule', 'Local time · Cron or interval')}
          </span>
          <Input
            required
            name="schedule"
            placeholder={t('investment.programs.scheduleExample', '*/5 * * * * or 5m')}
          />
        </label>
      )}
      <label className="grid gap-1.5 text-foreground">
        <span className="font-medium">{t('investment.programs.command', 'Executable')}</span>
        <Input
          name="command"
          placeholder={t('investment.programs.commandExample', 'Example · python3')}
          required
        />
      </label>
      <label className="grid gap-1.5 text-foreground">
        <span className="font-medium">
          {t('investment.programs.args', 'Arguments · One per line')}
        </span>
        <Textarea
          name="args"
          placeholder={t('investment.programs.argsExample', 'Example · collector.py')}
          variant="code"
        />
      </label>
      <label className="grid gap-1.5 text-foreground">
        <span className="font-medium">
          {t('investment.programs.cwd', 'Working folder in this workspace')}
        </span>
        <Input name="cwd" defaultValue="." />
      </label>
      <div>
        <ProgramTargets selector={selector} value={targets} onSave={setTargets} disabled={busy} />
      </div>
      <p className="rounded-md border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        {t(
          'investment.programs.safety',
          'Keep secrets out of arguments and logs. Mode labels do not change what the code does.'
        )}
      </p>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {t('investment.programs.invalid', 'Check the name, executable, folder and schedule.')}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={close}>
          {words.cancel}
        </Button>
        <Button type="submit" size="sm" disabled={busy}>
          {t('investment.programs.save', 'Save stopped draft')}
        </Button>
      </DialogFooter>
    </form>
  )
}

export function AddProgramDialog({
  open,
  onOpenChange,
  selector,
  workspaceName
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  selector: string
  workspaceName?: string
}): React.JSX.Element {
  const t = useTranslate()
  const [busy, setBusy] = useState(false)

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && busy) {
          return
        }
        onOpenChange(nextOpen)
      }}
    >
      <DialogContent size="form" surface="security" scrollable busy={busy}>
        <DialogHeader>
          <DialogTitle size="compact">{t('investment.programs.add', 'Add code')}</DialogTitle>
          <DialogDescription size="compact">
            {t(
              'investment.programs.formDesc',
              'Register a local script from this workspace. It saves as a stopped draft until you review and start it.'
            )}
          </DialogDescription>
          {workspaceName ? (
            <div className="pt-1">
              <span className="inline-flex items-center gap-1.5 rounded-md bg-muted/60 px-2 py-0.5 text-2xs font-medium text-foreground">
                <Folder className="size-3 shrink-0 text-muted-foreground" />
                {workspaceName}
              </span>
            </div>
          ) : null}
        </DialogHeader>
        {open ? (
          <ProgramForm
            selector={selector}
            onBusyChange={setBusy}
            close={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
