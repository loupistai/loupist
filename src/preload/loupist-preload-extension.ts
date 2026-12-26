import { assetsApi } from './api/assets-bridge'
import { workspaceApi } from './api/knowledge-bridge'
import { loupistUpdatesApi } from './api/updater/loupist-updates-bridge'
import type { DesktopAssets } from '../shared/desktop-assets'
import type { WorkspaceApi } from '../shared/loupist/bridge'
import type { LoupistUpdatesApi } from '../shared/loupist/updates'

export type LoupistPreloadApi = {
  loupist?: WorkspaceApi
  assets?: DesktopAssets
  loupistUpdates?: LoupistUpdatesApi
}

export const loupistPreloadApi = {
  loupist: workspaceApi,
  assets: assetsApi,
  loupistUpdates: loupistUpdatesApi
}
