import product from '../../../../../shared/app-lifecycle/identity/loupist-product.json'
import { ShortcutKeyCombo } from '../../ui/ShortcutKeyCombo'
import type { ShortcutKeyComboDetails } from '@/lib/keyboard/useShortcutLabel'
import { LoupistAppIcon } from '@/components/icons/LoupistLogo'
import { useTranslate } from '@/i18n/use-translate'

export type LandingShortcutItem = {
  id: string
  shortcut: ShortcutKeyComboDetails
  action: string
}

export const LANDING_ACTION_BUTTON_CLASS =
  'inline-flex max-w-full items-center justify-center gap-1.5 @max-xs:w-full @max-xs:px-2 bg-secondary/70 border border-border/80 text-foreground font-medium text-sm px-4 py-2 rounded-md cursor-pointer hover:bg-accent transition-colors'

export function LandingBrand(): React.JSX.Element {
  const t = useTranslate()
  return (
    <>
      <LoupistAppIcon
        alt={t('auto.components.Landing.520304a067', 'Loupist logo')}
        className="size-20 shrink-0 @max-xs:size-12"
      />
      <h1 className="text-4xl font-bold tracking-tight text-foreground">{product.name}</h1>
    </>
  )
}

export function LandingShortcutList({
  shortcuts
}: {
  shortcuts: readonly LandingShortcutItem[]
}): React.JSX.Element {
  return (
    <div className="mt-6 w-full max-w-xs space-y-2 @max-xs:mt-2">
      {shortcuts.map((shortcut) => (
        <div
          key={shortcut.id}
          className="grid grid-cols-[1fr_auto] items-center gap-3 @max-xs:grid-cols-1 @max-xs:justify-items-center @max-xs:gap-1 @max-xs:text-center"
        >
          <span className="text-sm text-muted-foreground">{shortcut.action}</span>
          <ShortcutKeyCombo
            keys={shortcut.shortcut.keys}
            doubleTap={shortcut.shortcut.doubleTap}
            className="@max-xs:max-w-full @max-xs:flex-wrap @max-xs:justify-center"
          />
        </div>
      ))}
    </div>
  )
}
