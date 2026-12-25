import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import { Input } from '../../ui/input'
import { toast } from 'sonner'
import { useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../../ui/button'
export function IdentityControls({
  workspace,
  name,
  changed
}: {
  workspace: string
  name: string
  changed?: () => void
}) {
  const t = useTranslate()
  const [left, setLeft] = useState(name)
  const [right, setRight] = useState('')
  const [pending, setPending] = useState(false)
  async function submit(verb: 'identity.merge' | 'identity.split' | 'identity.undo') {
    const api = window.api?.loupist
    if (!api || pending) {
      return
    }
    setPending(true)
    const result = await api
      .knowledge({
        selector: `id:${workspace}`,
        action: 'world',
        verb,
        requestId: createNonSecureContextUuid(),
        input: JSON.stringify({ left: left.trim(), right: right.trim() })
      })
      .catch(() => undefined)
    setPending(false)
    if (
      !result ||
      typeof result !== 'object' ||
      !('status' in result) ||
      result.status !== 'committed'
    ) {
      toast.error(
        t(
          'investment.worldCanvas.identityFailed',
          'Check the exact labels and any earlier decisions.'
        )
      )
      return
    }
    changed?.()
    setRight('')
    toast.success(t('investment.worldCanvas.identitySaved', 'Identity decision saved.'))
  }
  const disabled = pending || !left.trim() || !right.trim() || left.trim() === right.trim()
  return (
    <details className="space-y-2 rounded-md border p-2">
      <summary className="cursor-pointer font-medium">
        {t('investment.worldCanvas.identityTitle', 'Review entity names')}
      </summary>
      <p className="text-muted-foreground">
        {t(
          'investment.worldCanvas.identityHelp',
          'Use two exact labels. Merge groups their evidence. Keep separate prevents future automatic matches.'
        )}
      </p>
      <Input
        value={left}
        aria-label={t('investment.worldCanvas.identityFirst', 'First label')}
        onChange={(e) => setLeft(e.target.value)}
      />
      <Input
        value={right}
        aria-label={t('investment.worldCanvas.identityOther', 'Second label')}
        onChange={(e) => setRight(e.target.value)}
      />
      <div className="flex gap-1">
        <Button
          variant="outline"
          size="xs"
          disabled={disabled}
          onClick={() => void submit('identity.merge')}
        >
          {t('investment.worldCanvas.identityMerge', 'Merge')}
        </Button>
        <Button
          variant="outline"
          size="xs"
          disabled={disabled}
          onClick={() => void submit('identity.split')}
        >
          {t('investment.worldCanvas.identitySplit', 'Keep separate')}
        </Button>
        <Button
          variant="outline"
          size="xs"
          disabled={disabled}
          onClick={() => void submit('identity.undo')}
        >
          {t('investment.worldCanvas.clearIdentity', 'Undo decision')}
        </Button>
      </div>
    </details>
  )
}
