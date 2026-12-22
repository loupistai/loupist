import type { Translate } from '@/i18n/use-translate'
import type { ChartCommand } from '../../../../shared/rpc-contract/chart-params'
export function chartFailure(t: Translate, command: ChartCommand, e: unknown) {
  const message = e instanceof Error ? e.message : ''
  const diagnostic = /Invalid study: [A-Z_]+ at (\d+):(\d+) · ([^\n]+)/.exec(message)
  if (diagnostic) {
    const [, line, col, reason] = diagnostic
    return `${t('investment.script.drawer.where', 'Line {{line}}:{{col}}', { line, col })} · ${reason}`
  }
  if (message.includes('Script changed') || message.includes('Unknown script')) {
    return t(
      'investment.script.changed',
      'This script changed or was deleted. Check My Scripts for the latest version or save a copy under a new name.'
    )
  }
  if (message.includes('Script limit reached')) {
    return t('investment.script.libraryLimit', 'Delete a saved script before adding another.')
  }
  if (message.includes('Script chart limit reached')) {
    return t(
      'investment.script.chartLimit',
      'A chart can have up to 24 scripts and 128 script outputs.'
    )
  }
  if (message.includes('Drawing limit reached')) {
    return t('investment.chart.limit', 'Drawing limit reached. Remove a drawing and try again.')
  }
  if (message.includes('Select a shorter range')) {
    return t('investment.chart.shorter', 'Too many indicator values. Select a shorter range.')
  }
  if (command.action === 'select') {
    return t('investment.chart.selectAgain', 'The chart changed. Select the bars again.')
  }
  if (message.includes('Chart layout changed') || message.includes('Templates changed')) {
    return t(
      'investment.chart.staleLayout',
      'The chart changed. Reopen the settings and review your changes.'
    )
  }
  if (message.includes('Template already exists')) {
    return t(
      'investment.chart.duplicateTemplate',
      'That name is taken. Choose another template name.'
    )
  }
  if (message.includes('Template limit reached')) {
    return t('investment.chart.templateLimit', 'Delete a template before saving another.')
  }
  if (message.includes('Study limit reached')) {
    return t('investment.chart.studyLimit', 'Remove an indicator before adding another.')
  }
  return t('investment.chart.updateFailed', 'Could not update this chart. Try again.')
}
