import { Suspense, type ComponentProps } from 'react'
import { lazyWithRetry } from '@/app-shell/startup/lazy-with-retry'

const InvestmentSidebar = lazyWithRetry(() => import('./InvestmentSidebar'))

export function InvestmentSidebarSlot(props: ComponentProps<typeof InvestmentSidebar>) {
  return (
    <Suspense fallback={props.children?.(props.onOpen, true)}>
      <InvestmentSidebar {...props} />
    </Suspense>
  )
}
