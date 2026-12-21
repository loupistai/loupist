import { Suspense } from 'react'
import { lazyWithRetry } from '@/app-shell/startup/lazy-with-retry'
import { closeChatObjectDrawer, useChatObjectDrawerStore } from './chat-object-drawer-store'

const ChatObjectDrawer = lazyWithRetry(() => import('./ChatObjectDrawer'), {
  reloadKey: 'chat-object-drawer'
})

export function ChatObjectDrawerHost(): React.JSX.Element | null {
  const target = useChatObjectDrawerStore((state) => state.target)
  const mounted = useChatObjectDrawerStore((state) => state.mounted)
  if (!mounted) {
    return null
  }
  return (
    <Suspense fallback={null}>
      <ChatObjectDrawer target={target} onClose={closeChatObjectDrawer} />
    </Suspense>
  )
}
