import { MessageSquare } from 'lucide-react'
import { createGlobalSettingsFixture } from '../../../../../shared/settings/global-settings-test-fixture'
import { defineFixture } from '../../../component-fixtures/component-fixture'
import type { LoupistUpdateState } from '../../../../../shared/loupist/updates'
import { LoupistUpdateSettings } from '@/components/settings/updates/LoupistUpdateSettings'
import { SidebarUpdatePill } from '@/components/sidebar/updates/SidebarUpdatePill'
import SidebarToolbar from '@/components/sidebar/chrome/SidebarToolbar'
import { AppRail } from '@/components/app-rail/AppRail'
import { LoupistUpdateNotice } from './LoupistUpdateNotice'

function updates(
  state: LoupistUpdateState,
  mode: 'sidebar' | 'rail' | 'settings' = 'sidebar',
  uiLanguage: 'en' | 'ko' | 'de' = 'en'
) {
  const rail = mode === 'rail'
  return defineFixture({
    width: mode === 'settings' ? 620 : rail ? 360 : uiLanguage === 'de' ? 232 : 304,
    store: {
      sidebarOpen: !rail,
      settings: createGlobalSettingsFixture({
        uiLanguage,
        experimentalAppRail: rail,
        appRailAutoHide: false
      })
    },
    setup() {
      const snapshot = { currentVersion: '0.3.10', ...state }
      window.api.loupistUpdates = {
        getState: async () => snapshot,
        onChanged: () => () => {},
        command: async () => snapshot
      }
    },
    render: () => (
      <>
        {mode === 'sidebar' ? (
          <div className="flex flex-col bg-worktree-sidebar text-worktree-sidebar-foreground">
            <div className="space-y-1 p-3 pb-6">
              {['Research notes', 'Portfolio review', 'Weekly recap'].map((title) => (
                <div key={title} className="flex items-center gap-2 px-1 py-1 text-[13px]">
                  <MessageSquare className="size-3.5 text-muted-foreground" />
                  {title}
                </div>
              ))}
            </div>
            <SidebarUpdatePill />
            <SidebarToolbar
              workspaceBoardAvailable={false}
              workspaceBoardOpen={false}
              onWorkspaceBoardToggle={() => {}}
            />
          </div>
        ) : (
          <div className="flex bg-shell-frame">
            {rail && (
              <div className="flex h-96 w-10 shrink-0 flex-col">
                <AppRail listVisible={false} />
              </div>
            )}
            <div className="settings-view-shell min-w-0 flex-1 bg-background p-4">
              <LoupistUpdateSettings query="" />
            </div>
          </div>
        )}
        <LoupistUpdateNotice />
      </>
    )
  })
}

const available = { status: 'available', version: '0.4.0' } as const
const ready = { ...available, channel: 'mac', canInstall: true, status: 'ready' } as const
const transfer = {
  ...ready,
  status: 'downloading',
  progress: {
    percent: 42,
    transferred: 105 * 1024 ** 2,
    total: 250 * 1024 ** 2,
    bytesPerSecond: 8500000
  }
} as const
const offer = { channel: 'store', status: 'available' } as const
export const disabled = updates({ channel: 'disabled', status: 'idle' }, 'settings')
export const store = updates(offer)
export const storeKorean = updates(offer, 'sidebar', 'ko')
export const enabled = updates({ channel: 'nsis', status: 'idle' }, 'settings')
export const manualOnly = updates({ channel: 'mac', automatic: false, status: 'idle' }, 'settings')
export const dismissed = updates({ ...ready, dismissed: true })
export const windows = updates({ channel: 'nsis', ...available })
export const macManual = updates({ channel: 'mac', ...available, canInstall: false })
export const macDownload = updates({ channel: 'mac', ...available, canInstall: true })
export const macRestart = updates(ready)
export const narrow = updates(ready, 'sidebar', 'de')
export const restarting = updates({ ...ready, status: 'restarting' })
export const downloading = updates(transfer)
export const error = updates({ ...ready, status: 'available', failure: 'download' })
export const paused = updates({ ...ready, failure: 'instance' })
export const collapsed = updates(ready, 'rail')
export const collapsedDismissed = updates({ ...ready, dismissed: true }, 'rail')
export const settings = updates(transfer, 'settings')
export const storeSettings = updates(offer, 'settings')
export const restartSettings = updates(ready, 'settings')
const syntheticSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0'
export const settingsReadyEn = updates(
  { ...ready, mode: 'notify', manualSha256: syntheticSha },
  'settings',
  'en'
)
export const settingsReadyKo = updates(
  { ...ready, mode: 'auto-download', installOnQuit: true, manualSha256: syntheticSha },
  'settings',
  'ko'
)
export const settingsMacDegraded = updates(
  {
    channel: 'mac',
    ...available,
    canInstall: false,
    failure: 'writable',
    manualSha256: syntheticSha
  },
  'settings',
  'en'
)
export const settingsNsisChecksum = updates(
  { channel: 'nsis', ...available, mode: 'notify', manualSha256: syntheticSha },
  'settings',
  'ko'
)
export const settingsErrorFallback = updates(
  {
    channel: 'mac',
    ...available,
    canInstall: true,
    failure: 'shipit',
    manualSha256: syntheticSha,
    blockers: [{ pid: 99999, kind: 'browser' }]
  },
  'settings',
  'en'
)
export const settingsStoreOffline = updates(
  { channel: 'store', status: 'error', failure: 'store-check', storeProductId: '9PNDL3CWJSB4' },
  'settings',
  'ko'
)
