import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { ChevronDown, ChevronRight, Play, Save } from 'lucide-react'
import { useStore } from 'zustand'
import { isMacUserAgent } from '@/app-shell/platform/user-agent-platform'
import { useTranslate } from '@/i18n/use-translate'
import { isImeOwnedKeyboardEvent } from '@/lib/text-input/ime/ime-composition-keyboard-event'
import { compileScript, scriptDiagnostic } from '../../../../shared/chart-script'
import type { ScriptDiagnostic, ScriptManifest } from '../../../../shared/chart-script/contracts'
import { scriptSourceBytes, scriptSlugPattern } from '../../../../shared/chart-script/schema'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import type { ChartCommand } from '../../../../shared/rpc-contract/chart-params'
import { Button } from '../ui/button'
import { Collapse } from '../ui/collapse'
import { Collapsible, CollapsibleTrigger } from '../ui/collapsible'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/dialog'
import { DialogCancel } from '../ui/dialog-parts'
import { Input } from '../ui/input'
import { LoadingSpinner } from '../ui/LoadingSpinner'
import { ShortcutKeyCombo } from '../ui/ShortcutKeyCombo'
import { ChartScriptAgent } from './ChartScriptAgent'
import { ChartScriptSource } from './ChartScriptSource'
import type { ScriptDrawer } from './chart-script-editor'
import type { ChartReadout, RunChart } from './chart-studies'
import type { InvestmentModel } from './investment-context'

const example = `indicator("Price gap", overlay=false)
length = input.int(20, "Length", minval=1, maxval=500)
price = input.source(close, "Price")
mean = ta.sma(price, length)
plot(price - mean, "Gap", key="gap", linewidth=2)
hline(0, "Average")
signal(ta.crossover(price, mean), "Cross above average")`

type Check = { source: string; manifest?: ScriptManifest; diagnostic?: ScriptDiagnostic }

function check(source: string): Check {
  try {
    return { source, manifest: compileScript(source).manifest }
  } catch (error) {
    return { source, diagnostic: scriptDiagnostic(error) }
  }
}

type Props = ScriptDrawer & {
  model: InvestmentModel
  symbol: string
  run: RunChart
  layoutRevision: number
  store: ChartReadout['store']
  revision?: number
  attachedVersion?: string
}

export default function ChartScriptEditor(props: Props) {
  return <ScriptDraft key={props.panel.serial} {...props} />
}

