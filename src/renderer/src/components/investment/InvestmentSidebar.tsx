import { appStoreActions } from '@/store/actions'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useInvestmentContext } from './investment-context'
import { workspaceKey } from './investment-state'
import { WorkspaceObjectTree } from './WorkspaceObjectTree'
import { BotWorkspaceTree } from './BotWorkspaceTree'

type Props = { projectsCollapsed: boolean; onOpen: () => void }

export default function InvestmentSidebar({ projectsCollapsed, onOpen }: Props) {
  const scope = useInvestmentContext(true)
  const automations = useAppStoreKey('activeView', (view) => view === 'automations')
  if (!scope) {
    return null
  }
  const openInPlace = (open?: () => void) => {
    if (automations) {
      appStoreActions.closeAutomationsPage()
    }
    onOpen()
    open?.()
  }
  if (scope.kind === 'bot') {
    const bot = scope.agent
    const source = bot?.investmentSource
    return scope.host === 'local' && bot && !bot.sharedFrom ? (
      <BotWorkspaceTree
        key={JSON.stringify([workspaceKey(scope), source?.fingerprint, source?.selectedAt])}
        bot={bot}
        onOpen={onOpen}
      />
    ) : null
  }
  return projectsCollapsed ? null : (
    <WorkspaceObjectTree key={workspaceKey(scope)} scope={scope} onOpen={openInPlace} />
  )
}
