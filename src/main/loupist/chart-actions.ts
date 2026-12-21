import type { ChartCommand, ChartRequest } from '../../shared/rpc-contract/chart-params'
export type ScriptCommand = Extract<ChartCommand, { action: `script-${string}` }>
export function isScriptCommand(command: ChartCommand): command is ScriptCommand {
  return command.action.startsWith('script-')
}

export function isScriptWrite({ action }: ScriptCommand) {
  return [
    'script-attach',
    'script-revise',
    'script-put',
    'script-delete',
    'script-restore'
  ].includes(action)
}

export function linkedChartAccess(request: ChartRequest, direct: boolean) {
  const cmd = request.command
  if (cmd.action === 'list') {
    return !cmd.recoverLegacy
  }
  if (
    [
      'read-selection',
      'study-list',
      'study-values',
      'study-catalog',
      'template-list',
      'compare'
    ].includes(cmd.action)
  ) {
    return true
  }
  if (isScriptCommand(cmd)) {
    return !isScriptWrite(cmd) || (direct && request.selector === 'id:@source')
  }
  return (
    direct &&
    request.selector === 'id:@source' &&
    ([
      'open',
      'load',
      'stream',
      'timeframe',
      'indicator',
      'study-add',
      'study-move',
      'study-remove',
      'draw',
      'draw-update'
    ].includes(cmd.action) ||
      (cmd.action === 'study-update' && cmd.signal === undefined))
  )
}
