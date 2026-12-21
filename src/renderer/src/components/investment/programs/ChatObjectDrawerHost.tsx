import { Suspense } from 'react'
import { lazyWithRetry } from '@/app-shell/startup/lazy-with-retry'
import { closeChatObjectDrawer, useChatObjectDrawerStore } from './chat-object-drawer-store'

const ChatObjectDrawer = lazyWithRetry(() => import('./ChatObjectDrawer'), {
  reloadKey: 'chat-object-drawer'
})

export function ChatObjectDrawerHost(): React.JSX.Element | null {
  const target = useChatObjectDrawerStore((state) => state.target)
  if (!target) {
    return null
  }
  const drawerKey =
    target.kind === 'program'
      ? `program:${target.workspace}:${target.programId}`
      : `automation:${target.hostId}:${target.automationId}`
  return (
    <Suspense fallback={null}>
      <ChatObjectDrawer key={drawerKey} target={target} onClose={closeChatObjectDrawer} />
    </Suspense>
  )
}
