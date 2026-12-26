import type React from 'react'
import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import { ChatObjectDrawerHost } from '../components/investment/programs/ChatObjectDrawerHost'
import { OverlayBoundary } from './root-surfaces/app-root-surface-boundaries'

export const showOrcaReleaseSurfaces = product.orcaReleaseServicesEnabled
export const showHostedServicesSurfaces = product.hostedServicesEnabled

export function LoupistShellOverlays({ activeView }: { activeView: string }): React.JSX.Element {
  return (
    <OverlayBoundary boundaryId="overlay.chat-object-drawer" resetKey={activeView}>
      <ChatObjectDrawerHost />
    </OverlayBoundary>
  )
}
