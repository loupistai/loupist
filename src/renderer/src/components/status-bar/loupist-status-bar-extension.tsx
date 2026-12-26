import type React from 'react'
import { useAppStoreFields, useAppStoreKey } from '@/store/use-app-store-keys'
import { selectAppRailWidth } from '../app-rail/app-rail-layout'
import { UpdateIndicator } from '../sidebar/updates/UpdateIndicator'

export function useLoupistStatusBarRailWidth(): number {
  return useAppStoreFields(['settings', 'appRailPreview', 'appRailIntroStage'], selectAppRailWidth)
}

export function LoupistStatusBarUpdateIndicator({
  railWidth
}: {
  railWidth: number
}): React.JSX.Element | null {
  const sidebarOpen = useAppStoreKey('sidebarOpen')
  if (railWidth || sidebarOpen) {
    return null
  }
  return <UpdateIndicator />
}
