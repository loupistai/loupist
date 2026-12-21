import type { ChartCommand } from '../../shared/rpc-contract/chart-params'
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
