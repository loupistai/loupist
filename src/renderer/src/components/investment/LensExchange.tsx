import { useEffect, useRef, useState } from 'react'
import { Download, Loader2, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { z } from 'zod'
import { useTranslate } from '@/i18n/use-translate'
import { encodeBase64Bytes } from '@/lib/base64-bytes'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/dialog'
import { DialogCancel, DialogError, DialogWarning } from '../ui/dialog-parts'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import type { LensCall } from './lens-api'
import { FilePreview, ImportedWorlds } from './LensFilePreview'

type Props = {
  workspace: string
  domain: 'lens' | 'world'
  request: LensCall
  refresh?: () => void
}

type Direction = 'export' | 'import'
const defaults = { includeUserNotes: false, includeHistory: false, includeRules: false }
async function exportFile(
  domain: Props['domain'],
  expected: string,
  read: () => Promise<string>,
  current: () => boolean
) {
  const fs = window.api.fs
  const destination = await fs.startDownloadedFile({ suggestedName: `loupist-${domain}.json` })
  if (destination.canceled) {
    return false
  }
  const { transferId } = destination
  try {
    if (!current() || (await read()) !== expected || !current()) {
      throw new Error('preview_expired')
    }
    const bytes = new TextEncoder().encode(expected)
    const chunk = 256 * 1024
    for (let offset = 0; offset < bytes.length; offset += chunk) {
      if (!current()) {
        throw new Error('preview_expired')
      }
      await fs.appendDownloadedFileChunk({
        transferId,
        contentBase64: encodeBase64Bytes(bytes.subarray(offset, offset + chunk))
      })
    }
    if (!current()) {
      throw new Error('preview_expired')
    }
    await fs.finishDownloadedFile({ transferId })
    return true
  } catch (error) {
    await fs.cancelDownloadedFile({ transferId }).catch(() => {})
    throw error
  }
}

function Transfer({
  domain,
  request,
  refresh,
  direction,
  close
}: Props & { direction: Direction; close: () => void }) {
  const t = useTranslate()
  const [options, setOptions] = useState(defaults)
  const [preview, setPreview] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const lens = domain === 'lens'
  const importing = direction === 'import'
  const choose = t('investment.exchange.choose', 'Choose a file up to 8 MiB.')
  const duplicate = t('investment.exchange.duplicate', 'This file was already imported.')
  const title = lens
    ? importing
      ? t('investment.exchange.importLens', 'Import Lens')
      : t('investment.exchange.exportLens', 'Export Lens')
    : importing
      ? t('investment.exchange.importWorld', 'Import World')
      : t('investment.exchange.exportWorld', 'Export World')
  const description = importing
    ? lens
      ? t(
          'investment.exchange.importLensHelp',
          'Imported pages stay private to this project. Checks and My Rules start off. Existing items cannot be overwritten.'
        )
      : t(
          'investment.exchange.importWorldHelp',
          'Figures can be used for comparisons. Imported collections stay separate and cannot trigger alerts.'
        )
    : lens
      ? t(
          'investment.exchange.exportLensHelp',
          'Export saved pages, citations and checks. Restricted pages, drafts and World data are excluded.'
        )
      : t(
          'investment.exchange.exportWorldHelp',
          'Export eligible facts and figures with source passages. Restricted data, imports and Lens pages are excluded.'
        )
  const choices = [
    ['includeUserNotes', t('investment.exchange.notes', 'Include My Notes and protected sections')],
    [
      'includeHistory',
      t('investment.exchange.history', 'Include revision history and archived pages')
    ],
    ['includeRules', t('investment.exchange.rules', 'Include My Rules')]
  ] as const
  const readExport = async () =>
    z
      .object({ bundle: z.string() })
      .parse(await request(lens ? { action: 'export', ...options } : { action: 'world.export' }))
      .bundle
  const importAction = lens ? 'import' : 'world.import'
  async function prepare(file?: File) {
    setError(undefined)
    setPreview(undefined)
    if (importing && (!file || file.size > 8 * 1024 * 1024)) {
      setError(choose)
      return
    }
    setBusy(true)
    try {
      if (file) {
        const bundle = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
        if (!alive.current) {
          return
        }
        const result = z
          .union([z.object({ preview: z.literal(true) }), z.object({ imported: z.literal(false) })])
          .parse(await request({ action: importAction, bundle, input: { previewOnly: true } }))
        if ('preview' in result) {
          setPreview(bundle)
        } else {
          setError(duplicate)
        }
      } else {
        setPreview(await readExport())
      }
    } catch (err) {
      setError(
        importing
          ? err instanceof Error && /conflict|denied/.test(err.message)
            ? t(
                'investment.exchange.conflict',
                'Check project access and remove any conflicts with existing items or My Rules.'
              )
            : t(
                'investment.exchange.invalid',
                'This file could not be read. Check the file type and choose an unchanged Loupist export.'
              )
          : t(
              'investment.exchange.unavailable',
              'Could not prepare the file. Check project access, private content and the 8 MiB size limit.'
            )
      )
    }
    setBusy(false)
  }
  async function finish() {
    if (!preview || busy) {
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      if (importing) {
        const { imported } = z
          .object({ imported: z.boolean() })
          .parse(await request({ action: importAction, bundle: preview }))
        toast(imported ? t('investment.exchange.done', 'Import complete') : duplicate)
        refresh?.()
      } else {
        if (!(await exportFile(domain, preview, readExport, () => alive.current))) {
          setBusy(false)
          return
        }
        toast.success(t('investment.exchange.saved', 'Export saved'))
      }
      close()
    } catch {
      setPreview(undefined)
      setError(
        importing
          ? t(
              'investment.exchange.importFailed',
              'Could not import. Check for conflicts and choose the file again.'
            )
          : t(
              'investment.exchange.exportFailed',
              'Could not save this preview. Check access and preview the latest data before retrying.'
            )
      )
    }
    setBusy(false)
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) {
          close()
        }
      }}
    >
      <DialogContent size="list" surface="security" scrollable busy={busy}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {importing && (
          <>
            <Label variant="dialog-field" className="flex-col items-start">
              {choose}
              <Input
                type="file"
                accept=".json,application/json"
                disabled={busy}
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file) {
                    void prepare(file)
                  }
                }}
              />
            </Label>
            {!lens && <ImportedWorlds request={request} />}
          </>
        )}
        {!importing && lens && (
          <div className="space-y-3">
            {choices.map(([key, label]) => (
              <Label key={key} variant="dialog">
                <Checkbox
                  disabled={busy}
                  checked={options[key]}
                  onCheckedChange={(next) => {
                    setOptions({ ...options, [key]: next === true })
                    setPreview(undefined)
                    setError(undefined)
                  }}
                />
                {label}
              </Label>
            ))}
          </div>
        )}
        {preview && <FilePreview text={preview} domain={domain} />}
        {preview && !importing && (
          <DialogWarning>
            {t(
              'investment.exchange.review',
              'Review the contents before sharing. Anyone with this file can read it.'
            )}
          </DialogWarning>
        )}
        {error && <DialogError>{error}</DialogError>}
        <DialogFooter>
          <DialogCancel variant="ghost" />
          <Button
            size="sm"
            disabled={busy || (importing && !preview)}
            onClick={() => void (preview ? finish() : prepare())}
          >
            {busy && <Loader2 className="animate-spin motion-reduce:animate-none" />}
            {importing
              ? t('investment.exchange.import', 'Import')
              : preview
                ? t('investment.exchange.save', 'Save file')
                : t('investment.exchange.preview', 'Preview')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function LensExchange(props: Props) {
  const t = useTranslate()
  const [active, setActive] = useState<{ direction: Direction; request: LensCall }>()
  const direction = active?.request === props.request ? active.direction : undefined
  useEffect(() => {
    if (!direction) {
      return
    }
    return window.api.loupist?.subscribe((notice) => {
      if (notice.workspace === props.workspace && notice.domain === 'knowledge' && notice.revoked) {
        setActive(undefined)
      }
    })
  }, [direction, props.workspace])
  return (
    <div className="flex flex-wrap items-center gap-1">
      <Button
        variant="ghost-inset"
        size="xs"
        onClick={() => setActive({ direction: 'export', request: props.request })}
      >
        <Download />
        {t('investment.exchange.export', 'Export')}
      </Button>
      <Button
        variant="ghost-inset"
        size="xs"
        onClick={() => setActive({ direction: 'import', request: props.request })}
      >
        <Upload />
        {t('investment.exchange.import', 'Import')}
      </Button>
      {direction && (
        <Transfer {...props} direction={direction} close={() => setActive(undefined)} />
      )}
    </div>
  )
}
