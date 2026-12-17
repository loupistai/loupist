import { defineFixture } from '../../../component-fixtures/component-fixture'
import type { LoupistUpdateState } from '../../../../../shared/loupist/updates'
import { LoupistUpdateSettings } from '@/components/settings/updates/LoupistUpdateSettings'
import { LoupistUpdateNotice } from './LoupistUpdateNotice'

function updates(state: LoupistUpdateState) {
  return defineFixture({
    width: 520,
    setup() {
      window.api.loupistUpdates = {
        getState: async () => state,
        onChanged: () => () => {},
        command: async () => state
      }
    },
    render: () => (
      <div className="settings-view-shell space-y-6">
        <LoupistUpdateSettings query="" />
        <div className="ml-auto w-[360px] max-w-full">
          <LoupistUpdateNotice />
        </div>
      </div>
    )
  })
}

const available = { status: 'available', version: '0.4.0' } as const
export const disabled = updates({ channel: 'disabled', status: 'idle' })
export const store = updates({ channel: 'store', status: 'idle' })
export const enabled = updates({ channel: 'nsis', status: 'idle' })
export const manualOnly = updates({ channel: 'mac', automatic: false, status: 'idle' })
export const dismissed = updates({ channel: 'nsis', ...available, dismissed: true })
export const windows = updates({ channel: 'nsis', ...available })
export const macManual = updates({ channel: 'mac', ...available, canInstall: false })
export const macDownload = updates({ channel: 'mac', ...available, canInstall: true })
export const macRestart = updates({
  channel: 'mac',
  canInstall: true,
  status: 'ready',
  version: '0.4.0'
})
