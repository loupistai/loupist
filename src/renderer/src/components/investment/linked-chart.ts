import { privateBot } from '../../../../shared/loupist/private-bot'
import type { Context } from './investment-context'

// Keep the tab in the chat layout, bound to the exact project selection that supplied its chart.
export function linkedChartView(scope: Context) {
  const bot = scope.agent
  const source = bot?.investmentSource
  return scope.kind === 'bot' && bot && privateBot(bot) && source
    ? `source:${source.fingerprint}:${source.selectedAt}`
    : undefined
}
