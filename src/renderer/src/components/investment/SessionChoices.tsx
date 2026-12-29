import { useRef, useLayoutEffect } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../ui/button'
import type { Session } from './investment-state'

export function SessionChoices({
  sessions,
  choose,
  cancel,
  embedded = false
}: {
  sessions: Session[]
  choose: (id: string) => void
  cancel: () => void
  embedded?: boolean
}) {
  const t = useTranslate()
  const picker = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    picker.current?.querySelector('button')?.focus()
  }, [])
  return (
    <section
      ref={picker}
      className={embedded ? 'grid min-w-0 gap-2' : 'grid min-w-0 gap-2 rounded-lg border p-3'}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          event.preventDefault()
          cancel()
        }
      }}
    >
      <h3 className="font-medium">
        {t('investment.session', 'Choose a conversation in this workspace')}
      </h3>
      {!sessions.length && (
        <p className="text-settings-detail text-muted-foreground">
          {t(
            'investment.noSessions',
            'Open a chat in this workspace from the tab bar, then return here.'
          )}
        </p>
      )}
      {sessions.map((item) => (
        <Button
          key={item.id}
          size="sm"
          variant="ghost-inset"
          className="min-w-0 justify-start"
          onClick={() => choose(item.id)}
        >
          <span className="truncate">{item.label}</span>
        </Button>
      ))}
      <Button size="toolbar" variant="ghost" className="justify-self-start" onClick={cancel}>
        {t('investment.close', 'Close')}
      </Button>
    </section>
  )
}