function ScriptDraft({
  panel,
  update,
  discard,
  model,
  symbol,
  run,
  layoutRevision,
  store,
  revision,
  attachedVersion
}: Props) {
  const t = useTranslate()
  const contentId = useId()
  const section = useRef<HTMLDivElement>(null)
  const { target, open, busy, dirty, pending } = panel
  useEffect(() => {
    if (!dirty) {
      return
    }
    const protect = (event: Event) => event.preventDefault()
    window.addEventListener('loupist:inspect-chart-draft', protect)
    return () => window.removeEventListener('loupist:inspect-chart-draft', protect)
  }, [dirty])
  const [initialSlug] = useState(() => `study-${createNonSecureContextUuid().slice(0, 6)}`)
  const [slug, setSlug] = useState(target.slug ?? initialSlug)
  const [source, setSource] = useState(target.source ?? example)
  const [lastCheck, setLastCheck] = useState<Check>()
  const [runtime, setRuntime] = useState<{
    diagnostic?: ScriptDiagnostic
    revision?: number
    layoutRevision: number
  }>()
  const [error, setError] = useState('')
  const [success, setSuccess] = useState<'saved' | 'applied'>()
  const [waiting, setWaiting] = useState(false)
  const checked = lastCheck?.source === source ? lastCheck : undefined
  const liveId = !dirty && attachedVersion === target.versionHash ? target.id : undefined
  const live = useStore(store, (state) => (liveId ? state.errors[liveId] : undefined))
  const failed =
    runtime &&
    (!liveId || (runtime.revision === revision && runtime.layoutRevision === layoutRevision))
  const diagnostic = checked?.diagnostic ?? live ?? (failed ? runtime.diagnostic : undefined)
  const copy = !!target.slug && target.slug !== slug
  const expectedHash = copy ? undefined : target.versionHash
  const id = copy ? undefined : target.id
  const invalid = !scriptSlugPattern.test(slug)
  const oversized =
    source.length > scriptSourceBytes || new TextEncoder().encode(source).length > scriptSourceBytes
  const disabled = !!(busy || invalid || oversized || checked?.diagnostic)
  const mac = isMacUserAgent()
  const applyLabel = t('investment.script.drawer.apply', 'Run & Apply')

  useEffect(() => {
    const timer = window.setTimeout(() => setLastCheck(check(source)), 160)
    return () => window.clearTimeout(timer)
  }, [source])
  useEffect(() => {
    if (!busy) {
      return
    }
    const timer = window.setTimeout(() => setWaiting(true), 200)
    return () => window.clearTimeout(timer)
  }, [busy])
  useEffect(() => {
    if (open) {
      section.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [open])

  function edit(name: string, text: string) {
    setError('')
    setSuccess(undefined)
    setRuntime(undefined)
    setSource(text)
    setSlug(name)
    const changed =
      !!target.restoring ||
      name !== (target.slug ?? initialSlug) ||
      text !== (target.source ?? example)
    if (changed !== dirty) {
      update({ dirty: changed })
    }
  }

  function submit(apply: boolean) {
    if (disabled) {
      return
    }
    if (!checked) {
      const current = check(source)
      setLastCheck(current)
      if (current.diagnostic) {
        return
      }
    }
    const command: ChartCommand = !apply
      ? { action: 'script-put', slug, source, expectedHash }
      : id && expectedHash
        ? { action: 'script-revise', id, slug, source, expectedHash, layoutRevision }
        : { action: 'script-attach', slug, source, expectedHash, layoutRevision }
    setError('')
    setSuccess(undefined)
    setRuntime(undefined)
    setWaiting(false)
    update({ busy: true })
    run(
      command,
      ({ script: result }) => {
        if (!result?.ok || !result.script) {
          update({ busy: false })
          setRuntime({ diagnostic: result?.diagnostic, revision, layoutRevision })
          if (!result?.diagnostic) {
            setError(
              t('investment.script.drawer.saveFailed', 'Could not save the script. Try again.')
            )
          }
          return
        }
        setRuntime(undefined)
        setSuccess(apply ? 'applied' : 'saved')
        update({
          busy: false,
          dirty: false,
          target: { slug, source, versionHash: result.script.versionHash, id: result.study?.id }
        })
      },
      (message) => {
        update({ busy: false })
        setError(message)
      }
    )
  }

  function shortcut(event: KeyboardEvent) {
    if (
      !open ||
      event.defaultPrevented ||
      isImeOwnedKeyboardEvent(event) ||
      !(event.target instanceof Node) ||
      !event.currentTarget.contains(event.target) ||
      event.key !== 'Enter' ||
      event.shiftKey ||
      event.altKey ||
      !(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
    ) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) {
      submit(true)
    }
  }

  const problem = invalid
    ? t(
        'investment.script.drawer.badName',
        'Start with a letter or number. Use A–Z, a–z, numbers, dashes and underscores.'
      )
    : error
  const feedback =
    success === 'applied'
      ? t('investment.script.drawer.applied', 'Applied to chart')
      : success === 'saved'
        ? t('investment.script.drawer.saved', 'Saved in My Scripts')
        : copy
          ? t('investment.script.drawer.newCopy', 'Saving a copy leaves the original unchanged.')
          : target.restoring
            ? t(
                'investment.script.drawer.restore',
                'Save to restore this version in My Scripts. Existing charts stay unchanged.'
              )
            : id
              ? t('investment.script.drawer.updateOne', 'Apply to update this indicator only.')
              : t(
                  'investment.script.drawer.add',
                  'Apply to save and add this indicator to the chart.'
                )

  return (
    <Collapsible
      data-chart-script-editor=""
      ref={section}
      open={open}
      onOpenChange={(value) => update({ open: value })}
      onKeyDownCapture={shortcut}
      className="min-w-0 shrink-0"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-t px-2 py-1.5">
        <CollapsibleTrigger asChild aria-controls={contentId}>
          <Button type="button" variant="ghost" size="xs">
            {open ? <ChevronDown /> : <ChevronRight />}
            {t('investment.script.drawer.title', 'Chart Script')}
          </Button>
        </CollapsibleTrigger>
        {open ? (
          <Input
            variant="code"
            density="compact"
            className="min-w-24 max-w-52 flex-1"
            aria-label={t('investment.script.drawer.name', 'Script name in My Scripts')}
            aria-invalid={invalid}
            maxLength={64}
            value={slug}
            disabled={busy}
            onChange={(event) => edit(event.target.value, source)}
          />
        ) : (
          <span className="truncate font-mono text-xs text-muted-foreground">{slug}</span>
        )}
        {dirty && (
          <span className="text-2xs text-muted-foreground">
            {t('investment.script.drawer.unsaved', 'Unsaved')}
          </span>
        )}
        {open && (
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            {busy && waiting && <LoadingSpinner className="size-3.5" />}
            {!id && (
              <Button
                type="button"
                variant="secondary"
                size="toolbar"
                disabled={disabled || (!dirty && !!expectedHash)}
                onClick={() => submit(false)}
              >
                <Save />
                {copy
                  ? t('investment.script.drawer.saveCopy', 'Save a copy')
                  : t('investment.study.save', 'Save')}
              </Button>
            )}
            <Button
              type="button"
              size="toolbar"
              disabled={disabled}
              aria-label={applyLabel}
              aria-keyshortcuts={mac ? 'Meta+Enter' : 'Control+Enter'}
              onClick={() => submit(true)}
            >
              <Play />
              {applyLabel}
              <ShortcutKeyCombo
                className="hidden @2xl:inline-flex"
                size="compact"
                onFill
                keys={mac ? ['⌘', '↵'] : ['Ctrl', 'Enter']}
              />
            </Button>
          </div>
        )}
      </div>
      <Collapse open={open} id={contentId} keepMounted overflowVisibleWhenOpen>
        <ChartScriptSource
          source={source}
          onChange={(value) => edit(slug, value)}
          disabled={busy}
          diagnostic={diagnostic}
          status={
            problem ? (
              <span className="text-destructive">{problem}</span>
            ) : (
              <span className="text-muted-foreground">
                {checked?.manifest && (
                  <span className="font-medium text-foreground">{checked.manifest.name} · </span>
                )}
                {feedback}
              </span>
            )
          }
          agent={
            <ChartScriptAgent
              model={model}
              symbol={symbol}
              draft={{ slug, source, versionHash: expectedHash, id, diagnostic }}
              disabled={busy || oversized || !checked}
            />
          }
        />
      </Collapse>
      {pending && !busy && (
        <Dialog open onOpenChange={(value) => !value && update({ pending: undefined })}>
          <DialogContent size="form" initialFocus="cancel" surface="security">
            <DialogHeader>
              <DialogTitle>
                {t('investment.script.drawer.switch', 'Open another script?')}
              </DialogTitle>
              <DialogDescription>
                {dirty
                  ? t(
                      'investment.script.drawer.loseChanges',
                      'Opening it discards your unsaved changes.'
                    )
                  : t('investment.script.drawer.change', 'Replace the current editor contents.')}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogCancel variant="ghost">
                {t('investment.script.drawer.keep', 'Keep editing')}
              </DialogCancel>
              <Button type="button" size="sm" variant="secondary" onClick={discard}>
                {dirty
                  ? t('investment.script.drawer.discard', 'Discard changes and open')
                  : t('investment.script.drawer.open', 'Open script')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </Collapsible>
  )
}
