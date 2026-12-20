import { LOUPIST_WHATS_NEW_ID } from '../../../../shared/feature-education/feature-tips'
import { createGlobalSettingsFixture } from '../../../../shared/settings/global-settings-test-fixture'
import { defineFixture } from '../../component-fixtures/component-fixture'
import FeatureTipsModal from './FeatureTipsModal'

function guide(uiLanguage: 'en' | 'ko') {
  return defineFixture({
    store: {
      settings: createGlobalSettingsFixture({ uiLanguage }),
      activeModal: 'feature-tips',
      modalData: { source: 'app_open', tipId: LOUPIST_WHATS_NEW_ID }
    },
    render: () => <FeatureTipsModal />
  })
}

export const english = guide('en')
export const korean = guide('ko')
