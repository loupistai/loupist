import { useEffect, useRef } from 'react'
import * as VisuallyHidden from 'radix-ui/visually-hidden'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { Sheet, SheetContent, SheetDescription } from '../../ui/sheet'
import { AutomationDrawerBody } from './AutomationDrawerBody'
import { ProgramDrawerBody } from './ProgramDrawerBody'
import type { ChatObjectDrawerTarget } from './chat-object-drawer-store'

export function ChatObjectDrawer({
  target,
  onClose
}: {
  target: ChatObjectDrawerTarget
  onClose: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const activeView = useAppStoreKey('activeView')
  const activeOrcaProfileId = useAppStoreKey('activeOrcaProfileId')
  const activeWorkspaceKey = useAppStoreKey('activeWorkspaceKey')
  const initialRef = useRef({ activeView, activeOrcaProfileId, activeWorkspaceKey })

  useEffect(() => {
    const initial = initialRef.current
    if (
      (initial.activeView === 'terminal' && activeView !== 'terminal') ||
      activeOrcaProfileId !== initial.activeOrcaProfileId ||
      activeWorkspaceKey !== initial.activeWorkspaceKey
    ) {
      onClose()
    }
  }, [activeView, activeOrcaProfileId, activeWorkspaceKey, onClose])

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        showCloseButton={false}
        overlayTone="subtle"
        className="w-[min(32rem,calc(100vw-var(--mac-traffic-lights-width,0px)-1rem))] max-w-none sm:max-w-[32rem]"
      >
        <VisuallyHidden.Root asChild>
          <SheetDescription>
            {target.kind === 'program'
              ? t(
                  'investment.programs.drawerDescription',
                  'Inspect controls, targets and logs for this program without leaving chat.'
                )
              : t(
                  'investment.automations.drawerDescription',
                  'Inspect schedule, runs and controls for this automation without leaving chat.'
                )}
          </SheetDescription>
        </VisuallyHidden.Root>
        {target.kind === 'program' ? (
          <ProgramDrawerBody target={target} onClose={onClose} />
        ) : (
          <AutomationDrawerBody target={target} onClose={onClose} />
        )}
      </SheetContent>
    </Sheet>
  )
}

export default ChatObjectDrawer
