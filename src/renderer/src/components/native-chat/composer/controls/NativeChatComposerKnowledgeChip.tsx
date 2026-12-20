import { lazy, Suspense } from 'react'
import { BookOpen } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import type { NativeChatKnowledgeToggleControl } from './use-native-chat-knowledge-toggle'

const BotChatKnowledge = lazy(() => import('@/components/investment/BotChatKnowledge'))

export function NativeChatComposerKnowledgeChip({
  control,
  onToggle,
  focusComposer
}: {
  control: NativeChatKnowledgeToggleControl
  onToggle?: () => void
  focusComposer?: () => void
}): React.JSX.Element {
  const t = useTranslate()
  if (control.linkedBot) {
    return (
      <Suspense fallback={null}>
        <BotChatKnowledge bot={control.linkedBot} control={control} />
      </Suspense>
    )
  }
  const label = t('components.native-chat.composer.knowledge', 'Knowledge')
  const tooltip = control.enabled
    ? t(
        'components.native-chat.composer.knowledgeOnTooltip',
        'Knowledge on — click to turn off for this chat'
      )
    : t(
        'components.native-chat.composer.knowledgeOffTooltip',
        'Knowledge off — click to turn on for this chat'
      )

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant={control.enabled ? 'secondary' : 'ghost-muted'}
          size="xs"
          aria-pressed={control.enabled}
          aria-label={tooltip}
          disabled={control.busy}
          data-composer-knowledge={control.enabled ? 'on' : 'off'}
          onClick={() => {
            control.toggle()
            onToggle?.()
            focusComposer?.()
          }}
        >
          <BookOpen aria-hidden className="size-3.5 shrink-0" />
          <span data-composer-label className="truncate">
            {label}
          </span>
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={4}>
        {tooltip}
      </TooltipContent>
    </Tooltip>
  )
}
