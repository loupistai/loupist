import { useCallback, useEffect, useRef } from 'react'
import * as VisuallyHidden from 'radix-ui/visually-hidden'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '../../ui/sheet'
import { AutomationDrawerBody } from './AutomationDrawerBody'
import { ProgramDrawerBody } from './ProgramDrawerBody'
import {
  useChatObjectDrawerStore,
  type ChatObjectDrawerCloseOptions,
  type ChatObjectDrawerTarget
} from './chat-object-drawer-store'

type OpenContext = {
  activeView: string
  activeOrcaProfileId: string | null
  activeWorkspaceKey: string | null
}

export function ChatObjectDrawer({
  target,
  onClose
}: {
  target: ChatObjectDrawerTarget | null
  onClose: (options?: ChatObjectDrawerCloseOptions) => void
}): React.JSX.Element {
  const t = useTranslate()
  const activeView = useAppStoreKey('activeView')
  const activeOrcaProfileId = useAppStoreKey('activeOrcaProfileId')
  const activeWorkspaceKey = useAppStoreKey('activeWorkspaceKey')
  const openContextRef = useRef<OpenContext | null>(null)
  const isOpen = target !== null

  useEffect(() => {
    if (!isOpen) {
      openContextRef.current = null
      return
    }
    const initial = openContextRef.current
    if (!initial) {
      openContextRef.current = { activeView, activeOrcaProfileId, activeWorkspaceKey }
      return
    }
    if (
      (initial.activeView === 'terminal' && activeView !== 'terminal') ||
      activeOrcaProfileId !== initial.activeOrcaProfileId ||
      activeWorkspaceKey !== initial.activeWorkspaceKey
    ) {
      onClose({ restoreFocus: false })
    }
  }, [isOpen, activeView, activeOrcaProfileId, activeWorkspaceKey, onClose])

  const handleCloseAutoFocus = useCallback((event: Event) => {
    event.preventDefault()
    const {
      target: currentTarget,
      returnFocusTo,
      suppressFocusReturn
    } = useChatObjectDrawerStore.getState()
    if (currentTarget !== null) {
      return
    }
    if (
      !suppressFocusReturn &&
      returnFocusTo?.isConnected &&
      (!document.activeElement ||
        document.activeElement === document.body ||
        document.activeElement.closest('[data-slot="sheet-content"]') !== null)
    ) {
      returnFocusTo.focus({ preventScroll: true })
    }
    useChatObjectDrawerStore.setState({ returnFocusTo: null, suppressFocusReturn: false })
  }, [])

  const drawerKey = target
    ? target.kind === 'program'
      ? `program:${target.workspace}:${target.programId}`
      : `automation:${target.hostId}:${target.automationId}:${target.scope?.workspace ?? ''}`
    : null

  return (
    <Sheet open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        showCloseButton={false}
        overlayTone="subtle"
        onCloseAutoFocus={handleCloseAutoFocus}
        className="w-[min(32rem,calc(100vw-var(--mac-traffic-lights-width,0px)-1rem))] max-w-none sm:max-w-[32rem]"
      >
        <VisuallyHidden.Root asChild>
          <SheetDescription>
            {target?.kind === 'program'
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
        {target ? (
          target.kind === 'program' ? (
            <ProgramDrawerBody key={drawerKey} target={target} onClose={onClose} />
          ) : (
            <AutomationDrawerBody key={drawerKey} target={target} onClose={onClose} />
          )
        ) : (
          <VisuallyHidden.Root asChild>
            <SheetTitle>{t('investment.programs.details', 'Details')}</SheetTitle>
          </VisuallyHidden.Root>
        )}
      </SheetContent>
    </Sheet>
  )
}

export default ChatObjectDrawer
