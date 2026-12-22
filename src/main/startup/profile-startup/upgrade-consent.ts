import type { MessageBoxOptions } from 'electron'
import { translateMain } from '../../i18n/main-i18n'

export function upgradeConsent(profile: string, chartPath?: string): MessageBoxOptions {
  return {
    type: 'warning',
    message: chartPath
      ? translateMain('investment.data.restoreChartTitle', 'Restore charts from this path?')
      : translateMain(
          'profileState.upgrade.share',
          'Allow all workspaces in this profile to see its portfolios?'
        ),
    detail: chartPath
      ? [
          profile,
          JSON.stringify(chartPath),
          translateMain(
            'investment.data.restoreChartDetail',
            'These charts may belong to an earlier workspace at this path. Loupist will move charts and citations into this workspace, skipping names already in use. Local agents with chart access can read the restored data.'
          )
        ].join('\n')
      : `${profile}\n\n${translateMain(
          'profileState.upgrade.portfolios',
          'Loupist will combine older portfolios and proposals in this profile. Quit to leave them private and pause the upgrade.'
        )}`,
    buttons: chartPath
      ? [
          translateMain('common.cancel', 'Cancel'),
          translateMain('investment.data.restoreChartAction', 'Restore charts')
        ]
      : [
          translateMain('profileState.upgrade.quit', 'Quit'),
          translateMain('profileState.upgrade.allow', 'Allow and continue')
        ],
    defaultId: 0,
    cancelId: 0
  }
}
